import { isIP, isIPv4 } from "node:net";
import { totalmem } from "node:os";
import { isAbsolute } from "node:path";
import { EXTRA_CONFIG_COMPONENTS, KUBEADM_FLAGS, KUBEADM_SETTINGS, splitFeatureGates } from "../bootstrap/config.js";
import { choosePodNetwork } from "../cni/index.js";
import { newClusterConfig } from "../config/defaults.js";
import { isHighlyAvailable, nodeName, type ClusterConfig, type ContainerRuntime, type DriverName, type ExtraOption } from "../config/types.js";
import type { PreloadSource } from "../download/artifacts.js";
import { MinikubeError, type ErrorCode } from "../errors.js";
import { DEFAULT_WAIT, WAIT_COMPONENTS, type WaitComponent } from "../kube/health.js";
import { OLDEST_POSSIBLE_VERSION, knownVersions, resolveVersion } from "../kube/versions.js";
import type { Engine, EngineInfo } from "../oci/engine.js";
import type { Reporter } from "../output/reporter.js";
import { statIfExists } from "../util/fs.js";
import { addressAt, ipToNumber, isPrivateIp, overlaps, parseNetwork } from "../util/net.js";
import { compareVersions } from "../util/semver.js";
import { formatDuration, parseDuration, parseMegabytes, toNanoseconds } from "../util/units.js";
import { DEFAULT_KUBERNETES_VERSION, NEWEST_KUBERNETES_VERSION, NO_KUBERNETES_VERSION, OLDEST_KUBERNETES_VERSION } from "../version.js";

const MIN_MEMORY = 1800;
const RECOMMENDED_MEMORY = 1900;
const MIN_CPUS = 2;
const MIN_DISK = 2000;

/** A span of time: milliseconds, or a text such as `"90s"` or `"6m"`. */
export type Duration = number | string;

