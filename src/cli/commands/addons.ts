import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { AddonManager, addonCatalog, findAddon, isEnabled, listAddons } from "../../addons/index.js";
import { unpauseCluster, isPaused } from "../../cluster/pause.js";
import { hasKubernetes, type ClusterConfig } from "../../config/types.js";
import { MinikubeError, messageOf } from "../../errors.js";
import { findService } from "../../network/services.js";
import { goJson } from "../../util/json.js";
import { renderTable } from "../../util/table.js";
import { Prompt } from "../../util/terminal.js";
import { parseDuration, toNanoseconds } from "../../util/units.js";
import { healthyCluster, loadCluster, print, printLine, usage, type CommandTable, type Invocation } from "../invocation.js";
import { showService } from "./network.js";

const OFFICIAL = new Set(["Google", "Kubernetes", "minikube"]);
const GREEN = "\u001b[32m";
const RESET = "\u001b[0m";

function addonArgument(run: Invocation, action: string): string {
  if (run.args.length !== 1) throw usage(`usage: minikube addons ${action} ADDON_NAME`);
  return run.args[0]!;
}

/** Reads `name=value,other=value`. */
function pairs(text: string, option: string): Record<string, string> {
  return Object.fromEntries(text.split(",").map((part) => part.trim()).filter(Boolean).map((part) => {
    const at = part.indexOf("=");
    if (at < 1) throw usage(`--${option} has to look like name=value, but ${JSON.stringify(part)} does not`);
    return [part.slice(0, at), part.slice(at + 1)];
  }));
}

async function assertNotPaused(run: Invocation, config: ClusterConfig, enable: boolean): Promise<void> {
  const state = await run.context.engine(config.Driver).state(config.Name);
  if (state !== "running" || !(await isPaused(run.context, config))) return;
  throw new MinikubeError(enable ? "MK_ADDON_ENABLE_PAUSED" : "MK_ADDON_DISABLE_PAUSED", `Can't ${enable ? "enable" : "disable"} addon on a paused cluster, please unpause the cluster first.`);
}

async function enable(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const { report } = context;
  const wanted = addonArgument(run, "enable");
  const config = await loadCluster(run);
  if (!hasKubernetes(config)) throw usage("You cannot enable addons on a cluster without Kubernetes, to enable Kubernetes on your cluster, run: minikube start --kubernetes-version=stable");
  await assertNotPaused(run, config, true);
  const { name, addon } = await findAddon(wanted, (message) => report.info("waiting", message));
  if (OFFICIAL.has(addon.maintainer)) {
    report.info("tip", `${name} is an addon maintained by ${addon.maintainer}. For any concerns contact minikube on GitHub.\nYou can view the list of minikube maintainers at: https://github.com/kubernetes/minikube/blob/master/OWNERS`);
  } else {
    report.info("warning", `${name} is a 3rd party addon and is not maintained or verified by minikube maintainers, enable at your own risk.`);
    if (addon.verifiedMaintainer) report.info("tip", `${name} is maintained by ${addon.maintainer} for any concerns contact ${addon.verifiedMaintainer} on GitHub.`);
    else report.info("warning", `${name} does not currently have an associated maintainer.`);
  }
  await new AddonManager(context, config).enable(name, {
    images: pairs(flags.string("images"), "images"), registries: pairs(flags.string("registries"), "registries"), force: flags.bool("force"), refresh: flags.bool("refresh"),
  });
  report.info("addonEnable", `The '${name}' addon is enabled`);
}

async function disable(run: Invocation): Promise<void> {
  const { context } = run;
  const wanted = addonArgument(run, "disable");
  const config = await loadCluster(run);
  await assertNotPaused(run, config, false);
  if (wanted === "heapster") throw new MinikubeError("SVC_ADDON_UNSUPPORTED", "The heapster addon is depreciated. please try to disable metrics-server instead");
  const addon = (await addonCatalog())[wanted];
  if (!addon) throw new MinikubeError("SVC_ADDON_UNSUPPORTED", `'${wanted}' is not a valid minikube addon`);
  if (isEnabled(config, wanted, addon)) await new AddonManager(context, config).disable(wanted);
  context.report.info("addonDisable", `The '${wanted}' addon is disabled`);
}

