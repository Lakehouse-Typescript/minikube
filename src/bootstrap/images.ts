import { createReadStream } from "node:fs";
import type { ClusterConfig, NodeConfig } from "../config/types.js";
import { engineArch, type Downloader } from "../download/artifacts.js";
import { isMinikubeError, messageOf } from "../errors.js";
import { clusterImages } from "../kube/versions.js";
import type { NodeRunner } from "../node/runner.js";
import type { Reporter } from "../output/reporter.js";
import { normalizeImage, type Runtime } from "../runtime/index.js";
import { shellQuote } from "../util/exec.js";

const STORE = "/var/lib/minikube/image-store";

/** What {@link ensureImages} works with. */
export interface EnsureImagesOptions {
  config: ClusterConfig;
  node: NodeConfig;
  runner: NodeRunner;
  runtime: Runtime;
  downloader: Downloader;
  report: Reporter;
  /** Whether an archive from the internet may be used. */
  preload: boolean;
}

/**
 * Gives a node the images of its Kubernetes version. A new node has them already, but one that is
 * brought to another version does not. The node pulls them itself. When it cannot, they come from the
 * archive that is made for CRI-O. Podman can read that one without a daemon, whatever the runtime of
 * the node is, so the images that are on the node stay as they are.
 */
export async function ensureImages({ config, node, runner, runtime, downloader, report, preload }: EnsureImagesOptions): Promise<void> {
  const { KubernetesVersion: version, ImageRepository: repository } = config.KubernetesConfig;
  const needed = (await clusterImages(version, repository)).filter((image) => node.ControlPlane || /\/(kube-proxy|coredns|pause):/.test(image));
  const present = new Set((await runtime.images()).flatMap(({ repoTags }) => repoTags));
  const missing = needed.map(normalizeImage).filter((image) => !present.has(image));
  if (missing.length === 0) return;
  report.progress("pulling", `Pulling the images of Kubernetes ${version} for "${runner.name}" ...`);
  try {
    await runner.script(`printf '%s\\n' ${missing.map(shellQuote).join(" ")} | xargs -P 4 -n 1 sh -c 'crictl pull "$0" >/dev/null || exit 255'`, { timeout: 900_000 });
    return;
  } catch (error) {
    if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
    const archive = preload && repository === "" ? await downloader.preload(version, "crio", engineArch()) : undefined;
    if (!archive) {
      report.warning(`"${runner.name}" could not pull all images, so its kubelet will try again: ${messageOf(error)}`);
      return;
    }
    await unpackImages(runner, runtime, archive, missing);
  }
}

async function unpackImages(runner: NodeRunner, runtime: Runtime, archive: string, images: readonly string[]): Promise<void> {
  const podman = `podman --root ${STORE}/lib/containers/storage --runroot /run/minikube-image-store`;
  await runner.script(`
trap 'rm -rf ${STORE} /run/minikube-image-store' EXIT
rm -rf ${STORE}
mkdir -p ${STORE}
tar --xattrs --xattrs-include security.capability -I lz4 -C ${STORE} --exclude=lib/containers/storage/libpod --exclude=lib/minikube -xf -
names=
for name in ${images.map(shellQuote).join(" ")}; do ! ${podman} image exists "$name" || names="$names $name"; done
[ -z "$names" ] || ${podman} save --quiet --multi-image-archive --format docker-archive $names | ${runtime.loadCommand} >/dev/null`, { input: createReadStream(archive), timeout: 900_000 });
}
