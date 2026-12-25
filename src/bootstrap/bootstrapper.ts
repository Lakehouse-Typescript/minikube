import { stat } from "node:fs/promises";
import { podNetwork } from "../cni/index.js";
import type { MinikubeHome } from "../config/home.js";
import { controlPlanes, isHighlyAvailable, machineName, primaryNode, type ClusterConfig, type NodeConfig } from "../config/types.js";
import { engineArch, type Downloader } from "../download/artifacts.js";
import { CommandError, MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import type { KubeClient } from "../kube/client.js";
import { waitForApiServer, waitForSystemPods } from "../kube/health.js";
import { simpleKubeconfig } from "../kube/kubeconfig.js";
import type { NodeFile, NodeRunner } from "../node/runner.js";
import type { Reporter } from "../output/reporter.js";
import { CONTROL_PLANE_ALIAS, NODE_CERTS, type CertificateStore } from "../pki/certificates.js";
import type { Runtime } from "../runtime/index.js";
import { completeAll, retry } from "../util/async.js";
import { shellQuote } from "../util/exec.js";
import { atLeast, compareVersions } from "../util/semver.js";
import { listFiles } from "../util/walk.js";
import { MINIKUBE_VERSION, VERSION } from "../version.js";
import { binaryFolder, kubeVipManifest, kubeadmConfig, kubeadmFlags, kubeletUnits, type CgroupFacts } from "./config.js";
import { ensureImages } from "./images.js";

const KUBEADM_YAML = "/var/tmp/minikube/kubeadm.yaml";
const KUBECONFIG = "/var/lib/minikube/kubeconfig";
/** Exists while a control plane is made for the first time. */
const UNFINISHED = "/var/lib/minikube/.unfinished";
const INIT_TIMEOUT = 10 * 60_000;

const PREFLIGHT_IGNORED = [
  "DirAvailable--etc-kubernetes-manifests", "DirAvailable--var-lib-minikube", "DirAvailable--var-lib-minikube-etcd",
  "FileAvailable--etc-kubernetes-manifests-kube-scheduler.yaml", "FileAvailable--etc-kubernetes-manifests-kube-apiserver.yaml",
  "FileAvailable--etc-kubernetes-manifests-kube-controller-manager.yaml", "FileAvailable--etc-kubernetes-manifests-etcd.yaml",
  "Port-10250", "Swap", "NumCPU", "Mem", "SystemVerification", "FileContent--proc-sys-net-bridge-bridge-nf-call-iptables",
];

/** What a {@link Bootstrapper} needs. */
export interface BootstrapperOptions extends CgroupFacts {
  home: MinikubeHome;
  config: ClusterConfig;
  report: Reporter;
  certificates: CertificateStore;
  downloader: Downloader;
  /** Name or address of the computer with the container engine. */
  daemonHost: string;
  /** Whether archives with images may be downloaded. */
  preload: boolean;
  signal?: AbortSignal | undefined;
}

/** kubectl on a node, with the rights of an administrator. */
export function nodeKubectl(config: ClusterConfig): string {
  return `${binaryFolder(config.KubernetesConfig.KubernetesVersion)}/kubectl --kubeconfig=${KUBECONFIG}`;
}

/** Installs Kubernetes on nodes with kubeadm. */
export class Bootstrapper {
  private readonly version: string;

  constructor(private readonly options: BootstrapperOptions) {
    this.version = options.config.KubernetesConfig.KubernetesVersion;
  }

  private get kubeadm(): string {
    return `env PATH="${binaryFolder(this.version)}:$PATH" kubeadm`;
  }

  /** Puts everything on a node that the kubelet and kubeadm need. */
  async prepareNode(node: NodeConfig, runner: NodeRunner, runtime: Runtime, primary?: NodeRunner): Promise<void> {
    const { config, certificates, daemonHost, home } = this.options;
    const facts = { socket: runtime.socket.replace(/^unix:\/\//, ""), cgroupDriver: this.options.cgroupDriver, cgroupVersion: this.options.cgroupVersion };
    const isPrimary = node.ControlPlane && primaryNode(config)?.Name === node.Name;
    const { downloader, report, preload } = this.options;
    await completeAll([this.installBinaries(runner), ensureImages({ config, node, runner, runtime, downloader, report, preload })]);
    const units = kubeletUnits(config, node, facts);
    const files: NodeFile[] = [...units, ...(await certificates.nodeFiles(config, node, daemonHost))];
    const authorities = await certificates.extraAuthorities();
    files.push(...authorities);
    if (node.ControlPlane) {
      files.push({
        path: KUBECONFIG,
        content: simpleKubeconfig(node.Name || config.Name, `https://localhost:${node.Port}`, { ca: `${NODE_CERTS}/ca.crt`, cert: `${NODE_CERTS}/apiserver.crt`, key: `${NODE_CERTS}/apiserver.key` }),
        mode: 0o600,
      });
      if (isPrimary) files.push({ path: `${KUBEADM_YAML}.new`, content: await kubeadmConfig(config, node, facts), mode: 0o640 });
      else if (primary) files.push(...(await this.controlPlaneSecrets(primary)));
      if (isHighlyAvailable(config)) files.push(await this.kubeVip(runner, isPrimary));
    }
    const unitSums = `sha256sum ${units.map(({ path }) => shellQuote(path)).join(" ")} 2>/dev/null || true`;
    const before = await runner.output(unitSums);
    await runner.write(files);
    const restart = before !== await runner.output(unitSums);
    const planeIp = isHighlyAvailable(config) ? config.KubernetesConfig.APIServerHAVIP : primaryNode(config)!.IP;
    const links = authorities.map(({ path }) => {
      const name = path.slice(path.lastIndexOf("/") + 1);
      return `link_ca ${shellQuote(path)} ${shellQuote(`/etc/ssl/certs/${name}`)}`;
    });
    await runner.script(`
link_ca() {
  ln -fs "$1" "$2"
  hash=$(openssl x509 -hash -noout -in "$1" 2>/dev/null) || return 0
  [ -L "/etc/ssl/certs/$hash.0" ] || ln -fs "$2" "/etc/ssl/certs/$hash.0"
}
${links.join("\n")}
${hostAlias(planeIp, CONTROL_PLANE_ALIAS)}
${compareVersions(this.version, "v1.25.0") === 0 ? "sed -e 's/^search .$//' /etc/resolv.conf > /etc/kubelet-resolv.conf" : ""}
mkdir -p /etc/kubernetes/manifests /etc/kubernetes/addons /var/lib/minikube/etcd
systemctl daemon-reload
if [ -f ${NODE_CERTS}/apiserver-kubelet-client.crt ]; then
  for name in apiserver-etcd-client apiserver-kubelet-client etcd/server etcd/healthcheck-client etcd/peer front-proxy-client; do
    [ ! -f ${NODE_CERTS}/$name.crt ] || openssl x509 -noout -in ${NODE_CERTS}/$name.crt -checkend 86400 >/dev/null || expired=1
  done
  if [ -n "\${expired:-}" ] && [ -f ${KUBEADM_YAML} ]; then ${this.kubeadm} certs renew all --config ${KUBEADM_YAML} >/dev/null; fi
fi
if [ -f /var/lib/kubelet/config.yaml ]; then systemctl ${restart ? "restart" : "start"} kubelet; fi`, { timeout: 60_000 });
    await this.syncFiles(home, runner);
  }

  /** Copies the user's files from `~/.minikube/files` onto the node. */
  private async syncFiles(home: MinikubeHome, runner: NodeRunner): Promise<void> {
    const folder = home.join("files");
    const files = await listFiles(folder);
    await runner.write(await Promise.all(files.map(async (file) => ({ path: `/${file.relative}`, content: await file.read(), mode: (await stat(file.path)).mode & 0o777 }))));
  }

  /** Copies kubeadm, kubectl and the kubelet onto a node, unless a preloaded archive brought them. */
  private async installBinaries(runner: NodeRunner): Promise<void> {
    const folder = binaryFolder(this.version);
    if (await runner.succeeds(`cd ${folder} && [ -x kubeadm ] && [ -x kubectl ] && [ -x kubelet ]`)) return;
    const { downloader, config } = this.options;
    const paths = await completeAll((["kubeadm", "kubectl", "kubelet"] as const).map((name) => downloader.binary(name, this.version, "linux", engineArch(), config.BinaryMirror)));
    await runner.script(`mkdir -p ${folder}`);
    for (const path of paths) await runner.engine.run(["cp", path, `${runner.name}:${folder}/`]);
    await runner.script(`chown root:root ${folder}/* && chmod 0755 ${folder}/*`);
  }

  /** Keys that all control planes of a cluster share. */
  private async controlPlaneSecrets(primary: NodeRunner): Promise<NodeFile[]> {
    const names = [["sa.pub", 0o644], ["sa.key", 0o600], ["front-proxy-ca.crt", 0o644], ["front-proxy-ca.key", 0o600], ["etcd/ca.crt", 0o644], ["etcd/ca.key", 0o600]] as const;
    return Promise.all(names.map(async ([name, mode]) => {
      const content = await primary.read(`${NODE_CERTS}/${name}`);
      if (content === undefined) throw new MinikubeError("GUEST_CERT", `${name} is missing on ${primary.name}`);
      return { path: `${NODE_CERTS}/${name}`, content, mode };
    }));
  }

  private async kubeVip(runner: NodeRunner, isPrimary: boolean): Promise<NodeFile> {
    const { config } = this.options;
    const mode = config.KubernetesConfig.ExtraOptions?.find((option) => option.Component === "kube-proxy" && option.Key === "mode")?.Value;
    const loadBalance = mode !== "ipvs" && (await runner.succeeds("grep -q '^ip_vs ' /proc/modules"));
    // Until the first control plane is up, only super-admin.conf has the rights that kube-vip needs.
    const fresh = isPrimary && atLeast(this.version, "v1.29.0") && !(await runner.exists("/etc/kubernetes/admin.conf"));
    return {
      path: "/etc/kubernetes/manifests/kube-vip.yaml",
      content: await kubeVipManifest(config, { adminConf: fresh ? "/etc/kubernetes/super-admin.conf" : "/etc/kubernetes/admin.conf", loadBalance }),
      mode: 0o600,
    };
  }

  /** Starts the first control plane: brings an existing one back, or makes a new one. */
  async startControlPlane(runner: NodeRunner, runtime: Runtime, client: KubeClient): Promise<"created" | "restarted"> {
    await runtime.unpause(["kube-system"]).catch(() => 0);
    // A missing kubelet config can be repaired. An existing etcd member holds the user's cluster, unless its first start was cut short.
    const state = await runner.output(`if [ -e ${UNFINISHED} ]; then echo unfinished; elif [ -d /var/lib/minikube/etcd/member ]; then echo existing; fi`);
    if (state === "existing") {
      await this.restart(runner, runtime, client);
      return "restarted";
    }
    if (state === "unfinished") await this.reset(runner, runtime);
    await runner.script(`cp ${KUBEADM_YAML}.new ${KUBEADM_YAML}
touch ${UNFINISHED}`);
    try {
      await this.init(runner);
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED") || isPermanent(error)) throw error;
      this.options.report.problem("conflict", `initialization failed, will try again: ${messageOf(error)}`);
      await this.reset(runner, runtime);
      await this.init(runner);
    }
    await this.applyNetwork(runner, true);
    const primary = primaryNode(this.options.config)!;
    await completeAll([
      this.grantSystemAccounts(runner),
      this.labelNode(primary, runner),
      runner.script(`pid=$(pgrep kube-apiserver) && { grep -q '^-' /proc/$pid/oom_adj || echo -10 > /proc/$pid/oom_adj; }`, { allowFailure: true }),
    ]);
    if (isHighlyAvailable(this.options.config)) {
      // The rights of admin.conf work from here on.
      await runner.script("sed -i 's|/etc/kubernetes/super-admin.conf|/etc/kubernetes/admin.conf|' /etc/kubernetes/manifests/kube-vip.yaml");
    }
    await runner.script(`rm -f ${UNFINISHED}`);
    return "created";
  }

  private async init(runner: NodeRunner): Promise<void> {
    const { config, report } = this.options;
    const flags = kubeadmFlags(config);
    const ignored = [PREFLIGHT_IGNORED.join(","), flags["ignore-preflight-errors"]].filter(Boolean).join(",");
    delete flags["ignore-preflight-errors"];
    const extra = Object.entries(flags).map(([name, value]) => shellQuote(`--${name}=${value}`)).join(" ");
    const steps = [
      ["[certs]", "Generating certificates", "Generating certificates and keys ..."],
      ["[control-plane]", "Booting control plane", "Booting up control plane ..."],
      ["[bootstrap-token]", "Configuring RBAC rules", "Configuring RBAC rules ..."],
    ] as const;
    let next = 0;
    let output = "";
    let seen = 0;
    try {
      await runner.script(`${this.staleConfigScript()}
${this.kubeadm} init --config ${KUBEADM_YAML} ${extra} --ignore-preflight-errors=${shellQuote(ignored)} 2>&1`, {
        timeout: INIT_TIMEOUT,
        onStdout: (chunk) => {
          output += chunk.toString();
          for (let step = steps[next]; step; step = steps[next]) {
            const at = output.indexOf(step[0], seen);
            if (at === -1) break;
            seen = at;
            next++;
            report.reach(step[1], "subStep", step[2]);
          }
        },
      });
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      const problems = output.split("\n").filter((line) => /error|fail|\[WARNING|not |timed out/i.test(line)).slice(-15).join("\n");
      throw new MinikubeError("GUEST_START", `kubeadm init: ${error.status === undefined ? error.message.split("\n")[0]! : `exit status ${error.status}`}\n${problems || output.slice(-2000)}`, {
        cause: error, advice: `Look for the cause in the logs: minikube logs -p ${config.Name}`,
      });
    }
  }

  /** Removes kubeconfig files that point to another address of the control plane. */
  private staleConfigScript(): string {
    const endpoint = `https://${CONTROL_PLANE_ALIAS}:${this.options.config.APIServerPort}`;
    return `for name in admin kubelet controller-manager scheduler; do
  grep -qs '${endpoint}' /etc/kubernetes/$name.conf || rm -f /etc/kubernetes/$name.conf
done`;
  }

  private async restart(runner: NodeRunner, runtime: Runtime, client: KubeClient): Promise<void> {
    const { config, signal, report } = this.options;
    if (await runner.succeeds(`test -f /var/lib/kubelet/kubeadm-flags.env && test -f /var/lib/kubelet/config.yaml && diff -q ${KUBEADM_YAML} ${KUBEADM_YAML}.new >/dev/null`)) return;
    report.info("restarting", "The configuration of the cluster has changed, so its control plane is set up again ...");
    // A kubelet that still runs would start the old API server again, which then keeps the port from the new one.
    await runner.script("systemctl stop kubelet", { timeout: 120_000 });
    await runtime.stopContainers(["kube-system"]).catch(() => undefined);
    // Start kubelet last so it sees one generation of static pods and mounts the right etcd volumes.
    const phase = (name: string): string => `run_twice ${this.kubeadm} init phase ${name} --config ${KUBEADM_YAML}.new`;
    await runner.script(`
run_twice() { "$@" >/tmp/kubeadm.log 2>&1 || "$@" >/tmp/kubeadm.log 2>&1 || { cat /tmp/kubeadm.log >&2; return 1; }; }
${this.staleConfigScript()}
${["certs all", "kubeconfig all", "control-plane all", "etcd local", "kubelet-start"].map(phase).join("\n")}`, { timeout: 180_000 });
    await waitForApiServer(client, this.version, { timeout: 360_000, signal });
    await this.applyNetwork(runner, false);
    await waitForSystemPods(client, { timeout: 360_000, signal });
    // Nodes that join or upgrade later read what is stored in the cluster.
    await runner.script(phase("upload-config all").replace("run_twice ", ""), { timeout: 120_000 });
    const skipProxy = config.KubernetesConfig.ExtraOptions?.some((option) => option.Component === "kubeadm" && option.Key === "skip-phases" && option.Value.includes("addon/kube-proxy"));
    await retry(() => runner.script(phase(`addon ${skipProxy ? "coredns" : "all"}`).replace("run_twice ", "")), { timeout: 30_000, signal });
    // Only now, so that a start that was cut short is done again.
    await runner.script(`cp ${KUBEADM_YAML}.new ${KUBEADM_YAML}`);
  }

  /** Brings a node that is part of the cluster to the version of the cluster. The primary control plane has it already. */
  async upgrade(node: NodeConfig, runner: NodeRunner): Promise<void> {
    const marker = "/var/lib/minikube/.upgraded";
    const outdated = node.ControlPlane
      ? `! grep -qE 'image: .*/kube-apiserver:${this.version}$' /etc/kubernetes/manifests/kube-apiserver.yaml`
      : `[ "$(cat ${marker} 2>/dev/null)" != ${this.version} ]`;
    try {
      await runner.script(`if ${outdated}; then
  ${this.kubeadm} upgrade node --ignore-preflight-errors=all 2>&1
  systemctl restart kubelet
fi
echo ${this.version} > ${marker}`, { timeout: 360_000 });
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
      throw new MinikubeError("GUEST_NODE_START", `${runner.name} could not be brought to Kubernetes ${this.version}: ${messageOf(error)}`, { cause: error });
    }
  }

  /** Undoes what kubeadm did on a node. */
  async reset(runner: NodeRunner, runtime: Runtime): Promise<void> {
    // The kubeadm of a start that was cut short may still be at work.
    await runner.script(`pkill -x kubeadm; ${this.kubeadm} reset --force --cri-socket=${runtime.endpoint} 2>&1
systemctl stop --force kubelet || true`, { allowFailure: true, timeout: 180_000 });
  }

  /** Sets up the pod network. */
  async applyNetwork(runner: NodeRunner, firstTime: boolean): Promise<void> {
    const { config, report, signal } = this.options;
    const network = podNetwork(config);
    if (!network) return;
    const message = `Configuring ${network.title} (Container Networking Interface) ...`;
    if (firstTime) report.reach("Configuring CNI", "cni", message);
    else report.info("cni", message);
    await retry(() => network.apply(runner, nodeKubectl(config)), {
      timeout: 60_000, interval: 500, signal, retryable: (error) => !isMinikubeError(error, "HOST_PATH_MISSING", "GUEST_START"),
    });
  }

  /** Lets pods in kube-system that use the default account administer the cluster. The bundled addons count on it. */
  private async grantSystemAccounts(runner: NodeRunner): Promise<void> {
    await retry(() => runner.script(`${nodeKubectl(this.options.config)} create clusterrolebinding minikube-rbac --clusterrole=cluster-admin --serviceaccount=kube-system:default 2>&1 | grep -E 'created|AlreadyExists|already exists'`), {
      timeout: 60_000, signal: this.options.signal,
    });
  }

  /** Marks a node with the cluster it belongs to. */
  async labelNode(node: NodeConfig, primary: NodeRunner): Promise<void> {
    const { config, signal } = this.options;
    const now = new Date();
    const two = (value: number): string => String(value).padStart(2, "0");
    const stamp = `${now.getFullYear()}_${two(now.getMonth() + 1)}_${two(now.getDate())}T${two(now.getHours())}_${two(now.getMinutes())}_${two(now.getSeconds())}`;
    const name = machineName(config, node);
    const labels = {
      updated_at: stamp, version: MINIKUBE_VERSION, commit: `minikube-${VERSION}`, name: config.Name, primary: String(primaryNode(config)?.Name === node.Name),
    };
    const kubectl = nodeKubectl(config);
    const text = Object.entries(labels).map(([key, value]) => `minikube.k8s.io/${key}=${value}`).join(" ");
    const untaint = node.ControlPlane && primaryNode(config)?.Name !== node.Name ? `\n${kubectl} taint nodes ${name} node-role.kubernetes.io/control-plane:NoSchedule- 2>&1 | grep -E 'untainted|not found'` : "";
    await retry(() => primary.script(`${kubectl} label --overwrite nodes ${name} ${text} >/dev/null${untaint}`), { timeout: 60_000, interval: 500, signal });
  }

  /** Makes the command that lets other nodes join. */
  async joinCommand(primary: NodeRunner, runtime: Runtime): Promise<string> {
    const output = await retry(() => primary.output(`${this.kubeadm} token create --print-join-command --ttl=1h`), { timeout: 60_000, interval: 1000, signal: this.options.signal })
      .catch((error: unknown) => {
        if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
        throw new MinikubeError("GUEST_NODE_ADD", `${primary.name} gave no token to join the cluster with: ${messageOf(error)}`, { cause: error, advice: `Look for the cause in the logs: minikube logs -p ${this.options.config.Name}` });
      });
    const args = /kubeadm join (.+)/.exec(output)?.[1]?.trim();
    if (!args) throw new MinikubeError("GUEST_NODE_ADD", `kubeadm gave no join command: ${output}`);
    return `${this.kubeadm} join ${args} --ignore-preflight-errors=all --cri-socket=${runtime.endpoint}`;
  }

  /** Lets a prepared node join the cluster. */
  async join(node: NodeConfig, runner: NodeRunner, runtime: Runtime, primary: NodeRunner, command: string): Promise<void> {
    const { config, signal } = this.options;
    const plane = node.ControlPlane ? ` --control-plane --apiserver-advertise-address=${node.IP} --apiserver-bind-port=${node.Port}` : "";
    try {
      await retry(async (attempt) => {
        if (attempt > 1) await this.reset(runner, runtime);
        await runner.script(`${command} --node-name=${machineName(config, node)}${plane} 2>&1
systemctl daemon-reload && systemctl enable kubelet 2>/dev/null && systemctl start kubelet
echo ${this.version} > /var/lib/minikube/.upgraded`, { timeout: 300_000 });
      }, { timeout: 180_000, interval: 5_000, maxInterval: 10_000, signal });
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
      throw new MinikubeError("GUEST_NODE_ADD", `${machineName(config, node)} could not join the cluster: ${messageOf(error)}`, { cause: error });
    }
    await this.labelNode(node, primary);
  }

  /** Teaches the DNS of the cluster the name of this computer, and settles for one DNS server. */
  async configureDns(runner: NodeRunner, hostIp: string): Promise<void> {
    const { config, signal } = this.options;
    const kubectl = `${nodeKubectl(config)} -n kube-system`;
    await retry(async () => {
      const map = JSON.parse(await runner.output(`${kubectl} get configmap coredns -o json`)) as { data: Record<string, string> };
      const before = map.data["Corefile"] ?? "";
      const after = editCorefile(before, hostIp, !config.DisableCoreDNSLog);
      if (after === before) return;
      map.data["Corefile"] = after;
      await runner.script(`${kubectl} replace -f -`, { input: JSON.stringify(map) });
    }, { timeout: 60_000, interval: 500, signal });
    if (!config.DisableOptimizations && !isHighlyAvailable(config)) {
      await retry(() => runner.script(`${kubectl} scale deployment coredns --replicas=1`), { timeout: 30_000, interval: 500, signal });
    }
  }

  /** Reports whether more than one control plane is wanted. */
  get highlyAvailable(): boolean {
    return controlPlanes(this.options.config).length > 1;
  }
}

/** Adds `host.minikube.internal` to a CoreDNS configuration and turns query logs on or off. */
export function editCorefile(corefile: string, hostIp: string, log: boolean): string {
  let lines = corefile.split("\n");
  if (!corefile.includes("host.minikube.internal")) {
    const hosts = lines.findIndex((line) => /^\s*hosts\b.*\{/.test(line));
    const forward = lines.findIndex((line) => /^\s*forward \. /.test(line));
    if (hosts !== -1) lines.splice(hosts + 1, 0, `       ${hostIp} host.minikube.internal`);
    else if (forward !== -1) lines.splice(forward, 0, "    hosts {", `       ${hostIp} host.minikube.internal`, "       fallthrough", "    }");
  }
  const hasLog = lines.some((line) => /^\s*log\s*$/.test(line));
  if (!log) lines = lines.filter((line) => !/^\s*log\s*$/.test(line));
  else if (!hasLog) {
    const errors = lines.findIndex((line) => /^\s*errors\s*$/.test(line));
    if (errors !== -1) lines.splice(errors, 0, "    log");
  }
  return lines.join("\n");
}

/** Shell commands that give a name an address in `/etc/hosts`. The file is a mount, so it is written in place. */
export function hostAlias(ip: string, name: string): string {
  return `if ! grep -qxF ${shellQuote(`${ip}\t${name}`)} /etc/hosts; then
  { grep -v '\t${name.replaceAll(".", "\\.")}$' /etc/hosts || true; printf '%s\\t%s\\n' ${shellQuote(ip)} ${shellQuote(name)}; } > /tmp/hosts.$$
  cat /tmp/hosts.$$ > /etc/hosts; rm -f /tmp/hosts.$$
fi`;
}

/** Failures that a second try cannot mend. */
function isPermanent(error: unknown): boolean {
  return /unknown (flag|phase)|could not interpret|strict decoding error|unmarshal|not a valid|cgroups? v1/i.test(messageOf(error));
}

