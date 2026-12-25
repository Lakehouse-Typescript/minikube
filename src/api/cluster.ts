import { Readable, type Writable } from "node:stream";
import { AddonManager, listAddons, type AddonOptions, type AddonStatus } from "../addons/index.js";
import { cancelScheduledStop, scheduleStop } from "../cluster/background.js";
import type { Context } from "../cluster/context.js";
import { deleteCluster } from "../cluster/delete.js";
import { collectLogs, findProblems, followLogs, type LogSection } from "../cluster/logs.js";
import { addClusterNode, deleteClusterNode, findNode, startClusterNode, stopClusterNode, type AddNodeOptions } from "../cluster/nodes.js";
import type { Duration, StartOptions } from "../cluster/options.js";
import { isPaused, pauseCluster, unpauseCluster, type PauseOptions } from "../cluster/pause.js";
import { startCluster, updateKubeconfig } from "../cluster/start.js";
import { clusterStatus } from "../cluster/status.js";
import { stopCluster } from "../cluster/stop.js";
import { nodeKubectl } from "../bootstrap/bootstrapper.js";
import { hasKubernetes, machineName, type ClusterConfig, type ContainerRuntime, type DriverName, type NodeConfig } from "../config/types.js";
import { MinikubeError } from "../errors.js";
import { buildImage, listImages, loadImages, pullImages, pushImages, removeImages, saveImage, tagImage, type BuildImageOptions, type LoadImageOptions } from "../image/images.js";
import { embeddedKubeconfig } from "../kube/kubeconfig.js";
import { Mount, type MountOptions } from "../mount/mount.js";
import { ApiProxy } from "../network/proxy.js";
import { findService, forwardService, listServices, type ForwardedService, type ServiceInfo, type ServiceUrlOptions } from "../network/services.js";
import { Tunnel, type TunnelOptions } from "../network/tunnel.js";
import type { ProgressEvent } from "../output/reporter.js";
import type { NodeRunner } from "../node/runner.js";
import type { NodeImage } from "../runtime/index.js";
import type { CommandResult } from "../util/exec.js";
import { parseDuration } from "../util/units.js";

/** Settings that every operation takes. */
export interface CallOptions {
  /** Ends the operation early: it then rejects with a `MinikubeError` that has the code `MK_INTERRUPTED`. */
  signal?: AbortSignal | undefined;
  /** Receives the progress of this operation in place of the function that the `Minikube` object has. */
  onProgress?: ((event: ProgressEvent) => void) | undefined;
}

/** Makes what an operation works with. */
export type MakeContext = (options?: CallOptions) => Context;

/** How a cluster is as a whole. */
export type ClusterCondition =
  /** All nodes run, and the API server answers. */
  | "running"
  /** Frozen by `pause`. */
  | "paused"
  /** All nodes are off. */
  | "stopped"
  /** Some parts run and others do not. */
  | "degraded"
  /** The containers of the nodes are gone. `start` makes new ones. */
  | "missing";

/** A node of a cluster. */
export interface NodeInfo {
  /** Name of the node in Kubernetes, and of its container: `demo`, `demo-m02`. */
  name: string;
  controlPlane: boolean;
  /** Runs pods of users. */
  worker: boolean;
  /** Address in the network of the cluster. Empty until the first start. */
  ip: string;
}

/** A node and how it is. */
export interface NodeHealth extends NodeInfo {
  /** State of the container. */
  host: "running" | "paused" | "stopped" | "missing" | "disk-full" | "error";
  kubelet: string;
  /** State of the API server, for control planes. */
  apiServer?: string;
}

/** What {@link Cluster.status} finds. */
export interface ClusterStatus {
  condition: ClusterCondition;
  nodes: NodeHealth[];
  /** The kubeconfig points to this cluster. */
  kubeconfig: boolean;
}

/** What {@link Cluster.info} tells. */
export interface ClusterInfo {
  name: string;
  driver: DriverName;
  containerRuntime: ContainerRuntime;
  /** Such as `v1.37.0`, or `undefined` for a cluster without Kubernetes. */
  kubernetesVersion: string | undefined;
  /** CPUs of each node; 0 means no limit. */
  cpus: number;
  /** Memory of each node in megabytes; 0 means no limit. */
  memory: number;
  nodes: NodeInfo[];
  /** Names of the addons that are enabled. */
  addons: string[];
}

