import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { nodeKubectl } from "../bootstrap/bootstrapper.js";
import type { MinikubeHome } from "../config/home.js";
import { ProfileStore } from "../config/profiles.js";
import { DEFAULT_API_SERVER_NAME } from "../config/defaults.js";
import { SettingsStore } from "../config/settings.js";
import { DRIVERS, controlPlanes, hasKubernetes, isHighlyAvailable, machineName, primaryNode, type ClusterConfig, type DriverName, type NodeConfig } from "../config/types.js";
import { Downloader } from "../download/artifacts.js";
import { MinikubeError, messageOf } from "../errors.js";
import { KubeClient } from "../kube/client.js";
import { Kubeconfig, kubeconfigPath } from "../kube/kubeconfig.js";
import { NodeRunner } from "../node/runner.js";
import { Engine } from "../oci/engine.js";
import type { Reporter } from "../output/reporter.js";
import { CertificateStore } from "../pki/certificates.js";
import { runtimeFor, type Runtime } from "../runtime/index.js";
import type { Logger } from "../util/log.js";

/** Settings for a {@link Context}. */
export interface ContextOptions {
  home: MinikubeHome;
  env: NodeJS.ProcessEnv;
  report: Reporter;
  logger: Logger;
  signal?: AbortSignal | undefined;
  /** Use a rootless container engine. */
  rootless?: boolean | undefined;
}

/** Variables that point a client to a container engine, and the one that says that they point into a cluster. */
const REDIRECTED: readonly (readonly [active: string, names: readonly string[]])[] = [
  ["MINIKUBE_ACTIVE_DOCKERD", ["DOCKER_HOST", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH"]],
  ["MINIKUBE_ACTIVE_PODMAN", ["CONTAINER_HOST", "CONTAINER_SSHKEY", "PODMAN_VARLINK_BRIDGE"]],
];

/** Undoes `docker-env` and `podman-env`: nodes run on the engine of this computer, not on the one inside a node. */
function hostEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...env };
  for (const [active, names] of REDIRECTED) {
    if (!env[active]) continue;
    for (const name of names) {
      const before = env[`MINIKUBE_EXISTING_${name}`];
      if (before) result[name] = before;
      else delete result[name];
    }
  }
  return result;
}

/** Everything an operation works with. There is no global state besides it. */
export class Context {
  readonly home: MinikubeHome;
  readonly env: NodeJS.ProcessEnv;
  readonly report: Reporter;
  readonly logger: Logger;
  readonly signal: AbortSignal | undefined;
  readonly rootless: boolean;
  readonly profiles: ProfileStore;
  readonly settings: SettingsStore;
  readonly certificates: CertificateStore;
  readonly downloader: Downloader;
  private readonly engines = new Map<DriverName, Engine>();

  constructor(options: ContextOptions) {
    this.home = options.home;
    this.env = hostEnvironment(options.env);
    this.report = options.report;
    this.logger = options.logger;
    this.signal = options.signal;
    this.rootless = options.rootless ?? false;
    this.profiles = new ProfileStore(this.home);
    this.settings = new SettingsStore(this.home);
    this.certificates = new CertificateStore(this.home, this.report);
    this.downloader = new Downloader({ home: this.home, http: { env: this.env, signal: this.signal }, report: this.report, logger: this.logger });
  }

  /** The container engine of a driver. */
  engine(driver: DriverName): Engine {
    if (!(DRIVERS as readonly string[]).includes(driver)) {
      throw new MinikubeError("DRV_UNSUPPORTED_OS", `The driver '${driver}' is not supported by minikube`, { advice: "Use the docker or podman driver" });
    }
    let engine = this.engines.get(driver);
    if (!engine) this.engines.set(driver, engine = new Engine(driver, this.env, this.logger, this.signal, this.rootless, this.report));
    return engine;
  }

  /** Runs commands on a node. */
  runner(config: ClusterConfig, node: NodeConfig = requirePrimary(config)): NodeRunner {
    return new NodeRunner(machineName(config, node), this.engine(config.Driver));
  }

  /** The container runtime of a node. */
  runtime(config: ClusterConfig, runner: NodeRunner = this.runner(config)): Runtime {
    return runtimeFor(runner, config);
  }

  /** Address by which a node reaches this computer. */
  async hostAddress(config: ClusterConfig, runner: NodeRunner = this.runner(config)): Promise<string | undefined> {
    const engine = this.engine(config.Driver);
    const gateway = async (): Promise<string | undefined> => (await engine.network(config.Network || config.Name))?.gateway;
    if (!(await engine.needsPortForward())) return gateway();
    // The engine runs in a virtual machine that knows this computer by a name; the gateway would be that machine.
    const name = config.Driver === "docker" ? "host.docker.internal" : "host.containers.internal";
    return (await runner.output(`{ getent ahostsv4 ${name} || true; } | awk 'NR == 1 { print $1 }'`)) || gateway();
  }

