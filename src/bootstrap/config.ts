import { machineName, type ClusterConfig, type ExtraOption, type NodeConfig } from "../config/types.js";
import { POD_CIDR } from "../cni/index.js";
import { MinikubeError } from "../errors.js";
import { CONTROL_PLANE_ALIAS, NODE_CERTS } from "../pki/certificates.js";
import { readAsset } from "../util/assets.js";
import { renderTemplate } from "../util/gotemplate.js";
import { atLeast, compareVersions } from "../util/semver.js";

/** Default network of services. */
export const SERVICE_CIDR = "10.96.0.0/12";
/** Folder of the Kubernetes programs on a node. */
export const binaryFolder = (version: string): string => `/var/lib/minikube/binaries/${version}`;

/** Parts of Kubernetes that `--extra-config` can configure. */
export const EXTRA_CONFIG_COMPONENTS = ["apiserver", "controller-manager", "scheduler", "etcd", "kubeadm", "kubelet", "kube-proxy"] as const;

/** Options of `kubeadm init` that can be set with `--extra-config=kubeadm.<option>=<value>`. */
export const KUBEADM_FLAGS = [
  "ignore-preflight-errors", "dry-run", "kubeconfig", "kubeconfig-dir", "node-name", "cri-socket", "experimental-upload-certs", "certificate-key", "rootfs", "skip-phases",
];
/** Settings of kubeadm's configuration file that can be set the same way. */
export const KUBEADM_SETTINGS = ["pod-network-cidr"];

const ADMISSION_PLUGINS = [
  "NamespaceLifecycle", "LimitRanger", "ServiceAccount", "DefaultStorageClass", "DefaultTolerationSeconds", "NodeRestriction",
  "MutatingAdmissionWebhook", "ValidatingAdmissionWebhook", "ResourceQuota",
].join(",");

/** Kubelet options that belong into its configuration file, with the names they have there. */
const KUBELET_FILE_OPTIONS: Record<string, string> = {
  localStorageCapacityIsolation: "localStorageCapacityIsolation",
  "runtime-request-timeout": "runtimeRequestTimeout",
  "hairpin-mode": "hairpinMode",
  FailCgroupV1: "failCgroupV1",
};

/** How the kernel and the container runtime group processes. */
export interface CgroupFacts {
  cgroupDriver: "systemd" | "cgroupfs";
  cgroupVersion: 1 | 2;
}

/** What the container runtime adds to the configuration. */
export interface RuntimeFacts extends CgroupFacts {
  /** CRI socket without a scheme. */
  socket: string;
}

function options(extra: readonly ExtraOption[] | null, component: string): Record<string, string> {
  return Object.fromEntries((extra ?? []).filter((option) => option.Component === component).map((option) => [option.Key, option.Value]));
}

/** Splits `A=true,B=false` into gates of kubeadm itself and gates of the other parts. */
export function splitFeatureGates(text: string): { kubeadm: Record<string, boolean>; components: string } {
  const kubeadm: Record<string, boolean> = {};
  const components: string[] = [];
  for (const entry of text.split(",").map((part) => part.trim()).filter(Boolean)) {
    const [name = "", value, ...rest] = entry.split("=");
    if (value === undefined || rest.length > 0 || name === "") throw new MinikubeError("MK_USAGE", `invalid feature gate ${JSON.stringify(entry)}: use the form Name=true`);
    if (KUBEADM_GATES.has(name)) {
      if (!/^(true|false)$/i.test(value)) throw new MinikubeError("MK_USAGE", `feature gate ${name} has to be true or false, not ${JSON.stringify(value)}`);
      kubeadm[name] = value.toLowerCase() === "true";
    } else components.push(`${name}=${value}`);
  }
  return { kubeadm, components: components.join(",") };
}

const KUBEADM_GATES = new Set(["IPv6DualStack", "PublicKeysECDSA", "RootlessControlPlane", "EtcdLearnerMode", "UpgradeAddonsBeforeControlPlane", "WaitForAllControlPlaneComponents", "ControlPlaneKubeletLocalMode", "NodeLocalCRISocket"]);

/** Lets a template print `key: "value"` lines in the order of the keys. */
const functions = {
  printMapInOrder: (map: unknown, separator: unknown): string[] =>
    Object.entries((map ?? {}) as Record<string, string>).sort(([left], [right]) => (left < right ? -1 : 1)).map(([key, value]) => `${key}${String(separator)}"${value}"`),
};

