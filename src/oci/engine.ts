import { stat } from "node:fs/promises";
import os from "node:os";
import type { DriverName } from "../config/types.js";
import { CommandError, MinikubeError, isMinikubeError } from "../errors.js";
import type { Reporter } from "../output/reporter.js";
import { poll } from "../util/async.js";
import { run, which, type CommandResult, type RunOptions } from "../util/exec.js";
import { ifExists } from "../util/fs.js";
import type { Logger } from "../util/log.js";
import { overlaps, parseNetwork, type Network4 } from "../util/net.js";
import { KIC_BASE_IMAGE, KIC_FALLBACK_IMAGES } from "../version.js";

/** Marks everything minikube makes. */
export const CREATED_BY_LABEL = "created_by.minikube.sigs.k8s.io";
/** Holds the name of the profile. */
export const PROFILE_LABEL = "name.minikube.sigs.k8s.io";
const ROLE_LABEL = "role.minikube.sigs.k8s.io";
const MODE_LABEL = "mode.minikube.sigs.k8s.io";

function matchesOwner(json: string, profile?: string): boolean {
  const labels = JSON.parse(json) as Record<string, string> | null;
  return labels?.[CREATED_BY_LABEL] === "true" && (profile === undefined || labels[PROFILE_LABEL] === profile);
}

/** What the option `--network` of the engines does not take as a name. */
const RESERVED_NETWORKS = new Set(["bridge", "container", "default", "host", "none", "ns", "pasta", "pod", "private", "slirp4netns"]);

const FIRST_SUBNET = "192.168.49.0/24";
const SUBNET_STEP = 9;
const SUBNET_TRIES = 20;

/** What the container engine says about itself. */
export interface EngineInfo {
  cpus: number;
  memoryMegabytes: number;
  cgroupVersion: 1 | 2;
  storageDriver: string;
  operatingSystem: string;
  version: string;
  rootless: boolean;
  usernsRemap: boolean;
  memoryLimit: boolean;
  swapLimit: boolean;
  cpuLimit: boolean;
  errors: string[];
}

/** State of a node container. */
export type ContainerState = "running" | "paused" | "stopped" | "missing";

/** How to make a node container. */
export interface NodeContainerOptions {
  name: string;
  profile: string;
  image: string;
  role: "control-plane" | "worker" | "";
  network: string;
  ip: string;
  memoryMegabytes: number;
  cpus: number;
  /** Extra `host:container[:options]` mounts. */
  volumes: readonly string[];
  /** Extra ports, as `--publish` takes them. */
  publish: readonly string[];
  /** Ports of the node to publish on random host ports. */
  ports: readonly number[];
  listenAddress: string;
  environment: Readonly<Record<string, string>>;
  gpus: string;
}

/**
 * Thaws everything in a node. With version 1 of control groups even SIGKILL has no effect on a frozen process, so
 * the container of a paused cluster could not be removed. A node may see the groups of the whole computer, and only
 * those below its own are changed.
 */
const THAW = `old=/sys/fs/cgroup/freezer$(awk -F: '$2 == "freezer" { print $3 }' /proc/1/cgroup)
new=/sys/fs/cgroup$(awk -F: '$1 == "0" && $2 == "" { sub("/init.scope$", "", $3); print $3 }' /proc/1/cgroup)
if [ -d /sys/fs/cgroup/freezer ]; then
  find "$old" -mindepth 2 -name freezer.state -exec grep -l FROZEN {} + 2>/dev/null | while read -r file; do echo THAWED > "$file"; done
elif [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  find "$new" -mindepth 2 -name cgroup.freeze -exec grep -l 1 {} + 2>/dev/null | while read -r file; do echo 0 > "$file"; done
fi`;

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

/** Talks to Docker or Podman through its command line, so contexts and remote hosts work as usual. */
export class Engine {
  private infoCache: Promise<EngineInfo> | undefined;

  constructor(
    /** Which engine this is. */
    readonly driver: DriverName,
    /** Environment for the engine's program. It can lead to another computer. */
    readonly env: NodeJS.ProcessEnv,
    private readonly logger: Logger,
    private readonly signal: AbortSignal | undefined,
    private readonly rootless = false,
    private readonly report?: Pick<Reporter, "warnOnce">,
  ) {}

