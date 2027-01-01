import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { Context } from "../cluster/context.js";
import { MinikubeHome, DEFAULT_PROFILE } from "../config/home.js";
import { MinikubeError, isMinikubeError } from "../errors.js";
import { CallbackReporter, ConsoleReporter, errorCloudEvent, wantsStyle } from "../output/reporter.js";
import { runInteractive } from "../util/exec.js";
import { FileLogger, silentLogger } from "../util/log.js";
import { AuditLog } from "./audit.js";
import { commands } from "./commands/index.js";
import { printVersion } from "./commands/information.js";
import { complete, completionText } from "./completion.js";
import { cachedKubectl, kubectlTarget } from "./commands/nodes.js";
import { explain, failureText } from "./failure.js";
import { Flags, UsageError, type FlagFallback } from "./flags.js";
import { commandPath, helpText } from "./help.js";
import { print, printError, type Invocation } from "./invocation.js";
import { similar } from "./similar.js";
import { commandName, commandTree, findCommand, globalFlags, ownFlags, type CommandPath, type CommandSpec } from "./spec.js";

/** Exit code for commands that are not written correctly. */
const USAGE_EXIT = 14;

/** Commands whose options can also be set by `config set` and `MINIKUBE_*` variables. */
const CONFIGURABLE = new Set(["start", "delete", "stop"]);

/** Commands that leave no trace in the audit log. */
const NOT_AUDITED = new Set(["status", "version", "logs", "profile", "options", "completion", "help"]);

/** Finds the command that words mean. The words may have options in between. */
function resolveCommand(tree: CommandSpec, words: readonly string[]): { path: CommandPath; rest: string[]; unknown: string | undefined } {
  let path: CommandPath = { specs: [tree], name: "" };
  const rest = [...words];
  for (let at = 0; at < rest.length;) {
    const word = rest[at]!;
    if (word === "--") break;
    if (word.startsWith("-") && word !== "-") {
      at += takesNext(tree, path, word) ? 2 : 1;
      continue;
    }
    const spec = findCommand(path.specs.at(-1)!, word);
    if (!spec) return { path, rest, unknown: path.specs.at(-1)!.commands ? word : undefined };
    path = { specs: [...path.specs, spec], name: `${path.name} ${commandName(spec)}`.trim() };
    rest.splice(at, 1);
  }
  return { path, rest, unknown: undefined };
}

/** Reports whether the word after an option is the option's value. */
function takesNext(tree: CommandSpec, path: CommandPath, word: string): boolean {
  if (word.includes("=")) return false;
  const known = [...globalFlags(tree), ...ownFlags(path)];
  const flag = word.startsWith("--") ? known.find(({ name }) => name === word.slice(2)) : known.find(({ short }) => short === word.at(-1) && word.length === 2);
  return flag !== undefined && flag.noOpt === undefined;
}

/** Reads what is not on the command line from the environment and the settings file. */
function makeFallback(names: ReadonlySet<string>, env: NodeJS.ProcessEnv, settings: Readonly<Record<string, unknown>>): FlagFallback {
  return (name) => {
    if (!names.has(name)) return undefined;
    const variable = env[`MINIKUBE_${name.toUpperCase().replaceAll("-", "_")}`];
    if (variable !== undefined && variable !== "") return { value: variable, source: "env" };
    const key = Object.keys(settings).find((candidate) => candidate.toLowerCase() === name.toLowerCase() || (name === "embed-certs" && candidate === "EmbedCerts") || (name === "driver" && candidate === "vm-driver"));
    const value = key === undefined ? undefined : settings[key];
    if (value === undefined || value === null) return undefined;
    return { value: Array.isArray(value) ? value.join(",") : typeof value === "string" ? value : JSON.stringify(value), source: "settings" };
  };
}