/** What to start, and how. Everything is optional; what is left out keeps its default or, for a cluster that exists, its value. */
export interface StartOptions {
  /** Kubernetes version, such as `v1.37.0`, `1.36`, `stable` or `latest`. */
  kubernetesVersion?: string | undefined;
  /** Container engine that runs the nodes. The first one that works is taken by default. */
  driver?: DriverName | undefined;
  /** Container runtime inside the nodes. Default `containerd`. */
  containerRuntime?: ContainerRuntime | undefined;
  /** Number of nodes. Default 1. */
  nodes?: number | undefined;
  /** Make three control planes behind one address. */
  ha?: boolean | undefined;
  /** CPUs of each node, `"max"`, or `"no-limit"`. Default 2. */
  cpus?: number | string | undefined;
  /** Memory of each node: megabytes, a text such as `"4g"`, `"max"`, or `"no-limit"`. */
  memory?: number | string | undefined;
  /** Kept in the configuration for the original minikube. Container engines do not limit the disk. */
  diskSize?: number | string | undefined;
  /** Addons to enable. */
  addons?: readonly string[] | undefined;
  /** Enable addons, the default ones too. Default true. */
  installAddons?: boolean | undefined;
  /** Pod network: `auto`, `bridge`, `calico`, `cilium`, `flannel`, `kindnet`, `false`, or the path of a manifest. */
  cni?: string | undefined;
  /** What to wait for: a list, `"all"`, `"none"`, or true for the default. */
  wait?: boolean | "all" | "none" | readonly WaitComponent[] | undefined;
  /** Longest time to wait for each step. Default 6 minutes. */
  waitTimeout?: Duration | undefined;
  /** Options for parts of Kubernetes, such as `["kubelet.max-pods=150"]`. */
  extraConfig?: readonly string[] | undefined;
  /** Feature gates, such as `"A=true,B=false"`. */
  featureGates?: string | Readonly<Record<string, boolean>> | undefined;
  /** Port of the API server. Default 8443. */
  apiServerPort?: number | undefined;
  /** Name to reach the API server by in place of its address. */
  apiServerName?: string | undefined;
  /** More names for the certificate of the API server. */
  apiServerNames?: readonly string[] | undefined;
  /** More addresses for the certificate of the API server. */
  apiServerIps?: readonly string[] | undefined;
  /** DNS domain of the cluster. Default `cluster.local`. */
  dnsDomain?: string | undefined;
  /** Network of services. Default `10.96.0.0/12`. */
  serviceCidr?: string | undefined;
  /** Name of a container network that exists. A new one is made by default. */
  network?: string | undefined;
  /** Subnet for the network of the cluster. */
  subnet?: string | undefined;
  /** Address of the first node. */
  staticIp?: string | undefined;
  /** Address on this computer that published ports listen on. Default `127.0.0.1`. */
  listenAddress?: string | undefined;
  /** Extra ports to publish, such as `["8080:80"]`. */
  ports?: readonly string[] | undefined;
  /** A folder of this computer to have in the nodes, as `/here:/there`. */
  mount?: string | undefined;
  /** Node image. */
  baseImage?: string | undefined;
  /** Registry to take the images of Kubernetes from. */
  imageRepository?: string | undefined;
  /** Web address to take kubeadm, kubelet and kubectl from. */
  binaryMirror?: string | undefined;
  /** Registries that are used without TLS checks. */
  insecureRegistry?: readonly string[] | undefined;
  /** Mirrors of Docker Hub. */
  registryMirror?: readonly string[] | undefined;
  /** Environment of the container runtime, such as `["HTTP_PROXY=http://proxy:3128"]`. */
  dockerEnv?: readonly string[] | undefined;
  /** Options for dockerd in the nodes, without the dashes. */
  dockerOpt?: readonly string[] | undefined;
  /** Path of the CRI socket in the nodes. */
  criSocket?: string | undefined;
  /** Put the certificates into the kubeconfig in place of their paths. */
  embedCerts?: boolean | undefined;
  /** Leave the current context of the kubeconfig as it is. */
  keepContext?: boolean | undefined;
  /** Namespace of the new context. Default `default`. */
  namespace?: string | undefined;
  /** How long certificates are valid. Default three years. */
  certExpiration?: Duration | undefined;
  /** GPUs for pods. Needs the docker driver and the docker runtime. */
  gpus?: "all" | "nvidia" | "nvidia.com" | "amd" | undefined;
  /** Time without requests after which the auto-pause addon pauses the cluster. Default 1 minute. */
  autoPauseInterval?: Duration | undefined;
  /** Leave out changes that make a small cluster faster, such as one DNS server in place of two. */
  disableOptimizations?: boolean | undefined;
  /** Turn metrics off in addons that have them. */
  disableMetrics?: boolean | undefined;
  /** Turn the query log of CoreDNS off. */
  disableCoreDnsLog?: boolean | undefined;
  /** Use an archive with all images. Default true. */
  preload?: boolean | undefined;
  /** Where to get that archive. */
  preloadSource?: PreloadSource | undefined;
  /** Load images that `cache add` keeps. Default true. */
  cacheImages?: boolean | undefined;
  /** Only download what a start needs. */
  downloadOnly?: boolean | undefined;
  /** Only check the options. */
  dryRun?: boolean | undefined;
  /** Go on in cases that are refused otherwise, for example as root. */
  force?: boolean | undefined;
  /** Use systemd to manage control groups. */
  forceSystemd?: boolean | undefined;
  /** Make a node without Kubernetes. */
  noKubernetes?: boolean | undefined;
  /** Delete the cluster and try once more if the start fails. */
  deleteOnFailure?: boolean | undefined;
}

/** A plan made of options, before anything is changed. */
export interface Plan {
  config: ClusterConfig;
  /** The cluster was there before. */
  exists: boolean;
  force: boolean;
}

/** What {@link planCluster} looks at. */
export interface PlanInput {
  name: string;
  options: StartOptions;
  existing: ClusterConfig | undefined;
  engine: Engine;
  report: Reporter;
  env: NodeJS.ProcessEnv;
}

