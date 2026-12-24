import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { requirePrimary, type Context } from "../cluster/context.js";
import type { ClusterConfig } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import { KubeClient, type KubeService } from "../kube/client.js";
import { sleep } from "../util/async.js";
import { run, which } from "../util/exec.js";
import { errnoOf, isAlive, readIfExists, writeFileAtomic } from "../util/fs.js";
import { overlaps, parseNetwork } from "../util/net.js";
import { PortForward } from "./forward.js";
import { hasIngress, loadBalancers, setIngressIp } from "./services.js";

/** What a tunnel is doing. */
export interface TunnelStatus {
  /** `route` sends packets for service addresses to a node; `forward` listens on ports of this computer. */
  mode: "route" | "forward";
  /** Names of the services of type LoadBalancer that have an address through the tunnel. */
  services: string[];
  /** The route, such as `10.96.0.0/12 -> 192.168.49.2`, in the `route` mode. */
  route: string | undefined;
  /** What does not work, by area. */
  errors: { cluster?: string; route?: string; services?: string };
}

/** Options for {@link Tunnel.open}. */
export interface TunnelOptions {
  /** Listen on ports of this address rather than set up a route. `*` means all addresses. */
  bindAddress?: string | undefined;
  /** Remove what tunnels left behind that no longer run. Default true. */
  cleanup?: boolean | undefined;
  /** Called at the start and whenever something changes. */
  onChange?: ((status: TunnelStatus) => void) | undefined;
  /** Milliseconds between looks at the cluster. Default 2000. */
  interval?: number | undefined;
}

/** An entry of `tunnels.json`, in the format of the original minikube. */
interface RegisteredTunnel {
  Route: { Gateway: string; DestCIDR: { IP: string; Mask: string } };
  MachineName: string;
  Pid: number;
}

const FORWARDED_INGRESS_PORTS = [80, 443];

/** Gives services of type LoadBalancer an address that this computer reaches, for as long as it is open. */
export class Tunnel implements AsyncDisposable {
  private readonly forwards = new Map<string, PortForward>();
  private readonly patched = new Map<string, KubeService>();
  private readonly stop = new AbortController();
  private routeAdded = false;
  private last = "";
  private current: TunnelStatus;
  private work: Promise<void> = Promise.resolve();
  private closing: Promise<void> | undefined;

  private constructor(
    private readonly context: Context,
    private readonly config: ClusterConfig,
    private readonly client: KubeClient,
    private readonly options: TunnelOptions,
    private readonly releaseLock: () => Promise<void>,
    mode: TunnelStatus["mode"],
  ) {
    this.current = { mode, services: [], route: mode === "route" ? this.routeText : undefined, errors: {} };
  }

  /** Opens a tunnel. Only one can be open for a cluster. */
  static async open(context: Context, config: ClusterConfig, options: TunnelOptions = {}): Promise<Tunnel> {
    await context.healthyControlPlane(config);
    if (options.cleanup !== false) await cleanUpTunnels(context);
    const releaseLock = await takeLock(join(context.home.profile(config.Name), ".tunnel_lock"));
    try {
      const forwards = Boolean(options.bindAddress) || process.platform !== "linux" || (await context.engine(config.Driver).needsPortForward());
      const tunnel = new Tunnel(context, config, await context.client(config), options, releaseLock, forwards ? "forward" : "route");
      try {
        await tunnel.update();
        // A tunnel that cannot even begin is of no use; later problems may pass.
        if (tunnel.current.errors.route) throw new MinikubeError("SVC_TUNNEL_START", tunnel.current.errors.route);
      } catch (error) {
        await tunnel.close();
        throw error;
      }
      tunnel.work = tunnel.watch();
      return tunnel;
    } catch (error) {
      await releaseLock();
      throw error;
    }
  }

  /** What the tunnel is doing now. */
  get status(): TunnelStatus {
    return structuredClone(this.current);
  }

  private get gateway(): string {
    return requirePrimary(this.config).IP;
  }

  private get routeText(): string {
    return `${this.config.KubernetesConfig.ServiceCIDR} -> ${this.gateway}`;
  }

  private async watch(): Promise<void> {
    const { signal } = this.stop;
    while (!signal.aborted) {
      try {
        await sleep(this.options.interval ?? 2000, signal);
        await this.update();
      } catch (error) {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- it can change during the wait
        if (signal.aborted) return;
        this.report({ ...this.current, errors: { ...this.current.errors, cluster: messageOf(error) } });
      }
    }
  }

