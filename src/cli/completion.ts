import { addonCatalog } from "../addons/index.js";
import type { Context } from "../cluster/context.js";
import { DEFAULT_PROFILE } from "../config/home.js";
import { DRIVERS } from "../config/types.js";
import { SETTINGS } from "../config/settings.js";
import { knownVersions } from "../kube/versions.js";
import { WAIT_COMPONENTS } from "../kube/health.js";
import { readAsset } from "../util/assets.js";
import { SHELLS } from "./shells.js";
import { commandName, findCommand, globalFlags, ownFlags, type CommandPath, type CommandSpec, type FlagSpec } from "./spec.js";

/** Shells that complete commands. */
export type CompletionShell = "bash" | "zsh" | "fish" | "powershell";

/** What a shell can offer for the word at the cursor. */
export interface Completion {
  items: { value: string; description: string }[];
  /** Offer file names when there are no items. */
  files: boolean;
}

/** A command line for kubectl, which completes it better. */
export interface KubectlCompletion {
  profile: string;
  words: string[];
}

type Values = (context: Context, profile: string) => Promise<readonly string[]> | readonly string[];

const profiles: Values = async (context) => (await context.profiles.list()).map(({ name }) => name);
const nodes: Values = async (context, profile) => (await context.profiles.load(profile).catch(() => undefined))?.Nodes.map(({ Name }) => Name || profile) ?? [];
const addonNames: Values = async () => Object.keys(await addonCatalog());
const cachedImages: Values = (context) => context.settings.cachedImages();
const fixed = (...values: string[]): Values => () => values;

/** Values of options, by the name of the option or of the command and the option. */
const FLAG_VALUES: Readonly<Record<string, Values>> = {
  profile: profiles,
  node: nodes,
  driver: fixed(...DRIVERS),
  "container-runtime": fixed("containerd", "crio", "docker"),
  cni: fixed("auto", "bridge", "calico", "cilium", "false", "flannel", "kindnet"),
  "kubernetes-version": async () => ["stable", "latest", ...(await knownVersions())],
  addons: addonNames,
  wait: fixed("all", "none", ...WAIT_COMPONENTS),
  gpus: fixed("all", "nvidia", "amd"),
  shell: fixed(...Object.keys(SHELLS)),
  layout: fixed("nodes", "cluster"),
  output: fixed("text", "json"),
  "preload-source": fixed("auto", "gcs", "github"),
  "image ls format": fixed("short", "table", "json", "yaml"),
  "version output": fixed("json", "yaml"),
  "config defaults output": fixed("json", "yaml"),
  "docker-env output": fixed("text", "json", "yaml"),
  "profile list output": fixed("table", "json"),
  "service list output": fixed("table", "json"),
  "addons list output": fixed("list", "json"),
  "addons images output": fixed("table", "json"),
};

/** Values of the first argument, by command. */
const ARGUMENTS: Readonly<Record<string, Values>> = {
  ...Object.fromEntries(["enable", "disable", "open", "images"].map((action) => [`addons ${action}`, addonNames])),
  "addons configure": fixed("auto-pause", "ingress", "metallb", "registry-aliases", "registry-creds"),
  "config set": () => Object.keys(SETTINGS),
  "config unset": async (context) => Object.keys(await context.settings.all()),
  "config get": async (context) => Object.keys(await context.settings.all()),
  "config defaults": fixed("driver", "kubernetes-version"),
  "node delete": nodes,
  "node start": nodes,
  "node stop": nodes,
  "cache delete": cachedImages,
  profile: profiles,
};

const LISTS = /slice|array/i;

function takesValue(flag: FlagSpec): boolean {
  return flag.noOpt === undefined;
}