/** Checks options and makes the configuration of a cluster from them. */
export async function planCluster(input: PlanInput): Promise<Plan> {
  const { name, options, existing, engine, report } = input;
  const force = options.force ?? false;
  const refuse = (code: ErrorCode, message: string, advice?: string): void => {
    if (force) report.warning(message);
    else throw new MinikubeError(code, message, advice === undefined ? {} : { advice });
  };
  const info = await engine.info();
  const config = existing ? structuredClone(existing) : newClusterConfig(name);
  const kubernetes = config.KubernetesConfig;
  config.Driver = engine.driver;

  if (info.cpus < MIN_CPUS) refuse("RSRC_INSUFFICIENT_CORES", `${engine.driver} has less than 2 CPUs available, but Kubernetes requires at least 2 to be available`);
  if (existing) warnAboutFixedOptions(options, existing, report);
  else {
    config.CPUs = planCpus(options.cpus, info, refuse);
    config.Memory = planMemory(options, info, refuse, report);
    config.DiskSize = planDisk(options.diskSize, refuse);
    config.MultiNodeRequested = (options.nodes ?? 1) > 1 || options.ha === true;
    if (options.staticIp !== undefined) config.StaticIP = checkStaticIp(options.staticIp, options.subnet, report);
    if (options.subnet !== undefined) config.Subnet = checkSubnet(options.subnet);
    if (options.imageRepository !== undefined) kubernetes.ImageRepository = cleanRepository(options.imageRepository, report);
    if (options.gpus !== undefined) config.GPUs = options.gpus;
    if (options.listenAddress !== undefined) config.ListenAddress = checkAddress(options.listenAddress, "--listen-address");
    if (options.disableMetrics !== undefined) config.DisableMetrics = options.disableMetrics;
    if (options.disableCoreDnsLog !== undefined) config.DisableCoreDNSLog = options.disableCoreDnsLog;
  }

  const wanted = options.noKubernetes ? NO_KUBERNETES_VERSION : options.kubernetesVersion !== undefined || !existing ? await resolveVersion(options.kubernetesVersion) : kubernetes.KubernetesVersion;
  await checkVersion(wanted, options, existing, report, refuse);
  if (options.noKubernetes && options.kubernetesVersion !== undefined && options.kubernetesVersion !== "") {
    throw new MinikubeError("MK_USAGE", "cannot specify --kubernetes-version with --no-kubernetes", { advice: "To remove a saved version, run: minikube config unset kubernetes-version" });
  }
  kubernetes.KubernetesVersion = wanted;
  if (options.addons?.length && wanted === NO_KUBERNETES_VERSION) {
    throw new MinikubeError("MK_USAGE", "You cannot enable addons on a cluster without Kubernetes, to enable Kubernetes on your cluster, run: minikube start --kubernetes-version=stable");
  }

  if (options.containerRuntime !== undefined) kubernetes.ContainerRuntime = checkRuntime(options.containerRuntime);
  if (info.rootless && kubernetes.ContainerRuntime === "docker") {
    throw new MinikubeError("MK_USAGE", `--container-runtime must be set to "containerd" or "cri-o" for rootless`);
  }
  if (options.gpus && (engine.driver !== "docker" || kubernetes.ContainerRuntime !== "docker")) {
    throw new MinikubeError("MK_USAGE", "The gpus flag can only be used with the docker driver and docker container-runtime");
  }
  if (options.cni !== undefined) {
    if (options.cni.toLowerCase() === "false" && kubernetes.ContainerRuntime !== "docker") refuse("MK_USAGE", `The "${kubernetes.ContainerRuntime}" container runtime requires CNI`);
    kubernetes.CNI = options.cni;
    const network = choosePodNetwork(config);
    if (typeof network === "object" && !(await statIfExists(network.manifest))?.isFile()) {
      throw new MinikubeError("HOST_PATH_MISSING", `The CNI manifest ${network.manifest} does not exist`, { advice: "Use auto, bridge, calico, cilium, flannel, kindnet, false or the path of a manifest" });
    }
  }
  if (options.featureGates !== undefined) {
    kubernetes.FeatureGates = typeof options.featureGates === "string" ? options.featureGates : Object.entries(options.featureGates).map(([gate, on]) => `${gate}=${on}`).join(",");
    splitFeatureGates(kubernetes.FeatureGates);
  }
  if (info.rootless) kubernetes.FeatureGates = withGate(kubernetes.FeatureGates, "KubeletInUserNamespace=true");
  if (options.extraConfig !== undefined) kubernetes.ExtraOptions = parseExtraConfig(options.extraConfig);
  if (info.storageDriver === "btrfs") {
    if (compareVersions(wanted, "v1.25.0-beta.0") < 0) kubernetes.FeatureGates = withGate(kubernetes.FeatureGates, "LocalStorageCapacityIsolation=false");
    else if (!kubernetes.ExtraOptions?.some((option) => option.Key === "localStorageCapacityIsolation")) {
      kubernetes.ExtraOptions = [...(kubernetes.ExtraOptions ?? []), { Component: "kubelet", Key: "localStorageCapacityIsolation", Value: "false" }];
    }
  }

  if (options.apiServerPort !== undefined) {
    if (existing && isHighlyAvailable(existing)) report.warning("Changing the API server port of an existing minikube HA (multi-control plane) cluster is not currently supported. Please first delete the cluster.");
    else config.APIServerPort = checkPort(options.apiServerPort, "--apiserver-port");
  }
  if (options.serviceCidr !== undefined) kubernetes.ServiceCIDR = checkServiceCidr(options.serviceCidr);
  if (options.dnsDomain !== undefined) kubernetes.DNSDomain = checkDomain(options.dnsDomain);
  if (options.namespace !== undefined) kubernetes.Namespace = options.namespace;
  if (options.apiServerName !== undefined) kubernetes.APIServerName = options.apiServerName;
  if (options.apiServerNames !== undefined) kubernetes.APIServerNames = [...options.apiServerNames];
  if (options.apiServerIps !== undefined) kubernetes.APIServerIPs = options.apiServerIps.map((ip) => checkAddress(ip, "--apiserver-ips"));
  if (options.criSocket !== undefined) kubernetes.CRISocket = options.criSocket;
  if (options.cacheImages !== undefined) kubernetes.ShouldLoadCachedImages = options.cacheImages;
  if (options.network !== undefined) config.Network = options.network;
  if (options.ports !== undefined) config.ExposedPorts = options.ports.map(checkPublish);
  if (options.baseImage !== undefined) config.KicBaseImage = options.baseImage;
  if (options.binaryMirror !== undefined) config.BinaryMirror = options.binaryMirror;
  if (options.registryMirror !== undefined) config.RegistryMirror = options.registryMirror.map(checkMirror);
  config.InsecureRegistry = options.insecureRegistry?.map(checkInsecureRegistry) ?? existing?.InsecureRegistry ?? null;
  if (options.dockerEnv !== undefined) config.DockerEnv = [...options.dockerEnv];
  if (options.dockerOpt !== undefined) config.DockerOpt = [...options.dockerOpt];
  if (options.embedCerts !== undefined) config.EmbedCerts = options.embedCerts;
  if (options.keepContext !== undefined) config.KeepContext = options.keepContext;
  if (options.disableOptimizations !== undefined) config.DisableOptimizations = options.disableOptimizations;
  if (options.certExpiration !== undefined) config.CertExpiration = duration(options.certExpiration, "--cert-expiration");
  if (options.autoPauseInterval !== undefined) config.AutoPauseInterval = duration(options.autoPauseInterval, "--auto-pause-interval");
  if (options.waitTimeout !== undefined) config.StartHostTimeout = duration(options.waitTimeout, "--wait-timeout");
  if (options.wait !== undefined) config.VerifyComponents = parseWait(options.wait);
  if (options.mount) {
    const before = existing?.ContainerVolumeMounts?.[0] ?? "";
    if (existing && before !== options.mount) {
      throw new MinikubeError("GUEST_MOUNT_CONFLICT", `Sorry, ${engine.driver} does not allow mounts to be changed after container creation (previous mount: '${before}', new mount: '${options.mount}')`);
    }
    config.MountString = options.mount;
    config.ContainerVolumeMounts = [checkMount(options.mount)];
  }
  if (config.ScheduledStop && (config.ScheduledStop.InitiationTime * 1000 + config.ScheduledStop.Duration / 1e6) <= Date.now()) config.ScheduledStop = null;

  if (!existing) {
    const planes = options.ha ? 3 : 1;
    const count = options.nodes ?? planes;
    if (!Number.isInteger(count) || count < 1) throw new MinikubeError("MK_USAGE", `The number of nodes has to be a whole number of at least 1, not ${count}`);
    if (count < planes) throw new MinikubeError("MK_USAGE", `HA (multi-control plane) clusters require ${planes} or more control-plane nodes`);
    // The bridge takes the first host address. HA reserves the last one for the API server.
    const prefix = config.StaticIP || !config.Subnet ? 24 : parseNetwork(config.Subnet).prefix;
    const first = config.StaticIP ? ipToNumber(config.StaticIP) % 256 : 2;
    const capacity = Math.min(252, 2 ** (32 - prefix) - 1 - first - (options.ha ? 1 : 0));
    if (count > capacity) throw new MinikubeError("MK_USAGE", `The network has room for ${capacity} nodes with these settings, requested ${count}`);
    config.Nodes = Array.from({ length: count }, (_, index) => ({
      Name: nodeName(index + 1), IP: "", Port: config.APIServerPort, KubernetesVersion: wanted, ContainerRuntime: kubernetes.ContainerRuntime, ControlPlane: index < planes, Worker: true,
    }));
  }
  for (const node of config.Nodes) {
    node.KubernetesVersion = wanted;
    node.ContainerRuntime = kubernetes.ContainerRuntime;
    if (node.ControlPlane || !existing) node.Port = config.APIServerPort;
  }
  return { config, exists: existing !== undefined, force };
}

