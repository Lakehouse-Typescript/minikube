import { machineName, primaryNode, type ClusterConfig, type NodeConfig } from "../config/types.js";
import { MinikubeError, messageOf } from "../errors.js";
import type { NodeRunner } from "../node/runner.js";
import { poll } from "../util/async.js";
import { compareVersions, tryParseVersion } from "../util/semver.js";
import { hasCondition, type KubeClient, type KubeNode, type Pod } from "./client.js";

/** Parts of a cluster that `--wait` can wait for. */
export const WAIT_COMPONENTS = ["apiserver", "system_pods", "default_sa", "apps_running", "node_ready", "kubelet", "extra"] as const;
/** One of the things that `--wait` can wait for. */
export type WaitComponent = (typeof WAIT_COMPONENTS)[number];
/** What a start waits for when nothing else is asked for. */
export const DEFAULT_WAIT: readonly WaitComponent[] = ["apiserver", "system_pods"];

const CORE_APPS = ["kube-dns", "etcd", "kube-apiserver", "kube-controller-manager", "kube-proxy", "kube-scheduler"];

/** State of a part of a node, as `status` shows it. */
export type ComponentState = "Running" | "Paused" | "Stopped" | "Error";

interface WaitOptions {
  timeout: number;
  signal?: AbortSignal | undefined;
}

function timedOut(what: string, timeout: number, detail: string | undefined, code: "K8S_APISERVER_TIMEOUT" | "K8S_COMPONENT_TIMEOUT" = "K8S_COMPONENT_TIMEOUT"): MinikubeError {
  return new MinikubeError(code, `${what} after ${Math.round(timeout / 1000)} seconds${detail ? `: ${detail}` : ""}`, { advice: "Look for the cause in the logs: minikube logs" });
}

/** Waits until the API server is healthy and has the expected version. */
export async function waitForApiServer(client: KubeClient, version: string, options: WaitOptions): Promise<void> {
  let detail = "";
  await poll(async () => {
    const health = await client.isHealthy();
    detail = health.detail;
    if (!health.healthy) return undefined;
    const running = await client.version();
    detail = `it runs ${running}, not ${version}`;
    return running === version ? true : undefined;
  }, { ...options, interval: 250, onTimeout: (error) => timedOut("the API server is not healthy", options.timeout, error ?? detail, "K8S_APISERVER_TIMEOUT") });
}

/** Waits until the first pods of the system have appeared. */
export async function waitForSystemPods(client: KubeClient, options: WaitOptions): Promise<void> {
  let count = 0;
  await poll(async () => {
    count = (await client.list<Pod>("/api/v1/namespaces/kube-system/pods")).length;
    return count >= 2 ? true : undefined;
  }, { ...options, onTimeout: (error) => timedOut("pods of the system are missing", options.timeout, error ?? `only ${count} pod(s) have shown up`) });
}

/** Waits until every core part of Kubernetes runs in a pod. */
async function waitForApps(client: KubeClient, options: WaitOptions): Promise<void> {
  let missing: string[] = [];
  await poll(async () => {
    const pods = await client.list<Pod>("/api/v1/namespaces/kube-system/pods");
    const found = new Set(pods.filter((pod) => pod.status.phase === "Running").flatMap((pod) => [pod.metadata.labels?.["component"], pod.metadata.labels?.["k8s-app"]]));
    missing = CORE_APPS.filter((name) => !found.has(name));
    return missing.length === 0 ? true : undefined;
  }, { ...options, onTimeout: (error) => timedOut("parts of Kubernetes do not run", options.timeout, error ?? missing.join(", ")) });
}

async function waitForReadyPods(client: KubeClient, options: WaitOptions): Promise<void> {
  let waiting: string[] = [];
  await poll(async () => {
    const pods = await client.list<Pod>("/api/v1/namespaces/kube-system/pods");
    const core = pods.filter((pod) => CORE_APPS.includes(pod.metadata.labels?.["component"] ?? pod.metadata.labels?.["k8s-app"] ?? ""));
    waiting = core.filter((pod) => !hasCondition(pod.status.conditions, "Ready")).map((pod) => pod.metadata.name);
    return core.length > 0 && waiting.length === 0 ? true : undefined;
  }, { ...options, onTimeout: (error) => timedOut("pods of the system are not ready", options.timeout, error ?? waiting.join(", ")) });
}

/** Waits until a node is ready to run pods. */
export async function waitForNodeReady(client: KubeClient, name: string, version: string, options: WaitOptions): Promise<void> {
  let detail = "";
  await poll(async () => {
    const node = await client.get<KubeNode>(`/api/v1/nodes/${name}`);
    const ready = node.status.conditions?.find((condition) => condition.type === "Ready");
    // After an upgrade the state that is known at first is still that of the old kubelet.
    const kubelet = node.status.nodeInfo?.kubeletVersion ?? "";
    const old = tryParseVersion(kubelet) !== undefined && compareVersions(kubelet, version) < 0;
    detail = old ? `its kubelet still reports ${kubelet}` : ready?.message ?? "it has not reported yet";
    return ready?.status === "True" && !old ? true : undefined;
  }, { ...options, onTimeout: (error) => timedOut(`node ${name} is not ready`, options.timeout, error ?? detail) });
}