  /** Program and leading arguments: Podman needs root on Linux unless it is rootless. */
  get command(): [string, ...string[]] {
    if (this.driver === "podman" && process.platform === "linux" && !this.rootless && process.getuid?.() !== 0) return ["sudo", "-n", "podman"];
    return [this.driver];
  }

  /** Runs one engine command. */
  async run(args: readonly string[], options: RunOptions = {}): Promise<CommandResult> {
    const [program, ...prefix] = this.command;
    const started = Date.now();
    const line = `${this.driver} ${args.join(" ")}`.replace(/\s*\n\s*/g, "; ");
    try {
      const result = await run(program, [...prefix, ...args], { env: this.env, signal: this.signal, ...options });
      this.logger.log("I", `${line.slice(0, 600)} (${Date.now() - started}ms, exit ${result.status})`);
      return result;
    } catch (error) {
      this.logger.log("W", `${line.slice(0, 600)} (${Date.now() - started}ms) failed: ${error instanceof CommandError ? error.stderr.trim() : String(error)}`);
      throw error;
    }
  }

  /** Reports whether the program is installed. */
  isInstalled(): boolean {
    return which(this.command[0], this.env) !== undefined && (this.command[0] === this.driver || which(this.driver, this.env) !== undefined);
  }

  /** Asks the engine about itself. The answer is kept. */
  info(): Promise<EngineInfo> {
    this.infoCache ??= this.readInfo().catch((error: unknown) => {
      this.infoCache = undefined;
      throw error;
    });
    return this.infoCache;
  }

  private async readInfo(): Promise<EngineInfo> {
    if (!this.isInstalled()) {
      throw new MinikubeError("PROVIDER_NOT_FOUND", `The '${this.driver}' provider was not found: "${this.driver}" is not on the PATH`, {
        advice: this.driver === "docker" ? "Install Docker" : "Install Podman",
        url: `https://minikube.sigs.k8s.io/docs/drivers/${this.driver}/`,
      });
    }
    let raw: Record<string, unknown>;
    try {
      const { stdout } = await this.run(["info", "--format", "{{json .}}"], { timeout: 30_000 });
      raw = JSON.parse(stdout) as Record<string, unknown>;
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
      throw this.unavailable(error instanceof CommandError ? error.stderr.trim() || error.message : String(error), error);
    }
    const info = this.driver === "docker" ? dockerInfo(raw) : podmanInfo(raw);
    if (info.errors.length > 0) throw this.unavailable(info.errors.join("; "));
    return info;
  }

  private unavailable(detail: string, cause?: unknown): MinikubeError {
    if (/permission denied/i.test(detail)) {
      return new MinikubeError("PROVIDER_UNAVAILABLE", detail, { cause, advice: "Add your user to the 'docker' group: 'sudo usermod -aG docker $USER && newgrp docker'", url: "https://docs.docker.com/engine/install/linux-postinstall/" });
    }
    if (/cannot connect|is the docker daemon running|connection refused|failed to connect/i.test(detail)) {
      return new MinikubeError(this.driver === "docker" ? "DRV_DOCKER_NOT_RUNNING" : "PROVIDER_NOT_RUNNING", detail, { cause, advice: this.driver === "docker" ? "Start the Docker service" : "Start the Podman service or machine" });
    }
    return new MinikubeError("PROVIDER_UNAVAILABLE", detail, { cause });
  }

  /**
   * True when node addresses cannot be reached from this computer, as with Docker Desktop or a
   * remote engine. Published ports are used then.
   */
  async needsPortForward(): Promise<boolean> {
    if (process.platform !== "linux") return true;
    if (this.daemonHost() !== "127.0.0.1") return true;
    const info = await this.info();
    return info.rootless || info.operatingSystem === "Docker Desktop" || Boolean(this.env["WSL_DISTRO_NAME"]);
  }

  /** Host on which published ports appear. */
  daemonHost(): string {
    const value = this.env[this.driver === "docker" ? "DOCKER_HOST" : "CONTAINER_HOST"];
    if (!value) return "127.0.0.1";
    try {
      const url = new URL(value);
      return ["tcp:", "ssh:", "http:", "https:"].includes(url.protocol) && url.hostname ? url.hostname : "127.0.0.1";
    } catch {
      return "127.0.0.1";
    }
  }