  private async update(): Promise<void> {
    const errors: TunnelStatus["errors"] = {};
    let services: KubeService[];
    if (this.current.mode === "route") await this.ensureRoute().catch((error: unknown) => { errors.route = messageOf(error); });
    try {
      services = await loadBalancers(this.client);
    } catch (error) {
      errors.cluster = messageOf(error);
      this.report({ ...this.current, errors });
      return;
    }
    const wanted = new Map<string, { host: string; port: number }>();
    const reached: string[] = [];
    const problems: string[] = [];
    for (const service of services) {
      const { clusterIP, ports = [] } = service.spec;
      if (!clusterIP || clusterIP === "None") continue;
      const key = `${service.metadata.namespace}/${service.metadata.name}`;
      if (this.current.mode === "forward") for (const { port, protocol = "TCP" } of ports) if (protocol === "TCP") wanted.set(`${key}:${port}`, { host: clusterIP, port });
      try {
        await setIngressIp(this.client, service, this.current.mode === "route" ? clusterIP : this.publicAddress);
        this.patched.set(key, service);
        reached.push(service.metadata.name);
      } catch (error) {
        problems.push(messageOf(error));
      }
    }
    if (this.current.mode === "forward") {
      if (await hasIngress(this.client)) for (const port of FORWARDED_INGRESS_PORTS) wanted.set(`ingress:${port}`, { host: "127.0.0.1", port });
      problems.push(...(await this.syncForwards(wanted)));
    }
    if (problems.length > 0) errors.services = problems.join("; ");
    this.report({ ...this.current, services: reached, errors });
  }

  private get publicAddress(): string {
    const { bindAddress } = this.options;
    return !bindAddress || bindAddress === "*" || bindAddress === "0.0.0.0" ? "127.0.0.1" : bindAddress;
  }

  private async syncForwards(wanted: ReadonlyMap<string, { host: string; port: number }>): Promise<string[]> {
    const problems: string[] = [];
    for (const [key, forward] of this.forwards) {
      if (wanted.has(key)) continue;
      this.forwards.delete(key);
      await forward.close();
    }
    const runner = this.context.runner(this.config, requirePrimary(this.config));
    for (const [key, { host, port }] of wanted) {
      if (this.forwards.has(key)) continue;
      try {
        this.forwards.set(key, await PortForward.open({ runner, host, port, listenHost: this.options.bindAddress ?? "127.0.0.1", listenPort: port }));
      } catch (error) {
        problems.push(`${key.replace(/:\d+$/, "")}: ${messageOf(error)}${isMinikubeError(error) && error.advice ? ` (${error.advice})` : ""}`);
      }
    }
    return problems;
  }

  /** Sends packets for the addresses of services to the primary node. */
  private async ensureRoute(): Promise<void> {
    const cidr = this.config.KubernetesConfig.ServiceCIDR;
    const found = await findRoute(cidr);
    if (found.gateway === this.gateway) {
      this.routeAdded = true;
    } else if (found.gateway !== undefined) {
      throw new MinikubeError("SVC_TUNNEL_START", `conflicting route: ${found.line}`, { advice: `Another cluster may use the same addresses. Close its tunnel, or start this cluster with another --service-cluster-ip-range` });
    } else {
      await asRoot(["ip", "route", "add", cidr, "via", this.gateway]);
      this.routeAdded = true;
      const all = (await readRegistry(this.context)).filter((entry) => entry.MachineName !== this.config.Name);
      const { address, prefix } = parseNetwork(cidr);
      const mask = Buffer.alloc(4);
      mask.writeUInt32BE(prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0);
      await writeRegistry(this.context, [...all, { Route: { Gateway: this.gateway, DestCIDR: { IP: address, Mask: mask.toString("base64") } }, MachineName: this.config.Name, Pid: process.pid }]);
    }
  }

  private report(status: TunnelStatus): void {
    this.current = status;
    const text = JSON.stringify(status);
    if (text === this.last) return;
    this.last = text;
    this.options.onChange?.(structuredClone(status));
  }