/** Waits for the chosen parts of a cluster. */
export async function waitForComponents(config: ClusterConfig, node: NodeConfig, runner: NodeRunner, client: KubeClient, options: WaitOptions): Promise<void> {
  const wanted = config.VerifyComponents;
  const deadline = Date.now() + options.timeout;
  const rest = (): WaitOptions => ({ timeout: Math.max(deadline - Date.now(), 1000), signal: options.signal });
  // A node that has just joined is of no use before it is ready, so that is waited for whenever anything is.
  const joined = primaryNode(config)?.Name !== node.Name && Object.values(wanted).some(Boolean);
  if (node.ControlPlane && wanted["apiserver"]) await waitForApiServer(client, config.KubernetesConfig.KubernetesVersion, rest());
  await Promise.all([
    joined || wanted["node_ready"] || wanted["extra"] ? waitForNodeReady(client, machineName(config, node), node.KubernetesVersion, rest()) : undefined,
    node.ControlPlane && wanted["system_pods"] ? waitForSystemPods(client, rest()) : undefined,
    // Pods cannot be made before this account is there, so it is waited for even when only the usual parts are asked for.
    node.ControlPlane && (wanted["default_sa"] || wanted["apiserver"]) ? poll(() => client.get("/api/v1/namespaces/default/serviceaccounts/default"), {
      ...rest(), onTimeout: (error) => timedOut("the default service account is missing", options.timeout, error),
    }) : undefined,
    node.ControlPlane && wanted["apps_running"] ? waitForApps(client, rest()) : undefined,
    wanted["kubelet"] ? poll(async () => ((await runner.succeeds("systemctl is-active --quiet kubelet")) ? true : undefined), {
      ...rest(), onTimeout: (error) => timedOut("the kubelet does not run", options.timeout, error),
    }) : undefined,
  ]);
  if (node.ControlPlane && wanted["extra"]) await waitForReadyPods(client, rest());
}

/** Throws when a node is short of something that keeps pods from running. */
export async function checkNodePressure(client: KubeClient): Promise<void> {
  for (const node of await client.list<KubeNode>("/api/v1/nodes")) {
    for (const [type, problem] of [["DiskPressure", "has run out of disk space"], ["MemoryPressure", "has run out of memory"], ["PIDPressure", "has run out of process IDs"]] as const) {
      if (hasCondition(node.status.conditions, type)) {
        throw new MinikubeError("GUEST_START", `The node ${node.metadata.name} ${problem}`, { advice: "Free some up: remove images or pods that are not needed" });
      }
    }
  }
}

/** Looks at the API server of a node: whether it runs, is frozen by `pause`, or does not answer. */
export async function apiServerState(runner: NodeRunner, client: KubeClient): Promise<ComponentState> {
  const freezer = await runner.output(`pid=$(pgrep -xnf 'kube-apiserver.*minikube.*') || { echo none; exit 0; }
v1=$(sed -n 's/^[0-9]*:freezer://p' /proc/$pid/cgroup); v2=$(sed -n 's/^0:://p' /proc/$pid/cgroup)
if [ -n "$v1" ]; then cat "/sys/fs/cgroup/freezer$v1/freezer.state" 2>/dev/null || cat /sys/fs/cgroup/freezer/freezer.state 2>/dev/null || echo unknown
elif [ -n "$v2" ]; then cat "/sys/fs/cgroup$v2/cgroup.freeze" 2>/dev/null || echo unknown
else echo unknown; fi`);
  if (freezer === "none") return "Stopped";
  if (["FROZEN", "FREEZING", "1"].includes(freezer)) return "Paused";
  const deadline = Date.now() + 5_000;
  for (;;) {
    const { healthy, reachable } = await client.isHealthy();
    if (healthy) return "Running";
    if (Date.now() > deadline) return reachable ? "Error" : "Stopped";
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
}

/** State of the kubelet of a node. */
export async function kubeletState(runner: NodeRunner): Promise<ComponentState> {
  try {
    const { stdout } = await runner.exec(["systemctl", "is-active", "kubelet"], { allowFailure: true });
    const state = stdout.trim();
    return state === "active" || state === "reloading" ? "Running" : state === "failed" ? "Error" : "Stopped";
  } catch (error) {
    throw new MinikubeError("GUEST_NOT_RUNNING", `cannot ask ${runner.name} for the state of its kubelet: ${messageOf(error)}`, { cause: error });
  }
}
