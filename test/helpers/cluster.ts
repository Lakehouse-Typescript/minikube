import type { ClusterConfig, NodeConfig } from "../../src/config/types.js";
import { newClusterConfig } from "../../src/config/defaults.js";

/** A cluster configuration for tests, with the given parts replaced. */
export function clusterFixture(changes: { [K in keyof ClusterConfig]?: K extends "KubernetesConfig" ? Partial<ClusterConfig[K]> : ClusterConfig[K] } = {}): ClusterConfig {
  const base = newClusterConfig(changes.Name ?? "mk");
  const { KubernetesConfig, ...rest } = changes;
  Object.assign(base, rest);
  Object.assign(base.KubernetesConfig, KubernetesConfig);
  return base;
}

/** A control-plane node for tests. */
export function nodeFixture(changes: Partial<NodeConfig> = {}): NodeConfig {
  return { Name: "", IP: "1.1.1.1", Port: 8443, KubernetesVersion: "v1.37.0", ContainerRuntime: "containerd", ControlPlane: true, Worker: true, ...changes };
}