/** What a client needs to use the API server. */
export interface Connection {
  /** Such as `https://192.168.49.2:8443`. */
  server: string;
  /** Certificate of the authority, as PEM. */
  ca: string;
  /** Certificate of an administrator, as PEM. */
  cert: string;
  /** Private key of that certificate, as PEM. */
  key: string;
}

/** Settings for a command on a node. */
export interface ExecOptions extends CallOptions {
  /** Name or number of the node. Default: the first control plane. */
  node?: string | undefined;
  /** User on the node. Default `root`. */
  user?: string | undefined;
  /** More variables for the command. */
  environment?: Record<string, string> | undefined;
  /** What the command reads from its standard input. */
  input?: string | Uint8Array | Readable | undefined;
  /** Give the result back for any exit status rather than reject. */
  allowFailure?: boolean | undefined;
  /** Milliseconds after which the command is ended. */
  timeout?: number | undefined;
  /** Receives standard output piece by piece; the result then has none. */
  onStdout?: ((chunk: Buffer) => void | Promise<void>) | undefined;
  /** Receives standard error piece by piece. */
  onStderr?: ((chunk: Buffer) => void) | undefined;
}

/** A kubectl command has the same settings, except that the user and the node are fixed. */
export type KubectlOptions = Omit<ExecOptions, "node" | "user" | "environment">;

const HOSTS: Record<string, NodeHealth["host"]> = { Running: "running", Paused: "paused", Stopped: "stopped", Nonexistent: "missing", InsufficientStorage: "disk-full" };

function describeNode(config: ClusterConfig, node: NodeConfig): NodeInfo {
  return { name: machineName(config, node), controlPlane: node.ControlPlane, worker: node.Worker, ip: node.IP };
}

/** Something that belongs to one cluster. */
class Part {
  /** @internal */
  constructor(
    /** Name of the cluster, of its profile, and of its context in the kubeconfig. */
    readonly name: string,
    protected readonly makeContext: MakeContext,
  ) {}

  /** Reads the configuration anew each time, since other programs may change the cluster too. */
  protected async look(options?: CallOptions): Promise<{ context: Context; config: ClusterConfig }> {
    const context = this.makeContext(options);
    return { context, config: await context.profiles.require(this.name) };
  }
}

/** The nodes of a cluster. */
export class Nodes extends Part {
  /** Lists the nodes. */
  async list(): Promise<NodeInfo[]> {
    const { config } = await this.look();
    return config.Nodes.map((node) => describeNode(config, node));
  }

  /** Adds a node and waits until it is ready. */
  async add(options: AddNodeOptions & CallOptions = {}): Promise<NodeInfo> {
    const node = await addClusterNode(this.makeContext(options), this.name, options);
    const { config } = await this.look();
    return describeNode(config, node);
  }

  /** Moves the pods of a node elsewhere, takes it out of the cluster, and removes it. */
  async delete(node: string, options: CallOptions = {}): Promise<void> {
    await deleteClusterNode(this.makeContext(options), this.name, node);
  }

  /** Starts a node that is stopped. */
  async start(node: string, options: CallOptions = {}): Promise<void> {
    await startClusterNode(this.makeContext(options), this.name, node);
  }

  /** Stops one node. */
  async stop(node: string, options: CallOptions = {}): Promise<void> {
    await stopClusterNode(this.makeContext(options), this.name, node);
  }
}

/** The addons of a cluster. */
export class Addons extends Part {
  /** Lists all addons and whether the cluster uses them. */
  async list(): Promise<AddonStatus[]> {
    const { config } = await this.look();
    return listAddons(config);
  }

  /** Enables an addon. Of `ingress` and others that are used at once, the pods are waited for. On a cluster that is off it is enabled at the next start. */
  async enable(name: string, options: AddonOptions & CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    if (!hasKubernetes(config)) throw new MinikubeError("MK_USAGE", `Cluster ${this.name} has no Kubernetes, so it cannot have addons`);
    await new AddonManager(context, config).enable(name, options);
  }

  /** Disables an addon and removes what it installed. */
  async disable(name: string, options: CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await new AddonManager(context, config).disable(name);
  }
}

/** The container images in the nodes of a cluster. */
export class Images extends Part {
  /** Lists the images. One that several nodes have is listed once. */
  async list(options: CallOptions = {}): Promise<NodeImage[]> {
    const { context, config } = await this.look(options);
    return listImages(context, config);
  }

