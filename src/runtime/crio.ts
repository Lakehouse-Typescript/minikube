import { shellQuote } from "../util/exec.js";
import { Runtime, imageArgument, type EnableOptions, type ImageBuildOptions } from "./runtime.js";

const CONFIG = "/etc/crio/crio.conf.d/02-crio.conf";

/** CRI-O, with podman for work on images. */
export class CrioRuntime extends Runtime {
  readonly name = "crio";
  readonly title = "CRI-O";
  readonly style = "crio";
  readonly logUnits = ["crio"];
  protected readonly defaultSocket = "/var/run/crio/crio.sock";
  // The node image makes crun the default; runc keeps its state in another folder.
  protected readonly runc = "$([ -d /run/crun ] && echo /usr/libexec/crio/crun --root /run/crun || echo runc)";

  protected enableScript(options: EnableOptions, pause: string): Promise<string> {
    const insecure = (this.config.InsecureRegistry ?? []).map((registry) => registry.replace(/^https?:\/\//i, ""));
    const mirrors = (this.config.RegistryMirror ?? []).map((mirror) => mirror.replace(/^https?:\/\//i, "").replace(/\/+$/, ""));
    const registries = [
      ...insecure.map((registry) => `[[registry]]\nlocation = "${registry}"\ninsecure = true\n`),
      ...(mirrors.length > 0 ? [`[[registry]]\nlocation = "docker.io"\n${mirrors.map((mirror) => `[[registry.mirror]]\nlocation = "${mirror}"\n`).join("")}`] : []),
    ].join("\n");
    return Promise.resolve(`sed -i 's|^.*pause_image = .*$|pause_image = "${pause}"|' ${CONFIG}
sed -i -e 's|^.*cgroup_manager = .*$|cgroup_manager = "${options.cgroupDriver}"|' -e '/conmon_cgroup = .*/d' ${CONFIG}
sed -i '/cgroup_manager = .*/a conmon_cgroup = "pod"' ${CONFIG}
rm -rf /etc/cni/net.mk
sed -i '/^ *"net.ipv4.ip_unprivileged_port_start=.*"/d' ${CONFIG}
grep -q "^ *default_sysctls" ${CONFIG} || sed -i '/conmon_cgroup = .*/a default_sysctls = \\[\\n\\]' ${CONFIG}
sed -i -r 's|^default_sysctls *= *\\[|&\\n  "net.ipv4.ip_unprivileged_port_start=0",|' ${CONFIG}
${registries ? `mkdir -p /etc/containers/registries.conf.d\nprintf %s ${shellQuote(registries)} > /etc/containers/registries.conf.d/50-minikube.conf` : "rm -f /etc/containers/registries.conf.d/50-minikube.conf"}
${options.restrictOomScore ? `mkdir -p /etc/systemd/system/crio.service.d\nprintf '[Service]\\nEnvironment="_CRIO_ROOTLESS=1"\\n' > /etc/systemd/system/crio.service.d/10-rootless.conf` : "rm -f /etc/systemd/system/crio.service.d/10-rootless.conf"}
systemctl daemon-reload
systemctl unmask crio 2>/dev/null || true
systemctl restart crio`);
  }

  async version(): Promise<string> {
    return (await this.node.output("crio --version 2>/dev/null | head -n 1")).replace("crio version ", "");
  }

  readonly loadCommand = "podman load";

  async saveImage(name: string, onChunk: (chunk: Buffer) => void | Promise<void>): Promise<void> {
    await this.node.script(`podman save ${shellQuote(imageArgument(name))}`, { onStdout: onChunk });
  }

  async tagImage(source: string, target: string): Promise<void> {
    await this.node.script(`podman tag ${shellQuote(imageArgument(source))} ${shellQuote(imageArgument(target))}`);
  }

  async pushImage(name: string): Promise<void> {
    await this.node.script(`podman push ${shellQuote(imageArgument(name))}`, { timeout: 600_000 });
  }

  async buildImage(options: ImageBuildOptions): Promise<void> {
    const args = [
      "podman", "build", ...(options.file ? ["-f", `${options.context}/${options.file}`] : []), ...(options.tag ? ["-t", options.tag] : []),
      options.context, ...(options.options ?? []).map((option) => `--${option}`), "--cgroup-manager=cgroupfs",
    ];
    await this.node.script(`env ${(options.environment ?? []).map(shellQuote).join(" ")} ${args.map(shellQuote).join(" ")} 2>&1
${options.tag && options.push ? `podman push ${shellQuote(imageArgument(options.tag))} 2>&1` : ""}`, { onStdout: (chunk) => options.onOutput?.(chunk) });
  }
}
