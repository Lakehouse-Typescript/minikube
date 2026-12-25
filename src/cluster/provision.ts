import { mkdir, readFile } from "node:fs/promises";
import { nodeNumber, isHighlyAvailable, machineName, primaryNode, type ClusterConfig, type NodeConfig } from "../config/types.js";
import { engineArch } from "../download/artifacts.js";
import { CommandError, MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import type { NodeRunner } from "../node/runner.js";
import type { Engine } from "../oci/engine.js";
import { createRsaKey, sshPublicKey } from "../pki/x509.js";
import { sleep } from "../util/async.js";
import { readIfExists, writeFileAtomic } from "../util/fs.js";
import { addressAt, contains, ipToNumber, type Network4 } from "../util/net.js";
import type { Context } from "./context.js";

/** Ports that each node publishes on this computer: SSH, dockerd, the registry addon and the auto-pause proxy. */
const NODE_PORTS = [22, 2376, 5000, 32443];
const PROXY_VARIABLES = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"];

/** Files that have to be there before a node can be made. */
export interface NodeMaterial {
  /** Name to run the node image by. */
  image: string;
  /** Archive with the images of the Kubernetes release, if there is one. */
  preload: string | undefined;
}

/** Role of a node, for messages. */
export function roleOf(config: ClusterConfig, node: NodeConfig): string {
  if (!node.ControlPlane) return "worker";
  return primaryNode(config)?.Name === node.Name ? "primary control-plane" : "control-plane";
}

/** Gives all nodes of a cluster their addresses. Nodes that have one keep it. */
export function assignAddresses(config: ClusterConfig, network: Network4): void {
  const size = 2 ** (32 - network.prefix);
  const reserved = new Set([network.address, network.gateway, addressAt(network, size - 1)]);
  if (isHighlyAvailable(config)) {
    const vip = addressAt(network, size - 2);
    if (reserved.has(vip)) throw new MinikubeError("GUEST_NODE_ADD", `network ${network.cidr} has no address for the API server`);
    config.KubernetesConfig.APIServerHAVIP = vip;
    reserved.add(vip);
  }
  const first = config.StaticIP ? ipToNumber(config.StaticIP) - ipToNumber(network.address) : 2;
  for (const node of config.Nodes) {
    const ip = node.IP && contains(network, node.IP) ? node.IP : addressAt(network, first + nodeNumber(node) - 1);
    if (!contains(network, ip) || reserved.has(ip)) {
      throw new MinikubeError("GUEST_NODE_ADD", `network ${network.cidr} has no address for node ${machineName(config, node)} at ${ip}`);
    }
    reserved.add(ip);
    node.IP = ip;
  }
}

/** Makes the container of a node, or starts the one that is there. Gives true when it was there. */
export async function provisionNode(context: Context, config: ClusterConfig, node: NodeConfig, material: NodeMaterial): Promise<boolean> {
  const { report, signal } = context;
  const name = machineName(config, node);
  const attempt = async (): Promise<boolean> => startContainer(context, config, node, material);
  try {
    return await attempt();
  } catch (error) {
    if (isMinikubeError(error, "MK_INTERRUPTED", "RSRC_DOCKER_STORAGE", "RSRC_INSUFFICIENT_CORES", "MK_USAGE", "GUEST_DELETION", "DRV_DOCKER_NOT_RUNNING", "PROVIDER_NOT_RUNNING")) throw error;
    report.problem("embarrassed", `StartHost failed, but will try again: ${messageOf(error)}`);
    await sleep(5000, signal);
  }
  try {
    return await attempt();
  } catch (error) {
    report.problem("sad", `Failed to start ${config.Driver} container. Running "minikube delete${config.Name === "minikube" ? "" : ` -p ${config.Name}`}" may fix it: ${messageOf(error)}`);
    if (isMinikubeError(error) && !(error instanceof CommandError)) throw error;
    throw new MinikubeError("GUEST_PROVISION", `cannot start the container of node ${name}: ${messageOf(error)}`, { cause: error });
  }
}

async function startContainer(context: Context, config: ClusterConfig, node: NodeConfig, material: NodeMaterial): Promise<boolean> {
  const { report } = context;
  const engine = context.engine(config.Driver);
  const name = machineName(config, node);
  const runner = context.runner(config, node);
  const state = await engine.state(name);
  if (state !== "missing" && !(await engine.isOurs(name, config.Name))) {
    throw new MinikubeError("GUEST_PROVISION", `There is a container named ${name} that does not belong to profile ${config.Name}`, { advice: `Choose another name: minikube start -p <name>` });
  }
  const known = (await readIfExists(`${context.home.machine(name)}/config.json`)) !== undefined;
  if (state === "running") {
    report.progress("running", `Updating the running ${engine.driver} "${name}" container ...`);
  } else if (state === "missing") {
    if (known) report.progress("shrug", `${engine.driver} "${name}" container is missing, will recreate.`);
    report.reach("Creating Container", "startingVm", `Creating ${engine.driver} container (CPUs=${config.CPUs || "no-limit"}, Memory=${config.Memory ? `${config.Memory}MB` : "no-limit"}) ...`);
    await createContainer(context, config, node, material, engine);
  } else {
    report.progress("restarting", `Restarting existing ${engine.driver} container for "${name}" ...`);
    if (state === "paused") await engine.run(["unpause", name]);
    else await engine.startNode(name);
  }
  await writeMachine(context, config, node, runner);
  return state !== "missing";
}

async function createContainer(context: Context, config: ClusterConfig, node: NodeConfig, material: NodeMaterial, engine: Engine): Promise<void> {
  const name = machineName(config, node);
  await engine.ensureVolume(name, config.Name);
  if (material.preload) await extractPreload(context, engine, name, material, config.Name);
  await engine.createNode({
    name, profile: config.Name, image: material.image,
    role: node.ControlPlane ? "control-plane" : "worker",
    network: config.Network || config.Name,
    ip: node.IP,
    memoryMegabytes: config.Memory, cpus: config.CPUs,
    volumes: (config.ContainerVolumeMounts ?? []).filter(Boolean),
    // Two nodes cannot publish the same port of this computer.
    publish: node.Name === "" || node.Name === config.Name ? config.ExposedPorts ?? [] : [],
    ports: [config.APIServerPort, ...NODE_PORTS],
    listenAddress: config.ListenAddress,
    environment: proxyEnvironment(context, config),
    gpus: config.GPUs,
  });
}

/** Proxy settings of this computer, extended so that the parts of a cluster reach each other directly. */
export function proxyEnvironment(context: Pick<Context, "env" | "report">, config: ClusterConfig): Record<string, string> {
  const environment: Record<string, string> = {};
  const given = Object.fromEntries((config.DockerEnv ?? []).map((entry) => {
    const at = entry.indexOf("=");
    return at === -1 ? [entry, ""] : [entry.slice(0, at), entry.slice(at + 1)];
  }));
  for (const name of PROXY_VARIABLES) {
    const value = given[name] ?? given[name.toLowerCase()] ?? context.env[name] ?? context.env[name.toLowerCase()];
    if (!value) continue;
    if (name !== "NO_PROXY" && /^(\w+:\/\/)?([^@/]*@)?(localhost|127\.|\[::1\])/.test(value)) {
      context.report.warnOnce(`Local proxy ignored: not passing ${name}=${maskPassword(value)} to docker env.`);
      continue;
    }
    environment[name] = value;
  }
  if (!environment["HTTP_PROXY"] && !environment["HTTPS_PROXY"]) return {};
  const direct = [environment["NO_PROXY"], "localhost", "127.0.0.1", ...config.Nodes.map((node) => node.IP), config.KubernetesConfig.APIServerHAVIP, config.KubernetesConfig.ServiceCIDR, "10.244.0.0/16", ".svc", `.${config.KubernetesConfig.DNSDomain}`, "control-plane.minikube.internal", "host.minikube.internal"];
  environment["NO_PROXY"] = [...new Set(direct.flatMap((entry) => (entry ?? "").split(",")).map((entry) => entry.trim()).filter(Boolean))].join(",");
  return environment;
}

/** Hides the password in the address of a proxy. */
export function maskPassword(value: string): string {
  return value.replace(/^((?:\w+:\/\/)?[^:@/]*):[^@/]*@/, "$1:*****@");
}

/** Unpacks the archive with the images into the volume of a node before the node exists. */
async function extractPreload(context: Context, engine: Engine, volume: string, material: NodeMaterial, profile: string): Promise<void> {
  // The engine fills an empty volume with what the image has at the same path, which the node cannot do without.
  // So the volume is mounted where the node has it, even though it only receives the archive here.
  const label = ["--label", "created_by.minikube.sigs.k8s.io=true", "--label", `name.minikube.sigs.k8s.io=${profile}`];
  // Containers that run on a remote engine cannot mount a file of this computer, so it is sent through a pipe there.
  const local = engine.daemonHost() === "127.0.0.1";
  const source = local ? ["--mount", `type=bind,source=${material.preload},target=/preloaded.tar,readonly`] : ["-i"];
  const marker = "/var/lib/minikube/.preloaded";
  try {
    await engine.run([
      "run", "--rm", ...label, "--entrypoint", "/bin/bash", ...source, "-v", `${volume}:/var`, material.image, "-c",
      `[ -e ${marker} ] || { tar --xattrs --xattrs-include security.capability -I lz4 -xf ${local ? "/preloaded.tar" : "-"} -C /var && mkdir -p /var/lib/minikube && touch ${marker}; }`,
    ], { timeout: 900_000, ...(!local && { input: context.downloader.read(material.preload!) }) });
  } catch (error) {
    if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
    const text = messageOf(error);
    if (/no space left on device/i.test(text)) throw new MinikubeError("RSRC_DOCKER_STORAGE", text, { cause: error });
    context.report.warning(`The preloaded images could not be unpacked, so they are downloaded one by one: ${text}`);
  }
}

/** Installs the SSH key and writes the files the original minikube keeps about a machine. */
async function writeMachine(context: Context, config: ClusterConfig, node: NodeConfig, runner: NodeRunner): Promise<void> {
  const name = machineName(config, node);
  const folder = context.home.machine(name);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  let key = await readIfExists(`${folder}/id_rsa`);
  if (!key) {
    key = await createRsaKey();
    await writeFileAtomic(`${folder}/id_rsa`, key, 0o600);
  }
  const publicKey = `${sshPublicKey(key)}\n`;
  await writeFileAtomic(`${folder}/id_rsa.pub`, publicKey, 0o600);
  await runner.script(`umask 077
mkdir -p /home/docker/.ssh
cat > /home/docker/.ssh/authorized_keys
chown -R docker:docker /home/docker/.ssh`, { input: publicKey });
  await writeFileAtomic(`${folder}/config.json`, JSON.stringify(machineConfig(context.home.path, config, node), undefined, "    "), 0o600);
}

/** The description of a machine in the format of the original minikube. */
function machineConfig(store: string, config: ClusterConfig, node: NodeConfig): object {
  const name = machineName(config, node);
  return {
    ConfigVersion: 3,
    Driver: {
      IPAddress: "", MachineName: name, SSHUser: "", SSHPort: 0, SSHKeyPath: `${store}/machines/${name}/id_rsa`, StorePath: store,
      SwarmMaster: false, SwarmHost: "", SwarmDiscovery: "", URL: "",
      NodeConfig: {
        ClusterName: config.Name, MachineName: name, CPU: config.CPUs, Memory: config.Memory, StorePath: store, OCIBinary: config.Driver, ImageDigest: config.KicBaseImage,
        Mounts: [], APIServerPort: config.APIServerPort, PortMappings: null, Envs: null, KubernetesVersion: node.KubernetesVersion,
        ContainerRuntime: node.ContainerRuntime, Network: config.Network, Subnet: config.Subnet, StaticIP: config.StaticIP,
        ExtraArgs: (config.ExposedPorts ?? []).flatMap((port) => ["-p", port]), ListenAddress: config.ListenAddress, GPUs: config.GPUs,
      },
      OCIBinary: config.Driver,
    },
    DriverName: config.Driver,
    HostOptions: {
      Driver: "", Memory: 0, Disk: 0,
      EngineOptions: {
        ArbitraryFlags: config.DockerOpt, Dns: null, GraphDir: "", Env: config.DockerEnv, Ipv6: false, InsecureRegistry: [config.KubernetesConfig.ServiceCIDR, ...(config.InsecureRegistry ?? [])], Labels: null, LogLevel: "",
        StorageDriver: "", SelinuxEnabled: false, TlsVerify: false, RegistryMirror: config.RegistryMirror, InstallURL: "https://get.docker.com",
      },
      SwarmOptions: {
        IsSwarm: false, Address: "", Discovery: "", Agent: false, Master: false, Host: "", Image: "", Strategy: "", Heartbeat: 0, Overcommit: 0,
        ArbitraryFlags: null, ArbitraryJoinFlags: null, Env: null, IsExperimental: false,
      },
      AuthOptions: {
        CertDir: store, CaCertPath: `${store}/certs/ca.pem`, CaPrivateKeyPath: `${store}/certs/ca-key.pem`, CaCertRemotePath: "", ServerCertPath: `${store}/machines/server.pem`,
        ServerKeyPath: `${store}/machines/server-key.pem`, ClientKeyPath: `${store}/certs/key.pem`, ServerCertRemotePath: "", ServerKeyRemotePath: "",
        ClientCertPath: `${store}/certs/cert.pem`, ServerCertSANs: null, StorePath: store,
      },
    },
    Name: name,
  };
}

/** Gets everything that is needed before nodes can be made. */
export async function fetchMaterial(context: Context, config: ClusterConfig, options: { preload: boolean; preloadSource?: "auto" | "github" | "gcs" | undefined; downloadOnly: boolean }): Promise<NodeMaterial> {
  const { downloader, report } = context;
  const engine = context.engine(config.Driver);
  const { KubernetesVersion, ContainerRuntime, ImageRepository } = config.KubernetesConfig;
  report.progress("pulling", `Pulling base image ${/:([^:/]+)$/.exec(config.KicBaseImage.split("@")[0]!)?.[1] ?? "latest"} ...`);
  const wantsPreload = options.preload && KubernetesVersion !== "v0.0.0" && ImageRepository === "";
  const [image, preload] = await Promise.all([
    downloader.baseImage(engine, config.KicBaseImage),
    wantsPreload ? downloader.preload(KubernetesVersion, ContainerRuntime, engineArch(), options.preloadSource) : undefined,
  ]);
  if (options.downloadOnly && !preload && KubernetesVersion !== "v0.0.0") {
    await Promise.all((["kubeadm", "kubectl", "kubelet"] as const).map((name) => downloader.binary(name, KubernetesVersion, "linux", engineArch(), config.BinaryMirror)));
  }
  return { image, preload };
}

/** Certificate files of the Docker daemon of a node. */
export async function dockerCertificates(context: Context, config: ClusterConfig, node: NodeConfig): Promise<{ path: string; content: string | Uint8Array; mode?: number }[]> {
  return context.certificates.dockerServer(machineName(config, node), [node.IP, context.engine(config.Driver).daemonHost()]);
}

/** Reads the private SSH key of a node. */
export function sshKey(context: Context, config: ClusterConfig, node: NodeConfig): Promise<string> {
  return readFile(`${context.home.machine(machineName(config, node))}/id_rsa`, "utf8");
}
