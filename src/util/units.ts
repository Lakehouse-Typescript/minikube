import { MinikubeError } from "../errors.js";

const NANOSECONDS: Record<string, bigint> = {
  ns: 1n, us: 1_000n, "µs": 1_000n, "μs": 1_000n, ms: 1_000_000n, s: 1_000_000_000n, m: 60_000_000_000n, h: 3_600_000_000_000n,
};

/** Parses a Go duration such as `1h30m` or `90s` into milliseconds. */
export function parseDuration(text: string): number {
  const trimmed = text.trim();
  if (trimmed === "0") return 0;
  const match = /^([+-]?)((?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|μs|ms|s|m|h))+$/.exec(trimmed);
  if (!match) throw new MinikubeError("MK_USAGE", `invalid duration ${JSON.stringify(text)}: use a form such as 90s, 5m or 1h30m`);
  let total = 0;
  for (const [, amount, unit] of trimmed.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|μs|ms|s|m|h)/g)) {
    total += Number(amount) * Number(NANOSECONDS[unit!]);
  }
  return ((match[1] === "-" ? -1 : 1) * total) / 1e6;
}

/** Formats milliseconds as Go prints a duration: `1m30s`, `6m0s`, `250ms`. */
export function formatDuration(milliseconds: number): string {
  if (milliseconds === 0) return "0s";
  const sign = milliseconds < 0 ? "-" : "";
  const absolute = Math.abs(milliseconds);
  const trim = (value: number): string => String(Number(value.toFixed(6)));
  if (absolute < 1) return absolute < 0.001 ? `${sign}${Math.round(absolute * 1e6)}ns` : `${sign}${trim(absolute * 1000)}µs`;
  if (absolute < 1000) return `${sign}${trim(absolute)}ms`;
  const hours = Math.floor(absolute / 3_600_000);
  const minutes = Math.floor((absolute % 3_600_000) / 60_000);
  const seconds = (absolute % 60_000) / 1000;
  return `${sign}${hours ? `${hours}h` : ""}${hours || minutes ? `${minutes}m` : ""}${trim(seconds)}s`;
}

/** Turns milliseconds into the nanosecond count that minikube's JSON files hold. */
export function toNanoseconds(milliseconds: number): number {
  return Math.round(milliseconds * 1e6);
}

/** Turns a nanosecond count of a JSON file into milliseconds. */
export function fromNanoseconds(nanoseconds: number): number {
  return nanoseconds / 1e6;
}

const BYTES: Record<string, number> = { "": 1, b: 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3, t: 1024 ** 4, p: 1024 ** 5 };

/** Parses a size such as `4g`, `2048mb` or `4096` (megabytes when there is no unit) into megabytes. */
export function parseMegabytes(text: string): number {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const match = /^(\d+(?:\.\d+)?)\s?([bkmgtp]?)(?:i?b)?$/i.exec(trimmed);
  if (!match) throw new MinikubeError("MK_USAGE", `invalid size: '${text}': use a form such as 4096, 2048mb or 4g`);
  return Math.floor((Number(match[1]) * BYTES[match[2]!.toLowerCase()]!) / BYTES["m"]!);
}

/** Formats a byte count the way docker does: `23.8MB`. */
export function formatDecimalSize(bytes: number): string {
  const units = ["B", "kB", "MB", "GB", "TB", "PB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit++;
  }
  return `${Number(value.toPrecision(3))}${units[unit]}`;
}
