import { stringify } from "yaml";
import { requirePrimary } from "../../cluster/context.js";
import { clusterStatus, clusterState } from "../../cluster/status.js";
import { updateKubeconfig } from "../../cluster/start.js";
import { DEFAULT_PROFILE } from "../../config/home.js";
import { isValidProfileName } from "../../config/profiles.js";
import { SETTINGS } from "../../config/settings.js";
import { DRIVERS, hasKubernetes, isHighlyAvailable, type ClusterConfig } from "../../config/types.js";
import { MinikubeError, messageOf } from "../../errors.js";
import { knownVersions } from "../../kube/versions.js";
import { Template } from "../../util/gotemplate.js";
import { goJson } from "../../util/json.js";
import { renderTable } from "../../util/table.js";
import { OLDEST_KUBERNETES_VERSION } from "../../version.js";
import { compareVersions } from "../../util/semver.js";
import { print, printError, printLine, runningCluster, usage, type CommandTable, type Invocation } from "../invocation.js";

/** Settings that have a list of values, and where the list comes from. */
const DEFAULTS: Readonly<Record<string, () => Promise<string[]>>> = {
  driver: () => Promise.resolve([...DRIVERS]),
  "kubernetes-version": async () => (await knownVersions()).filter((version) => compareVersions(version, OLDEST_KUBERNETES_VERSION) >= 0),
};

/** Colors that the original gives rows of tables. */
const GREEN = "\u001b[32m";
const RED = "\u001b[31m";
const RESET = "\u001b[0m";

function setCount(args: readonly string[]): void {
  if (args.length === 2) return;
  throw usage(`${args.length < 2 ? "not enough" : "too many"} arguments (${args.length}).\nusage: minikube config set PROPERTY_NAME PROPERTY_VALUE`);
}

async function get(run: Invocation): Promise<number> {
  const { args, context } = run;
  if (args.length !== 1) {
    printError(args.length === 0 ? "Error: not enough arguments.\nusage: minikube config get PROPERTY_NAME\n" : `Error: too many arguments (${args.length})\nusage: minikube config get PROPERTY_NAME\n`);
    return 14;
  }
  const value = await context.settings.get(args[0]!);
  if (value === undefined) {
    printError("Error: specified key could not be found in config\n");
    return 14;
  }
  printLine(typeof value === "object" && !Array.isArray(value) ? Object.keys(value).join("\n") : Array.isArray(value) ? value.join(",") : String(value));
  return 0;
}

/** Prints a value the way that Go's `%v` shows it. */
function shown(value: unknown): string {
  if (Array.isArray(value)) return `[${value.join(" ")}]`;
  if (value && typeof value === "object") return `map[${Object.entries(value).map(([key, item]) => `${key}:${item === null ? "<nil>" : String(item)}`).join(" ")}]`;
  return String(value);
}

function printList(values: readonly string[], output: string): void {
  if (output === "") for (const value of values) printLine(`* ${value}`);
  else if (output === "json") printLine(goJson(values));
  else if (output === "yaml") printLine(stringify(values));
  else throw usage("error: --output must be 'yaml' or 'json'");
}

/** Finds out how a cluster is doing, in the words of `minikube profile list`. */
async function stateOf(run: Invocation, config: ClusterConfig): Promise<string> {
  try {
    return (await clusterState(run.context, config, await clusterStatus(run.context, config))).StatusName;
  } catch (error) {
    run.context.logger.log("W", `status of ${config.Name}: ${messageOf(error)}`);
    return "Unknown";
  }
}