  /** Resolves when the tunnel is closed. */
  async closed(): Promise<void> {
    await new Promise<void>((resolve) => {
      if (this.stop.signal.aborted) resolve();
      else this.stop.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await this.closing;
  }

  /** Takes the addresses away from the services and removes the route or the forwarded ports. */
  close(): Promise<void> {
    this.closing ??= this.shutDown();
    return this.closing;
  }

  private async shutDown(): Promise<void> {
    this.stop.abort();
    await this.work;
    await Promise.all([...this.forwards.values()].map((forward) => forward.close()));
    this.forwards.clear();
    // The client of the cluster may be cancelled already, but the services still have to lose their addresses.
    const cleaner = new KubeClient(this.client.endpoint);
    try {
      for (const service of await loadBalancers(cleaner)) if (this.patched.has(`${service.metadata.namespace}/${service.metadata.name}`)) await setIngressIp(cleaner, service, undefined);
    } catch (error) {
      this.context.logger.log("W", `tunnel clean-up: ${messageOf(error)}`);
    } finally {
      cleaner.close();
      this.client.close();
    }
    if (this.routeAdded) {
      await removeRoute(this.config.KubernetesConfig.ServiceCIDR, this.gateway).catch((error: unknown) => this.context.report.warning(`The route ${this.routeText} is still there: ${messageOf(error)}`));
      await writeRegistry(this.context, (await readRegistry(this.context)).filter((entry) => entry.MachineName !== this.config.Name)).catch(() => undefined);
    }
    await this.releaseLock();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** Runs a program as the administrator. `sudo` may ask for a password when there is a terminal. */
async function asRoot(command: readonly [string, ...string[]]): Promise<void> {
  if (process.getuid?.() === 0) {
    const [program, ...args] = command;
    await run(program, args);
    return;
  }
  if (!which("sudo")) throw new MinikubeError("SVC_TUNNEL_START", `"${command.join(" ")}" needs the rights of an administrator, and there is no sudo`);
  // sudo reads the password from the terminal itself, not from standard input.
  await run("sudo", [...(process.stdin.isTTY ? [] : ["-n"]), ...command]);
}

/** Looks for a route to exactly these addresses. */
export async function findRoute(cidr: string): Promise<{ gateway: string | undefined; line: string }> {
  const { stdout } = await run("ip", ["route"], { env: { ...process.env, LC_ALL: "C" } });
  return matchRoute(stdout, cidr);
}

/** Finds a route in the output of `ip route`. */
export function matchRoute(table: string, cidr: string): { gateway: string | undefined; line: string } {
  const wanted = parseNetwork(cidr);
  for (const line of table.split("\n")) {
    const [destination = "", via, gateway] = line.trim().split(/\s+/);
    if (!/^\d+\.\d+\.\d+\.\d+(\/\d+)?$/.test(destination)) continue;
    const network = parseNetwork(destination.includes("/") ? destination : `${destination}/32`);
    if (network.prefix !== wanted.prefix || !overlaps(network, wanted)) continue;
    return { gateway: via === "via" ? gateway! : "0.0.0.0", line: line.trim() };
  }
  return { gateway: undefined, line: "" };
}

async function removeRoute(cidr: string, gateway: string): Promise<void> {
  if ((await findRoute(cidr)).gateway === gateway) await asRoot(["ip", "route", "delete", cidr, "via", gateway]);
}

const registryPath = (context: Context): string => context.home.join("tunnels.json");

async function readRegistry(context: Context): Promise<RegisteredTunnel[]> {
  try {
    const value = JSON.parse((await readIfExists(registryPath(context))) || "[]") as RegisteredTunnel[] | null;
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

async function writeRegistry(context: Context, tunnels: readonly RegisteredTunnel[]): Promise<void> {
  await writeFileAtomic(registryPath(context), JSON.stringify(tunnels), 0o600);
}

/** Removes the routes of tunnels whose process is gone. */
export async function cleanUpTunnels(context: Context): Promise<void> {
  if (process.platform !== "linux") return;
  const tunnels = await readRegistry(context);
  const gone = tunnels.filter((entry) => !isAlive(entry.Pid));
  if (gone.length === 0) return;
  for (const { Route: route } of gone) {
    const mask = Buffer.from(route.DestCIDR.Mask, "base64").readUInt32BE();
    const prefix = mask === 0 ? 0 : 32 - Math.round(Math.log2((~mask >>> 0) + 1));
    await removeRoute(`${route.DestCIDR.IP}/${prefix}`, route.Gateway).catch((error: unknown) => context.logger.log("W", `old tunnel: ${messageOf(error)}`));
  }
  await writeRegistry(context, tunnels.filter((entry) => isAlive(entry.Pid)));
}

/** Holds a lock file with the ID of this process. A lock of a process that is gone does not count. */
async function takeLock(path: string): Promise<() => Promise<void>> {
  for (let attempt = 0; ; attempt++) {
    try {
      const file = await open(path, "wx", 0o600);
      await file.writeFile(String(process.pid));
      await file.close();
      return () => rm(path, { force: true });
    } catch (error) {
      if (errnoOf(error) !== "EEXIST") throw new MinikubeError("SVC_TUNNEL_START", `failed to acquire lock due to unexpected error: ${messageOf(error)}`, { cause: error });
      const pid = Number((await readIfExists(path)) ?? "");
      if (attempt > 0 || (Number.isInteger(pid) && pid > 0 && isAlive(pid))) {
        throw new MinikubeError("TUNNEL_ALREADY_RUNNING", "Another tunnel process is already running, terminate the existing instance to start a new one");
      }
      await rm(path, { force: true });
    }
  }
}
