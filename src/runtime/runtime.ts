import type { Readable } from "node:stream";
import type { ClusterConfig, ContainerRuntime } from "../config/types.js";
import { CommandError, MinikubeError } from "../errors.js";
import { pauseImage } from "../kube/versions.js";
import type { NodeRunner } from "../node/runner.js";
import type { Style } from "../output/styles.js";
import { assertPlainWord, shellQuote } from "../util/exec.js";

/** An image in a node. The field names are those of `minikube image ls --format=json`. */
export interface NodeImage {
  /** Digest of the image configuration, as the runtime writes it: containerd puts `sha256:` in front. */
  id: string;
  /** Names with a digest. */
  repoDigests: string[];
  /** Names with a tag. */
  repoTags: string[];
  /** Size in bytes, as text. */
  size: string;
}

/** Which containers to list. */
export interface ContainerFilter {
  /** Part of the container name. */
  name?: string;
  /** Only containers of pods in these namespaces. */
  namespaces?: readonly string[];
  /** Only containers in this state. */
  state?: "running" | "paused";
}

/** How to build an image. */
export interface ImageBuildOptions {
  /** Folder on the node that holds the build context. */
  context: string;
  /** Dockerfile, inside the context. */
  file?: string;
  tag?: string;
  push?: boolean;
  environment?: readonly string[];
  /** Extra options for the builder, without the leading dashes. */
  options?: readonly string[];
  onOutput?: (chunk: Buffer) => void;
}

/** Settings for {@link Runtime.enable}. */
export interface EnableOptions {
  cgroupDriver: "systemd" | "cgroupfs";
  /** Leave the OOM score of containers alone, for environments that do not allow to lower it. */
  restrictOomScore: boolean;
}

const RUNTIME_UNITS: Record<ContainerRuntime, readonly string[]> = {
  containerd: ["containerd"],
  crio: ["crio"],
  docker: ["cri-docker.socket", "cri-docker.service", "docker.socket", "docker.service"],
};

/** Path of crictl, with a limit on how long it may take. */
export const CRICTL = "crictl --timeout=10s";

/** The container runtime inside one node. */
export abstract class Runtime {
  /** Name in settings and options. */
  abstract readonly name: ContainerRuntime;
  /** Name for people. */
  abstract readonly title: string;
  /** Style of messages about it. */
  abstract readonly style: Style;
  protected abstract readonly defaultSocket: string;
  /** Command that shows and changes the state of the containers, below the CRI. */
  protected abstract readonly runc: string;

  constructor(protected readonly node: NodeRunner, protected readonly config: ClusterConfig) {}

  /** Path of the CRI socket. */
  get socket(): string {
    return this.config.KubernetesConfig.CRISocket || this.defaultSocket;
  }

  /** The CRI socket as a URL. */
  get endpoint(): string {
    return this.socket.startsWith("unix://") ? this.socket : `unix://${this.socket}`;
  }

  /** Script that configures and starts the runtime. */
  protected abstract enableScript(options: EnableOptions, pause: string): Promise<string>;

  /** Version of the runtime. */
  abstract version(): Promise<string>;

  /** Name of the systemd units whose logs matter. */
  abstract readonly logUnits: readonly string[];

