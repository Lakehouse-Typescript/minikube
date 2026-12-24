import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import type { MinikubeError } from "../errors.js";
import { STYLES, type Style } from "./styles.js";

/** The phases of each operation, in order. Their names are part of the JSON event format. */
export const STEPS = {
  start: [
    "Initial Minikube Setup", "Selecting Driver", "Downloading Artifacts", "Starting Node", "Updating Driver", "Pulling Base Image",
    "Running on Localhost", "Local OS Release", "Creating Container", "Creating VM", "Running Remotely", "Preparing Kubernetes",
    "Generating certificates", "Booting control plane", "Configuring RBAC rules", "Configuring CNI", "Configuring Localhost Environment",
    "Verifying Kubernetes", "Enabling Addons", "Done",
  ],
  stop: ["Stopping", "PowerOff", "Done"],
  pause: ["Pausing", "Done"],
  unpause: ["Unpausing", "Done"],
  delete: ["Deleting", "Stopping", "Done", "Puring home dir"],
} as const;

/** An operation that reports progress in steps. */
export type Operation = keyof typeof STEPS;
/** The name of a step. */
export type StepName = (typeof STEPS)[Operation][number];

/** Something that happened during an operation. */
export type ProgressEvent =
  | { type: "step"; operation: Operation; step: StepName; index: number; total: number; style: Style; message: string }
  | { type: "info"; style: Style; message: string }
  | { type: "warning"; message: string }
  | { type: "error"; style: Style; message: string }
  | { type: "download"; artifact: string; received: number; total: number | undefined };

/** Base of everything that shows or stores progress. */
export abstract class Reporter {
  private operation: Operation = "start";
  private step: StepName = "Initial Minikube Setup";
  private eventLog: number | undefined;
  private readonly warned = new Set<string>();

  /** Receives each event. */
  protected abstract emit(event: ProgressEvent): void;

  /** Starts an operation; its events also go to `eventLog`, which `status` reads. */
  begin(operation: Operation, eventLog?: string): void {
    this.operation = operation;
    this.step = STEPS[operation][0];
    this.end();
    if (eventLog === undefined) return;
    try {
      mkdirSync(dirname(eventLog), { recursive: true });
      this.eventLog = openSync(eventLog, "w", 0o600);
    } catch {
      this.eventLog = undefined;
    }
  }

  /** Closes the event log. */
  end(): void {
    if (this.eventLog !== undefined) closeSync(this.eventLog);
    this.eventLog = undefined;
  }

  /** Reports that a step was reached. */
  reach(step: StepName, style: Style, message: string): void {
    this.step = step;
    this.progress(style, message);
  }

  /** Reports progress inside the current step. */
  progress(style: Style, message: string): void {
    const steps: readonly StepName[] = STEPS[this.operation];
    this.send({ type: "step", operation: this.operation, step: this.step, index: Math.max(steps.indexOf(this.step), 0), total: steps.length - 1, style, message });
  }

  /** Reports a detail. */
  info(style: Style, message: string): void {
    this.send({ type: "info", style, message });
  }

  /** Reports something the user should know, but that does not stop the operation. */
  warning(message: string): void {
    this.send({ type: "warning", message });
  }

  /** Warns about something that comes up several times, for example once per node, but matters once. */
  warnOnce(message: string): void {
    if (this.warned.has(message)) return;
    this.warned.add(message);
    this.warning(message);
  }

  /** Reports a problem. */
  problem(style: Style, message: string): void {
    this.send({ type: "error", style, message });
  }

  /** Reports how far a download is. */
  download(artifact: string, received: number, total: number | undefined): void {
    this.send({ type: "download", artifact, received, total });
  }

  private send(event: ProgressEvent): void {
    if (this.eventLog !== undefined && event.type !== "info" && event.type !== "download") {
      try {
        writeSync(this.eventLog, `${JSON.stringify(toCloudEvent(event))}\n`);
      } catch {
        this.eventLog = undefined;
      }
    }
    this.emit(event);
  }

  /** Stores the error an operation ended with, for `status`. */
  recordFailure(error: MinikubeError): void {
    if (this.eventLog === undefined) return;
    try {
      writeSync(this.eventLog, `${JSON.stringify(errorCloudEvent(error))}\n`);
    } catch {
      this.eventLog = undefined;
    }
  }
}

