import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** Receives details for debugging. */
export interface Logger {
  /** Records one line. */
  log(level: "I" | "W" | "E", message: string): void;
}

/** Drops everything. */
export const silentLogger: Logger = { log: () => undefined };

function stamp(level: string, message: string): string {
  const now = new Date();
  const two = (value: number): string => String(value).padStart(2, "0");
  const time = `${two(now.getHours())}:${two(now.getMinutes())}:${two(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, "0")}000`;
  return `${level}${two(now.getMonth() + 1)}${two(now.getDate())} ${time} ${String(process.pid).padStart(7)} minikube-ts] ${message}\n`;
}

/** Writes details to a file, to standard error, or to both, in klog's line format. */
export class FileLogger implements Logger {
  private usable: boolean;

  constructor(private readonly path: string | undefined, private readonly toStderr: boolean, truncate = true) {
    this.usable = path !== undefined;
    if (!path) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      if (truncate) writeFileSync(path, "", { mode: 0o600 });
    } catch {
      this.usable = false;
    }
  }

  log(level: "I" | "W" | "E", message: string): void {
    const line = stamp(level, message);
    if (this.toStderr) process.stderr.write(line);
    if (!this.usable) return;
    try {
      appendFileSync(this.path!, line, { mode: 0o600 });
    } catch {
      this.usable = false;
    }
  }
}
