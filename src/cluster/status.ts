import { open } from "node:fs/promises";
import { machineName, primaryNode, isHighlyAvailable, hasKubernetes, type ClusterConfig, type NodeConfig } from "../config/types.js";
import { MinikubeError, isMinikubeError } from "../errors.js";
import { apiServerState, kubeletState } from "../kube/health.js";
import { ifExists } from "../util/fs.js";
import { formatDuration, fromNanoseconds } from "../util/units.js";
import { MINIKUBE_VERSION } from "../version.js";
import type { Context } from "./context.js";

/** State of one node. The field names are those of `minikube status --output=json`. */
export interface NodeStatus {
  Name: string;
  Host: "Running" | "Paused" | "Stopped" | "Nonexistent" | "Error" | "InsufficientStorage";
  Kubelet: string;
  APIServer: string;
  Kubeconfig: string;
  Worker: boolean;
  TimeToStop?: string;
  DockerEnv?: string;
  PodManEnv?: string;
}

/** Port of the proxy that the auto-pause addon puts in front of the API server. */
export const AUTO_PAUSE_PORT = 32443;

/** Looks at one node. */
export async function nodeStatus(context: Context, config: ClusterConfig, node: NodeConfig): Promise<NodeStatus> {
  try {
    return await inspectNode(context, config, node);
  } catch (error) {
    // The node may have stopped in the middle of this.
    if (!isMinikubeError(error, "MK_COMMAND") || (await context.engine(config.Driver).state(machineName(config, node))) === "running") throw error;
    return inspectNode(context, config, node);
  }
}

async function inspectNode(context: Context, config: ClusterConfig, node: NodeConfig): Promise<NodeStatus> {
  const name = machineName(config, node);
  const runner = context.runner(config, node);
  const engine = context.engine(config.Driver);
  const all = (value: NodeStatus["Host"]): NodeStatus => ({ Name: name, Host: value, Kubelet: value, APIServer: value, Kubeconfig: value, Worker: !node.ControlPlane });
  const state = await engine.state(name, config.Name);
  if (state === "missing") return all("Nonexistent");
  if (state !== "running") return all(state === "paused" ? "Paused" : "Stopped");
  const [used, kubelet] = await Promise.all([diskUsed(context, config, node), kubeletState(runner)]);
  const status: NodeStatus = { Name: name, Host: used >= 99 ? "InsufficientStorage" : "Running", Kubelet: kubelet, APIServer: "Irrelevant", Kubeconfig: "Irrelevant", Worker: !node.ControlPlane };
  if (config.ScheduledStop) {
    status.TimeToStop = formatDuration(Math.max(config.ScheduledStop.InitiationTime * 1000 + fromNanoseconds(config.ScheduledStop.Duration) - Date.now(), 0));
  }
  if (context.env["MINIKUBE_ACTIVE_DOCKERD"]) status.DockerEnv = "in-use";
  if (context.env["MINIKUBE_ACTIVE_PODMAN"]) status.PodManEnv = "in-use";
  if (!node.ControlPlane) return status;
  if (!hasKubernetes(config)) return { ...status, APIServer: "Stopped", Kubeconfig: "Stopped" };
  const client = await context.client(config, node);
  try {
    const [server, expected] = await Promise.all([context.kubeconfig.server(config.Name).catch(() => undefined), context.serverUrl(config)]);
    status.Kubeconfig = server === (config.Addons?.["auto-pause"] ? await autoPauseUrl(context, config) : expected) ? "Configured" : "Misconfigured";
    status.APIServer = await apiServerState(runner, client);
  } finally {
    client.close();
  }
  return status;
}

/** Address of the API server when the auto-pause addon is on. */
export async function autoPauseUrl(context: Context, config: ClusterConfig): Promise<string> {
  const engine = context.engine(config.Driver);
  const url = new URL(await context.serverUrl(config));
  url.port = String((await engine.needsPortForward()) ? await engine.publishedPort(machineName(config, primaryNode(config)!), AUTO_PAUSE_PORT) : AUTO_PAUSE_PORT);
  return url.toString().replace(/\/$/, "");
}

/** How full `/var` of a node is, in percent. */
export async function diskUsed(context: Context, config: ClusterConfig, node: NodeConfig): Promise<number> {
  return Number((await context.runner(config, node).output("df --output=pcent /var | tail -1 | tr -d ' %'")) || 0);
}

/** Looks at all nodes of a cluster. */
export function clusterStatus(context: Context, config: ClusterConfig): Promise<NodeStatus[]> {
  return Promise.all(config.Nodes.map((node) => nodeStatus(context, config, node)));
}

/** Exit code of `minikube status`: a bit for the host, one for the cluster, one for the kubeconfig. */
export function statusExitCode(statuses: readonly NodeStatus[]): number {
  if (statuses.length === 0) return 7;
  let code = 0;
  for (const status of statuses) {
    if (status.Host !== "Running") code |= 1;
    if ((status.APIServer !== "Running" && status.APIServer !== "Irrelevant") || status.Kubelet !== "Running") code |= 2;
    if (status.Kubeconfig !== "Configured" && status.Kubeconfig !== "Irrelevant") code |= 4;
  }
  return code;
}