/** Makes values safe inside the double quotes that the templates put around them. */
function escaped(map: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(map).map(([key, value]) => [key, JSON.stringify(value).slice(1, -1)]));
}

/** Writes the configuration file for kubeadm. */
export async function kubeadmConfig(config: ClusterConfig, node: NodeConfig, runtime: RuntimeFacts): Promise<string> {
  const kubernetes = config.KubernetesConfig;
  const version = kubernetes.KubernetesVersion;
  let gates = kubernetes.FeatureGates;
  // kubectl exec and logs of cri-dockerd do not work over the kubelet's WebSockets.
  if (atLeast(version, "v1.36.0") && kubernetes.ContainerRuntime === "docker" && !gates.includes("ExtendWebSocketsToKubelet")) {
    gates = [gates, "ExtendWebSocketsToKubelet=false"].filter(Boolean).join(",");
  }
  const { kubeadm: kubeadmGates, components: componentGates } = splitFeatureGates(gates);
  const extra = kubernetes.ExtraOptions;
  const gateOption = componentGates ? { "feature-gates": componentGates } : {};
  const components = [
    {
      Component: "apiServer",
      Pairs: { certSANs: `["127.0.0.1", "localhost", "${node.IP}"]` },
      ExtraArgs: escaped({ "enable-admission-plugins": ADMISSION_PLUGINS, ...options(extra, "apiserver"), ...gateOption }),
    },
    { Component: "controllerManager", Pairs: {}, ExtraArgs: escaped({ "allocate-node-cidrs": "true", "leader-elect": "false", ...options(extra, "controller-manager"), ...gateOption }) },
    { Component: "scheduler", Pairs: {}, ExtraArgs: escaped({ "leader-elect": "false", ...options(extra, "scheduler"), ...gateOption }) },
  ];
  const kubelet = options(extra, "kubelet");
  const kubeletFile: Record<string, string> = {
    // The names and spelling of the first two are those that a user wrote.
    ...Object.fromEntries(Object.entries(kubelet).filter(([key]) => key in KUBELET_FILE_OPTIONS && key === KUBELET_FILE_OPTIONS[key])),
    ...(atLeast(version, "v1.27.0") && { containerRuntimeEndpoint: kubelet["container-runtime-endpoint"] ?? `unix://${runtime.socket}` }),
    hairpinMode: kubelet["hairpin-mode"] || "hairpin-veth",
    runtimeRequestTimeout: kubelet["runtime-request-timeout"] || "15m",
    ...(kubelet["FailCgroupV1"] !== undefined && { failCgroupV1: kubelet["FailCgroupV1"].toLowerCase() }),
    ...(atLeast(version, "v1.35.0-alpha.0") && runtime.cgroupVersion === 1 && { failCgroupV1: "false" }),
  };
  const template = await readAsset(`kubeadm/${atLeast(version, "v1.31.0") ? "v1beta4" : "v1beta3"}.yaml.tmpl`);
  return renderTemplate(template, {
    CertDir: NODE_CERTS,
    ServiceCIDR: kubernetes.ServiceCIDR || SERVICE_CIDR,
    PodSubnet: options(extra, "kubeadm")["pod-network-cidr"] || POD_CIDR,
    AdvertiseAddress: node.IP,
    APIServerPort: node.Port > 0 ? node.Port : 8443,
    KubernetesVersion: version,
    EtcdDataDir: "/var/lib/minikube/etcd",
    EtcdExtraArgs: escaped(options(extra, "etcd")),
    ClusterName: config.Name,
    NodeName: machineName(config, node),
    CRISocket: runtime.socket,
    ImageRepository: kubernetes.ImageRepository,
    ComponentOptions: components,
    FeatureArgs: kubeadmGates,
    DNSDomain: kubernetes.DNSDomain,
    NodeIP: node.IP,
    CgroupDriver: runtime.cgroupDriver,
    ClientCAFile: `${NODE_CERTS}/ca.crt`,
    StaticPodPath: "/etc/kubernetes/manifests",
    ControlPlaneAddress: CONTROL_PLANE_ALIAS,
    KubeProxyOptions: escaped(options(extra, "kube-proxy")),
    ResolvConfSearchRegression: compareVersions(version, "v1.25.0") === 0,
    KubeletConfigOpts: kubeletFile,
    PrependCriSocketUnix: atLeast(version, "v1.24.0-alpha.2"),
  }, { functions });
}