  /** Turns the other runtimes off, configures this one and waits until it answers. */
  async enable(options: EnableOptions): Promise<void> {
    const pause = await pauseImage(this.config.KubernetesConfig.KubernetesVersion, this.config.KubernetesConfig.ImageRepository);
    const others = (Object.keys(RUNTIME_UNITS) as ContainerRuntime[]).filter((name) => name !== this.name && !(this.name === "docker" && name === "containerd"));
    const disable = others.flatMap((name) => RUNTIME_UNITS[name]).map((unit) => `${unit}${/\.(socket|service)$/.test(unit) ? "" : ".service"}`);
    // dockerd uses containerd. Without it, a dockerd that has just begun to start would not react to a stop for minutes, so it goes first.
    const [first, then] = [disable.filter((unit) => unit.includes("docker")), disable.filter((unit) => !unit.includes("docker"))];
    const script = `
stop_units() { timeout 20 systemctl stop --force "$@" 2>/dev/null || systemctl kill --signal=KILL "$@" 2>/dev/null || true; }
${[first, then].filter((units) => units.length > 0).map((units) => `stop_units ${units.join(" ")}`).join("\n")}
systemctl disable ${disable.join(" ")} 2>/dev/null || true
systemctl mask ${disable.filter((unit) => unit.startsWith("docker") || unit.startsWith("cri-docker")).join(" ") || "none.service"} 2>/dev/null || true
printf 'runtime-endpoint: ${this.endpoint}\\n' > /etc/crictl.yaml
sysctl -n net.bridge.bridge-nf-call-iptables >/dev/null 2>&1 || modprobe br_netfilter 2>/dev/null || true
echo 1 > /proc/sys/net/ipv4/ip_forward
${await this.enableScript(options, pause)}
for attempt in $(seq 240); do
  if [ -S '${this.socket}' ] && ${CRICTL} version >/dev/null 2>&1; then exit 0; fi
  sleep 0.25
done
echo "no answer on ${this.socket}" >&2
systemctl status --no-pager --lines=20 ${this.logUnits.join(" ")} >&2 || true
exit 1`;
    try {
      await this.node.script(script, { timeout: 180_000 });
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      throw new MinikubeError("RUNTIME_ENABLE", `Failed to start ${this.title} on ${this.node.name}: ${error.message}`, { cause: error, advice: `Look at the log: minikube logs -p ${this.config.Name}` });
    }
  }

  // --- images -----------------------------------------------------------------------------

  /** Lists images. */
  async images(): Promise<NodeImage[]> {
    const { stdout } = await this.node.script(`${CRICTL} images --output json`);
    const { images = [] } = JSON.parse(stdout) as { images?: { id: string; repoTags?: string[]; repoDigests?: string[]; size: string }[] };
    return images.map((image) => ({ id: image.id, repoDigests: image.repoDigests ?? [], repoTags: (image.repoTags ?? []).map(normalizeImage), size: image.size }));
  }

  /** Reports whether all images are there. */
  async hasImages(names: readonly string[]): Promise<boolean> {
    const tags = new Set((await this.images()).flatMap((image) => image.repoTags.map(normalizeImage)));
    return names.every((name) => tags.has(normalizeImage(name)));
  }

  /** Command that loads the images of a `docker save` archive from its standard input. */
  abstract readonly loadCommand: string;

  /** Loads the images of a `docker save` archive. */
  async loadImages(archive: Readable): Promise<void> {
    await this.node.script(this.loadCommand, { input: archive, timeout: 600_000 });
  }

  /** Streams an archive with an image. */
  abstract saveImage(name: string, onChunk: (chunk: Buffer) => void | Promise<void>): Promise<void>;
  /** Gives an image another name. */
  abstract tagImage(source: string, target: string): Promise<void>;
  /** Uploads an image to its registry. */
  abstract pushImage(name: string): Promise<void>;
  /** Builds an image from a folder on the node. */
  abstract buildImage(options: ImageBuildOptions): Promise<void>;

  /** Downloads an image from its registry. */
  async pullImage(name: string): Promise<void> {
    await this.node.script(`crictl pull -- ${shellQuote(imageArgument(name))}`, { timeout: 600_000 });
  }

  /** Removes a name of an image, and the image when that was its last one. An ID removes the image with all names. */
  async removeImage(name: string): Promise<void> {
    imageArgument(name);
    const images = await this.images();
    const names = [name, normalizeImage(name), `localhost/${name.replace(/^localhost\//, "")}`];
    for (const image of images) {
      const tag = image.repoTags.find((candidate) => names.includes(candidate));
      if (tag !== undefined) return this.removeTag(tag, image);
    }
    const id = name.replace(/^sha256:/, "");
    const image = images.find((candidate) => candidate.repoDigests.includes(name) || (/^[0-9a-f]{12,64}$/.test(id) && candidate.id.replace(/^sha256:/, "").startsWith(id)));
    if (!image) throw new MinikubeError("GUEST_IMAGE_REMOVE", `no such image: ${name}`);
    await this.node.script(`crictl rmi ${shellQuote(image.id)}`);
  }

