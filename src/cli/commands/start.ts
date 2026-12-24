import { startCluster } from "../../cluster/start.js";
import type { StartOptions } from "../../cluster/options.js";
import type { ClusterConfig } from "../../config/types.js";
import type { WaitComponent } from "../../kube/health.js";
import type { Flags } from "../flags.js";
import { usage, type CommandTable, type Invocation } from "../invocation.js";

/** Options that a start reads. The others belong to drivers for virtual machines. */
const USED = new Set([
  "addons", "apiserver-ips", "apiserver-name", "apiserver-names", "apiserver-port", "auto-pause-interval", "auto-update-drivers", "base-image", "binary-mirror", "cache-images",
  "cert-expiration", "cni", "container-runtime", "cpus", "cri-socket", "delete-on-failure", "disable-coredns-log", "disable-driver-mounts", "disable-metrics", "disable-optimizations", "disk-size",
  "dns-domain", "docker-env", "docker-opt", "download-only", "driver", "dry-run", "embed-certs", "enable-default-cni", "extra-config", "feature-gates", "force", "force-systemd", "gpus", "ha",
  "image-mirror-country", "image-repository", "insecure-registry", "install-addons", "interactive", "keep-context", "kubernetes-version", "listen-address", "memory", "mount", "mount-string",
  "namespace", "native-ssh", "network", "network-plugin", "no-kubernetes", "nodes", "output", "ports", "preload", "preload-source", "registry-mirror", "service-cluster-ip-range", "static-ip",
  "subnet", "vm-driver", "wait", "wait-timeout",
]);

/** Settings that may also change a cluster that exists. All others are only for new ones, unless they are on the command line. */
const ALSO_FOR_EXISTING = new Set(["kubernetes-version", "driver", "vm-driver", "force", "embed-certs", "wait", "wait-timeout"]);

/** Turns the options of `minikube start` into those of the library. */
export function startOptions(flags: Flags, existing: ClusterConfig | undefined): StartOptions {
  const given = <T>(name: string, read: (name: string) => T): T | undefined => {
    const source = flags.source(name);
    if (source === "default" || (existing && source !== "flag" && !ALSO_FOR_EXISTING.has(name))) return undefined;
    return read(name);
  };
  const string = (name: string): string => flags.string(name);
  const bool = (name: string): boolean => flags.bool(name);
  const number = (name: string): number => flags.number(name);
  const list = (name: string): string[] => flags.list(name);
  const duration = (name: string): number => flags.duration(name);
  const driver = given("driver", string) || given("vm-driver", string) || undefined;
  const plugin = given("network-plugin", string);
  const country = given("image-mirror-country", string);
  const wait = given("wait", list);
  const single = wait?.length === 1 ? wait[0] : undefined;
  return {
    addons: given("addons", list),
    apiServerIps: given("apiserver-ips", list),
    apiServerName: given("apiserver-name", string),
    apiServerNames: given("apiserver-names", list),
    apiServerPort: given("apiserver-port", number),
    autoPauseInterval: given("auto-pause-interval", duration),
    baseImage: given("base-image", string),
    binaryMirror: given("binary-mirror", string),
    cacheImages: given("cache-images", bool),
    certExpiration: given("cert-expiration", duration),
    cni: given("cni", string) || (given("enable-default-cni", bool) ? "bridge" : plugin === "kubenet" ? "bridge" : undefined),
    containerRuntime: (given("container-runtime", string) || undefined) as StartOptions["containerRuntime"],
    cpus: given("cpus", string),
    criSocket: given("cri-socket", string),
    deleteOnFailure: given("delete-on-failure", bool),
    disableCoreDnsLog: given("disable-coredns-log", bool),
    disableMetrics: given("disable-metrics", bool),
    disableOptimizations: given("disable-optimizations", bool),
    diskSize: given("disk-size", string),
    dnsDomain: given("dns-domain", string),
    dockerEnv: given("docker-env", list),
    dockerOpt: given("docker-opt", list),
    downloadOnly: given("download-only", bool),
    driver: driver as StartOptions["driver"],
    dryRun: given("dry-run", bool),
    embedCerts: given("embed-certs", bool),
    extraConfig: given("extra-config", list),
    featureGates: given("feature-gates", string),
    force: given("force", bool),
    forceSystemd: given("force-systemd", bool),
    gpus: (given("gpus", string) || undefined) as StartOptions["gpus"],
    ha: given("ha", bool),
    imageRepository: given("image-repository", string) || (country === "cn" ? "registry.cn-hangzhou.aliyuncs.com/google_containers" : undefined),
    insecureRegistry: given("insecure-registry", list),
    installAddons: given("install-addons", bool),
    keepContext: given("keep-context", bool),
    kubernetesVersion: given("kubernetes-version", string) || undefined,
    listenAddress: given("listen-address", string),
    memory: given("memory", string),
    mount: given("mount-string", string) || undefined,
    namespace: given("namespace", string),
    network: given("network", string),
    noKubernetes: given("no-kubernetes", bool),
    nodes: given("nodes", number),
    ports: given("ports", list),
    preload: given("preload", bool),
    preloadSource: given("preload-source", string) as StartOptions["preloadSource"],
    registryMirror: given("registry-mirror", list),
    serviceCidr: given("service-cluster-ip-range", string),
    staticIp: given("static-ip", string) || undefined,
    subnet: given("subnet", string) || undefined,
    wait: wait === undefined ? undefined : single === "true" ? true : single === "false" || single === "none" || wait.length === 0 ? "none" : single === "all" ? "all" : (wait as WaitComponent[]),
    waitTimeout: given("wait-timeout", duration),
  };
}

/** Tells about options that only drivers for virtual machines use. */
function warnAboutUnused(run: Invocation): void {
  const names = (run.path.specs.at(-1)!.flags ?? []).map(({ name }) => name).filter((name) => !USED.has(name) && run.flags.source(name) === "flag");
  if (names.length === 0) return;
  const [verb, object] = names.length === 1 ? ["is", "it"] : ["are", "them"];
  run.context.report.warning(`${names.map((name) => `--${name}`).join(", ")} ${verb} ignored: only drivers for virtual machines use ${object}`);
}

export const start: CommandTable = {
  start: async (run) => {
    const { context, flags, profile } = run;
    const output = flags.string("output");
    if (output !== "text" && output !== "json") throw usage(`invalid value ${JSON.stringify(output)} for --output: use "text" or "json"`);
    warnAboutUnused(run);
    if (flags.bool("mount") && !flags.string("mount-string")) throw usage("--mount needs --mount-string=/path/here:/path/there");
    const existing = await context.profiles.load(profile);
    await startCluster(context, profile, startOptions(flags, existing));
  },
};
