import { readFile } from "node:fs/promises";
import { parseAllDocuments } from "yaml";
import type { ClusterConfig } from "../config/types.js";
import { MinikubeError, messageOf } from "../errors.js";
import type { NodeRunner } from "../node/runner.js";
import { readAsset } from "../util/assets.js";
import { renderTemplate } from "../util/gotemplate.js";
import { atLeast } from "../util/semver.js";

/** Addresses of pods, for every network. */
export const POD_CIDR = "10.244.0.0/16";

const KINDNET_IMAGE = "kindnetd:v20260820-69b56db7";
const CALICO_VERSION = "v3.32.2";

/** The network between pods. */
export interface PodNetwork {
  /** Name in messages. */
  title: string;
  /** Applies it on a control-plane node. */
  apply(node: NodeRunner, kubectl: string): Promise<void>;
}

/** Which kind of pod network a cluster gets. `undefined` means that nobody sets one up. */
export function choosePodNetwork(config: ClusterConfig): "kindnet" | "bridge" | "calico" | "cilium" | "flannel" | { manifest: string } | undefined {
  const { CNI: choice, ContainerRuntime: runtime, EnableDefaultCNI, KubernetesVersion, NetworkPlugin } = config.KubernetesConfig;
  if (NetworkPlugin && NetworkPlugin !== "cni") return undefined;
  switch (choice) {
    case "":
    case "auto":
      if (EnableDefaultCNI) return "bridge";
      if (config.Nodes.length > 1 || config.MultiNodeRequested || runtime !== "docker") return "kindnet";
      return atLeast(KubernetesVersion, "v1.24.0") ? "bridge" : undefined;
    case "false":
      return undefined;
    case "true":
    case "kindnet":
      return "kindnet";
    case "bridge":
    case "calico":
    case "cilium":
    case "flannel":
      return choice;
    default:
      return { manifest: choice };
  }
}

const BRIDGE = JSON.stringify({
  cniVersion: "0.4.0",
  name: "bridge",
  plugins: [
    { type: "bridge", bridge: "bridge", addIf: "true", isDefaultGateway: true, forceAddress: false, ipMasq: true, hairpinMode: true, ipam: { type: "host-local", subnet: POD_CIDR } },
    { type: "portmap", capabilities: { portMappings: true } },
    { type: "firewall" },
  ],
}, undefined, 2);

/** Where the network for a single node is set up. */
export const BRIDGE_FILE = "/etc/cni/net.d/1-k8s.conflist";

/** Gives the pod network of a cluster, ready to be applied. */
export function podNetwork(config: ClusterConfig): PodNetwork | undefined {
  const choice = choosePodNetwork(config);
  if (choice === undefined) return undefined;
  const repository = config.KubernetesConfig.ImageRepository;
  const apply = async (node: NodeRunner, kubectl: string, manifest: string): Promise<void> => {
    await node.write([{ path: "/var/tmp/minikube/cni.yaml", content: manifest }]);
    await node.script(`${kubectl} apply -f /var/tmp/minikube/cni.yaml`, { timeout: 120_000 });
  };
  if (typeof choice === "object") {
    return {
      title: choice.manifest,
      apply: async (node, kubectl) => {
        let manifest: string;
        try {
          manifest = await readFile(choice.manifest, "utf8");
        } catch (error) {
          throw new MinikubeError("HOST_PATH_MISSING", `cannot read the CNI manifest: ${messageOf(error)}`, { cause: error });
        }
        await apply(node, kubectl, manifest);
      },
    };
  }
  switch (choice) {
    case "bridge":
      return {
        title: "bridge CNI",
        apply: async (node) => {
          if (config.Nodes.length > 1) throw new MinikubeError("GUEST_START", "bridge CNI is incompatible with multi-node clusters", { advice: "Use another one, for example --cni=kindnet" });
          await node.write([{ path: BRIDGE_FILE, content: `${BRIDGE}\n` }]);
        },
      };
    case "kindnet":
      return {
        title: "CNI",
        apply: async (node, kubectl) => {
          const image = await kindnetImage(node, repository);
          await apply(node, kubectl, renderTemplate(await readAsset("cni/kindnet.yaml"), { ImageName: image, PodCIDR: POD_CIDR, CNIConfDir: "/etc/cni/net.d" }));
        },
      };
    case "calico": {
      const image = (name: string): string => `${repository || "docker.io/calico"}/${name}:${CALICO_VERSION}`;
      return {
        title: "Calico",
        apply: async (node, kubectl) => apply(node, kubectl, renderTemplate(await readAsset("cni/calico.yaml"), {
          PodCIDR: POD_CIDR, DeploymentImageName: image("kube-controllers"), DaemonSetImageName: image("node"), BinaryImageName: image("cni"),
          LegacyPodDisruptionBudget: !atLeast(config.KubernetesConfig.KubernetesVersion, "v1.25.0"),
        })),
      };
    }
    case "flannel":
      return { title: "Flannel", apply: async (node, kubectl) => apply(node, kubectl, renderTemplate(await readAsset("cni/flannel.yaml"), { PodCIDR: POD_CIDR })) };
    case "cilium":
      return {
        title: "Cilium",
        apply: async (node, kubectl) => {
          await node.script("grep -q 'bpffs /sys/fs/bpf' /proc/mounts || mount bpffs -t bpf /sys/fs/bpf");
          await apply(node, kubectl, await ciliumManifest(config.KubernetesConfig.KubernetesVersion));
        },
      };
  }
}

