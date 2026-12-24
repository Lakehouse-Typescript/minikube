/**
 * The files minikube keeps about a cluster. Field names and units are the ones on disk, so a
 * cluster made here can be managed by the original minikube, and the other way around.
 * Durations are nanoseconds.
 */

/** Container runtime inside the nodes. */
export type ContainerRuntime = "containerd" | "docker" | "crio";

/** Engine that runs the nodes. */
export type DriverName = "docker" | "podman";

/** The container engines that can run nodes, in the order in which they are tried. */
export const DRIVERS: readonly DriverName[] = ["docker", "podman"];

/** An option for one part of Kubernetes, such as `kubelet.max-pods=150`. */
export interface ExtraOption {
  Component: string;
  Key: string;
  Value: string;
}

/** Kubernetes settings of a cluster. */
export interface KubernetesConfig {
  KubernetesVersion: string;
  ClusterName: string;
  Namespace: string;
  APIServerHAVIP: string;
  APIServerName: string;
  APIServerNames: string[] | null;
  APIServerIPs: string[] | null;
  DNSDomain: string;
  ContainerRuntime: ContainerRuntime;
  CRISocket: string;
  NetworkPlugin: string;
  FeatureGates: string;
  ServiceCIDR: string;
  ImageRepository: string;
  LoadBalancerStartIP: string;
  LoadBalancerEndIP: string;
  CustomIngressCert: string;
  RegistryAliases: string;
  ExtraOptions: ExtraOption[] | null;
  ShouldLoadCachedImages: boolean;
  EnableDefaultCNI: boolean;
  CNI: string;
}

/** One node of a cluster. */
export interface NodeConfig {
  /** Empty for the first node, then `m02`, `m03` and so on. */
  Name: string;
  IP: string;
  Port: number;
  KubernetesVersion: string;
  ContainerRuntime: ContainerRuntime;
  ControlPlane: boolean;
  Worker: boolean;
}

/** `profiles/<name>/config.json`. */
export interface ClusterConfig {
  Name: string;
  KeepContext: boolean;
  EmbedCerts: boolean;
  MinikubeISO: string;
  KicBaseImage: string;
  Memory: number;
  CPUs: number;
  DiskSize: number;
  Driver: DriverName;
  HyperkitVpnKitSock: string;
  HyperkitVSockPorts: string[] | null;
  DockerEnv: string[] | null;
  ContainerVolumeMounts: string[] | null;
  InsecureRegistry: string[] | null;
  RegistryMirror: string[] | null;
  HostOnlyCIDR: string;
  HypervVirtualSwitch: string;
  HypervUseExternalSwitch: boolean;
  HypervExternalAdapter: string;
  KVMNetwork: string;
  KVMQemuURI: string;
  KVMGPU: boolean;
  KVMHidden: boolean;
  KVMNUMACount: number;
  APIServerPort: number;
  DockerOpt: string[] | null;
  DisableDriverMounts: boolean;
  NFSShare: string[] | null;
  NFSSharesRoot: string;
  UUID: string;
  NoVTXCheck: boolean;
  DNSProxy: boolean;
  HostDNSResolver: boolean;
  HostOnlyNicType: string;
  NatNicType: string;
  SSHIPAddress: string;
  SSHUser: string;
  SSHKey: string;
  SSHPort: number;
  KubernetesConfig: KubernetesConfig;
  Nodes: NodeConfig[];
  Addons: Record<string, boolean> | null;
  CustomAddonImages: Record<string, string> | null;
  CustomAddonRegistries: Record<string, string> | null;
  VerifyComponents: Record<string, boolean>;
  StartHostTimeout: number;
  ScheduledStop: { InitiationTime: number; Duration: number } | null;
  ExposedPorts: string[] | null;
  ListenAddress: string;
  Network: string;
  Subnet: string;
  MultiNodeRequested: boolean;
  ExtraDisks: number;
  CertExpiration: number;
  MountString: string;
  Mount9PVersion: string;
  MountGID: string;
  MountIP: string;
  MountMSize: number;
  MountOptions: string[] | null;
  MountPort: number;
  MountType: string;
  MountUID: string;
  BinaryMirror: string;
  DisableOptimizations: boolean;
  DisableMetrics: boolean;
  DisableCoreDNSLog: boolean;
  CustomQemuFirmwarePath: string;
  SocketVMnetClientPath: string;
  SocketVMnetPath: string;
  StaticIP: string;
  SSHAuthSock: string;
  SSHAgentPID: number;
  GPUs: string;
  AutoPauseInterval: number;
  Rosetta: boolean;
  VmnetOffloading: boolean;
  DNSServers: string[] | null;
  MDNS: boolean;
}

/** `v0.0.0` marks a cluster without Kubernetes. */
export function hasKubernetes(config: ClusterConfig): boolean {
  return config.KubernetesConfig.KubernetesVersion !== "v0.0.0";
}

/** Name of the container that is a node. */
export function machineName(config: Pick<ClusterConfig, "Name">, node: Pick<NodeConfig, "Name">): string {
  return node.Name === "" || node.Name === config.Name ? config.Name : `${config.Name}-${node.Name}`;
}

/** The nodes that run a control plane. */
export function controlPlanes(config: Pick<ClusterConfig, "Nodes">): NodeConfig[] {
  return config.Nodes.filter((node) => node.ControlPlane);
}

/** Reports whether a cluster has more than one control plane. */
export function isHighlyAvailable(config: Pick<ClusterConfig, "Nodes">): boolean {
  return controlPlanes(config).length > 1;
}

/** The first control plane, which made the cluster. */
export function primaryNode(config: Pick<ClusterConfig, "Nodes">): NodeConfig | undefined {
  return controlPlanes(config)[0];
}

/** Number of a node: 1 for the first one, 2 for `m02`. */
export function nodeNumber(node: Pick<NodeConfig, "Name">): number {
  const match = /^m(\d+)$/.exec(node.Name);
  return match ? Number(match[1]) : 1;
}

/** Name of the n-th node: empty, then `m02`, `m03`. */
export function nodeName(number: number): string {
  return number <= 1 ? "" : `m${String(number).padStart(2, "0")}`;
}
