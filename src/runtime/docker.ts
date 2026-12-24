import { shellQuote } from "../util/exec.js";
import { containerdScript } from "./containerd.js";
import { Runtime, imageArgument, type EnableOptions, type ImageBuildOptions } from "./runtime.js";

/** Escapes a value for a systemd unit file. */
function unitValue(value: string): string {
  const escaped = value.replaceAll("%", "%%").replaceAll("$", "$$$$");
  return /[\s"'\\]/.test(escaped) ? `"${escaped.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"` : escaped;
}

/** Docker, which Kubernetes reaches through cri-dockerd. */
export class DockerRuntime extends Runtime {
  readonly name = "docker";
  readonly title = "Docker";
  readonly style = "docker";
  readonly logUnits = ["docker", "cri-docker"];
  protected readonly defaultSocket = "/var/run/cri-dockerd.sock";
  protected readonly runc = "runc --root /run/docker/runtime-runc/moby";

  /** The unit of dockerd, which also listens on TCP so that `docker-env` works. */
  serviceUnit(): string {
    const flags = [
      `--label ${unitValue(`provider=${this.config.Driver}`)}`,
      // Registries that run in the cluster rarely have certificates.
      ...[this.config.KubernetesConfig.ServiceCIDR, ...(this.config.InsecureRegistry ?? [])].map((registry) => `--insecure-registry ${unitValue(registry)}`),
      ...(this.config.RegistryMirror ?? []).map((mirror) => `--registry-mirror ${unitValue(mirror)}`),
      ...(this.config.DockerOpt ?? []).map((option) => unitValue(`--${option}`)),
    ];
    return `[Unit]
Description=Docker Application Container Engine
Documentation=https://docs.docker.com
After=network-online.target nss-lookup.target docker.socket firewalld.service containerd.service time-set.target
Wants=network-online.target containerd.service
Requires=docker.socket
StartLimitBurst=3
StartLimitIntervalSec=60

[Service]
Type=notify
Restart=always
${(this.config.DockerEnv ?? []).map((variable) => `Environment=${unitValue(variable)}\n`).join("")}
# A drop-in unit has to clear the command of the base unit before it can set its own.
ExecStart=
ExecStart=/usr/bin/dockerd -H tcp://0.0.0.0:2376 \\
	-H fd:// --containerd=/run/containerd/containerd.sock \\
	-H unix:///var/run/docker.sock \\
	--default-ulimit=nofile=1048576:1048576 \\
	--tlsverify \\
	--tlscacert /etc/docker/ca.pem \\
	--tlscert /etc/docker/server.pem \\
	--tlskey /etc/docker/server-key.pem ${flags.join(" ")}
ExecReload=/bin/kill -s HUP $MAINPID

LimitNOFILE=infinity
LimitNPROC=infinity
LimitCORE=infinity
TasksMax=infinity
TimeoutStartSec=0

# systemd must not move the control groups of the containers
Delegate=yes
KillMode=process
OOMScoreAdjust=-500

[Install]
WantedBy=multi-user.target
`;
  }

  protected async enableScript(options: EnableOptions, pause: string): Promise<string> {
    const gpu = ["all", "nvidia", "nvidia.com"].includes(this.config.GPUs);
    const daemon = {
      "exec-opts": [`native.cgroupdriver=${options.cgroupDriver}`],
      "log-driver": "json-file",
      "log-opts": { "max-size": "100m" },
      "storage-driver": "overlay2",
      ...(gpu && { "default-runtime": "nvidia", runtimes: { nvidia: { path: "/usr/bin/nvidia-container-runtime", runtimeArgs: [] } } }),
    };
    const networkPlugin = this.config.KubernetesConfig.NetworkPlugin || "cni";
    await this.node.write([
      { path: "/etc/docker/daemon.json", content: JSON.stringify(daemon) },
      { path: "/lib/systemd/system/docker.service", content: this.serviceUnit() },
      {
        path: "/etc/systemd/system/cri-docker.service.d/10-cni.conf",
        content: `[Service]\nExecStart=\nExecStart=/usr/bin/cri-dockerd --container-runtime-endpoint fd:// --pod-infra-container-image=${pause} --network-plugin=${networkPlugin} --hairpin-mode=hairpin-veth\n`,
      },
    ]);
    return `${containerdScript(options, pause, this.config.InsecureRegistry ?? [], [])}
systemctl daemon-reload
systemctl unmask containerd.service docker.service docker.socket cri-docker.service cri-docker.socket 2>/dev/null || true
systemctl restart containerd
systemctl enable docker.socket cri-docker.socket 2>/dev/null || true
systemctl stop cri-docker.socket cri-docker.service 2>/dev/null || true
systemctl reset-failed docker cri-docker 2>/dev/null || true
systemctl restart docker
systemctl restart cri-docker.socket
systemctl restart cri-docker.service`;
  }

  async version(): Promise<string> {
    return this.node.output("docker version --format '{{.Server.Version}}'");
  }

  readonly loadCommand = "docker load";

  async saveImage(name: string, onChunk: (chunk: Buffer) => void | Promise<void>): Promise<void> {
    await this.node.script(`docker save ${shellQuote(imageArgument(name))}`, { onStdout: onChunk });
  }

  async tagImage(source: string, target: string): Promise<void> {
    await this.node.script(`docker tag ${shellQuote(imageArgument(source))} ${shellQuote(imageArgument(target))}`);
  }

  async pushImage(name: string): Promise<void> {
    await this.node.script(`docker push ${shellQuote(imageArgument(name))}`, { timeout: 600_000 });
  }

  protected override async removeTag(tag: string): Promise<void> {
    await this.node.script(`docker rmi ${shellQuote(tag)}`);
  }

  async buildImage(options: ImageBuildOptions): Promise<void> {
    const args = [
      "docker", "build", ...(options.file ? ["-f", `${options.context}/${options.file}`] : []), ...(options.tag ? ["-t", options.tag] : []),
      ...(options.options ?? []).map((option) => `--${option}`), options.context,
    ];
    await this.node.script(`env ${(options.environment ?? []).map(shellQuote).join(" ")} ${args.map(shellQuote).join(" ")} 2>&1
${options.tag && options.push ? `docker push ${shellQuote(imageArgument(options.tag))} 2>&1` : ""}`, { onStdout: (chunk) => options.onOutput?.(chunk) });
  }

  // cri-dockerd has no runc state that matches CRI, so Docker itself pauses its containers.
  protected override listScript(filter: Parameters<Runtime["containers"]>[0]): string {
    if (!filter.state) return super.listScript(filter);
    const namespaces = filter.namespaces?.length ? `_(${filter.namespaces.join("|")})_` : "";
    return `docker ps --no-trunc --filter status=${filter.state} --filter 'name=k8s_.*${filter.name ?? ""}.*${namespaces}' --format '{{.ID}}'`;
  }

  override async pause(namespaces: readonly string[]): Promise<number> {
    return this.change({ namespaces, state: "running" }, "pause");
  }

  override async unpause(namespaces: readonly string[]): Promise<number> {
    return this.change({ namespaces, state: "paused" }, "unpause");
  }

  private async change(filter: Parameters<Runtime["containers"]>[0], verb: "pause" | "unpause"): Promise<number> {
    const ids = await this.containers(filter);
    if (ids.length > 0) await this.node.exec(["docker", verb, ...ids]);
    return ids.length;
  }
}
