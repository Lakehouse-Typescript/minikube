import type { ClusterConfig, ContainerRuntime } from "../config/types.js";
import type { NodeRunner } from "../node/runner.js";
import { ContainerdRuntime } from "./containerd.js";
import { CrioRuntime } from "./crio.js";
import { DockerRuntime } from "./docker.js";
import type { Runtime } from "./runtime.js";

/** Gives the object that controls the container runtime of a node. */
export function runtimeFor(node: NodeRunner, config: ClusterConfig, name: ContainerRuntime = config.KubernetesConfig.ContainerRuntime): Runtime {
  switch (name) {
    case "crio":
      return new CrioRuntime(node, config);
    case "docker":
      return new DockerRuntime(node, config);
    default:
      return new ContainerdRuntime(node, config);
  }
}

export type { ContainerFilter, ImageBuildOptions, NodeImage, Runtime } from "./runtime.js";
export { imageArgument, normalizeImage } from "./runtime.js";