  /** The kubeconfig that kubectl on this computer uses. */
  get kubeconfig(): Kubeconfig {
    return new Kubeconfig(kubeconfigPath(this.env));
  }

  /** Host and port to reach the API server of a node by. */
  async endpoint(config: ClusterConfig, node: NodeConfig = requirePrimary(config)): Promise<{ host: string; port: number }> {
    const engine = this.engine(config.Driver);
    if (!(await engine.needsPortForward())) return { host: node.IP, port: node.Port || config.APIServerPort };
    return { host: engine.daemonHost(), port: await engine.publishedPort(machineName(config, node), node.Port || config.APIServerPort) };
  }

  /** URL of the API server for kubeconfig files. */
  async serverUrl(config: ClusterConfig): Promise<string> {
    const forwarded = await this.engine(config.Driver).needsPortForward();
    const { host, port } = isHighlyAvailable(config) && !forwarded ? { host: config.KubernetesConfig.APIServerHAVIP, port: config.APIServerPort } : await this.endpoint(config);
    const name = config.KubernetesConfig.APIServerName;
    return `https://${name && name !== DEFAULT_API_SERVER_NAME ? name : host}:${port}`;
  }

  /** A client for the API server of one node, with the rights of an administrator. */
  async client(config: ClusterConfig, node?: NodeConfig): Promise<KubeClient> {
    if (!hasKubernetes(config)) throw withoutKubernetes(config);
    const { host, port } = await this.endpoint(config, node);
    const profile = this.home.profile(config.Name);
    try {
      const [ca, cert, key] = await Promise.all([readFile(this.home.caCertificate, "utf8"), readFile(join(profile, "client.crt"), "utf8"), readFile(join(profile, "client.key"), "utf8")]);
      return new KubeClient({ host, port, ca, cert, key }, this.signal);
    } catch (error) {
      throw new MinikubeError("MK_K8S_CLIENT", `the client certificate of cluster ${config.Name} cannot be read: ${messageOf(error)}`, { cause: error, advice: `Start the cluster to make it again: minikube start${profileFlag(config.Name)}` });
    }
  }

  /** Finds a control plane that runs, and gives back what is needed to work with it. */
  async healthyControlPlane(config: ClusterConfig): Promise<{ node: NodeConfig; runner: NodeRunner }> {
    const engine = this.engine(config.Driver);
    let last = "missing";
    for (const node of controlPlanes(config)) {
      last = await engine.state(machineName(config, node), config.Name);
      if (last === "running") return { node, runner: this.runner(config, node) };
    }
    throw new MinikubeError("GUEST_NOT_RUNNING", last === "missing" ? `The control-plane node ${config.Name} does not exist` : `The control-plane node ${config.Name} is not running: host is ${last}`, {
      advice: `To start the cluster, run: "minikube start${profileFlag(config.Name)}"`,
    });
  }

  /** The nodes of a cluster that run, with what is needed to work with them. */
  async runningNodes(config: ClusterConfig): Promise<{ node: NodeConfig; runner: NodeRunner; runtime: Runtime }[]> {
    const engine = this.engine(config.Driver);
    const states = await Promise.all(config.Nodes.map((node) => engine.state(machineName(config, node), config.Name)));
    const running = config.Nodes.filter((_, index) => states[index] === "running");
    if (running.length === 0) {
      throw new MinikubeError("GUEST_NOT_RUNNING", `No node of cluster ${config.Name} is running`, { advice: `To start the cluster, run: "minikube start${profileFlag(config.Name)}"` });
    }
    return running.map((node) => {
      const runner = this.runner(config, node);
      return { node, runner, runtime: this.runtime(config, runner) };
    });
  }

  /** Runs kubectl inside a control plane. */
  async kubectl(config: ClusterConfig, args: string, options: { input?: string; timeout?: number } = {}): Promise<string> {
    const { runner } = await this.healthyControlPlane(config);
    return (await runner.script(`${nodeKubectl(config)} ${args}`, { input: options.input, timeout: options.timeout ?? 120_000 })).stdout;
  }
}

/** The error for something that needs Kubernetes on a cluster that has none. */
export function withoutKubernetes(config: ClusterConfig): MinikubeError {
  return new MinikubeError("MK_USAGE", `Cluster ${config.Name} runs without Kubernetes`, { advice: `To add it, run: "minikube start${profileFlag(config.Name)} --kubernetes-version=stable"` });
}

/** The first control plane. */
export function requirePrimary(config: ClusterConfig): NodeConfig {
  const node = primaryNode(config);
  if (!node) throw new MinikubeError("GUEST_CP_CONFIG", `Profile ${config.Name} has no control-plane node`);
  return node;
}

/** The option that chooses a profile, for messages. */
export function profileFlag(name: string): string {
  return name === "minikube" ? "" : ` -p ${name}`;
}
