import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { Readable } from "node:stream";
import { CommandError, MinikubeError } from "../errors.js";
import { throwIfAborted } from "./async.js";
import { errnoOf } from "./fs.js";

/** What a finished command left behind. */
export interface CommandResult {
  /** Exit status. */
  status: number;
  /** Standard output as text. */
  stdout: string;
  /** Standard error as text. */
  stderr: string;
}

/** Options for {@link run}. */
export interface RunOptions {
  /** Text or bytes for standard input, or a stream to copy into it. */
  input?: string | Uint8Array | Readable | undefined;
  /** Environment; the one of this process by default. */
  env?: NodeJS.ProcessEnv | undefined;
  /** Working directory. */
  cwd?: string | undefined;
  /** What errors call the command. Default: the command itself. */
  title?: string | undefined;
  /** Give the result back for any exit status rather than throw. */
  allowFailure?: boolean | undefined;
  /** Stop the command after this many milliseconds. */
  timeout?: number | undefined;
  /** Stop the command when this aborts. */
  signal?: AbortSignal | undefined;
  /** Called with every piece of standard output; it is then not collected. */
  onStdout?: ((chunk: Buffer) => void | Promise<void>) | undefined;
  /** Called with every piece of standard error, which is collected too. */
  onStderr?: ((chunk: Buffer) => void) | undefined;
}

/** Stands for a command in logs. */
export type CommandObserver = (command: readonly string[], result: { status: number | undefined; milliseconds: number }) => void;

const GRACE = 5_000;

/** Runs a program to its end and collects what it prints. Throws {@link CommandError} unless it succeeds. */
export async function run(program: string, args: readonly string[], options: RunOptions = {}): Promise<CommandResult> {
  throwIfAborted(options.signal);
  const command = [program, ...args];
  const { title } = options;
  const child = spawn(program, args, {
    stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    env: options.env ?? process.env,
    ...(options.cwd !== undefined && { cwd: options.cwd }),
    windowsHide: true,
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let consumer: Promise<void> | undefined;
  if (options.onStdout) {
    const onStdout = options.onStdout;
    consumer = (async () => {
      for await (const chunk of child.stdout!) await onStdout(chunk as Buffer);
    })();
    consumer.catch(() => child.kill());
  } else {
    child.stdout!.on("data", (chunk: Buffer) => stdout.push(chunk));
  }
  child.stderr!.on("data", (chunk: Buffer) => {
    stderr.push(chunk);
    options.onStderr?.(chunk);
  });
  const inputError = feed(child, options.input);
  let timedOut = false;
  const stop = (): void => terminate(child);
  const timer = options.timeout === undefined ? undefined : setTimeout(() => {
    timedOut = true;
    stop();
  }, options.timeout);
  options.signal?.addEventListener("abort", stop, { once: true });
  let status: number | null;
  let killedBy: string | null;
  try {
    [status, killedBy] = await new Promise<[number | null, string | null]>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signalName) => resolve([code, signalName]));
    });
  } catch (error) {
    const missing = errnoOf(error) === "ENOENT";
    throw new CommandError(command, undefined, "", "", { title, cause: error, reason: missing ? "command not found" : String(error) });
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", stop);
  }
  throwIfAborted(options.signal);
  await consumer;
  const result = { stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() };
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the timer sets it
  if (timedOut) throw new CommandError(command, undefined, result.stdout, result.stderr, { title, reason: `timed out after ${Math.round(options.timeout! / 1000)} seconds` });
  if (status === null) throw new CommandError(command, undefined, result.stdout, result.stderr, { title, reason: `ended by ${killedBy}` });
  if (status !== 0 && !options.allowFailure) throw new CommandError(command, status, result.stdout, result.stderr, { title });
  const failed = inputError();
  if (failed && status === 0) throw new CommandError(command, status, result.stdout, result.stderr, { title, reason: `could not send its input: ${failed.message}`, cause: failed });
  return { status, ...result };
}

function feed(child: ChildProcess, input: RunOptions["input"]): () => Error | undefined {
  let failure: Error | undefined;
  if (input === undefined || !child.stdin) return () => failure;
  // A program may stop reading early and still succeed, so a closed pipe alone is not a failure.
  child.stdin.on("error", (error) => {
    if (errnoOf(error) !== "EPIPE") failure = error;
  });
  if (typeof input === "string" || input instanceof Uint8Array) child.stdin.end(input);
  else {
    input.once("error", (error) => {
      failure = error;
      terminate(child);
    });
    input.pipe(child.stdin);
  }
  return () => failure;
}

/** Asks a process to stop and kills it if it does not. */
export function terminate(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, GRACE).unref();
}

/** Runs a program that shares this terminal, and gives back its exit status. */
export async function runInteractive(program: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv } = {}): Promise<number> {
  const child = spawn(program, args, { stdio: "inherit", env: options.env ?? process.env });
  // The terminal sends Ctrl-C to both processes; the program decides what it means.
  const ignore = (): void => undefined;
  process.on("SIGINT", ignore);
  try {
    return await new Promise<number>((resolve, reject) => {
      child.once("error", (error) => reject(errnoOf(error) === "ENOENT" ? new CommandError([program, ...args], undefined, "", "", { reason: "command not found", cause: error }) : error));
      child.once("close", (code) => resolve(code ?? 1));
    });
  } finally {
    process.off("SIGINT", ignore);
  }
}

/** Finds a program on the PATH. */
export function which(program: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const extensions = process.platform === "win32" ? (env["PATHEXT"] ?? ".EXE;.CMD;.BAT").split(";") : [""];
  for (const folder of (env["PATH"] ?? "").split(delimiter)) {
    if (!folder) continue;
    for (const extension of extensions) {
      const candidate = join(folder, program + extension);
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // Not in this folder.
      }
    }
  }
  return undefined;
}

/** Quotes a word for a POSIX shell. */
export function shellQuote(word: string): string {
  return /^[A-Za-z0-9_\-+=:,./@%]+$/.test(word) ? word : `'${word.replaceAll("'", `'"'"'`)}'`;
}

/** Throws when a value holds characters that would change the meaning of a shell script. */
export function assertPlainWord(value: string, what: string): string {
  if (!/^[A-Za-z0-9_\-+=:,./@%[\]]+$/.test(value)) throw new MinikubeError("MK_USAGE", `${what} has characters that are not allowed: ${JSON.stringify(value)}`);
  return value;
}