type Refuse = (code: ErrorCode, message: string, advice?: string) => void;

function warnAboutFixedOptions(options: StartOptions, existing: ClusterConfig, report: Reporter): void {
  const delete_ = "for an existing minikube cluster. Please first delete the cluster.";
  if (options.nodes !== undefined && options.nodes !== existing.Nodes.length) {
    report.warning("You cannot change the number of nodes for an existing minikube cluster. Please use 'minikube node add' to add nodes to an existing cluster.");
  }
  if (options.ha !== undefined && options.ha !== isHighlyAvailable(existing)) {
    report.warning("Changing the HA (multi-control plane) mode of an existing minikube cluster is not currently supported. Please first delete the cluster and use 'minikube start --ha' to create new one.");
  }
  const megabytes = (value: number | string): number | undefined => (value === "max" || value === "no-limit" ? undefined : typeof value === "number" ? value : parseMegabytes(value));
  if (options.memory !== undefined && options.memory !== "" && megabytes(options.memory) !== existing.Memory) report.warning(`You cannot change the memory size ${delete_}`);
  if (options.cpus !== undefined && Number(options.cpus) !== existing.CPUs) report.warning(`You cannot change the CPUs ${delete_}`);
  if (options.diskSize !== undefined && megabytes(options.diskSize) !== existing.DiskSize) report.warning(`You cannot change the disk size ${delete_}`);
  if (options.staticIp !== undefined && options.staticIp !== existing.StaticIP) report.warning("You cannot change the static IP of an existing minikube cluster. Please first delete the cluster.");
  if (options.subnet !== undefined && options.subnet !== existing.Subnet) report.warning(`You cannot change the subnet ${delete_}`);
  if (options.imageRepository !== undefined && options.imageRepository !== existing.KubernetesConfig.ImageRepository) report.warning(`You cannot change the image repository ${delete_}`);
  if (options.gpus !== undefined && options.gpus !== existing.GPUs) report.warning(`You cannot change the GPUs ${delete_}`);
  if (options.listenAddress !== undefined && options.listenAddress !== existing.ListenAddress) report.warning(`You cannot change the listen address ${delete_}`);
}

