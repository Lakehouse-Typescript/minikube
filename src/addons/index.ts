import { join } from "node:path";
import { homedir } from "node:os";
import { nodeKubectl } from "../bootstrap/bootstrapper.js";
import { requirePrimary, type Context } from "../cluster/context.js";
import type { ClusterConfig } from "../config/types.js";
import { machineName } from "../config/types.js";
import { CommandError, MinikubeError, messageOf } from "../errors.js";
import { hasCondition, isNotFound, type KubeClient, type KubeObject, type Pod } from "../kube/client.js";
import type { NodeFile } from "../node/runner.js";
import type { Style } from "../output/styles.js";
import { poll, retry } from "../util/async.js";
import { readAsset, readJsonAsset } from "../util/assets.js";
import { run, shellQuote, which } from "../util/exec.js";
import { readIfExists } from "../util/fs.js";
import { renderTemplate } from "../util/gotemplate.js";
import { atLeast } from "../util/semver.js";
import { engineArch } from "../download/artifacts.js";

/** What a bundled addon consists of. */
export interface AddonDefinition {
  maintainer: string;
  /** GitHub account of a maintainer outside the minikube project. */
  verifiedMaintainer: string;
  docs: string;
  /** Enabled in new clusters. */
  default: boolean;
  files: { source: string; target: string; mode: string; template: boolean }[];
  /** Images by the names that `--images` and the templates use. */
  images: Record<string, string>;
  registries: Record<string, string>;
  helm?: { name: string; repo: string; namespace: string; values: string[] };
}

/** Settings for enabling an addon. */
export interface AddonOptions {
  /** Images to use in place of the default ones, by name. */
  images?: Readonly<Record<string, string>> | undefined;
  /** Registries to use in place of the default ones, by image name. */
  registries?: Readonly<Record<string, string>> | undefined;
  /** gcp-auth: go on where the addon is not needed. */
  force?: boolean | undefined;
  /** gcp-auth: recreate the pods that run, so that they get the credentials too. */
  refresh?: boolean | undefined;
}

/** An addon and whether a cluster uses it. */
export interface AddonStatus {
  name: string;
  enabled: boolean;
  maintainer: string;
  docs: string;
}

const POD_LABELS: Record<string, { selector: string; namespace: string }> = {
  ingress: { selector: "app.kubernetes.io/name=ingress-nginx", namespace: "ingress-nginx" },
  registry: { selector: "kubernetes.io/minikube-addons=registry", namespace: "kube-system" },
  gvisor: { selector: "kubernetes.io/minikube-addons=gvisor", namespace: "kube-system" },
  "gcp-auth": { selector: "kubernetes.io/minikube-addons=gcp-auth", namespace: "gcp-auth" },
  "csi-hostpath-driver": { selector: "kubernetes.io/minikube-addons=csi-hostpath-driver", namespace: "kube-system" },
  traefik: { selector: "app.kubernetes.io/name=traefik", namespace: "kube-system" },
};

const ALIYUN = "registry.cn-hangzhou.aliyuncs.com/google_containers";
const CREDENTIALS = "/var/lib/minikube/google_application_credentials.json";
const PROJECT = "/var/lib/minikube/google_cloud_project";
const VERIFY_TIMEOUT = 6 * 60_000;

/** All bundled addons by name. */
export function addonCatalog(): Promise<Record<string, AddonDefinition>> {
  return readJsonAsset<Record<string, AddonDefinition>>("addons.json");
}

