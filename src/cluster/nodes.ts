import { rm } from "node:fs/promises";
import { nodeKubectl } from "../bootstrap/bootstrapper.js";
import { binaryFolder } from "../bootstrap/config.js";
import { BRIDGE_FILE, choosePodNetwork, podNetwork } from "../cni/index.js";
import { hasKubernetes, isHighlyAvailable, machineName, nodeName, nodeNumber, primaryNode, type ClusterConfig, type NodeConfig } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import type { Pod } from "../kube/client.js";
import { retry } from "../util/async.js";
import { shellQuote } from "../util/exec.js";
import { profileFlag, requirePrimary, type Context } from "./context.js";
import { addNode, seedNetwork } from "./start.js";
import { stopNode } from "./stop.js";

/** Settings for a new node. */
export interface AddNodeOptions {
  /** Make a control plane. The cluster has to have more than one already. */
  controlPlane?: boolean | undefined;
  /** Let the node run pods. Default true. */
  worker?: boolean | undefined;
  /** Remove the node and try once more if it does not start. */
  deleteOnFailure?: boolean | undefined;
}

/** Finds a node by its name (`m02`), its container (`demo-m02`), or its number. */
export function findNode(config: ClusterConfig, name: string): NodeConfig {
  const node = config.Nodes.find((candidate) => candidate.Name === name || machineName(config, candidate) === name) ??
    (/^\d+$/.test(name) ? config.Nodes.find((candidate) => nodeNumber(candidate) === Number(name)) : undefined);
  if (node) return node;
  throw new MinikubeError("GUEST_NODE_RETRIEVE", `Could not find node ${name}`, { advice: `The cluster has these nodes: ${config.Nodes.map((candidate) => candidate.Name || config.Name).join(", ")}` });
}

/** Adds a node to a cluster and waits until it is ready. */
export async function addClusterNode(context: Context, name: string, options: AddNodeOptions = {}): Promise<NodeConfig> {
  return context.profiles.withLock(name, context.signal, async () => {
    const { profiles, report, home } = context;
    const config = await profiles.require(name);
    await context.healthyControlPlane(config);
    const controlPlane = options.controlPlane ?? false;
    if (controlPlane && !isHighlyAvailable(config)) {
      throw new MinikubeError("GUEST_NODE_ADD", "Adding a control-plane node to a non-HA (non-multi-control plane) cluster is not currently supported. Please first delete the cluster and use 'minikube start --ha' to create new one.");
    }
    const { CNI: network, EnableDefaultCNI } = config.KubernetesConfig;
    const isBridge = config.Nodes.length === 1 && choosePodNetwork(config) === "bridge";
    if (isBridge && (network === "bridge" || EnableDefaultCNI)) {
      throw new MinikubeError("ENV_MULTINODE_CONFLICT", "The bridge CNI of this cluster only works on a single node", { advice: `Make a cluster for several nodes: minikube delete${profileFlag(name)} && minikube start${profileFlag(name)} --nodes 2` });
    }
    const number = Math.max(...config.Nodes.map(nodeNumber)) + 1;
    const node: NodeConfig = {
      Name: nodeName(number), IP: "", Port: controlPlane ? config.APIServerPort : 0, KubernetesVersion: config.KubernetesConfig.KubernetesVersion,
      ContainerRuntime: config.KubernetesConfig.ContainerRuntime, ControlPlane: controlPlane, Worker: options.worker ?? true,
    };
    await profiles.assertNameIsFree(machineName(config, node));
    if (await profiles.exists(machineName(config, node))) throw new MinikubeError("GUEST_NODE_ADD", `There is a cluster named ${machineName(config, node)}, so the node cannot have this name`);
    report.begin("start", home.eventLog(name));
    try {
      const roles = [...(node.Worker ? ["worker"] : []), ...(controlPlane ? ["control-plane"] : [])];
      report.reach("Initial Minikube Setup", "happy", `Adding node ${node.Name} to cluster ${name} as [${roles.join(" ")}]`);
      if (isBridge) await widenNetwork(context, config);
      config.Nodes.push(node);
      try {
        await addNode(context, config, node);
      } catch (error) {
        if (!options.deleteOnFailure || isMinikubeError(error, "MK_INTERRUPTED")) throw error;
        report.warning(`Node ${node.Name} failed to start, deleting and trying again: ${messageOf(error)}`);
        await removeMachine(context, config, node);
        await addNode(context, config, node);
      }
      report.reach("Done", "ready", `Successfully added ${node.Name} to ${name}!`);
      return node;
    } catch (error) {
      if (error instanceof MinikubeError) report.recordFailure(error);
      throw error;
    } finally {
      report.end();
    }
  });
}