function planCpus(value: number | string | undefined, info: EngineInfo, refuse: Refuse): number {
  if (value === "no-limit") return 0;
  if (value === "max") return info.cpus;
  const cpus = Number(value ?? MIN_CPUS);
  if (!Number.isInteger(cpus) || cpus < 0) throw new MinikubeError("MK_USAGE", `Invalid number of CPUs: ${value}`);
  if (cpus < MIN_CPUS) refuse("RSRC_INSUFFICIENT_CORES", `Requested cpu count ${cpus} is less than the minimum allowed of ${MIN_CPUS}`);
  if (cpus > info.cpus) refuse("RSRC_INSUFFICIENT_CORES", `Requested cpu count ${cpus} is greater than the available cpus of ${info.cpus}`);
  return cpus;
}

/** Suggests how much memory a node gets when nothing is asked for. */
export function suggestMemory(system: number, container: number, nodes: number): number {
  const fallback = 3072;
  let maximum = 6144;
  if (system > 0 && fallback > system) return system;
  if (container > 0) {
    if (fallback > container) return container;
    maximum = Math.min(maximum, container - 48);
  }
  const suggested = Math.floor((Math.floor(system / 400) * 100) / Math.max(nodes, 1));
  return Math.max(Math.min(suggested, maximum), Math.min(fallback, maximum));
}

