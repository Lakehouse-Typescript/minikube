import { readFile } from "node:fs/promises";
import { arch, platform, release, type } from "node:os";
import { AddonManager } from "../addons/index.js";
import { Bootstrapper, hostAlias } from "../bootstrap/bootstrapper.js";
import { kubeVipImage, splitFeatureGates } from "../bootstrap/config.js";
import { defaultCniScript, missingNetworkImage } from "../cni/index.js";
import { DEFAULT_PROFILE, goArch } from "../config/home.js";
import { assertProfileName } from "../config/profiles.js";
import { hasKubernetes, isHighlyAvailable, machineName, type ClusterConfig, type NodeConfig } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import { loadCachedImages, seedImage } from "../image/cache.js";
import { waitForComponents } from "../kube/health.js";
import type { NodeRunner } from "../node/runner.js";
import type { Runtime } from "../runtime/index.js";
import { run, which } from "../util/exec.js";
import { readIfExists, withFileLock } from "../util/fs.js";
import { parseVersion } from "../util/semver.js";
import { fromNanoseconds } from "../util/units.js";
import { MINIKUBE_VERSION, VERSION } from "../version.js";
import { profileFlag, requirePrimary, type Context } from "./context.js";
import { chooseEngine } from "./driver.js";
import { deleteCluster } from "./delete.js";
import { planCluster, type StartOptions } from "./options.js";
import { PAUSED_FILE } from "./pause.js";
import { assignAddresses, dockerCertificates, fetchMaterial, maskPassword, provisionNode, roleOf, type NodeMaterial } from "./provision.js";
import { diskUsed } from "./status.js";

/** What a start needs to know besides the configuration. */
interface StartFacts {
  cgroupDriver: "systemd" | "cgroupfs";
  restrictOomScore: boolean;
  /** Address by which nodes reach this computer. */
  hostIp: string;
}

/** Starts a cluster: makes a new one, or brings back the one that is there. Gives back its configuration. */
export async function startCluster(context: Context, name: string, options: StartOptions = {}): Promise<ClusterConfig> {
  assertProfileName(name);
  const lock = context.home.join("locks", `start-${name}`);
  return withFileLock(lock, async () => {
    // The log belongs to a cluster, and these two make none.
    context.report.begin("start", options.dryRun || options.downloadOnly ? undefined : context.home.eventLog(name));
    try {
      return await start(context, name, options);
    } catch (error) {
      if (error instanceof MinikubeError) context.report.recordFailure(error);
      throw error;
    } finally {
      context.report.end();
    }
  }, { timeout: 30 * 60_000, signal: context.signal });
}