  // --- networks ---------------------------------------------------------------------------

  /** Subnet of a network, or `undefined` when there is no such network. */
  async network(name: string): Promise<Network4 | undefined> {
    const { status, stdout, stderr } = await this.run(["network", "inspect", name], { allowFailure: true });
    if (status !== 0) {
      if (/no such network|network .+ not found/i.test(stderr)) return undefined;
      throw new MinikubeError("IF_DEDICATED_NETWORK", `cannot inspect network ${name}: ${stderr.trim()}`);
    }
    const subnet = networkSubnets(JSON.parse(stdout) as unknown).find((candidate) => !candidate.includes(":"));
    return subnet ? parseNetwork(subnet) : undefined;
  }

  /** Makes the bridge network of a cluster unless it is there, and gives back its subnet. */
  async ensureNetwork(name: string, options: { subnet?: string; staticIp?: string; profile?: string } = {}): Promise<Network4> {
    if (RESERVED_NETWORKS.has(name)) {
      throw new MinikubeError("MK_USAGE", `"${name}" cannot be the name of a cluster's network, since it has a meaning of its own for ${this.driver}`, { advice: "Choose another name for the cluster with --profile, or for its network with --network" });
    }
    const existing = await this.network(name);
    if (existing) return existing;
    const wanted = options.staticIp ? parseNetwork(options.staticIp) : options.subnet ? parseNetwork(options.subnet) : undefined;
    const taken = await this.takenNetworks();
    const mtu = this.driver === "docker" ? await this.defaultMtu() : 0;
    let lastFailure = "no free subnet was found";
    const tries = wanted ? 1 : SUBNET_TRIES;
    for (let index = 0; index < tries; index++) {
      const candidate = wanted ?? nthSubnet(index);
      const clash = taken.find((network) => overlaps(network, candidate));
      if (clash) {
        lastFailure = `${candidate.cidr} overlaps ${clash.cidr}, which is in use`;
        continue;
      }
      const engineOptions = this.driver === "docker" ? ["-o", "--ip-masq", "-o", "--icc", ...(mtu > 0 ? ["-o", `com.docker.network.driver.mtu=${mtu}`] : [])] : [];
      const { status, stderr } = await this.run([
        "network", "create", "--driver=bridge", `--subnet=${candidate.cidr}`, `--gateway=${candidate.gateway}`, ...engineOptions,
        `--label=${CREATED_BY_LABEL}=true`, `--label=${PROFILE_LABEL}=${options.profile ?? name}`, name,
      ], { allowFailure: true });
      if (status === 0) return candidate;
      lastFailure = stderr.trim();
      if (/already exists/i.test(lastFailure)) {
        const raced = await this.network(name);
        if (raced) return raced;
      }
      if (!/pool overlaps|already in use|is being used by a network interface|is already used/i.test(lastFailure)) break;
    }
    throw new MinikubeError("IF_DEDICATED_NETWORK", `cannot create network ${name}: ${lastFailure}`, { advice: "Choose another subnet with --subnet, for example --subnet=192.168.200.0" });
  }

  private hostNetworks(): Network4[] | undefined {
    let interfaces: ReturnType<typeof os.networkInterfaces>;
    try {
      interfaces = os.networkInterfaces();
    } catch (error) {
      // Node can wrap a denied uv_interface_addresses call in ERR_SYSTEM_ERROR with a numeric errno.
      if (!(error instanceof Error)) throw error;
      const { code, errno } = error as NodeJS.ErrnoException;
      const denied = code === "EPERM" || code === "EACCES" || (code === "ERR_SYSTEM_ERROR" &&
        (Math.abs(errno ?? 0) === os.constants.errno.EPERM || Math.abs(errno ?? 0) === os.constants.errno.EACCES));
      if (!denied) throw error;
      this.report?.warnOnce(`Cannot read host network interfaces. Only ${this.driver} networks will be checked for subnet conflicts.`);
      return undefined;
    }
    return Object.values(interfaces).flatMap((addresses) => addresses ?? [])
      .filter((address) => address.family === "IPv4" && !address.internal && address.cidr)
      .map((address) => parseNetwork(address.cidr!));
  }