/** Command-line options of the kubelet on one node. */
export function kubeletFlags(config: ClusterConfig, node: NodeConfig, runtime: RuntimeFacts): Record<string, string> {
  const kubernetes = config.KubernetesConfig;
  const version = kubernetes.KubernetesVersion;
  const flags: Record<string, string> = {
    "bootstrap-kubeconfig": "/etc/kubernetes/bootstrap-kubelet.conf",
    config: "/var/lib/kubelet/config.yaml",
    kubeconfig: "/etc/kubernetes/kubelet.conf",
    "node-ip": node.IP,
    "hostname-override": machineName(config, node),
    ...options(kubernetes.ExtraOptions, "kubelet"),
  };
  if (!atLeast(version, "v1.27.0")) flags["container-runtime-endpoint"] = `unix://${runtime.socket}`;
  if (!atLeast(version, "v1.24.0-alpha.0")) flags["container-runtime"] = "remote";
  if (!atLeast(version, "v1.24.0-alpha.2") && kubernetes.NetworkPlugin) flags["network-plugin"] = kubernetes.NetworkPlugin;
  if (config.Driver === "docker" && kubernetes.ContainerRuntime === "crio") {
    flags["cgroups-per-qos"] = "false";
    flags["enforce-node-allocatable"] = "";
  }
  if (kubernetes.NetworkPlugin === "kubenet") flags["pod-cidr"] = POD_CIDR;
  const { components } = splitFeatureGates(kubernetes.FeatureGates);
  if (components) flags["feature-gates"] = components;
  for (const name of Object.keys(KUBELET_FILE_OPTIONS)) delete flags[name];
  if (atLeast(version, "v1.27.0")) delete flags["container-runtime-endpoint"];
  return flags;
}

/** Writes options as `--name=value`, in the order of their names. */
export function flagText(flags: Record<string, string>): string {
  return Object.keys(flags).sort().map((name) => `--${name}=${flags[name]}`).join(" ");
}

/** The systemd unit of the kubelet and the drop-in with its options. */
export function kubeletUnits(config: ClusterConfig, node: NodeConfig, runtime: RuntimeFacts): { path: string; content: string }[] {
  const program = `${binaryFolder(config.KubernetesConfig.KubernetesVersion)}/kubelet`;
  const wants = { containerd: "containerd.service", crio: "crio.service", docker: "docker.socket" }[config.KubernetesConfig.ContainerRuntime];
  return [
    {
      path: "/etc/systemd/system/kubelet.service.d/10-kubeadm.conf",
      content: `[Unit]\nWants=${wants}\n\n[Service]\nExecStart=\nExecStart=${program} ${flagText(kubeletFlags(config, node, runtime))}\n\n[Install]\n`,
    },
    {
      path: "/lib/systemd/system/kubelet.service",
      content: `[Unit]
Description=kubelet: The Kubernetes Node Agent
Documentation=http://kubernetes.io/docs/
StartLimitIntervalSec=0

[Service]
ExecStart=${program}
Restart=always
# Tuned for local dev: faster than upstream default (10s), but slower than systemd default (100ms)
RestartSec=600ms

[Install]
WantedBy=multi-user.target
`,
    },
  ];
}

/** Options for `kubeadm init` from `--extra-config=kubeadm.*`. */
export function kubeadmFlags(config: ClusterConfig): Record<string, string> {
  return Object.fromEntries(Object.entries(options(config.KubernetesConfig.ExtraOptions, "kubeadm")).filter(([key]) => KUBEADM_FLAGS.includes(key)));
}

/** Image of the static pod that {@link kubeVipManifest} describes. */
export async function kubeVipImage(): Promise<string> {
  return /^\s*image: (\S+)$/m.exec(await readAsset("kube-vip.yaml.tmpl"))![1]!;
}

/** The static pod that gives a cluster with several control planes one address. */
export async function kubeVipManifest(config: ClusterConfig, settings: { adminConf: string; loadBalance: boolean }): Promise<string> {
  return renderTemplate(await readAsset("kube-vip.yaml.tmpl"), {
    VIP: config.KubernetesConfig.APIServerHAVIP, Port: config.APIServerPort, AdminConf: settings.adminConf, EnableLB: settings.loadBalance,
  });
}