function planMemory(options: StartOptions, info: EngineInfo, refuse: Refuse, report: Reporter): number {
  const system = Math.floor(totalmem() / 1024 ** 2);
  const container = info.memoryMegabytes;
  const nodes = Math.max(options.nodes ?? 1, options.ha ? 3 : 1);
  if (container < MIN_MEMORY) refuse("RSRC_INSUFFICIENT_CONTAINER_MEMORY", `The container engine only has ${container}MiB available, less than the required ${MIN_MEMORY}MiB for Kubernetes`);
  const wanted = options.memory;
  if (wanted === undefined || wanted === "") return suggestMemory(system, container, nodes);
  if (!info.memoryLimit) report.warning("Your cgroup does not allow setting memory.");
  if (wanted === "no-limit") return 0;
  if (wanted === "max") return container || system - 1024;
  const requested = typeof wanted === "number" ? wanted : parseMegabytes(wanted);
  if (!Number.isInteger(requested) || requested <= 0) throw new MinikubeError("MK_USAGE", `Unable to parse memory '${wanted}'`);
  if (requested < MIN_MEMORY) refuse("RSRC_INSUFFICIENT_REQ_MEMORY", `Requested memory allocation ${requested}MiB is less than the usable minimum of ${MIN_MEMORY}MB`);
  else if (requested < RECOMMENDED_MEMORY) report.warning(`Requested memory allocation (${requested}MB) is less than the recommended minimum ${RECOMMENDED_MEMORY}MB. Deployments may fail.`);
  const limit = Math.max(system, container);
  const advice = `Start minikube with less memory allocated: 'minikube start --memory=${suggestMemory(system, container, nodes)}mb'`;
  if (requested > limit) refuse("RSRC_OVER_ALLOC_MEM", `Requested memory allocation ${requested}MB is more than your system limit ${limit}MB.`, advice);
  else if (requested > limit - 1024) report.warning(`The requested memory allocation of ${requested}MiB does not leave room for system overhead (total system memory: ${limit}MiB). You may face stability issues.`);
  return requested;
}

function planDisk(value: number | string | undefined, refuse: Refuse): number {
  const size = value === undefined ? 20000 : typeof value === "number" ? value : parseMegabytes(value);
  if (size < MIN_DISK) refuse("MK_USAGE", `Requested disk size ${size} is less than minimum of ${MIN_DISK}`);
  return size;
}

async function checkVersion(version: string, options: StartOptions, existing: ClusterConfig | undefined, report: Reporter, refuse: Refuse): Promise<void> {
  if (/^v?\d+\.\d+$/.test(options.kubernetesVersion?.trim() ?? "")) report.info("workaround", `Using Kubernetes ${version.slice(1)} since patch version was unspecified`);
  if (version === NO_KUBERNETES_VERSION) return;
  if (compareVersions(version, OLDEST_POSSIBLE_VERSION) < 0) {
    throw new MinikubeError("K8S_OLD_UNSUPPORTED", `Kubernetes ${version.slice(1)} is not supported: the oldest version that works is ${OLDEST_POSSIBLE_VERSION}`, { advice: "Choose a newer version" });
  }
  const known = await knownVersions();
  if (compareVersions(version, NEWEST_KUBERNETES_VERSION) > 0) {
    report.warning(`Specified Kubernetes version ${version.slice(1)} is newer than the newest supported version: ${NEWEST_KUBERNETES_VERSION}. Use \`minikube config defaults kubernetes-version\` for details.`);
    if (!known.includes(version)) refuse("K8S_NEW_UNSUPPORTED", `Kubernetes version ${version.slice(1)} is not supported by this release of minikube`);
  }
  if (compareVersions(version, OLDEST_KUBERNETES_VERSION) < 0) {
    report.warning(`Specified Kubernetes version ${version.slice(1)} is less than the oldest supported version: ${OLDEST_KUBERNETES_VERSION}. Use \`minikube config defaults kubernetes-version\` for details.`);
    refuse("K8S_OLD_UNSUPPORTED", `Kubernetes ${version.slice(1)} is not supported by this release of minikube`);
  }
  const before = existing?.KubernetesConfig.KubernetesVersion;
  if (!existing || !before || before === NO_KUBERNETES_VERSION) return;
  if (compareVersions(version, before) < 0) {
    const flag = existing.Name === "minikube" ? "" : ` -p ${existing.Name}`;
    throw new MinikubeError("K8S_DOWNGRADE_UNSUPPORTED", `Unable to safely downgrade existing Kubernetes ${before} cluster to ${version}`, {
      advice: `1) Recreate the cluster with Kubernetes ${version.slice(1)}, by running:

    minikube delete${flag}
    minikube start${flag} --kubernetes-version=${version}

2) Create a second cluster with Kubernetes ${version.slice(1)}, by running:

    minikube start -p ${existing.Name}2 --kubernetes-version=${version}

3) Use the existing cluster at version Kubernetes ${before.slice(1)}, by running:

    minikube start${flag} --kubernetes-version=${before}`,
    });
  }
  if (options.kubernetesVersion === undefined && compareVersions(DEFAULT_KUBERNETES_VERSION, version) > 0) {
    report.info("new", `Kubernetes ${DEFAULT_KUBERNETES_VERSION.slice(1)} is now available. If you would like to upgrade, specify: --kubernetes-version=${DEFAULT_KUBERNETES_VERSION}`);
  }
}