/** Looks an addon up. Old names lead to what replaced them. */
export async function findAddon(name: string, notify: (message: string) => void = () => undefined): Promise<{ name: string; addon: AddonDefinition }> {
  const replaced: Record<string, { by: string; message: string }> = {
    heapster: { by: "metrics-server", message: "using metrics-server addon, heapster is deprecated" },
    "nvidia-gpu-device-plugin": { by: "nvidia-device-plugin", message: "The nvidia-gpu-device-plugin addon is deprecated, using the nvidia-device-plugin addon instead. For more details, visit: https://github.com/kubernetes/minikube/issues/19114." },
  };
  const replacement = Object.hasOwn(replaced, name) ? replaced[name] : undefined;
  if (replacement) notify(replacement.message);
  const actual = replacement?.by ?? name;
  if (name === "efk") throw new MinikubeError("MK_ADDON_ENABLE", "The current images used in the efk addon contain Log4j vulnerabilities, the addon will be disabled until images are updated, see: https://github.com/kubernetes/minikube/issues/15280");
  const catalog = await addonCatalog();
  if (!Object.hasOwn(catalog, actual)) throw new MinikubeError("MK_USAGE", `${name} is not a valid addon`, { advice: "To see the list of available addons run: minikube addons list" });
  return { name: actual, addon: catalog[actual]! };
}

/** Reports whether a cluster uses an addon. */
export function isEnabled(config: ClusterConfig, name: string, addon: AddonDefinition): boolean {
  return config.Addons?.[name] ?? addon.default;
}

/** Lists the addons, in the order of their names. */
export async function listAddons(config: ClusterConfig | undefined): Promise<AddonStatus[]> {
  return Object.entries(await addonCatalog()).sort(([left], [right]) => (left < right ? -1 : 1)).map(([name, addon]) => ({
    name, enabled: config ? isEnabled(config, name, addon) : addon.default, maintainer: addon.maintainer, docs: addon.docs,
  }));
}