  /**
   * Loads images into all nodes.
   *
   * @param sources names of images, paths of archives, or streams of archives
   */
  async load(sources: string | Readable | readonly (string | Readable)[], options: LoadImageOptions & CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await loadImages(context, config, typeof sources === "string" || sources instanceof Readable ? [sources] : sources, options);
  }

  /** Writes an image from a node into an archive that `docker load` reads. */
  async save(image: string, destination: string | Writable, options: CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await saveImage(context, config, image, destination);
  }

  /** Builds an image inside the cluster, so that no registry is needed. */
  async build(options: BuildImageOptions & CallOptions): Promise<void> {
    const { context, config } = await this.look(options);
    await buildImage(context, config, options);
  }

  /** Lets all nodes download images. */
  async pull(images: string | readonly string[], options: CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await pullImages(context, config, [images].flat());
  }

  /** Uploads images from a node to their registry. */
  async push(images: string | readonly string[], options: CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await pushImages(context, config, [images].flat());
  }

  /** Gives an image another name. */
  async tag(image: string, name: string, options: CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await tagImage(context, config, image, name);
  }

  /** Removes images from all nodes. */
  async remove(images: string | readonly string[], options: CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await removeImages(context, config, [images].flat());
  }
}

/** Settings for looking up services. */
export interface ServiceOptions extends CallOptions, ServiceUrlOptions {
  /** Namespace of the service. Default `default`; {@link Services.list} looks at all. */
  namespace?: string | undefined;
}

/** The Kubernetes services of a cluster and ways to reach them. */
export class Services extends Part {
  /** Lists the services of one namespace, or of all. */
  async list(options: ServiceOptions = {}): Promise<ServiceInfo[]> {
    const { context, config } = await this.look(options);
    return listServices(context, config, options);
  }

  /** Finds a service that has a pod that runs. */
  async get(name: string, options: ServiceOptions & { /** Milliseconds to wait for the service and a pod that is ready. Default 2000. */ wait?: number | undefined } = {}): Promise<ServiceInfo> {
    const { context, config } = await this.look(options);
    return findService(context, config, name, options);
  }

  /**
   * Makes the TCP ports of a service of any type available on free ports of this computer, until it is closed.
   *
   * @example
   * await using web = await cluster.services.open("web");
   * const page = await fetch(web.urls[0]!);
   */
  async open(name: string, options: ServiceOptions & { /** Milliseconds to wait for the service and a pod that is ready. Default 2000. */ wait?: number | undefined; /** Address to listen on. Default `127.0.0.1`. */ listenHost?: string | undefined } = {}): Promise<ForwardedService> {
    const { context, config } = await this.look(options);
    return forwardService(context, config, await findService(context, config, name, options), options);
  }
}

/**
 * A cluster on this computer. Get one from {@link Minikube.start} or {@link Minikube.cluster}.
 *
 * Nothing is cached in this object: every method looks at the cluster as it is, so other programs and the
 * `minikube` command can work on the same cluster.
 */
export class Cluster extends Part {
  /** The nodes. */
  readonly nodes: Nodes;
  /** The addons. */
  readonly addons: Addons;
  /** The container images in the nodes. */
  readonly images: Images;
  /** The Kubernetes services. */
  readonly services: Services;

  /** @internal */
  constructor(name: string, makeContext: MakeContext) {
    super(name, makeContext);
    this.nodes = new Nodes(name, makeContext);
    this.addons = new Addons(name, makeContext);
    this.images = new Images(name, makeContext);
    this.services = new Services(name, makeContext);
  }

  /** Tells what the cluster is made of. */
  async info(): Promise<ClusterInfo> {
    const { config } = await this.look();
    const { ContainerRuntime: containerRuntime, KubernetesVersion: version } = config.KubernetesConfig;
    return {
      name: this.name, driver: config.Driver, containerRuntime, kubernetesVersion: hasKubernetes(config) ? version : undefined,
      cpus: config.CPUs, memory: config.Memory, nodes: config.Nodes.map((node) => describeNode(config, node)),
      addons: (await listAddons(config)).filter(({ enabled }) => enabled).map(({ name }) => name),
    };
  }

  /** The configuration as it is on disk, in the format of the original minikube. */
  async config(): Promise<ClusterConfig> {
    return (await this.look()).config;
  }

