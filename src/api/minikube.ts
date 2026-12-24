import { randomBytes } from "node:crypto";
import { Context } from "../cluster/context.js";
import { deleteAllClusters, deleteCluster } from "../cluster/delete.js";
import { driverHealth, type DriverHealth } from "../cluster/driver.js";
import type { StartOptions } from "../cluster/options.js";
import { startCluster } from "../cluster/start.js";
import { DEFAULT_PROFILE, MinikubeHome } from "../config/home.js";
import { MinikubeError } from "../errors.js";
import { CallbackReporter, type ProgressEvent } from "../output/reporter.js";
import { silentLogger, type Logger } from "../util/log.js";
import { Cluster, TemporaryCluster, type CallOptions } from "./cluster.js";

/** Settings for {@link Minikube}. */
export interface MinikubeOptions {
  /** Folder to keep clusters and downloads in, as in `MINIKUBE_HOME`: `.minikube` is made in it. Default: that variable, else the home folder of the user. */
  home?: string | undefined;
  /** File that gets a context for every cluster. Default: the first path in `KUBECONFIG`, else `~/.kube/config`. */
  kubeconfig?: string | undefined;
  /** Environment to use in place of `process.env`. It says where the container engine is, and which proxies to use. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Receives the progress of all operations. */
  onProgress?: ((event: ProgressEvent) => void) | undefined;
  /** Receives details for finding errors, such as every command that runs. */
  logger?: Logger | undefined;
  /** Ends all operations of this object when it aborts. */
  signal?: AbortSignal | undefined;
  /** Use a rootless container engine. */
  rootless?: boolean | undefined;
}

/**
 * Makes and finds Kubernetes clusters on this computer.
 *
 * @example
 * const minikube = new Minikube();
 * const cluster = await minikube.start({ name: "demo", nodes: 2 });
 * console.log(await cluster.status());
 */
export class Minikube {
  private readonly home: MinikubeHome;
  private readonly env: NodeJS.ProcessEnv;
  private readonly makeContext = (options: CallOptions = {}): Context => {
    const signals = [this.options.signal, options.signal].filter((signal) => signal !== undefined);
    return new Context({
      home: this.home, env: this.env, logger: this.options.logger ?? silentLogger, rootless: this.options.rootless,
      report: new CallbackReporter(options.onProgress ?? this.options.onProgress), signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    });
  };

  constructor(private readonly options: MinikubeOptions = {}) {
    const env = options.env ?? process.env;
    this.home = new MinikubeHome(options.home ?? env["MINIKUBE_HOME"]);
    this.env = options.kubeconfig === undefined ? env : { ...env, KUBECONFIG: options.kubeconfig };
  }

  /** Starts a cluster and waits until it is ready: makes a new one, or brings back the one of that name. */
  async start(options: StartOptions & CallOptions & { /** Default `minikube`. */ name?: string | undefined } = {}): Promise<Cluster> {
    const name = options.name ?? DEFAULT_PROFILE;
    await startCluster(this.makeContext(options), name, options);
    return new Cluster(name, this.makeContext);
  }

  /**
   * Makes a cluster that lives as long as the block it is declared in. It has a name of its own, and the current
   * context of the kubeconfig stays as it is. A cluster that does not start is deleted too.
   *
   * @example
   * await using cluster = await minikube.startTemporary({ kubernetesVersion: "v1.37.0" });
   * await cluster.apply(manifest);
   */
  async startTemporary(options: StartOptions & CallOptions & { /** Default: `temporary-` and a random number. */ name?: string | undefined } = {}): Promise<TemporaryCluster> {
    const name = options.name ?? `temporary-${randomBytes(4).toString("hex")}`;
    const context = this.makeContext(options);
    // Cleaning up has to work after an abort as well.
    const cleanup = new Minikube({ ...this.options, signal: undefined }).makeContext;
    if (await context.profiles.exists(name)) throw new MinikubeError("MK_USAGE", `There is a cluster named ${name} already, and a temporary one must not replace it`);
    try {
      await startCluster(context, name, { keepContext: true, ...options });
    } catch (error) {
      await deleteCluster(cleanup(), name).catch(() => false);
      throw error;
    }
    return new TemporaryCluster(name, this.makeContext, cleanup);
  }

  /** Finds a cluster by its name. Rejects with the code `MK_USAGE_NO_PROFILE` when there is none. */
  async cluster(name: string = DEFAULT_PROFILE): Promise<Cluster> {
    await this.makeContext().profiles.require(name);
    return new Cluster(name, this.makeContext);
  }

  /** Lists all clusters, whether they run or not. */
  async clusters(): Promise<Cluster[]> {
    const profiles = await this.makeContext().profiles.list();
    return profiles.filter(({ config }) => config !== undefined).map(({ name }) => new Cluster(name, this.makeContext));
  }

  /** Deletes a cluster, also one of which only leftovers exist. Gives false when there was nothing. */
  delete(name: string = DEFAULT_PROFILE, options: CallOptions = {}): Promise<boolean> {
    return deleteCluster(this.makeContext(options), name);
  }

  /** Deletes all clusters that this folder knows. Gives back their names. */
  deleteAll(options: CallOptions = {}): Promise<string[]> {
    return deleteAllClusters(this.makeContext(options));
  }

  /** Looks at the container engines of this computer. */
  drivers(options: CallOptions = {}): Promise<DriverHealth[]> {
    return driverHealth(this.makeContext(options));
  }

  /** Downloads what a start needs, so that it works without a network later. */
  async download(options: StartOptions & CallOptions = {}): Promise<void> {
    await startCluster(this.makeContext(options), "download-only", { ...options, downloadOnly: true });
  }
}