function checkRuntime(name: string): ContainerRuntime {
  if (name === "cri-o" || name === "crio") return "crio";
  if (name === "containerd" || name === "docker") return name;
  throw new MinikubeError("MK_USAGE", `Invalid Container Runtime: ${name}. Valid runtimes are: docker, cri-o, containerd`);
}

/** Reads `component.key=value` options. A second value for the same key replaces the first. */
export function parseExtraConfig(entries: readonly string[]): ExtraOption[] {
  const found = new Map<string, ExtraOption>();
  for (const entry of entries) {
    const match = /^([^.=]+)\.([^=]+)=([\s\S]*)$/.exec(entry);
    if (!match) throw new MinikubeError("MK_USAGE", `invalid extra option ${JSON.stringify(entry)}: use the form component.key=value`);
    const [, Component, Key, Value] = match as unknown as [string, string, string, string];
    if (!(EXTRA_CONFIG_COMPONENTS as readonly string[]).includes(Component)) {
      throw new MinikubeError("MK_USAGE", `${Component} is not a component that --extra-config can configure. Valid components are: ${EXTRA_CONFIG_COMPONENTS.join(", ")}`);
    }
    if (Component === "kubeadm" && !KUBEADM_FLAGS.includes(Key) && !KUBEADM_SETTINGS.includes(Key)) {
      throw new MinikubeError("MK_USAGE", `Sorry, the kubeadm.${Key} parameter is currently not supported by --extra-config`);
    }
    if (/[\r\n]/.test(entry)) throw new MinikubeError("MK_USAGE", `the extra option ${Component}.${Key} holds a line break`);
    found.set(`${Component}.${Key}`, { Component, Key, Value });
  }
  return [...found.values()];
}

/** Reads what `--wait` takes. */
export function parseWait(value: NonNullable<StartOptions["wait"]>): Record<string, boolean> {
  const list = value === true ? DEFAULT_WAIT : value === "all" ? WAIT_COMPONENTS : value === false || value === "none" ? [] : value;
  for (const name of list) if (!WAIT_COMPONENTS.includes(name)) throw new MinikubeError("MK_USAGE", `cannot wait for ${JSON.stringify(name)}: choose from ${WAIT_COMPONENTS.join(", ")}`);
  return Object.fromEntries(WAIT_COMPONENTS.map((name): [string, boolean] => [name, list.includes(name)]).sort(([left], [right]) => (left < right ? -1 : 1)));
}

function duration(value: Duration, what: string): number {
  const milliseconds = typeof value === "number" ? value : parseDuration(value);
  if (!(milliseconds > 0)) throw new MinikubeError("MK_USAGE", `${what} must be greater than 0s, not ${typeof value === "number" ? formatDuration(value) : value}`);
  return toNanoseconds(milliseconds);
}

function withGate(gates: string, gate: string): string {
  const name = gate.split("=")[0]!;
  return gates.split(",").some((entry) => entry.trim().startsWith(`${name}=`)) ? gates : [gates, gate].filter(Boolean).join(",");
}

function checkPort(port: number, what: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new MinikubeError("MK_USAGE", `${what} is outside the range of ports: ${port}`);
  return port;
}

function checkPublish(value: string): string {
  const parts = value.replace(/\/(tcp|udp|sctp)$/, "").split(":");
  const numbers = parts.length > 2 ? parts.slice(-2) : parts;
  const address = parts.length > 2 ? parts.slice(0, -2).join(":").replace(/^\[|\]$/g, "") : undefined;
  if (address !== undefined && isIP(address) === 0) throw new MinikubeError("MK_USAGE", `Sorry, one of the ports provided with --ports flag is not valid: ${value}`);
  for (const text of numbers) {
    const range = /^(\d+)(?:-(\d+))?$/.exec(text);
    if (!range && !(text === "" && numbers.length === 2 && text === numbers[0])) throw new MinikubeError("MK_USAGE", `Sorry, one of the ports provided with --ports flag is not valid: ${value}`);
    for (const port of range?.slice(1).filter(Boolean) ?? []) {
      if (Number(port) < 1 || Number(port) > 65535) throw new MinikubeError("MK_USAGE", `Sorry, one of the ports provided with --ports flag is outside range: ${value}`);
    }
  }
  return value;
}

