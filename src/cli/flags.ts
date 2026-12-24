import { MinikubeError } from "../errors.js";
import { parseDuration } from "../util/units.js";
import type { FlagSpec } from "./spec.js";

/** A mistake in the way a command is written. Its text goes to the user as it is. */
export class UsageError extends Error {
  override readonly name = "UsageError";
}

/** Where a value came from. */
export type FlagSource = "flag" | "env" | "settings" | "default";

/** Gives the value of an option that is not on the command line. */
export type FlagFallback = (name: string) => { value: string; source: FlagSource } | undefined;

const LISTS = new Set(["stringSlice", "stringArray", "ipSlice", "ExtraOption"]);
const INTEGERS = new Set(["int", "uint", "uint16", "count"]);
const TRUE = /^(1|t|T|TRUE|true|True)$/;
const FALSE = /^(0|f|F|FALSE|false|False)$/;

/** The options of one command, with their values. */
export class Flags {
  private readonly specs = new Map<string, FlagSpec>();
  private readonly shorts = new Map<string, FlagSpec>();
  private readonly given = new Map<string, string[]>();
  /** Reads environment variables and settings. */
  fallback: FlagFallback = () => undefined;
  /** What to tell about options that are out of date. */
  readonly notices: string[] = [];

  constructor(specs: readonly FlagSpec[]) {
    for (const spec of specs) {
      this.specs.set(spec.name, spec);
      if (spec.short) this.shorts.set(spec.short, spec);
    }
  }

  /** Reads options from words, and gives back the other words. `stopAt` ends the options early. */
  parse(words: readonly string[], stopAt: "never" | "first word" = "never"): { args: string[]; dashAt: number } {
    const args: string[] = [];
    for (let at = 0; at < words.length; at++) {
      const word = words[at]!;
      if (word === "--") return { args: [...args, ...words.slice(at + 1)], dashAt: args.length };
      if (!word.startsWith("-") || word === "-") {
        args.push(word);
        if (stopAt === "first word") return { args: [...args, ...words.slice(at + 1)], dashAt: -1 };
      } else if (word.startsWith("--")) {
        at += this.long(word, words[at + 1]);
      } else {
        at += this.short(word, words[at + 1]);
      }
    }
    return { args, dashAt: -1 };
  }

  private long(word: string, next: string | undefined): number {
    const equals = word.indexOf("=");
    const name = word.slice(2, equals === -1 ? undefined : equals);
    if (name === "" || name.startsWith("-")) throw new UsageError(`bad flag syntax: ${word}`);
    const spec = this.specs.get(name);
    if (!spec) throw new UsageError(`unknown flag: --${name}`);
    if (equals !== -1) return this.set(spec, word.slice(equals + 1)), 0;
    if (spec.noOpt !== undefined) return this.set(spec, spec.noOpt), 0;
    if (next === undefined) throw new UsageError(`flag needs an argument: --${name}`);
    this.set(spec, next);
    return 1;
  }

  private short(word: string, next: string | undefined): number {
    for (let at = 1; at < word.length; at++) {
      const letter = word[at]!;
      const spec = this.shorts.get(letter);
      if (!spec) throw new UsageError(`unknown shorthand flag: '${letter}' in ${word}`);
      const rest = word.slice(at + 1);
      if (rest.startsWith("=")) return this.set(spec, rest.slice(1)), 0;
      if (spec.noOpt !== undefined) {
        this.set(spec, spec.noOpt);
        continue;
      }
      if (rest !== "") return this.set(spec, rest), 0;
      if (next === undefined) throw new UsageError(`flag needs an argument: '${letter}' in ${word}`);
      this.set(spec, next);
      return 1;
    }
    return 0;
  }