/**
 * Gives a cluster that was made with the network for a single node one for several. Pods with an address of their own start again to
 * get a new one, as they do when a cluster was stopped.
 */
async function widenNetwork(context: Context, config: ClusterConfig): Promise<void> {
  context.report.info("cni", "Changing the network of the pods to one for several nodes. They start again with new addresses ...");
  config.MultiNodeRequested = true;
  const primary = requirePrimary(config);
  const runner = context.runner(config, primary);
  await seedNetwork(context, config, primary);
  await podNetwork(config)?.apply(runner, nodeKubectl(config));
  // The old network stays until the new one is there. The runtime takes the first file, so that of the old one has to go then.
  const { status } = await runner.script(`timeout 120 bash -c 'until ls /etc/cni/net.d/*kindnet* >/dev/null 2>&1; do sleep 0.2; done'
rm -f ${BRIDGE_FILE}
systemctl restart cri-docker.service`, { timeout: 180_000, allowFailure: true });
  if (status !== 0) {
    throw new MinikubeError("GUEST_NODE_ADD", "The network for several nodes did not start, so the cluster stays as it was", {
      advice: `Look for the cause: minikube kubectl${profileFlag(config.Name)} -- describe pods -n kube-system -l app=kindnet`,
    });
  }
  const client = await context.client(config);
  try {
    const pods = (await client.list<Pod>("/api/v1/pods")).filter(({ spec }) => !spec.hostNetwork);
    await runner.script(`for uid in ${pods.map(({ metadata }) => shellQuote(metadata.uid ?? "")).join(" ")}; do
  crictl pods --quiet --label "io.kubernetes.pod.uid=$uid"
done | xargs -r -n 1 -P 16 crictl stopp >/dev/null
ip link delete bridge 2>/dev/null || true`, { timeout: 120_000 });
  } finally {
    client.close();
  }
  await context.profiles.save(config);
}

/** Takes a node out of its cluster and removes it. */
export async function deleteClusterNode(context: Context, name: string, wanted: string): Promise<void> {
  return context.profiles.withLock(name, context.signal, async () => {
    const { profiles, report } = context;
    const config = await profiles.require(name);
    const node = findNode(config, wanted);
    if (node === primaryNode(config)) {
      throw new MinikubeError("GUEST_NODE_DELETE", `${machineName(config, node)} is the primary control-plane node, which a cluster cannot lose`, { advice: `To remove the whole cluster, run: minikube delete${profileFlag(name)}` });
    }
    const machine = machineName(config, node);
    const engine = context.engine(config.Driver);
    if (await engine.state(machine) !== "missing" && !(await engine.isOurs(machine, config.Name))) {
      throw new MinikubeError("GUEST_NODE_DELETE", `Container ${machine} does not belong to profile ${name}`);
    }
    report.progress("deletingHost", `Deleting node ${wanted} from cluster ${name}`);
    if (hasKubernetes(config)) await leaveCluster(context, config, node);
    await removeMachine(context, config, node);
    config.Nodes = config.Nodes.filter((candidate) => candidate !== node);
    await profiles.save(config);
    report.progress("deleted", `Node ${wanted} was successfully deleted.`);
  });
}