async function listProfiles(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const output = flags.string("output").toLowerCase();
  if (output !== "table" && output !== "json") throw usage(`invalid output format: ${flags.string("output")}. Valid values: 'table', 'json'`);
  const light = flags.bool("light");
  const found = await context.profiles.list();
  const valid = found.flatMap(({ name, config }) => (config ? [{ name, config }] : []));
  const invalid = found.filter(({ config }) => !config).map(({ name }) => name);
  const current = await context.kubeconfig.current();
  const states = await Promise.all(valid.map(async ({ config }) => (light ? "Skipped" : stateOf(run, config))));
  if (output === "json") {
    print(goJson({
      invalid: light ? [] : invalid.map((name) => ({ Name: name, Status: "", Config: null, Active: name === run.profile, ActiveKubeContext: false })),
      valid: valid.map(({ name, config }, index) => ({ Name: name, Status: states[index], Config: config, Active: name === run.profile, ActiveKubeContext: name === current })),
    }));
    return;
  }
  if (valid.length === 0) throw new MinikubeError("MK_USAGE_NO_PROFILE", "No minikube profile was found.", { advice: "You can create one using 'minikube start'." });
  const detailed = flags.bool("detailed");
  const color = process.stdout.isTTY && run.emoji;
  const rows = valid.map(({ name, config }, index) => {
    const state = states[index]!;
    const plane = requirePrimary(config);
    const available = isHighlyAvailable(config);
    const row = [
      name, config.Driver, config.KubernetesConfig.ContainerRuntime, available ? config.KubernetesConfig.APIServerHAVIP : plane.IP,
      ...(detailed ? [String(available ? config.APIServerPort : plane.Port)] : []),
      hasKubernetes(config) ? config.KubernetesConfig.KubernetesVersion : "N/A", state, String(config.Nodes.length), name === run.profile ? "*" : "", name === current ? "*" : "",
    ];
    const paint = ["Running", "OK", "Configured"].includes(state) ? GREEN : ["Stopped", "Paused", "Skipped"].includes(state) ? "" : RED;
    return color && paint ? row.map((cell) => `${paint}${cell}${RESET}`) : row;
  });
  const header = ["PROFILE", "DRIVER", "RUNTIME", "IP", ...(detailed ? ["PORT"] : []), "VERSION", "STATUS", "NODES", "ACTIVE PROFILE", "ACTIVE KUBECONTEXT"];
  print(renderTable(header, rows));
  if (light || invalid.length === 0) return;
  context.report.warning(`Found ${invalid.length} invalid profile(s) ! `);
  printError(invalid.map((name) => `\t ${name}\n`).join(""));
  context.report.problem("tip", "You can delete them using the following command(s): ");
  printError(invalid.map((name) => `\t $ minikube delete -p ${name} \n`).join(""));
}

async function chooseProfile(run: Invocation): Promise<void> {
  const { args, context } = run;
  const { report } = context;
  if (args.length === 0) return printLine(`* ${run.profile}`);
  if (args.length > 1) throw usage("usage: minikube profile [MINIKUBE_PROFILE_NAME]");
  const name = args[0] === "default" ? DEFAULT_PROFILE : args[0]!;
  if (!isValidProfileName(name)) {
    report.warning(`Profile name '${name}' is not valid`);
    throw usage("Only alphanumeric and dashes '-' are permitted. Minimum 1 character, starting with alphanumeric.");
  }
  if (!(await context.profiles.exists(name))) {
    report.problem("failure", `profile "${name}" not found`);
    report.problem("tip", `if you want to create a profile you can by this command: minikube start -p ${name}`);
    return;
  }
  await context.settings.set("profile", name);
  const config = await context.profiles.require(name);
  if (config.KeepContext) {
    report.info("success", `Skipped switching kubectl context for ${name} because --keep-context was set.`);
    report.info("success", `To connect to this cluster, use: kubectl --context=${name}`);
  } else {
    await context.kubeconfig.use(name).catch((error: unknown) => report.problem("sad", `Error while setting kubectl current context :  ${messageOf(error)}`));
  }
  report.info("success", `minikube profile was successfully set to ${name}`);
}

export const configuration: CommandTable = {
  "config set": async (run) => {
    setCount(run.args);
    const [name, value] = run.args as [string, string];
    if (await run.context.settings.set(name, value)) run.context.report.warning("These changes will take effect upon a minikube delete and then a minikube start");
  },
  "config unset": async (run) => {
    if (run.args.length !== 1) throw usage("usage: minikube config unset PROPERTY_NAME");
    await run.context.settings.unset(run.args[0]!);
  },
  "config get": get,
  "config view": async (run) => {
    const template = new Template(run.flags.string("format"));
    for (const [key, value] of Object.entries(await run.context.settings.all()).sort()) print(template.render({ ConfigKey: key, ConfigValue: shown(value) }));
  },
  "config defaults": async (run) => {
    const [name] = run.args;
    if (run.args.length !== 1) throw usage("usage: minikube config list PROPERTY_NAME");
    if (!SETTINGS[name!]) throw usage(`error getting defaults: property name "${name}" not found`);
    const values = DEFAULTS[name!];
    if (!values) throw usage(`error getting defaults: ${name} is not a valid option for the \`defaults\` command; to see valid options run \`minikube config defaults -h\``);
    printList(await values(), run.flags.string("output").toLowerCase());
  },
  profile: chooseProfile,
  "profile list": listProfiles,
  "update-context": async (run) => {
    const { context, profile } = run;
    const config = await runningCluster(run);
    const { report, kubeconfig } = context;
    const server = await context.serverUrl(config);
    const before = await kubeconfig.server(profile);
    await updateKubeconfig(context, config, server);
    const { hostname, port } = new URL(server);
    if (before === server) report.info("meh", `No changes required for the "${profile}" context`);
    else report.info("celebrate", `"${profile}" context has been updated to point to ${hostname}:${port}`);
    await kubeconfig.use(profile);
    report.info("kubectl", `Current context is "${profile}"`);
  },
};