  private async takenNetworks(): Promise<Network4[]> {
    const host = this.hostNetworks();
    const taken = host ?? [];
    // If we cannot check the host, require a successful inventory from the engine.
    const allowFailure = host !== undefined;
    const { stdout } = await this.run(["network", "ls", "--quiet"], { allowFailure });
    const ids = stdout.split("\n").filter(Boolean);
    if (ids.length > 0) {
      const inspected = await this.run(["network", "inspect", ...ids], { allowFailure });
      try {
        const networks: unknown = JSON.parse(inspected.stdout);
        if (!Array.isArray(networks)) throw new Error("expected a list of networks");
        taken.push(...networkSubnets(networks).filter((subnet) => !subnet.includes(":")).map(parseNetwork));
      } catch {
        if (!allowFailure) throw new MinikubeError("IF_DEDICATED_NETWORK", `Cannot read the network list from ${this.driver}`);
        // A network vanished in between. The engine still refuses overlaps.
      }
    }
    return taken;
  }

  private async defaultMtu(): Promise<number> {
    const { stdout } = await this.run(["network", "inspect", "bridge", "--format", '{{index .Options "com.docker.network.driver.mtu"}}'], { allowFailure: true });
    return Number(stdout.trim()) || 0;
  }

  // --- volumes and images -----------------------------------------------------------------

  /** Makes the volume that holds `/var` of a node. */
  async ensureVolume(name: string, profile: string): Promise<void> {
    // Docker can return an existing volume as a success. Podman reports a name conflict instead.
    const { status, stderr } = await this.run(["volume", "create", "--label", `${PROFILE_LABEL}=${profile}`, "--label", `${CREATED_BY_LABEL}=true`, name], { allowFailure: true });
    if (status !== 0 && !/already exists/i.test(stderr)) throw new MinikubeError("GUEST_PROVISION", `cannot create volume ${name}: ${stderr.trim()}`);
    const inspected = await this.run(["volume", "inspect", name]);
    const [volume] = JSON.parse(inspected.stdout) as { Labels?: Record<string, string> | null }[];
    if (volume?.Labels?.[CREATED_BY_LABEL] !== "true" || volume.Labels[PROFILE_LABEL] !== profile) {
      throw new MinikubeError("MK_USAGE", `Volume ${name} already exists and belongs to another owner`, { advice: "Choose a different profile name" });
    }
  }

  /** Reports whether an image is there. */
  async hasImage(image: string): Promise<boolean> {
    return (await this.run(["image", "inspect", "--format", "{{.Id}}", image], { allowFailure: true })).status === 0;
  }