/** Finds out what can stand at the cursor. The last word is the one that is being typed. */
export async function complete(tree: CommandSpec, words: readonly string[], context: Context): Promise<Completion | KubectlCompletion> {
  const typed = words.at(-1) ?? "";
  let before = words.slice(0, -1);
  const help = before[0] === "help";
  if (help) before = before.slice(1);
  let path: CommandPath = { specs: [tree], name: "" };
  const args: string[] = [];
  const used = new Set<string>();
  const chosen = await context.settings.get("profile").catch(() => undefined);
  let profile = typeof chosen === "string" ? chosen : DEFAULT_PROFILE;
  let ended = false;
  let pending: FlagSpec | undefined;
  const flagOf = (word: string): FlagSpec | undefined => {
    const known = [...globalFlags(tree), ...ownFlags(path)];
    const name = word.split("=", 1)[0]!;
    return name.startsWith("--") ? known.find((flag) => `--${flag.name}` === name) : known.find((flag) => flag.short !== undefined && `-${flag.short}` === name);
  };
  for (const [at, word] of before.entries()) {
    if (pending) {
      if (pending.name === "profile") profile = word;
      pending = undefined;
    } else if (!ended && word === "--") {
      ended = true;
    } else if (!ended && word.startsWith("-") && word !== "-") {
      const flag = flagOf(word);
      if (!flag) continue;
      used.add(flag.name);
      if (word.includes("=")) {
        if (flag.name === "profile") profile = word.slice(word.indexOf("=") + 1);
      } else if (takesValue(flag)) {
        pending = flag;
      }
    } else {
      const spec = args.length === 0 ? findCommand(path.specs.at(-1)!, word) : undefined;
      if (spec) path = { specs: [...path.specs, spec], name: `${path.name} ${commandName(spec)}`.trim() };
      else args.push(word);
      if (path.name === "kubectl" && !spec) return { profile, words: [...before.slice(at).filter((other) => other !== "--"), typed] };
    }
  }
  if (path.name === "kubectl" && (ended || !typed.startsWith("-")) && !pending) return { profile, words: [typed] };

  const offer = async (values: Values | undefined, start: string, lead = ""): Promise<Completion> => {
    if (!values) return { items: [], files: true };
    const found = await values(context, profile);
    return { items: [...new Set(found)].filter((value) => value.startsWith(start)).map((value) => ({ value: `${lead}${value}`, description: "" })), files: false };
  };
  const flagValues = (flag: FlagSpec, start: string): Promise<Completion> => {
    const lead = LISTS.test(flag.type) ? start.slice(0, start.lastIndexOf(",") + 1) : "";
    return offer(FLAG_VALUES[`${path.name} ${flag.name}`] ?? FLAG_VALUES[flag.name], start.slice(lead.length), lead);
  };
  if (pending) return flagValues(pending, typed);
  if (!ended && typed.startsWith("-")) {
    if (typed.includes("=")) {
      const flag = flagOf(typed);
      return flag ? flagValues(flag, typed.slice(typed.indexOf("=") + 1)) : { items: [], files: false };
    }
    const items = [...ownFlags(path), ...globalFlags(tree)].filter((flag) => !flag.hidden && !flag.deprecated && (!used.has(flag.name) || LISTS.test(flag.type))).flatMap((flag) => {
      const description = flag.usage.split("\n", 1)[0]!;
      return [`--${flag.name}`, ...(flag.short ? [`-${flag.short}`] : [])].map((value) => ({ value, description }));
    });
    return { items: items.filter(({ value }) => value.startsWith(typed)), files: false };
  }
  const spec = path.specs.at(-1)!;
  if (args.length === 0 && spec.commands) {
    const below = spec.commands.filter((command) => !command.hidden && commandName(command).startsWith(typed)).map((command) => ({ value: commandName(command), description: command.short ?? "" }));
    if (path.name === "" && "help".startsWith(typed)) below.push({ value: "help", description: "Help about any command" });
    const more = !help && ARGUMENTS[path.name] ? (await offer(ARGUMENTS[path.name], typed)).items : [];
    return { items: [...below, ...more].sort((left, right) => (left.value < right.value ? -1 : 1)), files: false };
  }
  if (help) return { items: [], files: false };
  return args.length === 0 ? offer(ARGUMENTS[path.name], typed) : { items: [], files: true };
}

/** Writes completions the way that programs made with cobra do, so that scripts for those work too. */
export function completionText({ items, files }: Completion, descriptions: boolean): string {
  return `${items.map(({ value, description }) => (descriptions && description ? `${value}\t${description.trim()}` : value)).map((line) => `${line}\n`).join("")}:${items.length === 0 && files ? 0 : 4}\n`;
}

/** The script that teaches a shell to complete commands. */
export function completionScript(shell: CompletionShell): Promise<string> {
  return readAsset(`completion/${shell}`);
}
