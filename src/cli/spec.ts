import { readJsonAsset } from "../util/assets.js";

/** An option of a command. */
export interface FlagSpec {
  name: string;
  short?: string;
  /** Type as the original names it: `string`, `bool`, `int`, `stringSlice` and so on. */
  type: string;
  /** Default value, as text. */
  default: string;
  usage: string;
  /** Value that the option gets when it is given without one. */
  noOpt?: string;
  hidden?: boolean;
  deprecated?: string;
  /** Also valid for the commands below. */
  persistent?: boolean;
}

/** A command, with the commands below it. */
export interface CommandSpec {
  use: string;
  aliases?: string[];
  short?: string;
  long?: string;
  example?: string;
  hidden?: boolean;
  runnable: boolean;
  flags?: FlagSpec[];
  commands?: CommandSpec[];
}

/** A command together with the commands that lead to it. */
export interface CommandPath {
  /** From `minikube` down to the command. */
  specs: readonly CommandSpec[];
  /** Names without `minikube`, such as `addons enable`. */
  name: string;
}

/** Options that every command takes for its log, as programs written in Go with klog have them. */
const LOG_FLAGS: readonly FlagSpec[] = [
  { name: "add_dir_header", type: "bool", default: "false", noOpt: "true", usage: "If true, adds the file directory to the header of the log messages" },
  { name: "alsologtostderr", type: "bool", default: "false", noOpt: "true", usage: "log to standard error as well as files (no effect when -logtostderr=true)" },
  { name: "alsologtostderrthreshold", type: "severity", default: "0", usage: "logs at or above this threshold go to stderr when -alsologtostderr=true (no effect when -logtostderr=true)" },
  { name: "help", short: "h", type: "bool", default: "false", noOpt: "true", usage: "" },
  { name: "legacy_stderr_threshold_behavior", type: "bool", default: "true", noOpt: "true", usage: "If true, stderrthreshold is ignored when logtostderr=true (legacy behavior). If false, stderrthreshold is honored even when logtostderr=true" },
  { name: "log_backtrace_at", type: "traceLocation", default: ":0", usage: "when logging hits line file:N, emit a stack trace" },
  { name: "log_dir", type: "string", default: "", usage: "If non-empty, write log files in this directory (no effect when -logtostderr=true)" },
  { name: "log_file", type: "string", default: "", usage: "If non-empty, use this log file (no effect when -logtostderr=true)" },
  { name: "log_file_max_size", type: "uint", default: "1800", usage: "Defines the maximum size a log file can grow to (no effect when -logtostderr=true). Unit is megabytes. If the value is 0, the maximum file size is unlimited." },
  { name: "logtostderr", type: "bool", default: "true", noOpt: "true", usage: "log to standard error instead of files" },
  { name: "one_output", type: "bool", default: "false", noOpt: "true", usage: "If true, only write logs to their native severity level (vs also writing to each lower severity level; no effect when -logtostderr=true)" },
  { name: "skip_headers", type: "bool", default: "false", noOpt: "true", usage: "If true, avoid header prefixes in the log messages" },
  { name: "skip_log_headers", type: "bool", default: "false", noOpt: "true", usage: "If true, avoid headers when opening log files (no effect when -logtostderr=true)" },
  { name: "stderrthreshold", type: "severity", default: "2", usage: "logs at or above this threshold go to stderr when writing to files and stderr (no effect when -logtostderr=true or -alsologtostderr=true unless -legacy_stderr_threshold_behavior=false)" },
  { name: "v", short: "v", type: "Level", default: "0", usage: "number for the log level verbosity" },
  { name: "vmodule", type: "moduleSpec", default: "", usage: "comma-separated list of pattern=N settings for file-filtered logging" },
];

let root: Promise<CommandSpec> | undefined;

/** The tree of all commands. It is the one of the original minikube, so that scripts keep working. */
export function commandTree(): Promise<CommandSpec> {
  root ??= readJsonAsset<CommandSpec>("commands.json");
  return root;
}

/** Name of a command: the first word of its usage. */
export function commandName(spec: CommandSpec): string {
  return spec.use.split(" ", 1)[0]!;
}

/** Finds a command below another by name or alias. */
export function findCommand(parent: CommandSpec, name: string): CommandSpec | undefined {
  return parent.commands?.find((spec) => commandName(spec) === name || spec.aliases?.includes(name));
}

/** Options that every command takes. */
export function globalFlags(tree: CommandSpec): FlagSpec[] {
  return [...(tree.flags ?? []), ...LOG_FLAGS].sort((left, right) => (left.name < right.name ? -1 : 1));
}

/** Options that belong to a command itself or to the commands above it, apart from the global ones. */
export function ownFlags(path: CommandPath): FlagSpec[] {
  const [, ...below] = path.specs;
  return below.flatMap((spec, index) => (spec.flags ?? []).filter((flag) => index === below.length - 1 || flag.persistent)).sort((left, right) => (left.name < right.name ? -1 : 1));
}

/** All commands, each with the way to it. */
export function allCommands(tree: CommandSpec): CommandPath[] {
  const walk = (path: CommandPath): CommandPath[] => [
    path,
    ...(path.specs.at(-1)!.commands ?? []).flatMap((spec) => walk({ specs: [...path.specs, spec], name: `${path.name} ${commandName(spec)}`.trim() })),
  ];
  return walk({ specs: [tree], name: "" });
}