async function start(context: Context, name: string, options: StartOptions): Promise<ClusterConfig> {
  const { report, env, profiles, home } = context;
  const force = options.force ?? false;
  report.reach("Initial Minikube Setup", "happy", `${name === DEFAULT_PROFILE ? "" : `[${name}] `}minikube ${MINIKUBE_VERSION} (minikube-typescript ${VERSION}) on ${await platformTitle()}`);
  for (const [key, value] of Object.entries(env).sort()) if (value !== undefined && (key.startsWith("MINIKUBE_") || key === "KUBECONFIG")) report.info("option", `${key}=${value}`);
  if (force) report.warning("minikube skips various validations when --force is supplied; this may lead to unexpected behavior");
  const existing = await profiles.load(name);
  if (!existing) await profiles.assertNameIsFree(name);

  const engine = await chooseEngine(context, name, options.driver, existing, force);
  const { config, exists } = await planCluster({ name, options, existing, engine, report, env });
  const info = await engine.info();
  if (info.rootless) report.info("notice", `Using rootless ${engine.driver === "docker" ? "Docker" : "Podman"} driver`);
  else report.info("notice", `Using ${engine.driver === "docker" ? "Docker" : "Podman"} driver with root privileges`);
  const usesOverlay = info.storageDriver === "" || /^(overlay2?|overlayfs|fuse-overlayfs)$/.test(info.storageDriver) || engine.driver !== "docker";
  if (!usesOverlay) report.warning(`docker is currently using the ${info.storageDriver} storage driver, setting preload=false`);
  if (options.dryRun) {
    report.info("dryRun", "dry-run validation complete!");
    return config;
  }

  const primary = requirePrimary(config);
  report.reach("Starting Node", "thumbsUp", hasKubernetes(config) ? nodeTitle(config, primary) : `Starting minikube without Kubernetes in cluster ${name}`);
  const states = await Promise.all(config.Nodes.map((node) => engine.state(machineName(config, node))));
  const material = await fetchMaterial(context, config, {
    // New nodes start with an archive of images. Those that are there get what they lack later, for which a download comes in handy too.
    preload: usesOverlay && options.preload !== false && (states.includes("missing") || options.downloadOnly === true), preloadSource: options.preloadSource, downloadOnly: options.downloadOnly ?? false,
  });
  if (options.downloadOnly) {
    report.reach("Done", "check", "Download complete!");
    return config;
  }

  try {
    await bringUp(context, config, material, options, exists, existing);
  } catch (error) {
    if (!options.deleteOnFailure || isMinikubeError(error, "MK_INTERRUPTED")) throw error;
    report.warning(`Cluster ${name} failed to start, deleting and trying again: ${messageOf(error)}`);
    await deleteCluster(context, name).catch((problem: unknown) => report.warning(`Failed to delete cluster ${name}, proceeding with retry anyway: ${messageOf(problem)}`));
    report.begin("start", home.eventLog(name));
    await bringUp(context, config, material, options, false, undefined);
  }
  await sayDone(context, config);
  return config;
}

async function bringUp(context: Context, config: ClusterConfig, material: NodeMaterial, options: StartOptions, exists: boolean, before: ClusterConfig | undefined): Promise<void> {
  const { report, profiles } = context;
  const engine = context.engine(config.Driver);
  const network = await engine.ensureNetwork(config.Network || config.Name, { ...(config.Subnet && { subnet: config.Subnet }), ...(config.StaticIP && { staticIp: config.StaticIP }) });
  assignAddresses(config, network);
  // From here on there is something to delete, so the profile has to be there.
  await profiles.save(config);

  const primary = requirePrimary(config);
  const others = config.Nodes.filter((node) => node !== primary);
  const waitTimeout = fromNanoseconds(config.StartHostTimeout);
  report.reach("Pulling Base Image", "pulling", `Making the ${config.Nodes.length === 1 ? "node" : `${config.Nodes.length} nodes`} of cluster "${config.Name}" ...`);
  const wasThere = new Map<NodeConfig, boolean>();
  const provisioned = Promise.allSettled(others.map(async (node) => wasThere.set(node, await provisionNode(context, config, node, material))));
  wasThere.set(primary, await provisionNode(context, config, primary, material));
  showProxies(context);
  await checkDisk(context, config, primary, options.force ?? false);

  const runner = context.runner(config, primary);
  if (wasThere.get(primary)) await checkImageVersion(context, runner);
  const facts = await gatherFacts(context, config, runner, options);
  await raiseInotifyLimit(context, runner);
  const runtime = await enableRuntime(context, config, primary, facts);
  if (!hasKubernetes(config)) {
    if (exists && before && hasKubernetes(before)) await stopKubernetes(runner, runtime);
    report.progress(runtime.style, `Preparing ${runtime.title} ${await runtime.version()} ...`);
    await failFirst(provisioned);
    await Promise.all(others.map((node) => enableRuntime(context, config, node, facts)));
    await profiles.save(config);
    return;
  }
  report.reach("Preparing Kubernetes", runtime.style, `Preparing Kubernetes ${config.KubernetesConfig.KubernetesVersion} on ${runtime.title} ${await runtime.version()} ...`);
  for (const entry of config.DockerOpt ?? []) report.info("option", `opt ${entry}`);
  for (const entry of config.DockerEnv ?? []) report.info("option", `env ${maskPassword(entry)}`);
  for (const option of config.KubernetesConfig.ExtraOptions ?? []) report.info("option", `${option.Component}.${option.Key}=${option.Value}`);

  const bootstrapper = makeBootstrapper(context, config, facts, options.preload !== false);
  const [client] = await Promise.all([
    context.certificates.sharedAuthorities().then(() => context.certificates.clientCertificate(config)).then(() => context.client(config, primary)),
    bootstrapper.prepareNode(primary, runner, runtime),
  ]);
  try {
    const outcome = await bootstrapper.startControlPlane(runner, runtime, client);
    await updateKubeconfig(context, config);
    const installAddons = options.installAddons !== false;
    let enabled: string[] = [];
    const dns = outcome === "created" ? bootstrapper.configureDns(runner, facts.hostIp).catch((error: unknown) => report.warning(`Failed to inject host.minikube.internal into CoreDNS, this will limit the pods access to the host IP: ${messageOf(error)}`)) : undefined;
    const images = config.KubernetesConfig.ShouldLoadCachedImages ? loadCachedImages(context, config, primary).catch((error: unknown) => report.warning(`Unable to push cached images: ${messageOf(error)}`)) : undefined;
    const work = Promise.all([
      dns, images,
      installAddons ? new AddonManager(context, config).enableForStart(options.addons ?? []).then((names) => { enabled = names; }) : undefined,
    ]);
    work.catch(() => undefined);
    const nodes = joinNodes(context, config, bootstrapper, others, provisioned, wasThere, facts, { runner, runtime });
    nodes.catch(() => undefined);
    // The addons and the checks run side by side; what fails first is what counts.
    report.reach("Verifying Kubernetes", "healthCheck", "Verifying Kubernetes components...");
    if (!isHighlyAvailable(config)) await waitForComponents(config, primary, runner, client, { timeout: waitTimeout, signal: context.signal });
    await nodes;
    if (isHighlyAvailable(config)) await waitForComponents(config, primary, runner, client, { timeout: waitTimeout, signal: context.signal });
    await work;
    if (installAddons) report.reach("Enabling Addons", "addonEnable", `Enabled addons: ${enabled.join(", ")}`);
    await runner.script(`rm -f ${PAUSED_FILE}`, { allowFailure: true });
  } finally {
    client.close();
  }
  await profiles.save(config);
}