  /** Removes one name of an image. */
  protected async removeTag(tag: string, _image: NodeImage): Promise<void> {
    await this.node.script(`crictl rmi ${shellQuote(tag)}`);
  }

  /** Reports whether an image comes from a registry that is used without TLS checks. */
  protected isInsecure(name: string): boolean {
    return (this.config.InsecureRegistry ?? []).some((registry) => name.startsWith(`${registry.replace(/^https?:\/\//, "")}/`));
  }

  // --- containers -------------------------------------------------------------------------

  /** Script that prints the IDs of containers, one per line. */
  protected listScript(filter: ContainerFilter): string {
    const base = `${CRICTL} ps -a --quiet${filter.name ? ` --name=${shellQuote(filter.name)}` : ""}`;
    const list = filter.namespaces?.length
      ? filter.namespaces.map((namespace) => `${base} --label io.kubernetes.pod.namespace=${assertPlainWord(namespace, "namespace")}`).join("; ")
      : base;
    if (!filter.state) return `{ ${list}; } | sort -u`;
    return `comm -12 <({ ${list}; } | sort -u) <(${this.runc} list | awk '$3 == "${filter.state}" { print $1 }' | sort -u)`;
  }

  /** IDs of the containers that match. */
  async containers(filter: ContainerFilter): Promise<string[]> {
    return (await this.node.output(this.listScript(filter))).split("\n").filter(Boolean);
  }

  /** Freezes containers. Gives back how many there were. */
  async pause(namespaces: readonly string[]): Promise<number> {
    return this.forEach({ namespaces, state: "running" }, `${this.runc} pause "$id"`);
  }

  /** Thaws containers. Gives back how many there were. */
  async unpause(namespaces: readonly string[]): Promise<number> {
    return this.forEach({ namespaces, state: "paused" }, `${this.runc} resume "$id"`);
  }

  private async forEach(filter: ContainerFilter, command: string): Promise<number> {
    const output = await this.node.output(`ids=$(${this.listScript(filter)})
count=0
for id in $ids; do ${command} >&2; count=$((count + 1)); done
echo "$count"`);
    return Number(output);
  }

  /** Stops the containers of some namespaces. */
  async stopContainers(namespaces: readonly string[]): Promise<void> {
    await this.node.script(`ids=$(${this.listScript({ namespaces })}); if [ -n "$ids" ]; then xargs -n 1 -P 16 crictl stop --timeout=10 <<<"$ids" >/dev/null; fi`, { timeout: 120_000 });
  }

  /** Command that prints the log of a container. */
  logCommand(id: string, lines: number, follow = false): string {
    return `crictl logs ${lines > 0 ? `--tail ${lines} ` : ""}${follow ? "--follow " : ""}${assertPlainWord(id, "container ID")}`;
  }
}

/** Checks a name that goes to a command as an argument. */
export function imageArgument(name: string): string {
  if (name === "" || name.startsWith("-") || /[\s\0]/.test(name)) throw new MinikubeError("MK_USAGE", `invalid image name ${JSON.stringify(name)}`);
  return name;
}

/** Writes an image name in full: `nginx` becomes `docker.io/library/nginx:latest`. */
export function normalizeImage(name: string): string {
  const [first, ...rest] = name.split("/");
  const hasRegistry = rest.length > 0 && (/[.:]/.test(first!) || first === "localhost");
  const path = hasRegistry ? name : rest.length > 0 ? `docker.io/${name}` : `docker.io/library/${name}`;
  return /[:@][^/]*$/.test(path) ? path : `${path}:latest`;
}