/** Data for the templates of an addon. */
export function templateData(config: ClusterConfig, addon: AddonDefinition, environment: NodeJS.ProcessEnv = {}): Record<string, unknown> {
  const kubernetes = config.KubernetesConfig;
  const arch = engineArch();
  const slash = (value: string): string => (value === "" || value.endsWith("/") ? value : `${value}/`);
  const known = (values: Record<string, string> | null): Record<string, string> => Object.fromEntries(Object.entries(values ?? {}).filter(([name]) => Object.hasOwn(addon.images, name)));
  const customImages = known(config.CustomAddonImages);
  let images = { ...addon.images, ...customImages };
  let custom = Object.fromEntries(Object.entries(known(config.CustomAddonRegistries)).map(([name, registry]) => [name, slash(registry)]));
  const registries = Object.fromEntries([...new Set([...Object.keys(addon.registries), ...Object.keys(images)])].map((name) => [name, name in customImages ? "" : slash(addon.registries[name] ?? "")]));
  if (kubernetes.ImageRepository === ALIYUN) {
    // This mirror keeps all images in one folder, without the folders of the original registry.
    const official = Object.keys(images).filter((name) => /^(registry\.k8s\.io|gcr\.io)\//.test(registries[name]!) && !(name in customImages) && !(name in custom));
    images = { ...images, ...Object.fromEntries(official.map((name) => [name, images[name]!.split("/").at(-1)!.split("@")[0]!])) };
    custom = { ...custom, ...Object.fromEntries(official.map((name) => [name, `${ALIYUN}/`])) };
  }
  const node = config.Nodes[0];
  const legacy = !atLeast(kubernetes.KubernetesVersion, "v1.25.0");
  return {
    KubernetesVersion: {},
    PreOneTwentyKubernetes: !atLeast(kubernetes.KubernetesVersion, "v1.20.0"),
    Arch: arch,
    ExoticArch: arch === "amd64" ? "" : `-${arch}`,
    ImageRepository: slash(kubernetes.ImageRepository),
    LoadBalancerStartIP: kubernetes.LoadBalancerStartIP,
    LoadBalancerEndIP: kubernetes.LoadBalancerEndIP,
    CustomIngressCert: kubernetes.CustomIngressCert,
    RegistryAliases: kubernetes.RegistryAliases,
    IngressAPIVersion: atLeast(kubernetes.KubernetesVersion, "v1.19.0") ? "v1" : "v1beta1",
    ContainerRuntime: kubernetes.ContainerRuntime,
    Images: images,
    Registries: registries,
    CustomRegistries: new Map(Object.entries(custom)),
    NetworkInfo: { ControlPlaneNodeIP: node?.IP ?? "", ControlPlaneNodePort: String(node?.Port ?? 0), DNSDomain: kubernetes.DNSDomain },
    Environment: { MockGoogleToken: environment["MOCK_GOOGLE_TOKEN"] ?? "" },
    LegacyPodSecurityPolicy: legacy,
    LegacyRuntimeClass: legacy,
    AutoPauseInterval: durationText(config.AutoPauseInterval),
  };
}

function durationText(nanoseconds: number): string {
  const seconds = nanoseconds / 1e9;
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = Number((seconds % 60).toFixed(9));
  return hours > 0 ? `${hours}h${minutes}m${rest}s` : minutes > 0 ? `${minutes}m${rest}s` : `${rest}s`;
}

/** The `default` function of the templates: `{{.A | default .B}}` is A, or B when A is empty. */
function orDefault(fallback: unknown, value: unknown): unknown {
  return typeof value === "string" && value !== "" ? value : fallback;
}

/** Makes the files of an addon for a cluster. */
export async function addonFiles(config: ClusterConfig, addon: AddonDefinition, environment: NodeJS.ProcessEnv = {}): Promise<NodeFile[]> {
  const data = templateData(config, addon, environment);
  return Promise.all(addon.files.map(async (file) => {
    const text = await readAsset(`addons/${file.source}`);
    return { path: file.target, content: file.template ? renderTemplate(text, data, { functions: { default: orDefault } }) : text, mode: Number.parseInt(file.mode, 8) };
  }));
}

/** Names of the images an addon uses in a cluster, in full. */
export function addonImages(config: ClusterConfig, addon: AddonDefinition): string[] {
  const data = templateData(config, addon) as { Images: Record<string, string>; Registries: Record<string, string>; CustomRegistries: Map<string, string>; ImageRepository: string };
  return Object.entries(data.Images).map(([name, image]) => `${data.CustomRegistries.get(name) ?? (data.ImageRepository || data.Registries[name])}${image}`);
}

/** Turns the addons of a cluster on and off. */
export class AddonManager {
  constructor(private readonly context: Context, private readonly config: ClusterConfig) {}

  private get kubectl(): string {
    return nodeKubectl(this.config);
  }

  /** Enables an addon and remembers it in the profile. */
  async enable(requested: string, options: AddonOptions = {}): Promise<string> {
    const { report, profiles } = this.context;
    if (requested === "efk") {
      throw new MinikubeError("MK_ADDON_ENABLE", "The current images used in the efk addon contain Log4j vulnerabilities, the addon will be disabled until images are updated, see: https://github.com/kubernetes/minikube/issues/15280");
    }
    const { name, addon } = await findAddon(requested, (message) => report.info("waiting", message));
    await this.requireNotPaused("MK_ADDON_ENABLE_PAUSED");
    this.customize(addon, options);
    const applied = await this.apply(name, addon, true, options);
    if (applied) {
      this.config.Addons = { ...this.config.Addons, [name]: true };
      await profiles.save(this.config);
    }
    return name;
  }

  /** Disables an addon and remembers it in the profile. */
  async disable(requested: string): Promise<string> {
    const { name, addon } = await findAddon(requested);
    await this.requireNotPaused("MK_ADDON_DISABLE_PAUSED");
    if (isEnabled(this.config, name, addon)) {
      await this.apply(name, addon, false, {}).catch((error: unknown) => {
        throw error instanceof CommandError ? new MinikubeError("MK_ADDON_DISABLE", `The ${name} addon could not be disabled: ${error.message}`, { cause: error }) : error;
      });
      this.config.Addons = { ...this.config.Addons, [name]: false };
      await this.context.profiles.save(this.config);
    }
    return name;
  }

  /** Enables the default addons, those that were enabled before, and more. Problems become warnings. Gives back what is enabled. */
  async enableForStart(more: readonly string[]): Promise<string[]> {
    const { report } = this.context;
    const catalog = await addonCatalog();
    const names = new Set(Object.entries(catalog).filter(([name, addon]) => isEnabled(this.config, name, addon)).map(([name]) => name));
    for (const requested of more) {
      try {
        names.add((await findAddon(requested, (message) => report.info("waiting", message))).name);
      } catch (error) {
        report.warning(`Enabling '${requested}' returned an error: ${messageOf(error)}`);
      }
    }
    names.delete("efk");
    const enabled: string[] = [];
    await Promise.all([...names].sort().map(async (name) => {
      try {
        if (await this.apply(name, catalog[name]!, true, {}, names)) enabled.push(name);
      } catch (error) {
        if (error instanceof MinikubeError && error.code === "MK_INTERRUPTED") throw error;
        report.warning(`Enabling '${name}' returned an error: ${messageOf(error)}`);
      }
    }));
    enabled.sort();
    this.config.Addons = { ...this.config.Addons, ...Object.fromEntries(enabled.map((name) => [name, true])) };
    return enabled;
  }

  private async requireNotPaused(code: "MK_ADDON_ENABLE_PAUSED" | "MK_ADDON_DISABLE_PAUSED"): Promise<void> {
    const runner = this.context.runner(this.config);
    if ((await runner.engine.state(runner.name)) !== "running") return;
    if (await this.context.runtime(this.config, runner).containers({ namespaces: ["kube-system"], state: "paused" }).then((ids) => ids.length > 0, () => false)) {
      throw new MinikubeError(code, `The cluster ${this.config.Name} is paused`);
    }
  }

  private customize(addon: AddonDefinition, options: AddonOptions): void {
    const { report } = this.context;
    const pick = (given: Readonly<Record<string, string>> | undefined, what: string): Record<string, string> => Object.fromEntries(Object.entries(given ?? {}).filter(([image, value]) => {
      if (!Object.hasOwn(addon.images, image)) report.warning(`Ignoring unknown custom ${what} ${image}`);
      else if (what === "image" && value === "") report.warning(`Ignoring empty custom image ${image}`);
      else return true;
      return false;
    }));
    const images = pick(options.images, "image");
    const registries = pick(options.registries, "registry");
    if (Object.keys(images).length > 0) this.config.CustomAddonImages = { ...this.config.CustomAddonImages, ...images };
    if (Object.keys(registries).length > 0) this.config.CustomAddonRegistries = { ...this.config.CustomAddonRegistries, ...registries };
  }

  /** Gives false when the addon is not needed here and was left out. */
  private async apply(name: string, addon: AddonDefinition, enable: boolean, options: AddonOptions, together: ReadonlySet<string> = new Set()): Promise<boolean> {
    const { report, env } = this.context;
    const config = this.config;
    this.validate(name, enable, together);
    const runner = this.context.runner(config, requirePrimary(config));
    // A stopped cluster only remembers the choice. The next start applies it.
    if ((await runner.engine.state(runner.name)) !== "running") return true;

    if (name === "gcp-auth") {
      if (!(await (enable ? this.prepareGcpAuth(options.force ?? false) : this.removeGcpAuth()))) return false;
    }
    if (name === "auto-pause" && !enable) await runner.script("systemctl disable --now auto-pause.service", { allowFailure: true });
    if (name === "default-storageclass" || name === "storage-provisioner-rancher") {
      const storageClass = name === "default-storageclass" ? "standard" : "local-path";
      if (!enable) await this.setDefaultStorageClass(storageClass, false);
      await this.applyFiles(addon, enable);
      if (enable) await this.setDefaultStorageClass(storageClass, true);
      return true;
    }
    if (enable) for (const image of addonImages(config, addon)) report.progress("option", `Using image ${image.split("@")[0]}`);
    if (addon.helm) await this.applyChart(addon.helm, enable);
    else await this.applyFiles(addon, enable, env);
    if (name === "auto-pause") await this.switchAutoPause(enable);
    if (name === "registry" && enable && (await runner.engine.needsPortForward())) {
      report.info("documentation", `Registry addon with ${config.Driver} driver uses port ${await runner.engine.publishedPort(machineName(config, requirePrimary(config)), 5000)} please use that instead of default port 5000`);
    }
    if (enable) {
      const label = POD_LABELS[name];
      if (label) {
        report.progress("healthCheck", `Verifying ${name} addon...`);
        await this.waitForPods(label.namespace, label.selector);
      }
      if (name === "gcp-auth") await this.finishGcpAuth(options.refresh ?? false);
      for (const [style, message] of afterEnable(name, config.Name)) report.info(style, message);
    }
    return true;
  }

  private validate(name: string, enable: boolean, together: ReadonlySet<string>): void {
    if (!enable) return;
    const { report } = this.context;
    const config = this.config;
    const runtime = config.KubernetesConfig.ContainerRuntime;
    if (name === "gvisor" && runtime !== "containerd") {
      throw new MinikubeError("MK_ADDON_ENABLE", "The gvisor addon can only be enabled with the containerd runtime", { advice: "Start the cluster with --container-runtime=containerd" });
    }
    if (name === "volcano" && runtime === "crio") throw new MinikubeError("MK_ADDON_ENABLE", "volcano addon does not support crio");
    if (name === "nvidia-driver-installer") throw new MinikubeError("MK_ADDON_ENABLE", `The ${name} addon is only supported with the KVM driver`, { url: "https://minikube.sigs.k8s.io/docs/tutorials/nvidia/" });
    if (name === "csi-hostpath-driver" && !config.Addons?.["volumesnapshots"] && !together.has("volumesnapshots")) {
      report.warning("For full functionality, the 'csi-hostpath-driver' addon requires the 'volumesnapshots' addon to be enabled. You can enable it by running: 'minikube addons enable volumesnapshots'");
    }
    if (name === "istio-provisioner" || name === "istio") {
      if (config.Memory !== 0 && config.Memory < 8192) report.warning(`Istio needs 8192MB of memory -- your configuration only allocates ${config.Memory}MB`);
      if (config.CPUs !== 0 && config.CPUs < 4) report.warning(`Istio needs 4 CPUs -- your configuration only allocates ${config.CPUs} CPUs`);
    }
    if (name === "ambassador") report.info("warning", "The ambassador addon has stopped working as of v1.23.0, for more details visit: https://github.com/datawire/ambassador-operator/issues/73");
    if (name === "olm") report.info("warning", "The OLM addon has stopped working, for more details visit: https://github.com/operator-framework/operator-lifecycle-manager/issues/2534");
    if (name === "metallb" && !config.KubernetesConfig.LoadBalancerStartIP) {
      report.warning("MetalLB has no addresses to give out yet. Set them with: minikube addons configure metallb");
    }
    if (name.startsWith("ingress") && process.platform !== "linux") report.info("tip", `After the addon is enabled, please run "minikube tunnel" and your ingress resources would be available at "127.0.0.1"`);
  }

  private async applyFiles(addon: AddonDefinition, enable: boolean, environment: NodeJS.ProcessEnv = {}): Promise<void> {
    const runner = this.context.runner(this.config);
    const files = await addonFiles(this.config, addon, environment);
    const manifests = files.filter((file) => file.path.endsWith(".yaml")).map((file) => `-f ${shellQuote(file.path)}`).join(" ");
    await runner.write(files);
    const verb = enable ? "apply" : "delete --ignore-not-found --timeout=60s";
    await retry(async (attempt) => {
      if (manifests) await runner.script(`${this.kubectl} ${verb}${enable && attempt > 1 ? " --force" : ""} ${manifests}`, { timeout: 90_000 });
    }, { timeout: 120_000, signal: this.context.signal });
    if (!enable) await runner.script(`rm -f ${files.map((file) => shellQuote(file.path)).join(" ")}`);
  }

  private async applyChart(chart: NonNullable<AddonDefinition["helm"]>, enable: boolean): Promise<void> {
    const runner = this.context.runner(this.config);
    const helm = "env KUBECONFIG=/var/lib/minikube/kubeconfig /usr/bin/helm";
    if (!enable) {
      await runner.script(`${helm} uninstall ${chart.name} --namespace ${chart.namespace} --ignore-not-found`, { timeout: 120_000 });
      return;
    }
    if (!(await runner.exists("/usr/bin/helm"))) await this.installHelm();
    await runner.script(`${helm} upgrade --install ${chart.name} ${chart.repo} --create-namespace --namespace ${chart.namespace} ${chart.values.map((value) => `--set ${shellQuote(value)}`).join(" ")}`, { timeout: 180_000 });
  }

  private async installHelm(): Promise<void> {
    await this.context.runner(this.config).script(`cd "$(mktemp -d)"
curl -fsSL -o get_helm.sh https://raw.githubusercontent.com/helm/helm/main/scripts/get-helm-4
HELM_INSTALL_DIR=/usr/bin bash ./get_helm.sh`, { timeout: 180_000 });
  }

  private async setDefaultStorageClass(name: string, enable: boolean): Promise<void> {
    const client = await this.context.client(this.config);
    try {
      const path = "/apis/storage.k8s.io/v1/storageclasses";
      await retry(async () => {
        for (const item of await client.list(path)) {
          const wanted = enable && item.metadata.name === name;
          if (!enable && item.metadata.name !== name) continue;
          await client.merge(`${path}/${item.metadata.name}`, { metadata: { annotations: { "storageclass.kubernetes.io/is-default-class": String(wanted) } } });
        }
      }, { timeout: 60_000, signal: this.context.signal });
    } finally {
      client.close();
    }
  }

  private async switchAutoPause(enable: boolean): Promise<void> {
    const { report, kubeconfig } = this.context;
    report.info("option", "auto-pause addon is an alpha feature and still in early development. Please file issues to help us make it better.");
    report.info("option", "https://github.com/kubernetes/minikube/issues?q=state%3Aopen%20label%3Aco%2Fauto-pause");
    const engine = this.context.engine(this.config.Driver);
    const node = requirePrimary(this.config);
    if (enable) await this.context.runner(this.config).script("systemctl daemon-reload && systemctl enable --now auto-pause.service");
    const server = new URL(await this.context.serverUrl(this.config));
    if (enable) server.port = String((await engine.needsPortForward()) ? await engine.publishedPort(machineName(this.config, node), 32443) : 32443);
    await kubeconfig.setServer(this.config.Name, server.toString().replace(/\/$/, ""));
  }

  /** Waits until all pods with a label are ready. Pods of finished jobs do not count. */
  private async waitForPods(namespace: string, selector: string): Promise<void> {
    const client = await this.context.client(this.config);
    let waiting = "no pod has shown up";
    try {
      await poll(async () => {
        const pods = (await client.list<Pod>(`/api/v1/namespaces/${namespace}/pods`, selector)).filter((pod) => pod.status.phase !== "Succeeded");
        const pending = pods.filter((pod) => !hasCondition(pod.status.conditions, "Ready"));
        if (pods.length > 0) waiting = pending.map((pod) => `${pod.metadata.name}: ${podProblem(pod)}`).join(", ");
        return pods.length > 0 && pending.length === 0 ? true : undefined;
      }, {
        timeout: VERIFY_TIMEOUT, interval: 500, signal: this.context.signal,
        onTimeout: (error) => new MinikubeError("K8S_COMPONENT_TIMEOUT", `waiting for ${selector} pods: ${error ?? waiting}`),
      });
    } finally {
      client.close();
    }
  }

  // --- gcp-auth ---------------------------------------------------------------------------

  private async prepareGcpAuth(force: boolean): Promise<boolean> {
    const { env, report } = this.context;
    const home = env["HOME"] || homedir();
    const candidates = [
      env["GOOGLE_APPLICATION_CREDENTIALS"],
      ...(env["CLOUDSDK_CONFIG"] ? [join(env["CLOUDSDK_CONFIG"], "application_default_credentials.json")] : []),
      process.platform === "win32" ? join(env["APPDATA"] ?? home, "gcloud", "application_default_credentials.json") : join(home, ".config", "gcloud", "application_default_credentials.json"),
    ];
    if (!force && !env["GOOGLE_APPLICATION_CREDENTIALS"] && (await readIfExists("/sys/class/dmi/id/product_name"))?.includes("Google Compute Engine")) {
      report.warning("It seems that you are running in GCE, which means authentication should work without the GCP Auth addon. If you would still like to authenticate using a credentials file, use the --force flag.");
      return false;
    }
    const path = candidates.find(Boolean);
    let credentials: string | undefined;
    for (const candidate of path === env["GOOGLE_APPLICATION_CREDENTIALS"] ? [path] : candidates) {
      if (candidate) credentials ??= await readIfExists(candidate);
    }
    if (!credentials) {
      throw new MinikubeError("MK_CREDENTIALS_NOT_FOUND", "Could not find any GCP credentials. Either run `gcloud auth application-default login` or set the GOOGLE_APPLICATION_CREDENTIALS environment variable to the path of your credentials file.");
    }
    let project = env["GOOGLE_CLOUD_PROJECT"] ?? "";
    if (!project && which("gcloud", env)) project = (await run("gcloud", ["config", "get-value", "project"], { env, allowFailure: true, timeout: 30_000 })).stdout.trim();
    if (!project) report.warning("Could not determine a Google Cloud project, which might be ok. To set it, run `gcloud config set project <project name>`, or set the GOOGLE_CLOUD_PROJECT environment variable.");
    await this.context.runner(this.config).write([{ path: CREDENTIALS, content: credentials, mode: 0o444 }, { path: PROJECT, content: project, mode: 0o444 }]);
    await this.editServiceAccounts((secrets) => (secrets.some((secret) => secret.name === "gcp-auth") ? undefined : [...secrets, { name: "gcp-auth" }]));
    return true;
  }

  private async removeGcpAuth(): Promise<boolean> {
    await this.context.runner(this.config).script(`rm -f ${CREDENTIALS} ${PROJECT}`);
    await this.editServiceAccounts((secrets) => (secrets.some((secret) => secret.name === "gcp-auth") ? secrets.filter((secret) => secret.name !== "gcp-auth") : undefined), true);
    return true;
  }

  private async editServiceAccounts(change: (secrets: { name: string }[]) => { name: string }[] | undefined, removeSecret = false): Promise<void> {
    const client = await this.context.client(this.config);
    try {
      for (const { metadata } of await client.list("/api/v1/namespaces")) {
        const base = `/api/v1/namespaces/${metadata.name}`;
        if (removeSecret && !["kube-system", "gcp-auth"].includes(metadata.name)) await client.remove(`${base}/secrets/gcp-auth`);
        for (const account of await client.list<KubeObject & { imagePullSecrets?: { name: string }[] }>(`${base}/serviceaccounts`)) {
          const next = change(account.imagePullSecrets ?? []);
          if (next) await client.merge(`${base}/serviceaccounts/${account.metadata.name}`, { imagePullSecrets: next.length > 0 ? next : null });
        }
      }
    } finally {
      client.close();
    }
  }

  private async finishGcpAuth(refresh: boolean): Promise<void> {
    if (!refresh) return;
    const client = await this.context.client(this.config);
    try {
      for (const { metadata } of await client.list("/api/v1/namespaces")) {
        if (["kube-system", "gcp-auth"].includes(metadata.name)) continue;
        await Promise.all((await client.list<Pod & { metadata: { ownerReferences?: { controller?: boolean }[] } }>(`/api/v1/namespaces/${metadata.name}/pods`))
          .filter((pod) => pod.metadata.labels?.["gcp-auth-skip-secret"] === undefined).map((pod) => recreatePod(client, metadata.name, pod)));
      }
    } finally {
      client.close();
    }
  }
}

/** Deletes a pod. One that no controller owns is made again, since nothing else would do it. */
async function recreatePod(client: KubeClient, namespace: string, pod: Pod & { metadata: { ownerReferences?: { controller?: boolean }[] } }): Promise<void> {
  const path = `/api/v1/namespaces/${namespace}/pods`;
  await client.remove(`${path}/${pod.metadata.name}`);
  if (pod.metadata.ownerReferences?.some((owner) => owner.controller)) return;
  await poll(async () => {
    try {
      const current = await client.get<Pod>(`${path}/${pod.metadata.name}`);
      return current.metadata.uid === pod.metadata.uid ? undefined : true;
    } catch (error) {
      if (isNotFound(error)) return true;
      throw error;
    }
  }, { timeout: 60_000, interval: 500, onTimeout: () => new MinikubeError("K8S_COMPONENT_TIMEOUT", `pod ${pod.metadata.name} was not deleted in time`) });
  const { name, labels, annotations } = pod.metadata;
  await client.create(path, { apiVersion: "v1", kind: "Pod", metadata: { name, namespace, ...(labels && { labels }), ...(annotations && { annotations }) }, spec: { ...pod.spec, nodeName: undefined } });
}

/** Says why a pod is not ready. */
export function podProblem(pod: Pod): string {
  for (const container of pod.status.containerStatuses ?? []) {
    for (const state of Object.values(container.state ?? {})) if (state.reason) return `${state.reason}${state.message ? ` (${state.message.slice(0, 200)})` : ""}`;
  }
  return pod.status.phase ?? "Pending";
}

function afterEnable(name: string, profile: string): [Style, string][] {
  const flag = profile === "minikube" ? "" : ` -p ${profile}`;
  switch (name) {
    case "dashboard":
      return [["tip", `Some dashboard features require the metrics-server addon. To enable all features please run:

	minikube${flag} addons enable metrics-server
`]];
    case "headlamp":
      return [["tip", `To access Headlamp, use the following command:

	minikube${flag} service headlamp -n headlamp
`], ["tip", `To authenticate in Headlamp, fetch the Authentication Token using the following command:

        kubectl create token headlamp --duration 24h -n headlamp
`], ["tip", `Headlamp can display more detailed information when metrics-server is installed. To install it, run:

	minikube${flag} addons enable metrics-server
`]];
    case "traefik":
      return [["tip", `To open the Traefik dashboard:

	minikube${flag} addons open traefik

    For more information see https://minikube.sigs.k8s.io/docs/handbook/addons/traefik
`]];
    case "yakd":
      return [["tip", `To access YAKD - Kubernetes Dashboard, wait for Pod to be ready and run the following command:

	minikube${flag} service yakd-dashboard -n yakd-dashboard
`]];
    case "gcp-auth":
      return [
        ["notice", `Your GCP credentials will now be mounted into every pod created in the ${profile} cluster.`],
        ["notice", "If you don't want your credentials mounted into a specific pod, add a label with the `gcp-auth-skip-secret` key to your pod configuration."],
      ];
    default:
      return [];
  }
}