/** Warns when a node was made from an image of another release. */
async function checkImageVersion(context: Context, runner: NodeRunner): Promise<void> {
  let built: string | undefined;
  try {
    built = (JSON.parse((await runner.read("/version.json")) ?? "{}") as { minikube_version?: string }).minikube_version;
  } catch (error) {
    context.logger.log("W", `cannot read the version of the image of ${runner.name}: ${messageOf(error)}`);
  }
  if (!built || built === MINIKUBE_VERSION) return;
  context.report.warning(`Image was not built for the current minikube version. To resolve this you can delete and recreate your minikube cluster using the latest images. Expected minikube version: ${built} -> Actual minikube version: ${MINIKUBE_VERSION}`);
}

/** The message a node starts with. */
export function nodeTitle(config: ClusterConfig, node: NodeConfig): string {
  return `Starting "${machineName(config, node)}" ${roleOf(config, node)} node in "${config.Name}" cluster`;
}

/** Throws the first failure of a set of settled promises. */
async function failFirst(work: Promise<PromiseSettledResult<unknown>[]>): Promise<void> {
  for (const result of await work) if (result.status === "rejected") throw result.reason;
}

/** Makes nodes ready, then lets those that are new join: control planes one after the other, workers side by side. */
async function joinNodes(
  context: Context, config: ClusterConfig, bootstrapper: Bootstrapper, nodes: readonly NodeConfig[], provisioned: Promise<PromiseSettledResult<unknown>[]>,
  wasThere: ReadonlyMap<NodeConfig, boolean>, facts: StartFacts, primary: { runner: NodeRunner; runtime: Runtime },
): Promise<void> {
  if (nodes.length === 0) return;
  await failFirst(provisioned);
  for (const node of nodes) context.report.progress("thumbsUp", nodeTitle(config, node));
  const ready = await Promise.all(nodes.map(async (node) => {
    const runtime = await enableRuntime(context, config, node, facts);
    const runner = context.runner(config, node);
    await bootstrapper.prepareNode(node, runner, runtime, primary.runner);
    const joined = wasThere.get(node) === true && await runner.succeeds("test -f /etc/kubernetes/kubelet.conf && test -f /var/lib/kubelet/config.yaml");
    return { node, runner, runtime, joined };
  }));
  const fresh = ready.filter((entry) => !entry.joined);
  if (fresh.length > 0) {
    const command = await bootstrapper.joinCommand(primary.runner, primary.runtime);
    for (const { node, runner, runtime } of fresh.filter((entry) => entry.node.ControlPlane)) await bootstrapper.join(node, runner, runtime, primary.runner, command);
    await Promise.all(fresh.filter((entry) => !entry.node.ControlPlane).map(({ node, runner, runtime }) => bootstrapper.join(node, runner, runtime, primary.runner, command)));
  }
  for (const { node, runner } of ready.filter((entry) => entry.joined)) await bootstrapper.upgrade(node, runner);
  const timeout = fromNanoseconds(config.StartHostTimeout);
  await Promise.all(ready.map(async ({ node, runner }) => {
    const client = await context.client(config, node.ControlPlane ? node : requirePrimary(config));
    try {
      await waitForComponents(config, node, runner, client, { timeout, signal: context.signal });
    } finally {
      client.close();
    }
  }));
}

