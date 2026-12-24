import { MinikubeError } from "../errors.js";
import { readJsonAsset } from "../util/assets.js";
import { compareVersions, parseVersion, tryParseVersion } from "../util/semver.js";
import { DEFAULT_KUBERNETES_VERSION, NEWEST_KUBERNETES_VERSION, NO_KUBERNETES_VERSION } from "../version.js";

interface KubernetesTable {
  /** Known releases, newest first. */
  valid: string[];
  /** Tags of the images that have versions of their own, from the first release that uses them. */
  images: Record<string, { coredns: string; etcd: string; pause: string }>;
}

const REGISTRY = "registry.k8s.io";
const ALIYUN = "registry.cn-hangzhou.aliyuncs.com/google_containers";
const STORAGE_PROVISIONER_TAG = "v5";

/** Oldest release that the bundled kubeadm templates work with. */
export const OLDEST_POSSIBLE_VERSION = "v1.23.0";

const table = (): Promise<KubernetesTable> => readJsonAsset<KubernetesTable>("kubernetes.json");

/** Known Kubernetes releases, newest first. */
export async function knownVersions(): Promise<readonly string[]> {
  return (await table()).valid;
}

/** Turns what a user writes, such as `1.36`, `stable` or `v1.37.0`, into a full version. */
export async function resolveVersion(text: string | undefined): Promise<string> {
  const wanted = (text ?? "").trim();
  if (wanted === "" || wanted.toLowerCase() === "stable") return DEFAULT_KUBERNETES_VERSION;
  if (["latest", "newest"].includes(wanted.toLowerCase())) return NEWEST_KUBERNETES_VERSION;
  const plain = wanted.replace(/^v/, "");
  if (/^\d+\.\d+$/.test(plain)) {
    const latest = (await knownVersions()).find((version) => version.startsWith(`v${plain}.`) && !version.includes("-"));
    if (latest) return latest;
    throw new MinikubeError("MK_PATCH_NOT_FOUND", `Unable to detect the latest patch release for specified major.minor version v${plain}`, {
      advice: `Write the full version, such as --kubernetes-version=v${plain}.0. "minikube config defaults kubernetes-version" lists the known ones.`,
    });
  }
  if (!tryParseVersion(plain)) throw new MinikubeError("MK_USAGE", `Unable to parse "${wanted}": it is not a Kubernetes version. Use a form such as v1.37.0`);
  return `v${plain}`;
}

/** Name of an image in the registry, or in a mirror of it. */
export function kubernetesImage(repository: string, name: string, tag: string): string {
  return `${repository || REGISTRY}/${name}:${tag}`;
}

async function componentTags(version: string): Promise<{ coredns: string; etcd: string; pause: string }> {
  const { images } = await table();
  const { major, minor } = parseVersion(version);
  const candidates = Object.keys(images).sort(compareVersions);
  const same = candidates.filter((candidate) => candidate.startsWith(`v${major}.${minor}.`));
  const older = same.filter((candidate) => compareVersions(candidate, version) <= 0);
  const best = older.at(-1) ?? same[0] ?? candidates.at(-1)!;
  return images[best]!;
}

/** The pause image of a release. */
export async function pauseImage(version: string, repository = ""): Promise<string> {
  return kubernetesImage(repository, "pause", (await componentTags(version)).pause);
}

/** The images that a control plane of this release needs. */
export async function clusterImages(version: string, repository = ""): Promise<string[]> {
  if (version === NO_KUBERNETES_VERSION) return [];
  const tags = await componentTags(version);
  return [
    ...["kube-apiserver", "kube-controller-manager", "kube-scheduler", "kube-proxy"].map((name) => kubernetesImage(repository, name, version)),
    kubernetesImage(repository, "pause", tags.pause),
    kubernetesImage(repository, "etcd", tags.etcd),
    kubernetesImage(repository, repository === ALIYUN ? "coredns" : "coredns/coredns", tags.coredns),
    storageProvisionerImage(repository),
  ];
}

/** The image that serves the default storage class. */
export function storageProvisionerImage(repository = ""): string {
  const name = repository === ALIYUN ? "storage-provisioner" : "k8s-minikube/storage-provisioner";
  return `${repository || "gcr.io"}/${name}:${STORAGE_PROVISIONER_TAG}`;
}