  /** Looks at every node. */
  async status(options: CallOptions = {}): Promise<ClusterStatus> {
    const { context, config } = await this.look(options);
    const [statuses, paused] = await Promise.all([clusterStatus(context, config), isPaused(context, config).catch(() => false)]);
    const nodes = statuses.map((status, index): NodeHealth => ({
      ...describeNode(config, config.Nodes[index]!), host: HOSTS[status.Host] ?? "error", kubelet: status.Kubelet.toLowerCase(),
      ...(!status.Worker && { apiServer: status.APIServer.toLowerCase() }),
    }));
    const every = (host: NodeHealth["host"]): boolean => nodes.every((node) => node.host === host);
    const healthy = !hasKubernetes(config) || nodes.every((node) => node.kubelet === "running" && (node.apiServer ?? "running") === "running");
    return {
      condition: every("missing") ? "missing" : every("stopped") ? "stopped" : paused ? "paused" : every("running") && healthy ? "running" : "degraded",
      nodes,
      kubeconfig: statuses.some((status) => status.Kubeconfig === "Configured"),
    };
  }

  /** Starts the cluster again, or changes it. Options that are left out keep their value. */
  async start(options: StartOptions & CallOptions = {}): Promise<this> {
    await startCluster(this.makeContext(options), this.name, options);
    return this;
  }

  /** Stops all nodes and keeps their data. */
  async stop(options: CallOptions & { /** Leave the context in the kubeconfig. */ keepContext?: boolean | undefined } = {}): Promise<void> {
    await stopCluster(this.makeContext(options), this.name, options);
  }

  /** Leaves a process behind that stops the cluster after a while, in milliseconds or as a text such as `"30m"`. */
  async stopAfter(delay: Duration, options: CallOptions & { keepContext?: boolean | undefined } = {}): Promise<void> {
    await scheduleStop(this.makeContext(options), this.name, typeof delay === "number" ? delay : parseDuration(delay), options.keepContext);
  }

  /** Cancels {@link stopAfter}. Gives false when there was nothing to cancel. */
  cancelStop(options: CallOptions = {}): Promise<boolean> {
    return cancelScheduledStop(this.makeContext(options), this.name);
  }

  /** Freezes Kubernetes, so that it uses no processor time. Your own pods keep running. Gives back the number of containers. */
  pause(options: PauseOptions & CallOptions = {}): Promise<number> {
    return pauseCluster(this.makeContext(options), this.name, options);
  }

  /** Undoes {@link pause}. */
  unpause(options: PauseOptions & CallOptions = {}): Promise<number> {
    return unpauseCluster(this.makeContext(options), this.name, options);
  }

  /** Deletes the cluster with all its data. Gives false when it was gone already. */
  delete(options: CallOptions = {}): Promise<boolean> {
    return deleteCluster(this.makeContext(options), this.name);
  }

  /** Runs a program on a node. There is no shell: use `["bash", "-c", "..."]` for one. */
  async exec(command: readonly [program: string, ...args: string[]], options: ExecOptions = {}): Promise<CommandResult> {
    const { user, environment, input, allowFailure, timeout, onStdout, onStderr, signal } = options;
    return (await this.runner(options)).exec(command, {
      input, allowFailure, timeout, onStdout, onStderr, signal, ...(user && { user }), ...(environment && { environment }),
    });
  }

  /** Runs kubectl on a control plane, so that this computer needs none. File names are those of the node. */
  async kubectl(args: readonly string[], options: KubectlOptions = {}): Promise<CommandResult> {
    const { context, config } = await this.look(options);
    const { runner } = await context.healthyControlPlane(config);
    const { input, allowFailure, timeout, onStdout, onStderr, signal } = options;
    return runner.exec([...nodeKubectl(config).split(" "), ...args], { input, allowFailure, timeout, onStdout, onStderr, signal });
  }

  /** Creates or changes what a manifest describes, as `kubectl apply` does. Gives back what kubectl says. */
  async apply(manifest: string, options: CallOptions & { /** Namespace for objects that name none. */ namespace?: string | undefined } = {}): Promise<string> {
    const { stdout } = await this.kubectl(["apply", ...(options.namespace ? ["--namespace", options.namespace] : []), "-f", "-"], { ...options, input: manifest });
    return stdout.trim();
  }

  /** Reads a file of a node, or gives `undefined` when it is not there. */
  async readFile(path: string, options: CallOptions & { node?: string | undefined } = {}): Promise<string | undefined> {
    return (await this.runner(options)).read(path);
  }