/** Makes one more node and lets it join. */
export async function addNode(context: Context, config: ClusterConfig, node: NodeConfig): Promise<void> {
  const { report, profiles } = context;
  const engine = context.engine(config.Driver);
  report.reach("Starting Node", "thumbsUp", nodeTitle(config, node));
  const material = await fetchMaterial(context, config, { preload: true, downloadOnly: false });
  const network = await engine.ensureNetwork(config.Network || config.Name);
  assignAddresses(config, network);
  await profiles.saveNode(config, node);
  const existed = await provisionNode(context, config, node, material);
  await checkDisk(context, config, node, false);
  if (!hasKubernetes(config)) {
    await enableRuntime(context, config, node, await gatherFacts(context, config, context.runner(config, node), {}));
    return;
  }
  const primary = requirePrimary(config);
  const runner = context.runner(config, primary);
  const facts = await gatherFacts(context, config, runner, {});
  const bootstrapper = makeBootstrapper(context, config, facts);
  await joinNodes(context, config, bootstrapper, [node], Promise.resolve([]), new Map([[node, existed]]), facts, { runner, runtime: context.runtime(config, runner) });
  await profiles.save(config);
}

/** Connects the parts that install Kubernetes. */
export function makeBootstrapper(context: Context, config: ClusterConfig, facts: Pick<StartFacts, "cgroupDriver">, preload = true): Bootstrapper {
  return new Bootstrapper({
    home: context.home, config, report: context.report, certificates: context.certificates, downloader: context.downloader,
    cgroupDriver: facts.cgroupDriver, daemonHost: context.engine(config.Driver).daemonHost(), preload, signal: context.signal,
  });
}

/** Finds out what the node and the engine allow. */
async function gatherFacts(context: Context, config: ClusterConfig, runner: NodeRunner, options: Pick<StartOptions, "forceSystemd">): Promise<StartFacts> {
  const engine = context.engine(config.Driver);
  const info = await engine.info();
  const [oom, stored] = (await runner.script(`
(echo -998 > /proc/self/oom_score_adj) 2>/dev/null && echo free || echo restricted
sed -n 's/^cgroupDriver: *//p' /var/tmp/minikube/kubeadm.yaml 2>/dev/null | head -1 | grep . || echo none`)).stdout.split("\n").map((line) => line.trim());
  const forced = options.forceSystemd ?? /^(1|t|true)$/i.test(context.env["MINIKUBE_FORCE_SYSTEMD"] ?? "");
  const gates = splitFeatureGates(config.KubernetesConfig.FeatureGates).components.split(",");
  return {
    // A cluster that was made with systemd keeps it when the option is not repeated.
    cgroupDriver: forced || info.cgroupVersion === 2 || stored === "systemd" ? "systemd" : "cgroupfs",
    restrictOomScore: oom === "restricted" || info.rootless || gates.includes("KubeletInUserNamespace=true"),
    hostIp: await context.hostAddress(config, runner) ?? "",
  };
}