const CODES: Record<string, number> = {
  Running: 200, Configured: 200, OK: 200, HAppy: 201, Warning: 203, Degraded: 204, Starting: 100, Pausing: 101, Unpausing: 102, Stopping: 110, Deleting: 120,
  Nonexistent: 520, NotFound: 404, Stopped: 405, Paused: 418, Error: 500, Misconfigured: 500, InsufficientStorage: 507, Unknown: 520,
};
const NAMES: Record<number, string> = {
  100: "Starting", 101: "Pausing", 102: "Unpausing", 110: "Stopping", 120: "Deleting", 200: "OK", 201: "HAppy", 203: "Warning", 204: "Degraded",
  404: "NotFound", 405: "Stopped", 418: "Paused", 500: "Error", 507: "InsufficientStorage", 520: "Unknown",
};
const FULL_DISK = "/var is almost out of disk space";

/** A part of {@link ClusterState}. */
export interface StateItem {
  Name: string;
  StatusCode: number;
  StatusName: string;
  StatusDetail?: string;
  Step?: string;
  StepDetail?: string;
}

/** State of a cluster as a whole, as `minikube status --output=json --layout=cluster` prints it. */
export interface ClusterState extends StateItem {
  BinaryVersion: string;
  TimeToStop?: string;
  Components: Record<string, StateItem>;
  Nodes: (StateItem & { Components: Record<string, StateItem> })[];
}

function item(name: string, state: string): StateItem {
  const code = CODES[state] ?? 520;
  return { Name: name, StatusCode: code, StatusName: NAMES[code] ?? "Unknown" };
}

/** Sums up the state of a cluster, including an operation that is going on. */
export async function clusterState(context: Context, config: ClusterConfig, statuses: readonly NodeStatus[]): Promise<ClusterState> {
  const first = statuses[0];
  if (!first) throw new MinikubeError("GUEST_NODE_RETRIEVE", `cluster ${config.Name} has no nodes`);
  const own = item(config.Name, first.Host === "InsufficientStorage" ? first.Host : first.APIServer);
  const { code, step, detail, finished } = await lastOperation(context.home.eventLog(config.Name));
  let status = code ?? own.StatusCode;
  if (isHighlyAvailable(config) && finished) {
    const healthy = statuses.filter((node) => !node.Worker && node.Host === "Running" && node.Kubeconfig === "Configured" && node.Kubelet === "Running" && node.APIServer === "Running").length;
    status = healthy < 2 ? 405 : healthy === 2 ? 204 : 201;
  }
  return {
    Name: config.Name, StatusCode: status, StatusName: NAMES[status] ?? "Unknown",
    ...(status === 507 && { StatusDetail: FULL_DISK }),
    ...(step && { Step: step }), ...(detail && { StepDetail: detail }),
    BinaryVersion: MINIKUBE_VERSION,
    ...(first.TimeToStop && { TimeToStop: first.TimeToStop }),
    Components: { kubeconfig: item("kubeconfig", first.Kubeconfig) },
    Nodes: statuses.map((node) => ({
      ...item(node.Name, node.Host),
      Components: { ...(node.APIServer !== "Irrelevant" && { apiserver: item("apiserver", node.APIServer) }), kubelet: item("kubelet", node.Kubelet) },
    })),
  };
}

/** Reads from the event log what the last operation was doing, if it was within ten minutes. */
async function lastOperation(path: string): Promise<{ code?: number; step?: string; detail?: string; finished: boolean }> {
  const file = await ifExists(open(path, "r"));
  if (!file) return { finished: false };
  try {
    const recent = Date.now() - (await file.stat()).mtimeMs < 10 * 60_000;
    const running: Record<string, number> = { "Initial Minikube Setup": 100, Stopping: 110, Deleting: 120, Pausing: 101, Unpausing: 102 };
    let code = 0;
    let finished = false;
    let last: { name: string; message: string } | undefined;
    for (const line of (await file.readFile("utf8")).split("\n").filter(Boolean)) {
      let event: { type?: string; data?: Record<string, string> };
      try {
        event = JSON.parse(line) as typeof event;
      } catch {
        break;
      }
      const data = event.data ?? {};
      if (event.type === "io.k8s.sigs.minikube.step") {
        code = running[data["name"] ?? ""] ?? (data["name"] === "Done" ? 0 : code);
        finished ||= data["name"] === "Done";
        last = { name: data["name"] ?? "", message: data["message"] ?? "" };
      } else if (event.type === "io.k8s.sigs.minikube.error" && data["exitcode"]) {
        code = data["exitcode"] === "26" ? 507 : Number(data["exitcode"]) || code;
      }
    }
    if (!recent || !last) return { finished };
    return { ...(code !== 0 && { code }), step: last.name, detail: last.message.trim(), finished };
  } finally {
    await file.close();
  }
}
