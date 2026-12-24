import { commandName, globalFlags, ownFlags, type CommandPath, type CommandSpec, type FlagSpec } from "./spec.js";

/** The groups in which `minikube --help` lists commands. */
const GROUPS: readonly (readonly [string, readonly string[]])[] = [
  ["Basic Commands:", ["start", "status", "stop", "delete", "dashboard", "pause", "unpause"]],
  ["Images Commands:", ["docker-env", "podman-env", "cache", "image"]],
  ["Configuration and Management Commands:", ["addons", "config", "profile", "update-context"]],
  ["Networking and Connectivity Commands:", ["service", "tunnel"]],
  ["Advanced Commands:", ["mount", "ssh", "kubectl", "node", "cp"]],
  ["Troubleshooting Commands:", ["ssh-key", "ssh-host", "ip", "logs", "update-check", "version", "options"]],
  ["Other Commands:", ["completion", "license"]],
];

/** Shows an option the way the original does: its first line, and then all others as one. */
function describeFlag(flag: FlagSpec): string {
  const value = flag.type === "string" ? `'${flag.default}'` : flag.default;
  const [first, ...rest] = `    ${flag.short ? `-${flag.short}, ` : ""}--${flag.name}=${value}:\n${flag.usage}`.split("\n");
  return `${first}\n\t${rest.join(" ")}\n`;
}

/** Shows an option on one line, for `minikube options`. */
function describeGlobalFlag(flag: FlagSpec): string {
  const value = flag.type === "string" ? `'${flag.default}'` : flag.default;
  return `  ${flag.short ? `-${flag.short}, ` : "    "}--${flag.name}=${value}: ${flag.usage}\n`;
}

/** Full name of a command, such as `minikube addons enable`. */
export function commandPath(path: CommandPath): string {
  return path.specs.map(commandName).join(" ");
}

function listCommands(title: string, commands: readonly CommandSpec[], width: number): string {
  return [title, ...commands.map((spec) => `  ${commandName(spec).padEnd(width)}   ${spec.short ?? ""}`)].join("\n");
}

/** Text that `--help` prints. */
export function helpText(path: CommandPath): string {
  const spec = path.specs.at(-1)!;
  const isRoot = path.specs.length === 1;
  const sections: string[] = [];
  const intro = (spec.long || spec.short || "").trim();
  if (spec.aliases?.length) sections.push(`Aliases:\n${[commandName(spec), ...spec.aliases].join(", ")}`);
  if (spec.example) sections.push(`Examples:\n${spec.example.trimEnd()}`);
  const commands = (spec.commands ?? []).filter((command) => !command.hidden);
  if (commands.length > 0) {
    const width = Math.max(11, ...commands.map((command) => commandName(command).length));
    if (isRoot) for (const [title, names] of GROUPS) sections.push(listCommands(title, names.map((name) => commands.find((command) => commandName(command) === name)!), width));
    else sections.push(listCommands("Available Commands:", commands, width));
  }
  // Options that commands below share are listed where they can be used, except by the command that brings them.
  const flags = isRoot ? [] : (spec.flags ?? []).filter((flag) => !flag.hidden && !flag.persistent);
  const inherited = isRoot ? [] : ownFlags(path).filter((flag) => !flag.hidden && flag.persistent && !spec.flags?.includes(flag));
  if (flags.length > 0) sections.push(`Options:\n${flags.map(describeFlag).join("\n").trimEnd()}`);
  if (spec.runnable) {
    const parents = path.specs.slice(0, -1).map(commandName).join(" ");
    const usage = `${parents} ${spec.use}`.trim();
    const hasFlags = flags.length + inherited.length > 0 || (spec.flags ?? []).length > 0;
    const line = [usage, ...(usage.includes("[flags]") ? [] : ["[flags]"]), ...(usage.includes("[options]") || !(hasFlags || !isRoot) ? [] : ["[options]"])].join(" ");
    sections.push(`Usage:\n  ${line}`);
  }
  const tips = [
    ...(commands.length > 0 ? [`Use "${commandPath(path)} <command> --help" for more information about a given command.`] : []),
    ...(spec.runnable && !isRoot ? [`Use "minikube options" for a list of global command-line options (applies to all commands).`] : []),
  ];
  if (tips.length > 0) sections.push(tips.join("\n"));
  return `${intro}\n\n${sections.join("\n\n")}\n`;
}

/** Text that `minikube options` prints. */
export function globalOptionsText(tree: CommandSpec): string {
  return `The following options can be passed to any command:\n\n${globalFlags(tree).map(describeGlobalFlag).join("")}`;
}