/** Fewest inotify instances that let a handful of nodes run on one kernel. The usual limit of 128 is too few for four. */
const INOTIFY_INSTANCES = 1024;

/** All nodes share the inotify limits of one kernel. The kubelet does not even start once they are used up. */
async function raiseInotifyLimit(context: Context, runner: NodeRunner): Promise<void> {
  const path = "/proc/sys/fs/inotify/max_user_instances";
  const { stdout } = await runner.script(`if [ "$(cat ${path})" -lt ${INOTIFY_INSTANCES} ]; then cat ${path}; echo ${INOTIFY_INSTANCES} > ${path}; fi 2>/dev/null`, { allowFailure: true });
  if (stdout.trim()) context.report.info("notice", `Raised fs.inotify.max_user_instances from ${stdout.trim()} to ${INOTIFY_INSTANCES} until the next reboot: clusters with several nodes need it`);
}

/** Configures the container runtime of a node. */
async function enableRuntime(context: Context, config: ClusterConfig, node: NodeConfig, facts: StartFacts): Promise<Runtime> {
  const runner = context.runner(config, node);
  const runtime = context.runtime(config, runner);
  if (runtime.name === "docker") await runner.write(await dockerCertificates(context, config, node));
  await runner.script(`${defaultCniScript(config)}\n${facts.hostIp ? hostAlias(facts.hostIp, "host.minikube.internal") : ""}`);
  await runtime.enable({ cgroupDriver: facts.cgroupDriver, restrictOomScore: facts.restrictOomScore });
  if (isHighlyAvailable(config) && node.ControlPlane) await seedImage(context, config, node, await kubeVipImage());
  if (hasKubernetes(config)) await seedNetwork(context, config, node);
  return runtime;
}

/** Gets the image of the pod network into a node. */
export async function seedNetwork(context: Context, config: ClusterConfig, node: NodeConfig): Promise<void> {
  const image = await missingNetworkImage(config, context.runner(config, node));
  if (image) await seedImage(context, config, node, image);
}

/** Ends Kubernetes on a node but keeps its data. */
async function stopKubernetes(runner: NodeRunner, runtime: Runtime): Promise<void> {
  await runner.script("systemctl disable --now kubelet 2>/dev/null || true");
  await runtime.stopContainers(["kube-system", "kubernetes-dashboard", "istio-operator"]);
}

/** Writes the context of a cluster into the kubeconfig. */
export async function updateKubeconfig(context: Context, config: ClusterConfig, server?: string): Promise<void> {
  const { home, kubeconfig } = context;
  const { certPath, keyPath, cert, key } = await context.certificates.clientCertificate(config);
  await kubeconfig.set({
    name: config.Name,
    server: server ?? (await context.serverUrl(config)),
    namespace: config.KubernetesConfig.Namespace,
    files: { ca: home.caCertificate, cert: certPath, key: keyPath },
    embed: config.EmbedCerts ? { ca: await readFile(home.caCertificate, "utf8"), cert, key } : undefined,
    keepContext: config.KeepContext,
  });
}