  /** Writes a file on a node. Missing folders are made. */
  async writeFile(path: string, content: string | Uint8Array, options: CallOptions & { node?: string | undefined; /** Default `0o644`. */ mode?: number | undefined } = {}): Promise<void> {
    if (!path.startsWith("/")) throw new MinikubeError("MK_USAGE", `${path} is not an absolute path`);
    await (await this.runner(options)).write([{ path, content, ...(options.mode !== undefined && { mode: options.mode }) }]);
  }

  /** What a Kubernetes client needs to connect with the rights of an administrator. */
  async connection(): Promise<Connection> {
    const { context, config } = await this.look();
    const client = await context.client(config);
    client.close();
    const { ca, cert, key } = client.endpoint;
    return { server: await context.serverUrl(config), ca, cert: cert!, key: key! };
  }

  /** Text of a kubeconfig for this cluster alone, with the certificates in it. Every Kubernetes client reads this. */
  async kubeconfig(): Promise<string> {
    const { server, ...certificates } = await this.connection();
    return embeddedKubeconfig(this.name, server, certificates);
  }

  /** Points the kubeconfig of this user to the cluster. {@link start} does this too. */
  async updateKubeconfig(options: CallOptions = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await updateKubeconfig(context, config);
  }

  /** Reads the logs of the parts of the cluster. */
  async logs(options: LogSelection = {}): Promise<LogSection[]> {
    const { context, config } = await this.look(options);
    return collectLogs(context, config, selectLogs(config, options));
  }

  /** Reads only the lines of the logs that point to known problems. */
  async problems(options: LogSelection = {}): Promise<LogSection[]> {
    const { context, config } = await this.look(options);
    return findProblems(context, config, selectLogs(config, options));
  }

  /** Passes on what the kubelet logs until the signal aborts. */
  async followLogs(onOutput: (chunk: Buffer) => void, options: LogSelection = {}): Promise<void> {
    const { context, config } = await this.look(options);
    await followLogs(context, config, onOutput, selectLogs(config, options));
  }

  /** Gives services of type LoadBalancer an address that this computer reaches, until the tunnel is closed. */
  async tunnel(options: TunnelOptions & CallOptions = {}): Promise<Tunnel> {
    const { context, config } = await this.look(options);
    return Tunnel.open(context, config, options);
  }

  /** Shows a folder of this computer in the first node, until the mount is closed. */
  async mount(options: MountOptions & CallOptions): Promise<Mount> {
    const { context, config } = await this.look(options);
    return Mount.open(context, config, options);
  }

  /** Serves the API of the cluster on a port of this computer without a login, as `kubectl proxy` does, until it is closed. */
  async proxy(options: CallOptions & { /** Default: a free port. */ port?: number | undefined } = {}): Promise<ApiProxy> {
    const { context, config } = await this.look(options);
    return ApiProxy.open(context, config, options);
  }

  private async runner(options: CallOptions & { node?: string | undefined }): Promise<NodeRunner> {
    const { context, config } = await this.look(options);
    if (options.node === undefined) return (await context.healthyControlPlane(config)).runner;
    return context.runner(config, findNode(config, options.node));
  }
}

/** Which logs to read. */
export interface LogSelection extends CallOptions {
  /** Lines from the end of each log. Default 60. */
  lines?: number | undefined;
  /** Name or number of the node. Default: the first control plane. */
  node?: string | undefined;
}

function selectLogs(config: ClusterConfig, { lines, node }: LogSelection): { lines?: number | undefined; node?: NodeConfig } {
  return { lines, ...(node !== undefined && { node: findNode(config, node) }) };
}

/** A cluster that is deleted at the end of the block that declares it with `await using`. */
export class TemporaryCluster extends Cluster implements AsyncDisposable {
  /** @internal */
  constructor(name: string, makeContext: MakeContext, private readonly makeCleanupContext: MakeContext, private readonly temporaryId?: string) {
    super(name, makeContext);
  }

  /** A later cluster with the same name has its own lifetime. */
  override delete(options: CallOptions = {}): Promise<boolean> {
    return deleteCluster(this.makeContext(options), this.name, this.temporaryId);
  }

  /** Deletes the cluster. This also works after the signal of the cluster has aborted. */
  async [Symbol.asyncDispose](): Promise<void> {
    await deleteCluster(this.makeCleanupContext(), this.name, this.temporaryId);
  }
}