async function list(run: Invocation): Promise<void> {
  const { context, flags, profile } = run;
  if (run.args.length > 0) throw usage("usage: minikube addons list");
  const output = flags.string("output").toLowerCase();
  if (output !== "list" && output !== "json") throw usage(`invalid output format: ${flags.string("output")}. Valid values: 'list', 'json'`);
  const config = await context.profiles.load(profile);
  const addons = await listAddons(config);
  const docs = flags.bool("docs");
  if (output === "json") {
    print(goJson(Object.fromEntries(addons.map((addon) => [addon.name, config ? {
      ...(docs && { Docs: addon.docs, Maintainer: addon.maintainer }), Profile: config.Name, Status: addon.enabled ? "enabled" : "disabled",
    } : {}]))));
    return;
  }
  const color = process.stdout.isTTY && run.emoji;
  const rows = addons.map((addon) => {
    const state = config ? [config.Name, addon.enabled ? "enabled ✅" : "disabled"] : [];
    const row = [addon.name, ...state, addon.maintainer || "3rd party (unknown)", ...(docs ? [addon.docs || "n/a"] : [])];
    return color && addon.enabled ? row.map((cell) => `${GREEN}${cell}${RESET}`) : row;
  });
  print(renderTable(["ADDON NAME", ...(config ? ["PROFILE", "STATUS"] : []), "MAINTAINER", ...(docs ? ["DOCS"] : [])], rows));
  if ((await context.profiles.list()).filter((other) => other.config).length > 1) context.report.info("tip", "To see addons list for other profiles use: `minikube addons -p name list`");
}

async function images(run: Invocation): Promise<void> {
  const name = addonArgument(run, "images");
  const output = run.flags.string("output").toLowerCase();
  if (output !== "table" && output !== "json") throw usage(`invalid output format: ${run.flags.string("output")}. Valid values: 'table', 'json'`);
  const { report } = run.context;
  const addon = (await addonCatalog())[name];
  if (!addon) return report.problem("failure", `No such addon ${name}`);
  const entries = Object.entries(addon.images).sort(([left], [right]) => (left < right ? -1 : 1));
  if (output === "json") return print(goJson(entries.map(([key, image]) => `${addon.registries[key] ?? ""}/${image}`)));
  if (entries.length === 0) return report.info("option", `${name} doesn't have images.`);
  report.info("option", `${name} has the following images:`);
  print(renderTable(["IMAGE NAME", "DEFAULT IMAGE", "DEFAULT REGISTRY"], entries.map(([key, image]) => [key, image, addon.registries[key] ?? ""])));
}

async function open(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const name = addonArgument(run, "open");
  const config = await healthyCluster(run);
  const addon = (await addonCatalog())[name];
  if (!addon) throw usage(`addon '${name}' is not a valid addon packaged with minikube.\nTo see the list of available addons run:\nminikube addons list`);
  if (!isEnabled(config, name, addon)) throw new MinikubeError("SVC_ADDON_NOT_ENABLED", `addon '${name}' is currently not enabled.\nTo enable this addon run:\nminikube addons enable ${name}`);
  const label = "kubernetes.io/minikube-addons-endpoint";
  const client = await context.client(config);
  let found: { namespace: string; name: string }[];
  try {
    const { items } = await client.get<{ items: { metadata: { name: string; namespace: string } }[] }>(`/api/v1/services?labelSelector=${encodeURIComponent(`${label}=${name}`)}`);
    found = items.map(({ metadata }) => metadata);
  } finally {
    client.close();
  }
  if (found.length === 0) throw new MinikubeError("SVC_NOT_FOUND", `This addon does not have an endpoint defined for the 'addons open' command.\nYou can add one by annotating a service with the label ${label}:${name}`);
  const options = { format: flags.string("format"), https: flags.bool("https") };
  const services = await Promise.all(found.map((service) => findService(context, config, service.name, { ...options, namespace: service.namespace, wait: flags.number("wait") * 1000 })));
  await showService(run, config, services, options);
}

interface AddonSettings {
  "registry-creds"?: Record<string, string | Record<string, string>>;
}

async function settingsFrom(path: string): Promise<AddonSettings> {
  if (!path) return {};
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw usage((error as NodeJS.ErrnoException).code === "ENOENT" ? "config file does not exist" : `error opening config file: ${path}`, "provide a valid config file");
  }
  try {
    return (JSON.parse(text) as { addons?: AddonSettings }).addons ?? {};
  } catch (error) {
    throw usage(`error reading config file: ${messageOf(error)}`, "provide a valid config file");
  }
}