/** Passes events to a function, or drops them. This is what the library uses. */
export class CallbackReporter extends Reporter {
  constructor(private readonly listener: ((event: ProgressEvent) => void) | undefined) {
    super();
  }

  protected emit(event: ProgressEvent): void {
    this.listener?.(event);
  }
}

/** A CloudEvents envelope as minikube writes it. */
export interface CloudEvent {
  specversion: "1.0";
  id: string;
  source: string;
  type: string;
  datacontenttype: "application/json";
  data: Record<string, string>;
}

function envelope(kind: string, data: Record<string, string>): CloudEvent {
  const sorted = Object.fromEntries(Object.entries(data).sort(([left], [right]) => (left < right ? -1 : 1)));
  return { specversion: "1.0", id: randomUUID(), source: "https://minikube.sigs.k8s.io/", type: `io.k8s.sigs.minikube.${kind}`, datacontenttype: "application/json", data: sorted };
}

/** Puts an event into the form that `--output=json` prints. */
export function toCloudEvent(event: ProgressEvent, emoji = false): CloudEvent {
  switch (event.type) {
    case "step":
      return envelope("step", { currentstep: String(event.index), message: styled(event.style, event.message, emoji), name: event.step, totalsteps: String(event.total) });
    case "download":
      return envelope("download.progress", { artifact: event.artifact, progress: event.total ? (event.received / event.total).toFixed(4) : "0" });
    case "info":
      return envelope("info", { message: styled(event.style, event.message, emoji) });
    case "warning":
      return envelope("warning", { message: styled("warning", event.message, emoji) });
    default:
      return envelope("error", { message: styled(event.style, event.message, emoji) });
  }
}

/** Puts the error that ended a command into the form that `--output=json` prints. */
export function errorCloudEvent(error: MinikubeError): CloudEvent {
  return envelope("error", { advice: error.advice ?? "", exitcode: String(error.exitCode), issues: "", message: error.message, name: error.code, url: error.url ?? "" });
}

/** Adds the prefix of a style to a message. */
export function styled(style: Style, message: string, emoji: boolean): string {
  return `${STYLES[style][emoji ? 0 : 1]}${message}`.trim();
}

/** Decides if a terminal gets emoji and color. `MINIKUBE_IN_STYLE` overrides the guess. */
export function wantsStyle(stream: { isTTY?: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  const override = env["MINIKUBE_IN_STYLE"];
  if (override) return /^(1|t|true)$/i.test(override);
  if (env["NO_COLOR"]) return false;
  if (env["WT_SESSION"]) return true;
  if (!(env["TERM"] ?? "").includes("color") && !/truecolor|24bit|yes/.test(env["COLORTERM"] ?? "")) return false;
  return stream.isTTY === true;
}

/** Prints progress for people, or as one JSON event per line. */
export class ConsoleReporter extends Reporter {
  private downloading = false;
  private lastPercent = -1;

  constructor(
    private readonly json = false,
    private readonly emoji = wantsStyle(process.stdout),
  ) {
    super();
  }

  protected emit(event: ProgressEvent): void {
    if (this.json) {
      process.stdout.write(`${JSON.stringify(toCloudEvent(event, this.emoji))}\n`);
      return;
    }
    if (event.type === "download") return this.bar(event);
    this.clearBar();
    const style: Style = event.type === "warning" ? "warning" : event.style;
    const line = `${STYLES[style][this.emoji ? 0 : 1]}${event.message}\n`;
    (event.type === "warning" || event.type === "error" ? process.stderr : process.stdout).write(line);
  }

  private bar(event: ProgressEvent & { type: "download" }): void {
    if (!process.stdout.isTTY || !event.total) return;
    const percent = Math.floor((event.received / event.total) * 100);
    if (percent === this.lastPercent && this.downloading) return;
    this.lastPercent = percent;
    this.downloading = true;
    const filled = Math.floor(percent / 4);
    process.stdout.write(`\r    > ${event.artifact.slice(0, 40)}  [${"=".repeat(filled).padEnd(25)}] ${percent}%\x1b[K`);
    if (event.received >= event.total) this.clearBar();
  }

  private clearBar(): void {
    if (!this.downloading) return;
    this.downloading = false;
    this.lastPercent = -1;
    process.stdout.write("\r\x1b[K");
  }
}