  private set(spec: FlagSpec, value: string): void {
    const title = spec.short ? `-${spec.short}, --${spec.name}` : `--${spec.name}`;
    const invalid = (reason: string): UsageError => new UsageError(`invalid argument ${JSON.stringify(value)} for "${title}" flag: ${reason}`);
    if (spec.type === "bool" && !TRUE.test(value) && !FALSE.test(value)) throw invalid(`strconv.ParseBool: parsing ${JSON.stringify(value)}: invalid syntax`);
    if (INTEGERS.has(spec.type)) {
      const parser = spec.type === "int" ? "strconv.ParseInt" : "strconv.ParseUint";
      if (!/^[+-]?\d+$/.test(value) || (spec.type !== "int" && value.startsWith("-"))) throw invalid(`${parser}: parsing ${JSON.stringify(value)}: invalid syntax`);
      if (spec.type === "uint16" && Number(value) > 65_535) throw invalid(`${parser}: parsing ${JSON.stringify(value)}: value out of range`);
    }
    if (spec.type === "duration") {
      try {
        parseDuration(value);
      } catch {
        throw invalid(`time: invalid duration ${JSON.stringify(value)}`);
      }
    }
    if (spec.deprecated) this.notices.push(`Flag --${spec.name} has been deprecated, ${spec.deprecated}`);
    const before = this.given.get(spec.name);
    if (before && LISTS.has(spec.type)) before.push(value);
    else this.given.set(spec.name, [value]);
  }

  private spec(name: string): FlagSpec {
    const spec = this.specs.get(name);
    if (!spec) throw new MinikubeError("MK_INTERNAL", `this command has no option --${name}`);
    return spec;
  }

  /** Reports whether the command has an option. */
  has(name: string): boolean {
    return this.specs.has(name);
  }

  /** Tells where the value of an option comes from. */
  source(name: string): FlagSource {
    this.spec(name);
    return this.given.has(name) ? "flag" : this.fallback(name)?.source ?? "default";
  }

  /** Reports whether an option was given, on the command line or by other means. */
  isSet(name: string): boolean {
    return this.source(name) !== "default";
  }

  private values(name: string): string[] {
    const spec = this.spec(name);
    const given = this.given.get(name);
    if (given) return given;
    const other = this.fallback(name);
    if (other) return [other.value];
    return [LISTS.has(spec.type) ? spec.default.replace(/^\[|\]$/g, "") : spec.default];
  }

  /** Text of an option. */
  string(name: string): string {
    return this.values(name).at(-1)!;
  }

  /** An option that is on or off. */
  bool(name: string): boolean {
    const value = this.string(name);
    if (TRUE.test(value)) return true;
    if (FALSE.test(value) || value === "") return false;
    throw new MinikubeError("MK_USAGE", `--${name} has to be true or false, not ${JSON.stringify(value)}`);
  }

  /** A whole number. */
  number(name: string): number {
    const value = this.string(name);
    if (!/^[+-]?\d+$/.test(value)) throw new MinikubeError("MK_USAGE", `--${name} has to be a whole number, not ${JSON.stringify(value)}`);
    return Number(value);
  }

  /** A span of time, in milliseconds. */
  duration(name: string): number {
    return parseDuration(this.string(name));
  }

  /** All values of an option that can be given more than once. Commas divide values, except where the original takes them as they are. */
  list(name: string): string[] {
    const { type } = this.spec(name);
    const values = this.values(name);
    if (type === "stringArray") return values.filter((value) => value !== "");
    if (type === "ExtraOption") return values.flatMap((value) => value.split(/\s+/)).filter(Boolean);
    return values.flatMap(splitList).filter((value) => value !== "");
  }

  /** The value that `read` finds, or `undefined` when the option was not given. */
  optional<T>(name: string, read: (name: string) => T): T | undefined {
    return this.isSet(name) ? read.call(this, name) : undefined;
  }
}

/** Splits a list the way CSV does, so that a value in quotes may hold commas. */
export function splitList(text: string): string[] {
  const items: string[] = [];
  let item = "";
  let quoted = false;
  for (let at = 0; at < text.length; at++) {
    const letter = text[at]!;
    if (quoted) {
      if (letter !== '"') item += letter;
      else if (text[at + 1] === '"') item += text[++at]!;
      else quoted = false;
    } else if (letter === '"' && item === "") {
      quoted = true;
    } else if (letter === ",") {
      items.push(item);
      item = "";
    } else {
      item += letter;
    }
  }
  return [...items, item].map((value) => value.trim());
}