async function configure(run: Invocation): Promise<void> {
  const { context, profile } = run;
  const { report, profiles } = context;
  const name = addonArgument(run, "configure");
  const path = run.flags.string("config-file");
  if (path) printLine(`Reading ${name} configs from ${path}`);
  const given = await settingsFrom(path);
  const config = await loadCluster(run);
  const kubernetes = config.KubernetesConfig;
  const addon = (await addonCatalog())[name];
  using prompt = new Prompt();
  const save = async (refresh: boolean): Promise<void> => {
    await profiles.save(config);
    if (refresh && addon && isEnabled(config, name, addon)) await new AddonManager(context, config).enable(name, { force: true });
  };
  switch (name) {
    case "metallb": {
      const accept = (answer: string): string | undefined => (isIP(answer) ? undefined : "--Error, that is not an IP address:");
      kubernetes.LoadBalancerStartIP = await prompt.ask("-- Enter Load Balancer Start IP: ", { accept });
      kubernetes.LoadBalancerEndIP = await prompt.ask("-- Enter Load Balancer End IP: ", { accept });
      await profiles.save(config);
      await new AddonManager(context, config).enable(name, {});
      break;
    }
    case "ingress": {
      const certificate = await prompt.ask('-- Enter custom cert (format is "namespace/secret"): ', { accept: (answer) => (/^.+\/.+$/.test(answer) ? undefined : "--Error, the format is namespace/secret:") });
      if (kubernetes.CustomIngressCert && !(await prompt.confirm("A custom cert for ingress has already been set. Do you want overwrite it?"))) return;
      kubernetes.CustomIngressCert = certificate;
      await save(false);
      break;
    }
    case "registry-aliases":
      kubernetes.RegistryAliases = await prompt.ask("-- Enter registry aliases separated by space: ", {
        accept: (answer) => (answer.split(" ").every((alias) => /^[\w-]+(\.[\w-]+)+$/.test(alias)) ? undefined : "--Error, aliases look like example.org:"),
      });
      await save(true);
      break;
    case "auto-pause": {
      const interval = parseDuration(await prompt.ask("-- Enter interval time of auto-pause-interval (ex. 1m0s): "));
      if (interval <= 0) throw usage("Interval must be greater than 0s");
      config.AutoPauseInterval = toNanoseconds(interval);
      if (addon && isEnabled(config, name, addon) && (await context.engine(config.Driver).state(config.Name)) === "running") await unpauseCluster(context, profile, { namespaces: "all" });
      await save(true);
      break;
    }
    case "registry-creds":
      await configureCredentials(run, config, given["registry-creds"], prompt);
      break;
    default:
      report.problem("failure", `${name} has no available configuration options`);
      return;
  }
  report.info("success", `${name} was successfully configured`);
}

/** What `registry-creds` keeps for one kind of registry. */
interface RegistryQuestions {
  /** Last part of the name of the secret. */
  cloud: string;
  title: string;
  /** Names of the switch and of the group in a configuration file. */
  toggle: string;
  group: string;
  fields: RegistryField[];
}

interface RegistryField {
  /** Key in the secret. */
  key: string;
  /** Name in a configuration file. */
  name: string;
  question: string;
  /** Not asked for unless the answer to this question is yes. */
  only?: string;
  optional?: boolean;
  secret?: boolean;
  /** The answer is the path of a file whose text is stored. */
  file?: boolean;
  /** What is stored for a registry that is not used. */
  fallback?: string;
}

