import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { userInfo } from "node:os";
import { dirname } from "node:path";
import type { MinikubeHome } from "../config/home.js";
import { readIfExists, withFileLock, writeFileAtomic } from "../util/fs.js";
import { renderTable } from "../util/table.js";
import { MINIKUBE_VERSION } from "../version.js";

/** One command that was run, in the format of the original's `audit.json`. */
interface AuditRow {
  specversion: "1.0";
  id: string;
  source: string;
  type: "io.k8s.sigs.minikube.audit";
  datacontenttype: "application/json";
  data: Record<string, string>;
}

const HEADER = ["COMMAND", "ARGS", "PROFILE", "USER", "VERSION", "START TIME", "END TIME"];
const COLUMNS = ["command", "args", "profile", "user", "version", "startTime", "endTime"];

/** Writes a time as `23 Dec 26 04:05 UTC`. */
function timestamp(date = new Date()): string {
  const part = (options: Intl.DateTimeFormatOptions): string => new Intl.DateTimeFormat("en-US", options).format(date);
  const two = (value: number): string => String(value).padStart(2, "0");
  const zone = new Intl.DateTimeFormat("en-US", { timeZoneName: "short" }).formatToParts(date).find(({ type }) => type === "timeZoneName")?.value ?? "UTC";
  return `${two(date.getDate())} ${part({ month: "short" })} ${two(date.getFullYear() % 100)} ${two(date.getHours())}:${two(date.getMinutes())} ${zone}`;
}

/** Remembers which commands were run, for `minikube logs`. */
export class AuditLog {
  constructor(private readonly home: MinikubeHome, private readonly maxEntries: number) {}

  private get path(): string {
    return this.home.join("logs", "audit.json");
  }

  private async change(action: (rows: string[]) => string[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    await withFileLock(this.path, async () => {
      const rows = ((await readIfExists(this.path)) ?? "").split("\n").filter(Boolean);
      const changed = action(rows);
      const kept = this.maxEntries > 0 ? changed.slice(-this.maxEntries) : changed;
      await writeFileAtomic(this.path, kept.map((row) => `${row}\n`).join(""), 0o644);
    }, { timeout: 5_000 });
  }

  /** Writes down that a command starts. Gives back an ID for {@link end}. */
  async begin(command: string, args: readonly string[], profile: string, user: string): Promise<string> {
    const id = randomUUID();
    const data = { args: args.join(" "), command, endTime: "", id, profile, startTime: timestamp(), user: user || userInfo().username, version: MINIKUBE_VERSION };
    const row: AuditRow = { specversion: "1.0", id: randomUUID(), source: "https://minikube.sigs.k8s.io/", type: "io.k8s.sigs.minikube.audit", datacontenttype: "application/json", data };
    await this.change((rows) => [...rows, JSON.stringify(row)]);
    return id;
  }

  /** Writes down that a command has ended well. */
  async end(id: string): Promise<void> {
    await this.change((rows) => rows.map((text) => {
      if (!text.includes(id)) return text;
      const row = JSON.parse(text) as AuditRow;
      return JSON.stringify({ ...row, data: { ...row.data, endTime: timestamp() } });
    }));
  }

  /** The last commands, as a table. */
  async report(lines: number): Promise<string> {
    const rows = ((await readIfExists(this.path)) ?? "").split("\n").filter(Boolean).slice(-lines);
    return renderTable(HEADER, rows.flatMap((text) => {
      try {
        const { data } = JSON.parse(text) as AuditRow;
        return [COLUMNS.map((column) => data[column] ?? "")];
      } catch {
        return [];
      }
    }));
  }
}
