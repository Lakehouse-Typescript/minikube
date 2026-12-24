import { shellQuote } from "../util/exec.js";
import { Runtime, imageArgument, normalizeImage, type EnableOptions, type ImageBuildOptions, type NodeImage } from "./runtime.js";

const CONFIG = "/etc/containerd/config.toml";
const HOSTS = "/etc/containerd/certs.d";

/** Commands that write containerd's settings. The docker runtime needs them too, since dockerd runs on containerd. */
export function containerdScript(options: EnableOptions, pause: string, insecure: readonly string[], mirrors: readonly string[]): string {
  const registries = insecure.map((registry) => {
    const host = registry.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
    const url = /^https?:\/\//i.test(registry) ? registry : `http://${registry}`;
    return { folder: `${HOSTS}/${host}`, content: `server = "${url}"\n\n[host."${url}"]\n  skip_verify = true\n` };
  });
  if (mirrors.length > 0) {
    registries.push({
      folder: `${HOSTS}/docker.io`,
      content: `server = "https://registry-1.docker.io"\n${mirrors.map((mirror) => `\n[host."${mirror}"]\n  capabilities = ["pull", "resolve"]\n`).join("")}`,
    });
  }
  return `sed -i -r \\
  -e 's|^( *)sandbox_image = .*$|\\1sandbox_image = "${pause}"|' \\
  -e 's|^( *)restrict_oom_score_adj = .*$|\\1restrict_oom_score_adj = ${options.restrictOomScore}|' \\
  -e 's|^( *)SystemdCgroup = .*$|\\1SystemdCgroup = ${options.cgroupDriver === "systemd"}|' \\
  -e 's|"io.containerd.runtime.v1.linux"|"io.containerd.runc.v2"|g' \\
  -e 's|"io.containerd.runc.v1"|"io.containerd.runc.v2"|g' \\
  -e '/systemd_cgroup/d' \\
  -e 's|^( *)conf_dir = .*$|\\1conf_dir = "/etc/cni/net.d"|' \\
  -e '/^ *enable_unprivileged_ports = .*/d' \\
  -e 's|^( *)\\[plugins."io.containerd.grpc.v1.cri"\\]|&\\n\\1  enable_unprivileged_ports = true|' ${CONFIG}
rm -rf /etc/cni/net.mk
${registries.map(({ folder, content }) => `mkdir -p ${shellQuote(folder)}\nprintf %s ${shellQuote(content)} > ${shellQuote(`${folder}/hosts.toml`)}`).join("\n")}`;
}

/** containerd, which is the default. */
export class ContainerdRuntime extends Runtime {
  readonly name = "containerd";
  readonly title = "containerd";
  readonly style = "containerd";
  readonly logUnits = ["containerd"];
  protected readonly defaultSocket = "/run/containerd/containerd.sock";
  protected readonly runc = "runc --root /run/containerd/runc/k8s.io";

  protected enableScript(options: EnableOptions, pause: string): Promise<string> {
    return Promise.resolve(`${containerdScript(options, pause, this.config.InsecureRegistry ?? [], this.config.RegistryMirror ?? [])}
systemctl daemon-reload
systemctl unmask containerd 2>/dev/null || true
systemctl restart containerd`);
  }

  async version(): Promise<string> {
    const line = await this.node.output("containerd --version");
    return (line.split(" ")[2] ?? line).replace(/^v/, "").split("~")[0]!;
  }

  readonly loadCommand = "ctr -n=k8s.io images import --digests=false -";

  /**
   * Gets the layers of an image back. containerd drops them once they are unpacked, to save space, and can then
   * run the image, but not give it to anybody.
   */
  private async completeImage(name: string): Promise<void> {
    const reference = imageArgument(normalizeImage(name));
    const insecure = this.isInsecure(name) ? "--plain-http " : "";
    await this.node.script(`line=$(ctr -n=k8s.io images check ${shellQuote(`name==${JSON.stringify(reference)}`)} 2>/dev/null | tail -n +2) || true
case "$line" in "" | *" complete "*) exit 0 ;; esac
problem=$(ctr -n=k8s.io content fetch ${insecure}--hosts-dir ${HOSTS} ${shellQuote(reference.replace(/(:[^:/@]+)?(@.*)?$/, ""))}@"$(awk '{ print $3 }' <<<"$line")" 2>&1 >/dev/null) && exit 0
echo "containerd did not keep the layers of this image, and cannot download them again: $(tail -n 1 <<<"$problem")" >&2
exit 1`, { timeout: 600_000 });
  }

  async saveImage(name: string, onChunk: (chunk: Buffer) => void | Promise<void>): Promise<void> {
    await this.completeImage(name);
    await this.node.script(`ctr -n=k8s.io images export - ${shellQuote(imageArgument(normalizeImage(name)))}`, { onStdout: onChunk });
  }

  async tagImage(source: string, target: string): Promise<void> {
    await this.node.script(`ctr -n=k8s.io images tag --force ${shellQuote(imageArgument(normalizeImage(source)))} ${shellQuote(imageArgument(normalizeImage(target)))}`);
  }

  async pushImage(name: string): Promise<void> {
    await this.completeImage(name);
    const plain = this.isInsecure(name) ? "--plain-http " : "";
    await this.node.script(`ctr -n=k8s.io images push ${plain}${shellQuote(imageArgument(normalizeImage(name)))}`, { timeout: 600_000 });
  }

  protected override async removeTag(tag: string, image: NodeImage): Promise<void> {
    // The CRI removes the image with all its names.
    if (image.repoTags.length > 1) await this.node.script(`ctr -n=k8s.io images rm --sync ${shellQuote(tag)}`);
    else await super.removeTag(tag, image);
  }

  async buildImage(options: ImageBuildOptions): Promise<void> {
    const file = options.file ?? "Dockerfile";
    const folder = `${options.context}/${file}`.replace(/\/[^/]*$/, "");
    const output = `type=image${options.tag ? `,name=${normalizeImage(options.tag)}${options.push ? `,push=true${this.isInsecure(options.tag) ? ",registry.insecure=true" : ""}` : ""}` : ""}`;
    const args = [
      "buildctl", "build", "--frontend", "dockerfile.v0", "--local", `context=${options.context}`, "--local", `dockerfile=${folder}`,
      "--opt", `filename=${file.slice(file.lastIndexOf("/") + 1)}`, "--output", output, ...(options.options ?? []).map((option) => `--${option}`),
    ];
    await this.node.script(`systemctl start buildkit.service 2>/dev/null || systemctl start buildkit 2>/dev/null || true
env ${(options.environment ?? []).map(shellQuote).join(" ")} ${args.map(shellQuote).join(" ")} 2>&1`, { onStdout: (chunk) => options.onOutput?.(chunk) });
  }
}