const REGISTRIES: readonly RegistryQuestions[] = [
  {
    cloud: "ecr", title: "AWS Elastic Container Registry", toggle: "enableAWSEcr", group: "awsEcrConfigs",
    fields: [
      { key: "AWS_ACCESS_KEY_ID", name: "awsAccessID", question: "-- Enter AWS Access Key ID: " },
      { key: "AWS_SECRET_ACCESS_KEY", name: "awsAccessKey", question: "-- Enter AWS Secret Access Key: ", secret: true },
      { key: "AWS_SESSION_TOKEN", name: "awsSessionToken", question: "-- (Optional) Enter AWS Session Token: ", optional: true, secret: true, fallback: "" },
      { key: "aws-region", name: "awsRegion", question: "-- Enter AWS Region: " },
      { key: "aws-account", name: "awsAccount", question: "-- Enter 12 digit AWS Account ID (Comma separated list): " },
      { key: "aws-assume-role", name: "awsRole", question: "-- (Optional) Enter ARN of AWS role to assume: ", optional: true },
    ],
  },
  {
    cloud: "gcr", title: "Google Container Registry", toggle: "enableGCR", group: "gcrConfigs",
    fields: [
      { key: "application_default_credentials.json", name: "gcrPath", question: "-- Enter path to credentials (e.g. /home/user/.config/gcloud/application_default_credentials.json):", file: true },
      { key: "gcrurl", name: "gcrURL", question: "-- Enter GCR URL (e.g. https://asia.gcr.io):", only: "-- Do you want to change the GCR URL (Default https://gcr.io)?", fallback: "https://gcr.io" },
    ],
  },
  {
    cloud: "dpr", title: "Docker Registry", toggle: "enableDockerRegistry", group: "dockerConfigs",
    fields: [
      { key: "DOCKER_PRIVATE_REGISTRY_SERVER", name: "dockerServer", question: "-- Enter docker registry server url: " },
      { key: "DOCKER_PRIVATE_REGISTRY_USER", name: "dockerUser", question: "-- Enter docker registry username: " },
      { key: "DOCKER_PRIVATE_REGISTRY_PASSWORD", name: "dockerPass", question: "-- Enter docker registry password: ", secret: true },
    ],
  },
  {
    cloud: "acr", title: "Azure Container Registry", toggle: "enableACR", group: "acrConfigs",
    fields: [
      { key: "ACR_URL", name: "acrURL", question: "-- Enter Azure Container Registry (ACR) URL: " },
      { key: "ACR_CLIENT_ID", name: "acrClientID", question: "-- Enter client ID (service principal ID) to access ACR: " },
      { key: "ACR_PASSWORD", name: "acrPassword", question: "-- Enter service principal password to access Azure Container Registry: ", secret: true },
    ],
  },
];

/** Gets one value, from the configuration file when it has the group, else from a question. */
async function registryValue(field: RegistryField, group: Record<string, string> | undefined, prompt: Prompt): Promise<string> {
  const { fallback = "changeme" } = field;
  let value: string;
  if (group) value = group[field.name] ?? "";
  else if (field.only && !(await prompt.confirm(field.only))) return fallback;
  else value = await prompt.ask(field.question, { secret: field.secret ?? false, optional: field.optional ?? false });
  if (!field.file || !value) return value;
  return readFile(value, "utf8").catch((error: unknown) => {
    throw usage(`Error reading ${value}: ${messageOf(error)}`);
  });
}

/** Asks for the credentials of registries, or takes them from a file, and stores them as the secrets that the addon reads. */
async function configureCredentials(run: Invocation, config: ClusterConfig, given: AddonSettings["registry-creds"], prompt: Prompt): Promise<void> {
  const secrets: object[] = [];
  for (const { cloud, title, toggle, group, fields } of REGISTRIES) {
    const action = given?.[toggle] || "prompt";
    if (typeof action !== "string" || !["prompt", "enable", "disable"].includes(action)) throw usage(`Invalid value for ${toggle} (${JSON.stringify(action)}).  Must be one of 'disable', 'enable' or 'prompt'`);
    const values = given?.[group];
    if (action === "enable" && typeof values !== "object") throw usage(`The configuration file enables ${title}, but has no ${group}`);
    const wanted = action === "enable" || (action === "prompt" && (await prompt.confirm(`\nDo you want to enable ${title}?`)));
    const data: Record<string, string> = {};
    for (const field of fields) {
      const value = wanted ? await registryValue(field, action === "enable" ? (values as Record<string, string>) : undefined, prompt) : (field.fallback ?? "changeme");
      data[field.key] = Buffer.from(value).toString("base64");
    }
    secrets.push({
      apiVersion: "v1", kind: "Secret", type: "Opaque", data,
      metadata: { name: `registry-creds-${cloud}`, namespace: "kube-system", labels: { app: "registry-creds", cloud, "kubernetes.io/minikube-addons": "registry-creds" } },
    });
  }
  // `kubectl apply` would write the credentials into an annotation once more.
  await run.context.kubectl(config, "replace --force -f -", { input: JSON.stringify({ apiVersion: "v1", kind: "List", items: secrets }) });
}

export const addons: CommandTable = {
  "addons enable": enable,
  "addons disable": disable,
  "addons list": list,
  "addons images": images,
  "addons open": open,
  "addons configure": configure,
};