async function checkDisk(context: Context, config: ClusterConfig, node: NodeConfig, force: boolean): Promise<void> {
  const used = await diskUsed(context, config, node);
  if (used < 85) return;
  const title = config.Driver === "docker" ? "Docker" : "Podman";
  const advice = `Try one or more of the following to free up space on the device:

1. Run "${config.Driver} system prune" to remove unused ${title} data (optionally with "-a")
2. Increase the storage allocated to Docker for Desktop by clicking on: Docker icon > Preferences > Resources > Disk Image Size
3. Run "minikube ssh -- docker system prune" if using the Docker container runtime`;
  if (used >= 99 && !force) throw new MinikubeError("RSRC_DOCKER_STORAGE", `${title} is out of disk space! (/var is at ${used}% of capacity). You can pass '--force' to skip this check.`, { advice });
  context.report.warning(`${title} is nearly out of disk space, which may cause deployments to fail! (${used}% of capacity). You can pass '--force' to skip this check.`);
}

function showProxies(context: Context): void {
  const { env, report } = context;
  const found = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY"].flatMap((name) => {
    const value = env[name] || env[name.toLowerCase()];
    return value ? [{ name, value: name === "NO_PROXY" ? value : maskPassword(value) }] : [];
  });
  if (found.length === 0) return;
  report.info("internet", "Found network options:");
  for (const { name, value } of found) report.info("option", `${name}=${value}`);
}

async function sayDone(context: Context, config: ClusterConfig): Promise<void> {
  const { report, env } = context;
  if (!hasKubernetes(config)) {
    report.reach("Done", "ready", "Done! minikube is ready without Kubernetes!");
    const flag = profileFlag(config.Name);
    report.info("tip", "Things to try without Kubernetes ...");
    report.info("option", `"minikube${flag} ssh" to open a shell in the node`);
    const runtime = config.KubernetesConfig.ContainerRuntime;
    if (runtime === "docker") report.info("option", `"minikube${flag} docker-env" to point your docker-cli to the docker inside minikube.`);
    if (runtime === "crio") report.info("option", `"minikube${flag} podman-env" to point your podman-cli to the podman inside minikube.`);
    report.info("option", `"minikube${flag} image" to build images without docker.`);
    return;
  }
  const version = config.KubernetesConfig.KubernetesVersion;
  const kubectl = which("kubectl", env);
  if (!kubectl) report.info("tip", "kubectl not found. If you need it, try: 'minikube kubectl -- get pods -A'");
  else {
    const client = await kubectlVersion(kubectl, env);
    if (client) {
      const [mine, theirs] = [parseVersion(client), parseVersion(version)];
      if (mine.major !== theirs.major || Math.abs(mine.minor - theirs.minor) > 1) {
        report.warning(`${kubectl} is version ${client.replace(/^v/, "")}, which may have incompatibilities with Kubernetes ${version.slice(1)}.`);
        report.info("option", `Want kubectl ${version}? Try 'minikube${profileFlag(config.Name)} kubectl -- get pods -A'`);
      }
    }
  }
  if (config.KeepContext) report.reach("Done", "kubectl", `To connect to this cluster, use:  --context=${config.Name}`);
  else report.reach("Done", "ready", `Done! kubectl is now configured to use "${config.Name}" cluster and "${config.KubernetesConfig.Namespace}" namespace by default`);
}

async function kubectlVersion(path: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const { stdout } = await run(path, ["version", "--client", "--output=json"], { env, timeout: 10_000, allowFailure: true });
    return (JSON.parse(stdout) as { clientVersion?: { gitVersion?: string } }).clientVersion?.gitVersion;
  } catch {
    return undefined;
  }
}

async function platformTitle(): Promise<string> {
  const processor = goArch(arch());
  if (platform() === "linux") {
    const text = (await readIfExists("/etc/os-release")) ?? "";
    const field = (name: string): string => new RegExp(`^${name}="?([^"\\n]*)"?$`, "m").exec(text)?.[1] ?? "";
    const id = field("ID");
    return `${id ? `${id[0]!.toUpperCase()}${id.slice(1)} ${field("VERSION_ID")}` : `Linux ${release()}`} (${processor})`.replace("  ", " ");
  }
  return `${platform() === "darwin" ? "Darwin" : platform() === "win32" ? "Microsoft Windows" : type()} ${release()} (${processor})`;
}