function checkAddress(value: string, what: string): string {
  if (value !== "" && isIP(value) === 0) throw new MinikubeError("MK_USAGE", `Sorry, the IP provided with the ${what} flag is invalid: ${value}`);
  return value;
}

function checkSubnet(value: string): string {
  const network = parseNetwork(value);
  if (!isPrivateIp(network.address) || !isPrivateIp(addressAt(network, 2 ** (32 - network.prefix) - 1))) throw new MinikubeError("MK_USAGE", `Sorry, the subnet ${value} is not a private IP`);
  if (network.prefix < 9 || network.prefix > 30) throw new MinikubeError("MK_USAGE", `Sorry, the subnet ${value} has an invalid size: use a prefix between /9 and /30`);
  return value;
}

function checkStaticIp(value: string, subnet: string | undefined, report: Reporter): string {
  if (subnet) report.warning("--static-ip overrides --subnet, --subnet will be ignored");
  if (!isIPv4(value)) throw new MinikubeError("MK_USAGE", `static IP must be a valid IPv4 address, not ${value}`);
  if (!isPrivateIp(value)) throw new MinikubeError("MK_USAGE", `static IP must be private, and ${value} is not`);
  const last = ipToNumber(value) % 256;
  if (last < 2 || last > 254) throw new MinikubeError("MK_USAGE", `the last part of the static IP must be between 2 and 254, not ${last}`);
  return value;
}

function checkServiceCidr(value: string): string {
  const network = parseNetwork(value);
  if (!value.includes("/") || network.prefix < 8 || network.prefix > 28) throw new MinikubeError("MK_USAGE", `the network of services has to be a CIDR between /8 and /28, not ${value}`);
  if (overlaps(network, parseNetwork("10.244.0.0/16"))) throw new MinikubeError("MK_USAGE", `the network of services ${value} overlaps the network of pods 10.244.0.0/16`);
  return value;
}

function checkDomain(value: string): string {
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(value)) throw new MinikubeError("MK_USAGE", `${JSON.stringify(value)} is not a DNS domain`);
  return value;
}

function checkMirror(value: string): string {
  if (!/^https?:\/\/[^/\s"'\\]+$/.test(value)) throw new MinikubeError("MK_USAGE", `Sorry, the url provided with the --registry-mirror flag is invalid: ${value}`);
  return value;
}

function checkInsecureRegistry(value: string): string {
  const bare = value.replace(/^https?:\/\//i, "");
  const problem = new MinikubeError("MK_USAGE", `Sorry, the address provided with the --insecure-registry flag is invalid: ${value}. Expected formats are: <ip>[:<port>], <hostname>[:<port>] or <network>/<netmask>`);
  if (/^\d+\.\d+\.\d+\.\d+\/\d+$/.test(bare)) {
    try {
      parseNetwork(bare);
      return value;
    } catch {
      throw problem;
    }
  }
  const match = /^(\[[0-9a-f:]+\]|[a-z0-9]([-a-z0-9.]*[a-z0-9])?)(?::(\d+))?$/i.exec(bare);
  if (!match || (match[3] !== undefined && Number(match[3]) > 65535)) throw problem;
  return value;
}

function cleanRepository(value: string, report: Reporter): string {
  if (value.toLowerCase() === "auto" || value === "") return "";
  const match = /^(?:(\w+):\/\/)?([-a-zA-Z0-9]+(?:\.[-a-zA-Z0-9]+)*(?::\d+)?)(\/[-\w./]*)?$/.exec(value);
  if (!match) throw new MinikubeError("MK_USAGE", `${JSON.stringify(value)} is not an image repository`);
  if (match[1]) report.info("option", `The --image-repository flag you provided contains Scheme: ${match[1]}, which will be removed automatically`);
  return `${match[2]}${(match[3] ?? "").replace(/\/+$/, "")}`;
}

function checkMount(value: string): string {
  // The last two parts are the folder in the node and its options, so that `C:\\data:/data` works too.
  const match = /^(.+?):(\/[^:]*)(:[^:]*)?$/.exec(value);
  if (!match || !(isAbsolute(match[1]!) || /^[A-Za-z]:[\\/]/.test(match[1]!))) {
    throw new MinikubeError("MK_USAGE", `the mount ${JSON.stringify(value)} is not valid: use the form /path/here:/path/there`);
  }
  return value;
}
