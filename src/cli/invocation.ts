import type { Context } from "../cluster/context.js";
import type { ClusterConfig } from "../config/types.js";
import { MinikubeError } from "../errors.js";
import { apiServerState } from "../kube/health.js";
import { STYLES, type Style } from "../output/styles.js";
import type { Flags } from "./flags.js";
import type { CommandPath, CommandSpec } from "./spec.js";

/** Everything a command needs to do its work. */
export interface Invocation {
  readonly tree: CommandSpec;
  readonly path: CommandPath;
  readonly flags: Flags;
  readonly args: readonly string[];
  /** How many arguments came before `--`, or -1 without it. */
  readonly dashAt: number;
  /** All words after `minikube`. */
  readonly words: readonly string[];
  /** The profile that the command is about. */
  readonly profile: string;
  readonly context: Context;
  readonly signal: AbortSignal;
  readonly emoji: boolean;
}

/** Does the work of a command. Gives back the exit code when it is not 0. */
export type Command = (run: Invocation) => Promise<number | undefined> | Promise<void> | number | void; // eslint-disable-line @typescript-eslint/no-invalid-void-type

/** Commands by name, such as `addons enable`. */
export type CommandTable = Readonly<Record<string, Command>>;

/** Prints to standard output. */
export function print(text: string): void {
  process.stdout.write(text);
}

/** Prints a line to standard output. */
export function printLine(text = ""): void {
  process.stdout.write(`${text}\n`);
}

/** Prints to standard error. */
export function printError(text: string): void {
  process.stderr.write(text);
}

/** Text with the prefix of a style. */
export function styledLine(run: Pick<Invocation, "emoji">, style: Style, text: string): string {
  return `${STYLES[style][run.emoji ? 0 : 1]}${text}\n`;
}

/** Makes an error about the way a command was called. */
export function usage(message: string, advice?: string): MinikubeError {
  return new MinikubeError("MK_USAGE", message, advice === undefined ? {} : { advice });
}

/** Loads the profile of a command. */
export function loadCluster(run: Invocation): Promise<ClusterConfig> {
  return run.context.profiles.require(run.profile);
}

/** Loads a cluster that has a running control plane. */
export async function runningCluster(run: Invocation): Promise<ClusterConfig> {
  const config = await loadCluster(run);
  await run.context.healthyControlPlane(config);
  return config;
}

/** Loads a cluster whose API server answers. */
export async function healthyCluster(run: Invocation): Promise<ClusterConfig> {
  const config = await loadCluster(run);
  const { node, runner } = await run.context.healthyControlPlane(config);
  const client = await run.context.client(config, node);
  try {
    const state = await apiServerState(runner, client);
    if (state === "Running") return config;
    const flag = run.profile === "minikube" ? "" : ` -p ${run.profile}`;
    const [message, action] = state === "Paused" ? ["is paused", "unpause"] : [`is not running: (state=${state})`, "start"];
    throw new MinikubeError("GUEST_NOT_RUNNING", `The control-plane node ${runner.name} apiserver ${message}`, { advice: `To start a cluster, run: "minikube ${action}${flag}"`, exitCode: 103 });
  } finally {
    client.close();
  }
}