/** Renders Cilium's manifest. Kubernetes before 1.30 does not know `appArmorProfile`. */
export async function ciliumManifest(version: string): Promise<string> {
  const manifest = renderTemplate(await readAsset("cni/cilium.yaml"), { PodSubnet: POD_CIDR });
  if (atLeast(version, "v1.30.0")) return manifest;
  return parseAllDocuments(manifest).map((document) => {
    if ("contents" in document && document.hasIn(["spec", "template", "spec", "securityContext", "appArmorProfile"])) document.deleteIn(["spec", "template", "spec", "securityContext", "appArmorProfile"]);
    return document.toString();
  }).join("---\n");
}

/**
 * The preloaded archives may hold an older kindnet than the manifest asks for. That one works
 * just as well, and it spares a download that fails without a connection.
 */
async function kindnetImage(node: NodeRunner, repository: string): Promise<string> {
  const wanted = kindnetName(repository);
  const present = await presentKindnets(node);
  return present.includes(wanted) ? wanted : present.at(-1) ?? wanted;
}

const kindnetName = (repository: string): string => `${repository || "docker.io/kindest"}/${KINDNET_IMAGE}`;

async function presentKindnets(node: NodeRunner): Promise<string[]> {
  const tags = await node.output("crictl --timeout=10s images 2>/dev/null | awk '$1 ~ /kindnetd$/ { print $1 \":\" $2 }' || true");
  return tags.split("\n").filter((tag) => /kindnetd:v\d/.test(tag)).sort();
}

/** The image that a node needs for the pod network and does not have. The archives for Docker come without one. */
export async function missingNetworkImage(config: ClusterConfig, node: NodeRunner): Promise<string | undefined> {
  if (choosePodNetwork(config) !== "kindnet" || (await presentKindnets(node)).length > 0) return undefined;
  return kindnetName(config.KubernetesConfig.ImageRepository);
}

/** Commands that get CNI files of the node image out of the way. */
export function defaultCniScript(config: ClusterConfig): string {
  const loopback = config.KubernetesConfig.ContainerRuntime === "crio"
    ? `find /etc/cni/net.d -maxdepth 1 -type f -name '*loopback.conf*' -not -name '*.mk_disabled' -exec mv {} {}.mk_disabled ';'`
    : `find /etc/cni/net.d -maxdepth 1 -type f -name '*loopback.conf*' -not -name '*.mk_disabled' -exec sh -c 'grep -q loopback "$1" && { grep -q name "$1" || sed -i "/\\"type\\": \\"loopback\\"/i \\ \\ \\ \\ \\"name\\": \\"loopback\\"," "$1"; } && sed -i "s|\\"cniVersion\\": \\".*\\"|\\"cniVersion\\": \\"1.0.0\\"|g" "$1"' _ {} ';'`;
  return `mkdir -p /etc/cni/net.d
${loopback} || true
find /etc/cni/net.d -maxdepth 1 -type f \\( -name '*bridge*' -o -name '*podman*' \\) -not -name '*.mk_disabled' -exec mv {} {}.mk_disabled ';' || true`;
}

