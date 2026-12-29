import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { stringify } from "yaml";
import { collectLogs, findProblems, followLogs, type LogSection } from "../../cluster/logs.js";
import { findNode } from "../../cluster/nodes.js";
import { fetchText } from "../../download/http.js";
import { MinikubeError, messageOf } from "../../errors.js";
import { readIfExists } from "../../util/fs.js";
import { goJson } from "../../util/json.js";
import { MINIKUBE_VERSION, VERSION } from "../../version.js";
import { AuditLog } from "../audit.js";
import { completionScript, type CompletionShell } from "../completion.js";
import { globalOptionsText } from "../help.js";
import { loadCluster, print, printLine, runningCluster, usage, type CommandTable, type Invocation } from "../invocation.js";

/** Lines that `--problems` shows for each log. */
const PROBLEM_LINES = 10;

function sections(list: readonly LogSection[]): string {
  return list.map(({ name, text }) => `==> ${name} <==\n${text}${text === "" || text.endsWith("\n") ? "" : "\n"}`).join("\n");
}

/** Logs that this computer keeps: the last commands, and the last start. */
async function localLogs(run: Invocation, which: "audit" | "start"): Promise<LogSection> {
  const { home } = run.context;
  if (which === "audit") return { name: "Audit", text: await new AuditLog(home, 0).report(run.flags.number("length")) };
  const path = home.join("logs", "lastStart.txt");
  const text = await readIfExists(path);
  return { name: "Last Start", text: text === undefined ? `Last start log file not found at ${path}` : `Log file created by the last "minikube start"\n${text}` };
}

async function logs(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const path = flags.string("file");
  if (path) await writeFile(path, "").catch((error: unknown) => { throw usage(`Failed to create file: ${messageOf(error)}`); });
  const write = async (text: string): Promise<void> => (path ? writeFile(path, text, { flag: "a" }) : print(text));
  if (flags.bool("last-start-only")) return write(sections([await localLogs(run, "start")]));
  if (flags.bool("audit")) return write(sections([await localLogs(run, "audit")]));
  const follow = flags.bool("follow");
  const problems = flags.bool("problems");
  if (!follow && !problems) await write(`${sections([await localLogs(run, "audit"), await localLogs(run, "start")])}\n`);
  const config = await loadCluster(run);
  if (path && (await context.engine(config.Driver).state(config.Name)) !== "running") {
    // The logs of this computer are all there is, and somebody wants them in a file.
    return context.report.info("success", `Logs file created (${path}), remember to include it when reporting issues!`);
  }
  await runningCluster(run);
  const name = flags.string("node");
  const options = { lines: flags.number("length"), node: name ? findNode(config, name) : undefined };
  if (follow) {
    await followLogs(context, config, (chunk) => void write(chunk.toString()), options);
    return;
  }
  if (problems) {
    const found = await findProblems(context, config, options);
    for (const { name: source, text } of found) {
      context.report.info("failure", `Problems detected in ${source}:`);
      for (const line of text.trimEnd().split("\n").slice(-PROBLEM_LINES)) context.report.info("logEntry", line);
    }
    return;
  }
  await write(`${sections(await collectLogs(context, config, options))}\n`);
  if (path) context.report.info("success", `Logs file created (${path}), remember to include it when reporting issues!`);
}

/** Programs of a node and how to ask for their versions. */
const COMPONENTS: Readonly<Record<string, string>> = Object.fromEntries(
  ["buildctl", "containerd", "cri-dockerd", "crictl", "crio", "crun", "ctr", "docker", "dockerd", "podman", "runc"].map((name) => [name, `${name} --version`]),
);

export function printVersion(): void {
  printLine(`minikube version: ${MINIKUBE_VERSION}`);
  printLine(`minikube version: v${VERSION}`);
}

async function version(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const output = flags.string("output").toLowerCase();
  if (!["", "json", "yaml"].includes(output)) throw usage("error: --output must be 'yaml' or 'json'");
  const short = flags.bool("short");
  const components: Record<string, string> = {};
  if (flags.bool("components") && !short) {
    const runner = context.runner(await runningCluster(run));
    await Promise.all(Object.entries(COMPONENTS).map(async ([name, command]) => {
      const { status, stdout } = await runner.script(command, { allowFailure: true, timeout: 30_000 });
      components[name] = status === 0 ? stdout.split("\n")[0]!.trim() : "error";
    }));
  }
  const sorted = Object.fromEntries(Object.entries(components).sort(([left], [right]) => (left < right ? -1 : 1)));
  if (output) {
    const all = { ...sorted, minikubeTypescriptVersion: `v${VERSION}`, minikubeVersion: MINIKUBE_VERSION };
    return output === "json" ? printLine(goJson(all)) : printLine(stringify(all));
  }
  if (short) return printLine(MINIKUBE_VERSION);
  printVersion();
  for (const [name, text] of Object.entries(sorted)) printLine(`\n${name}:\n${text}`);
}

async function updateCheck(run: Invocation): Promise<void> {
  const { env, signal } = run.context;
  let latest: string;
  try {
    latest = (JSON.parse(await fetchText("https://registry.npmjs.org/minikube/latest", { env, signal })) as { version: string }).version;
  } catch (error) {
    throw new MinikubeError("INET_VERSION_UNAVAILABLE", `Unable to fetch latest version info: ${messageOf(error)}`, { cause: error });
  }
  printLine(`CurrentVersion: v${VERSION}`);
  printLine(`LatestVersion: v${latest}`);
}

/** Folder that holds this package. */
const PACKAGE = new URL("../../../", import.meta.url);

async function license(run: Invocation): Promise<void> {
  const folder = join(run.flags.string("dir"), "licenses", "minikube");
  await mkdir(folder, { recursive: true });
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES"]) await copyFile(fileURLToPath(new URL(name, PACKAGE)), join(folder, name));
}

function completion(shell: CompletionShell): () => Promise<void> {
  return async () => print(await completionScript(shell));
}

export const information: CommandTable = {
  logs,
  version,
  "update-check": updateCheck,
  license,
  options: (run) => print(globalOptionsText(run.tree)),
  completion: (run) => {
    if (run.args.length !== 1) throw usage("Usage: minikube completion SHELL");
    throw usage(`Sorry, completion support is not yet implemented for ${run.args[0]}`);
  },
  "completion bash": completion("bash"),
  "completion zsh": completion("zsh"),
  "completion fish": completion("fish"),
  "completion powershell": completion("powershell"),
};