/** Where details for debugging go. `start` has a file of its own that `minikube logs` shows. */
function logPath(flags: Flags, home: MinikubeHome, name: string, args: readonly string[]): { path: string; truncate: boolean } {
  const given = flags.string("log_file");
  if (given) return { path: given, truncate: false };
  const folder = flags.string("log_dir");
  const command = name.split(" ")[0] ?? "";
  if (command === "start" && !folder) return { path: home.join("logs", "lastStart.txt"), truncate: true };
  const hash = createHash("sha1").update([userInfo().username, command, ...args].join("")).digest("hex");
  for (let index = 0; ; index++) {
    const path = join(folder || tmpdir(), `minikube_${command ? `${command}_` : ""}${hash}_${index}.log`);
    if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) < 1024 ** 2) return { path, truncate: false };
  }
}

/** Answers a shell that wants to know what can stand at the cursor. */
async function answerShell(tree: CommandSpec, words: readonly string[], descriptions: boolean, env: NodeJS.ProcessEnv): Promise<number> {
  const context = new Context({ home: new MinikubeHome(env["MINIKUBE_HOME"]), env, report: new CallbackReporter(undefined), logger: silentLogger });
  const found = await complete(tree, words, context);
  if ("items" in found) {
    print(completionText(found, descriptions));
    return 0;
  }
  const config = await context.profiles.load(found.profile).catch(() => undefined);
  const program = config && await cachedKubectl(context, config);
  return program ? runInteractive(program, [descriptions ? "__complete" : "__completeNoDesc", await kubectlTarget(context, found.profile), ...found.words], { env }) : 0;
}

/** Turns the words of a program that is called `kubectl`, such as a link to this one, into those of `minikube kubectl`. */
export function wordsOf(program: string, words: readonly string[]): readonly string[] {
  if (basename(program).replace(/\.(exe|js|cmd)$/i, "") !== "kubectl") return words;
  const at = words.findLastIndex((word) => word === "--context" || word.startsWith("--context="));
  const profile = at === -1 ? undefined : words[at] === "--context" ? words[at + 1] : words[at]!.slice("--context=".length);
  return ["kubectl", ...(profile ? [`--profile=${profile}`] : []), "--", ...words];
}