/** Moves the pods of a node elsewhere and makes the cluster forget it. */
async function leaveCluster(context: Context, config: ClusterConfig, node: NodeConfig): Promise<void> {
  const machine = machineName(config, node);
  const { report, signal } = context;
  const others: ClusterConfig = { ...config, Nodes: config.Nodes.filter((candidate) => candidate !== node) };
  const kubectl = (args: string, timeout: number): Promise<string> => context.kubectl(others, args, { timeout });
  const running = (await context.engine(config.Driver).state(machine)) === "running";
  await kubectl(`drain ${machine} --force --grace-period=1 --skip-wait-for-delete-timeout=1 --disable-eviction --ignore-daemonsets --delete-emptydir-data --timeout=60s`, 90_000)
    .catch((error: unknown) => context.logger.log("W", `drain ${machine}: ${messageOf(error)}`));
  if (running) {
    const runner = context.runner(config, node);
    await runner.script(`env PATH="${binaryFolder(config.KubernetesConfig.KubernetesVersion)}:$PATH" KUBECONFIG=/var/lib/minikube/kubeconfig kubeadm reset --force --ignore-preflight-errors=all --cri-socket=${context.runtime(config, runner).endpoint} 2>&1`, { timeout: 180_000 })
      .catch((error: unknown) => report.warning(`${machine} was not reset: ${messageOf(error)}`));
  } else if (node.ControlPlane) {
    // kubeadm would take the member out of etcd, but it cannot run on a node that is off.
    const etcd = "-n kube-system exec etcd-" + config.Name + " -- etcdctl --cacert=/var/lib/minikube/certs/etcd/ca.crt --cert=/var/lib/minikube/certs/etcd/server.crt --key=/var/lib/minikube/certs/etcd/server.key --endpoints=https://127.0.0.1:2379";
    const member = (await kubectl(`${etcd} member list`, 60_000)).split("\n").map((line) => line.split(",").map((part) => part.trim())).find((parts) => parts[2] === machine)?.[0];
    if (member) await kubectl(`${etcd} member remove ${member}`, 60_000);
  }
  try {
    await retry(() => kubectl(`delete node ${machine} --ignore-not-found --timeout=30s`, 60_000), { timeout: 120_000, signal });
  } catch (error) {
    if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
    throw new MinikubeError("GUEST_NODE_DELETE", `the cluster still knows ${machine}: ${messageOf(error)}`, { cause: error });
  }
}

/** Removes the container, the volume and the files of a node. */
async function removeMachine(context: Context, config: ClusterConfig, node: NodeConfig): Promise<void> {
  const engine = context.engine(config.Driver);
  const machine = machineName(config, node);
  await engine.removeNode(machine, config.Name);
  if ((await engine.resources("volume", config.Name)).includes(machine)) await engine.run(["volume", "rm", machine]);
  await rm(context.home.machine(machine), { recursive: true, force: true });
}

/** Starts a node that was stopped. */
export async function startClusterNode(context: Context, name: string, wanted: string): Promise<void> {
  return context.profiles.withLock(name, context.signal, async () => {
    const { profiles, report, home } = context;
    const config = await profiles.require(name);
    const node = findNode(config, wanted);
    const machine = machineName(config, node);
    if ((await context.engine(config.Driver).state(machine, config.Name)) === "running") {
      report.info("check", `${wanted} is already running`);
      return;
    }
    report.begin("start", home.eventLog(name));
    try {
      await addNode(context, config, node);
      report.reach("Done", "happy", `Successfully started node ${machine}!`);
    } catch (error) {
      if (error instanceof MinikubeError) report.recordFailure(error);
      throw error;
    } finally {
      report.end();
    }
  });
}

/** Stops one node of a cluster. */
export async function stopClusterNode(context: Context, name: string, wanted: string): Promise<void> {
  return context.profiles.withLock(name, context.signal, async () => {
    const config = await context.profiles.require(name);
    const node = findNode(config, wanted);
    if (await stopNode(context, config, node)) context.report.progress("stopped", `Successfully stopped node ${machineName(config, node)}`);
  });
}