  /** Names of the images for nodes that the engine has. */
  async nodeImages(): Promise<string[]> {
    if (!this.isInstalled()) return [];
    const repositories = new Set([KIC_BASE_IMAGE, ...KIC_FALLBACK_IMAGES].map((image) => image.split(":")[0]!.replace(/^docker\.io\//, "")));
    const { stdout } = await this.run(["images", "--format", "{{.Repository}}:{{.Tag}}@{{.Digest}}"], { timeout: 30_000 });
    const images = stdout.split("\n").map((line) => line.trim().replace(/@(<none>)?$/, "").replace(/:<none>/, ""));
    return images.filter((image) => repositories.has(image.split(/[:@]/)[0]!.replace(/^docker\.io\//, "")) && /[:@]/.test(image));
  }

  /** Gives an image's ID, or `undefined` when it is not there. */
  async imageId(image: string): Promise<string | undefined> {
    const { status, stdout } = await this.run(["image", "inspect", "--format", "{{.Id}}", image], { allowFailure: true });
    return status === 0 ? stdout.trim() : undefined;
  }

  // --- containers -------------------------------------------------------------------------

  /** Check the owner in the same inspection when a profile expects to operate on this node. */
  async state(name: string, profile?: string): Promise<ContainerState> {
    const format = profile === undefined ? "{{.State.Status}}" : "{{.State.Status}}\n{{json .Config.Labels}}";
    const { status, stdout, stderr } = await this.run(["container", "inspect", name, "--format", format], { allowFailure: true });
    if (status !== 0) {
      if (/no such container|no container with name|no such object/i.test(stderr)) return "missing";
      throw this.unavailable(stderr.trim());
    }
    const [value, labels] = stdout.trim().split(/\r?\n/);
    if (profile !== undefined && (!labels || !matchesOwner(labels, profile))) {
      throw new MinikubeError("GUEST_NOT_RUNNING", `Container ${name} does not belong to profile ${profile}`);
    }
    return value === "running" ? "running" : value === "paused" ? "paused" : "stopped";
  }

  /** Starts a new node. */
  async createNode(options: NodeContainerOptions): Promise<void> {
    const info = await this.info();
    const memory = options.memoryMegabytes > 0 && info.memoryLimit ? [`--memory=${options.memoryMegabytes}mb`, ...(info.swapLimit ? [`--memory-swap=${options.memoryMegabytes}mb`] : [])] : [];
    const engine = this.driver === "docker"
      ? ["--volume", `${options.name}:/var`, "--security-opt", "apparmor=unconfined"]
      : ["--volume", `${options.name}:/var:exec`];
    const listen = options.listenAddress || "127.0.0.1";
    const args = [
      "run",
      ...(this.driver === "podman" && process.platform === "linux" && !info.rootless && info.cgroupVersion === 1 ? ["--cgroup-manager", "cgroupfs"] : []),
      "-d", "-t", "--privileged", "--security-opt", "seccomp=unconfined", "--tmpfs", "/tmp", "--tmpfs", "/run", "-v", `${await kernelModules()}:/lib/modules:ro`,
      // Podman hands on the proxies of this computer, even one that listens on its loopback address, where no node reaches it.
      ...(this.driver === "podman" ? ["--http-proxy=false"] : []),
      "--hostname", options.name, "--name", options.name,
      "--label", `${CREATED_BY_LABEL}=true`, "--label", `${PROFILE_LABEL}=${options.profile}`, "--label", `${ROLE_LABEL}=${options.role}`, "--label", `${MODE_LABEL}=${options.name}`,
      "--network", options.network, "--ip", options.ip,
      ...gpuArguments(options.gpus), ...engine, ...memory,
      ...(options.cpus > 0 && info.cpuLimit ? [`--cpus=${options.cpus}`] : []),
      ...Object.entries({ container: this.driver, ...options.environment }).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      ...(info.usernsRemap ? ["--userns=host"] : []),
      ...options.volumes.map((volume) => `--volume=${volume}`),
      ...options.publish.map((port) => `--publish=${port}`),
      ...options.ports.map((port) => `--publish=${listen}::${port}`),
      options.image,
    ];
    const { status, stderr } = await this.run(args, { allowFailure: true });
    if (status !== 0) throw this.creationError(options, stderr.trim());
    await this.waitForInit(options.name);
  }

  private creationError(options: NodeContainerOptions, detail: string): MinikubeError {
    if (/range of cpus is from/i.test(detail)) return new MinikubeError("RSRC_INSUFFICIENT_CORES", `The engine does not have ${options.cpus} CPUs: ${detail}`);
    if (/no space left on device/i.test(detail)) return new MinikubeError("RSRC_DOCKER_STORAGE", detail);
    if (/address already in use/i.test(detail)) {
      return new MinikubeError("GUEST_PROVISION", `The address ${options.ip} or a port of ${options.name} is taken: ${detail}`, { advice: "Free the port, or choose another address with --static-ip or --subnet" });
    }
    return new MinikubeError("GUEST_PROVISION", `cannot create container ${options.name}: ${detail}`);
  }

  private async waitUntilStopped(name: string, timeout = 30_000): Promise<void> {
    await poll(async () => ((await this.state(name)) === "stopped" ? true : undefined), {
      timeout,
      interval: 100,
      signal: this.signal,
      onTimeout: () => new MinikubeError("GUEST_STOP_TIMEOUT", `container ${name} is not stopped after ${timeout / 1000} seconds`, { advice: `Look at its log: ${this.driver} logs ${name}` }),
    });
  }

  /** Waits until systemd answers in a node. A container that ends instead is a failure, with the end of its log. */
  private async waitForInit(name: string): Promise<void> {
    const problem = await poll(async (): Promise<MinikubeError | true | undefined> => {
      const { stdout } = await this.run(["exec", name, "systemctl", "is-system-running"], { allowFailure: true, timeout: 20_000 });
      if (/^(initializing|starting|running|degraded|maintenance)/.test(stdout)) return true;
      if ((await this.state(name)) !== "stopped") return undefined;
      const log = await this.run(["logs", "--tail", "15", name], { allowFailure: true });
      return new MinikubeError("GUEST_PROVISION_CONTAINER_EXITED", `container ${name} ended while it started:\n${`${log.stdout}${log.stderr}`.trim()}`, { advice: `Look at its log: ${this.driver} logs ${name}` });
    }, {
      timeout: 60_000,
      interval: 100,
      signal: this.signal,
      onTimeout: () => new MinikubeError("GUEST_PROVISION", `systemd does not answer in container ${name} after 60 seconds`, { advice: `Look at its log: ${this.driver} logs ${name}` }),
    });
    if (problem !== true) throw problem;
  }

  /** Starts a node that was stopped. */
  async startNode(name: string): Promise<void> {
    const { status, stderr } = await this.run(["start", name], { allowFailure: true });
    if (status !== 0) throw new MinikubeError("GUEST_PROVISION", `cannot start container ${name}: ${stderr.trim()}`);
    await this.waitForInit(name);
  }

  /** Stops a node, giving it time to shut down. */
  async stopNode(name: string): Promise<void> {
    await this.run(["stop", "--time", "60", name], { timeout: 120_000 });
    await this.waitUntilStopped(name);
  }

  /** Reports whether minikube made a container. */
  async isOurs(name: string, profile?: string): Promise<boolean> {
    const { stdout } = await this.run(["container", "inspect", name, "--format", "{{json .Config.Labels}}"]);
    return matchesOwner(stdout, profile);
  }

  /** Removes a node container after checking its owner. */
  async removeNode(name: string, profile?: string): Promise<void> {
    const state = await this.state(name);
    if (state !== "missing") {
      if (!(await this.isOurs(name, profile))) {
        throw new MinikubeError("GUEST_DELETION", `container ${name} was not made by minikube${profile ? ` for profile ${profile}` : ""}, so it is left alone`, { advice: `If you do not need it, remove it yourself: ${this.driver} rm -f -v ${name}` });
      }
      if (state === "paused") await this.run(["unpause", name], { allowFailure: true });
      if (state === "running") {
        // A clean power-off lets the node unmount and end its containers. It is not worth waiting long for.
        await this.run(["exec", "--privileged", name, "/bin/bash", "-c", `${THAW}\ninit 0`], { allowFailure: true, timeout: 10_000 }).catch(() => undefined);
        await this.waitUntilStopped(name, 10_000).catch(() => undefined);
      }
      const removed = await this.run(["rm", "-f", "-v", name], { allowFailure: true, timeout: 120_000 });
      if (removed.status !== 0 && (await this.state(name)) !== "missing") throw new MinikubeError("GUEST_DELETION", `cannot remove container ${name}: ${removed.stderr.trim()}`);
    }
  }

  /** Lists minikube resources. A failed listing must stay distinct from an empty one. */
  async resources(kind: "container" | "network" | "volume", profile?: string): Promise<string[]> {
    const filters = [`--filter=label=${CREATED_BY_LABEL}=true`];
    if (profile !== undefined) filters.push(`--filter=label=${PROFILE_LABEL}=${profile}`);
    const args = kind === "container" ? ["ps", "-a", ...filters, "--format", "{{.Names}}"] : [kind, "ls", ...filters, "--format", "{{.Name}}"];
    const { stdout } = await this.run(args);
    return stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  }

  /** Addresses of a running container. */
  async addresses(name: string): Promise<string[]> {
    const { stdout } = await this.run(["container", "inspect", "-f", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}", name], { allowFailure: true });
    return stdout.trim().split(/\s+/).filter(Boolean);
  }

  /** Host port on which a port of a node is published. */
  async publishedPort(name: string, port: number): Promise<number> {
    const { status, stdout, stderr } = await this.run(["container", "inspect", "-f", `{{with index .NetworkSettings.Ports "${port}/tcp"}}{{(index . 0).HostPort}}{{end}}`, name], { allowFailure: true });
    const value = Number(stdout.trim());
    if (status !== 0 || !Number.isInteger(value) || value <= 0) {
      throw new MinikubeError("DRV_PORT_FORWARD", `port ${port} of ${name} is not published${stderr.trim() ? `: ${stderr.trim()}` : ""}`, { advice: "Make sure the cluster is running: minikube status" });
    }
    return value;
  }
}

function nthSubnet(index: number): Network4 {
  const [a, b, c] = parseNetwork(FIRST_SUBNET).address.split(".").map(Number) as [number, number, number];
  return parseNetwork(`${a}.${b}.${c + index * SUBNET_STEP}.0/24`);
}

function networkSubnets(inspected: unknown): string[] {
  if (!Array.isArray(inspected)) return [];
  return inspected.flatMap((network: { IPAM?: { Config?: { Subnet?: string }[] | null }; subnets?: { subnet?: string }[] | null }) => [
    ...(network.IPAM?.Config ?? []).map((config) => config.Subnet),
    ...(network.subnets ?? []).map((config) => config.subnet),
  ]).filter((subnet): subnet is string => typeof subnet === "string" && subnet !== "");
}

async function kernelModules(): Promise<string> {
  if (process.platform !== "linux") return "/lib/modules";
  for (const path of ["/lib/modules", "/run/current-system/kernel-modules/lib/modules", "/run/booted-system/kernel-modules/lib/modules"]) {
    if (await ifExists(stat(path))) return path;
  }
  return "/lib/modules";
}

function gpuArguments(gpus: string): string[] {
  switch (gpus) {
    case "":
      return [];
    case "nvidia.com":
      return ["--device", "nvidia.com/gpu=all"];
    case "amd":
      return ["--device", "/dev/kfd", "--device", "/dev/dri", "--group-add", "video", "--group-add", "render"];
    default:
      return ["--gpus", "all", "--env", "NVIDIA_DRIVER_CAPABILITIES=all"];
  }
}

const list = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

function dockerInfo(raw: Record<string, unknown>): EngineInfo {
  const security = list(raw["SecurityOptions"]).join(" ");
  return {
    cpus: Number(raw["NCPU"]) || 0,
    memoryMegabytes: Math.floor((Number(raw["MemTotal"]) || 0) / 1024 ** 2),
    cgroupVersion: raw["CgroupVersion"] === "2" ? 2 : 1,
    storageDriver: textOf(raw["Driver"]),
    operatingSystem: textOf(raw["OperatingSystem"]),
    version: textOf(raw["ServerVersion"]),
    rootless: security.includes("name=rootless"),
    usernsRemap: security.includes("name=userns"),
    memoryLimit: raw["MemoryLimit"] !== false,
    swapLimit: raw["SwapLimit"] !== false,
    cpuLimit: raw["CpuCfsPeriod"] !== false && raw["CpuCfsQuota"] !== false,
    errors: list(raw["ServerErrors"]),
  };
}

function podmanInfo(raw: Record<string, unknown>): EngineInfo {
  const host = (raw["host"] ?? {}) as Record<string, unknown>;
  const store = (raw["store"] ?? {}) as Record<string, unknown>;
  const security = (host["security"] ?? {}) as Record<string, unknown>;
  const version = (raw["version"] ?? {}) as Record<string, unknown>;
  const distribution = (host["distribution"] ?? {}) as Record<string, unknown>;
  const controllers = list(host["cgroupControllers"]);
  const limits = (name: string): boolean => controllers.length === 0 ? security["rootless"] !== true : controllers.includes(name);
  return {
    cpus: Number(host["cpus"]) || 0,
    memoryMegabytes: Math.floor((Number(host["memTotal"]) || 0) / 1024 ** 2),
    cgroupVersion: host["cgroupVersion"] === "v2" ? 2 : 1,
    storageDriver: textOf(store["graphDriverName"]),
    operatingSystem: textOf(distribution["distribution"] ?? host["os"]),
    version: textOf(version["Version"]),
    rootless: security["rootless"] === true,
    usernsRemap: false,
    memoryLimit: limits("memory"),
    swapLimit: limits("memory"),
    cpuLimit: limits("cpu"),
    errors: [],
  };
}