/** Runs the command line and gives back the exit code. */
export async function main(words: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  if (words.length === 1 && words[0] === "--version") {
    printVersion();
    return 0;
  }
  const tree = await commandTree();
  if (words[0] === "__complete" || words[0] === "__completeNoDesc") return answerShell(tree, words.slice(1), words[0] === "__complete", env);
  const emoji = wantsStyle(process.stdout, env);
  const helpFirst = words[0] === "help";
  const { path, rest, unknown } = resolveCommand(tree, helpFirst ? words.slice(1) : words);
  const spec = path.specs.at(-1)!;

  // The original marks groups such as `addons` as runnable, although all they do is print their help.
  const isGroup = spec.commands !== undefined && !commands[path.name];
  if (unknown !== undefined && isGroup) {
    const names = (spec.commands ?? []).filter(({ hidden }) => !hidden).map(commandName);
    const close = similar(unknown, names);
    printError(`Error: unknown command ${JSON.stringify(unknown)} for ${JSON.stringify(commandPath(path))}\n${close.length > 0 ? `\nDid you mean this?\n${close.map((name) => `\t${name}\n`).join("")}\n` : ""}Run '${commandPath(path)} --help' for usage.\n`);
    return USAGE_EXIT;
  }

  const flags = new Flags([...globalFlags(tree), ...ownFlags(path)]);
  let args: string[];
  let dashAt: number;
  try {
    ({ args, dashAt } = flags.parse(rest));
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    printError(`Error: ${error.message}\nSee '${commandPath(path)} --help' for usage.\n`);
    return USAGE_EXIT;
  }
  if (helpFirst || flags.bool("help") || isGroup) {
    print(helpText(path));
    if (path.name === "" && flags.bool("help")) {
      print("\nUsage: minikube <command> [options]\n\n  -h, --help  Show this help\n  --version   Print the installed version\n\nExample:\n  minikube status\n");
    }
    return 0;
  }
  for (const notice of flags.notices) printError(`${notice}\n`);

  const stop = new AbortController();
  const home = new MinikubeHome(env["MINIKUBE_HOME"]);
  const json = ["start", "stop", "pause", "unpause", "delete"].includes(path.name) && flags.string("output") === "json";
  const report = new ConsoleReporter(json, emoji);
  const interrupt = (signal: NodeJS.Signals): void => {
    // Whoever asks a second time does not want to wait for the clean-up.
    if (stop.signal.aborted) process.exit(signal === "SIGINT" ? 130 : 143);
    stop.abort(new MinikubeError("MK_INTERRUPTED", `Received ${signal === "SIGINT" ? "interrupt" : "terminated"} signal`));
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  let audit: { log: AuditLog; id: string } | undefined;
  let context: Context | undefined;
  try {
    const settings: Readonly<Record<string, unknown>> = await new Context({ home, env, report, logger: silentLogger }).settings.all().catch((error: unknown) => {
      // Never guess which cluster to delete when its configured name cannot be read.
      if (path.name !== "delete" || !isMinikubeError(error, "HOST_CONFIG_LOAD")) throw error;
      if (!flags.bool("all") && !(flags.source("profile") === "flag" && flags.string("profile"))) {
        throw new MinikubeError("HOST_CONFIG_LOAD", "Cannot read settings. Select the profile to delete explicitly with -p NAME or use --all.", { cause: error });
      }
      report.warning("Cannot read global settings. Using the explicit delete target.");
      return {};
    });
    const configurable = new Set([...(tree.flags ?? []).map(({ name }) => name), "log_dir", "v", ...(CONFIGURABLE.has(path.name) ? (spec.flags ?? []).map(({ name }) => name) : [])]);
    flags.fallback = makeFallback(configurable, env, settings);
    const log = logPath(flags, home, path.name, args);
    const logger = new FileLogger(log.path, flags.bool("alsologtostderr") || (flags.source("logtostderr") === "flag" && flags.bool("logtostderr")), log.truncate);
    logger.log("I", `minikube ${words.join(" ")}`);
    context = new Context({ home, env, report, logger, signal: stop.signal, rootless: flags.bool("rootless") });
    const run: Invocation = { tree, path, flags, args, dashAt, words, profile: flags.string("profile") || DEFAULT_PROFILE, context, signal: stop.signal, emoji };
    const command = commands[path.name];
    if (!command) throw new MinikubeError("MK_INTERNAL", `the command ${path.name} has no code`);
    if (!flags.bool("skip-audit") && !NOT_AUDITED.has(path.name.split(" ")[0]!) && !(path.name === "delete" && flags.bool("purge"))) {
      const [, ...others] = words;
      const max = Number(settings["MaxAuditEntries"] ?? 1000);
      const auditLog = new AuditLog(home, max);
      // A log that cannot be written is no reason not to do the work.
      const id = await auditLog.begin(path.name.split(" ")[0]!, others, run.profile, flags.string("user")).catch((error: unknown) => {
        logger.log("W", `audit: ${String(error)}`);
        return undefined;
      });
      if (id) audit = { log: auditLog, id };
    }
    const code = (await command(run)) ?? 0;
    if (code === 0 && audit) await audit.log.end(audit.id).catch(() => undefined);
    return code;
  } catch (error) {
    const failure = await explain(error);
    context?.logger.log("E", `${failure.code}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    if (json) {
      const shown = new MinikubeError(error instanceof MinikubeError ? error.code : "MK_INTERNAL", failure.message, { ...(failure.advice && { advice: failure.advice }), ...(failure.url && { url: failure.url }), exitCode: failure.exitCode });
      print(`${JSON.stringify(errorCloudEvent(shown))}\n`);
    } else {
      printError(failureText(failure, emoji));
    }
    return failure.exitCode;
  } finally {
    report.end();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
}

