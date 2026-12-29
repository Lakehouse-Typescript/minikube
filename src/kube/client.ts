import { Agent, request } from "node:https";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import { throwIfAborted } from "../util/async.js";

/** Any Kubernetes object. */
export interface KubeObject {
  apiVersion?: string;
  kind?: string;
  metadata: {
    name: string;
    namespace?: string;
    labels?: Record<string, string>;
    annotations?: Record<string, string>;
    resourceVersion?: string;
    uid?: string;
    creationTimestamp?: string;
    deletionTimestamp?: string;
  };
}

/** A status condition, as nodes, pods and other objects have them. */
export interface Condition {
  type: string;
  status: "True" | "False" | "Unknown";
  reason?: string;
  message?: string;
}

/** The parts of a pod that this package reads. */
export interface Pod extends KubeObject {
  spec: { nodeName?: string; hostNetwork?: boolean; containers: { name: string; image: string; ports?: { containerPort: number }[] }[] };
  status: { phase?: string; podIP?: string; conditions?: Condition[]; containerStatuses?: { name: string; ready: boolean; restartCount: number; state?: Record<string, { reason?: string; message?: string }> }[] };
}

/** The parts of a node that this package reads. */
export interface KubeNode extends KubeObject {
  spec: { taints?: { key: string; value?: string; effect: string }[]; unschedulable?: boolean };
  status: { conditions?: Condition[]; nodeInfo?: { kubeletVersion?: string } };
}

/** The parts of a service that this package reads. */
export interface KubeService extends KubeObject {
  spec: {
    type?: string;
    clusterIP?: string;
    selector?: Record<string, string>;
    ports?: { name?: string; port: number; targetPort?: number | string; nodePort?: number; protocol?: string }[];
  };
  status?: { loadBalancer?: { ingress?: { ip?: string; hostname?: string }[] } };
}

/** How to reach an API server. */
export interface KubeEndpoint {
  host: string;
  port: number;
  ca: string;
  cert?: string;
  key?: string;
}

/** An answer of the API server that is not a success. */
export class KubeApiError extends MinikubeError {
  override readonly name = "KubeApiError";

  constructor(
    /** HTTP status. */
    readonly status: number,
    /** Machine-readable reason, such as `NotFound`. */
    readonly reason: string,
    message: string,
  ) {
    super("MK_K8S_API", message);
  }
}

/** Reports whether an error says that an object does not exist. */
export function isNotFound(error: unknown): boolean {
  return error instanceof KubeApiError && error.status === 404;
}

type Query = Record<string, string | undefined>;

/** A small client for the Kubernetes API. */
export class KubeClient {
  private readonly agent: Agent;

  constructor(readonly endpoint: KubeEndpoint, private readonly signal?: AbortSignal) {
    this.agent = new Agent({
      keepAlive: true, noDelay: true, ca: endpoint.ca,
      ...(endpoint.cert !== undefined && { cert: endpoint.cert }), ...(endpoint.key !== undefined && { key: endpoint.key }),
    });
  }

  /** Closes idle connections. */
  close(): void {
    this.agent.destroy();
  }

  /** Sends a request and gives back the raw answer. */
  raw(method: string, path: string, options: { body?: unknown; contentType?: string; query?: Query; timeout?: number } = {}): Promise<{ status: number; body: string }> {
    throwIfAborted(this.signal);
    const query = new URLSearchParams(Object.entries(options.query ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined)).toString();
    const body = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body));
    return new Promise((resolve, reject) => {
      const call = request({
        host: this.endpoint.host, port: this.endpoint.port, method, path: query ? `${path}?${query}` : path, agent: this.agent, timeout: options.timeout ?? 15_000,
        headers: { accept: "application/json", ...(body && { "content-type": options.contentType ?? "application/json", "content-length": body.length }) },
        ...(this.signal && { signal: this.signal }),
      }, (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.once("end", () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }));
        response.once("error", reject);
      });
      call.once("timeout", () => call.destroy(new Error("no answer in time")));
      call.on("error", reject);
      call.end(body);
    });
  }

  private async call<T>(method: string, path: string, options: Parameters<KubeClient["raw"]>[2] = {}): Promise<T> {
    let answer: { status: number; body: string };
    try {
      answer = await this.raw(method, path, options);
    } catch (error) {
      throwIfAborted(this.signal);
      if (isMinikubeError(error)) throw error;
      throw new MinikubeError("MK_K8S_CLIENT", `the API server at ${this.endpoint.host}:${this.endpoint.port} cannot be reached: ${messageOf(error)}`, { cause: error });
    }
    if (answer.status >= 200 && answer.status < 300) return JSON.parse(answer.body) as T;
    let message = answer.body.trim().slice(0, 500);
    let reason = "";
    try {
      const status = JSON.parse(answer.body) as { message?: string; reason?: string };
      message = status.message ?? message;
      reason = status.reason ?? "";
    } catch {
      // Not every error comes from the API machinery.
    }
    throw new KubeApiError(answer.status, reason, `${method} ${path}: ${message || `status ${answer.status}`}`);
  }

  get<T>(path: string): Promise<T> {
    return this.call<T>("GET", path);
  }

  /** Lists objects. */
  async list<T extends KubeObject>(path: string, selector?: string): Promise<T[]> {
    interface Page { items: T[] | null; metadata?: { continue?: string } }
    const query: Query = { labelSelector: selector };
    const first = await this.call<Page>("GET", path, { query });
    const items = first.items ?? [];
    let token = first.metadata?.continue;
    if (!token) return items;
    const seen = new Set<string>();
    while (token) {
      if (seen.has(token)) throw new MinikubeError("MK_K8S_API", "the API server repeated a list continuation token");
      seen.add(token);
      const page: Page = await this.call<Page>("GET", path, { query: { ...query, continue: token } });
      for (const item of page.items ?? []) items.push(item);
      token = page.metadata?.continue;
    }
    return items;
  }

  create<T>(path: string, body: unknown): Promise<T> {
    return this.call<T>("POST", path, { body });
  }

  /** Changes parts of an object with a JSON merge patch. */
  merge<T>(path: string, body: unknown): Promise<T> {
    return this.call<T>("PATCH", path, { body, contentType: "application/merge-patch+json" });
  }

  /** Deletes an object. An object that does not exist is fine. */
  async remove(path: string): Promise<void> {
    try {
      await this.call<unknown>("DELETE", path, { body: { kind: "DeleteOptions", apiVersion: "v1", propagationPolicy: "Background" } });
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
  }

  /** Version that the API server reports. */
  async version(): Promise<string> {
    return (await this.get<{ gitVersion: string }>("/version")).gitVersion;
  }

  /** Reports whether the API server says that it is healthy. */
  async isHealthy(): Promise<{ healthy: boolean; reachable: boolean; detail: string }> {
    try {
      const { status, body } = await this.raw("GET", "/healthz", { timeout: 5_000 });
      return { healthy: status === 200, reachable: true, detail: body.trim().slice(0, 1000) };
    } catch (error) {
      throwIfAborted(this.signal);
      return { healthy: false, reachable: false, detail: messageOf(error) };
    }
  }
}

/** Reports whether a condition of an object is true. */
export function hasCondition(conditions: readonly Condition[] | undefined, type: string): boolean {
  return conditions?.some((condition) => condition.type === type && condition.status === "True") ?? false;
}
