/**
 * A renderer for the parts of Go's `text/template` language that minikube's manifests,
 * kubeadm templates and `--format` flags use: fields, variables, pipelines, `if`, `with`,
 * `range`, comments, trim markers and the built-in functions.
 */
import { MinikubeError } from "../errors.js";

type Token =
  | { kind: "text"; text: string }
  | { kind: "action"; text: string; offset: number };

type Word =
  | { kind: "field"; path: string[]; base?: Expression }
  | { kind: "variable"; name: string; path: string[] }
  | { kind: "literal"; value: unknown }
  | { kind: "function"; name: string }
  | { kind: "pipe"; pipe: Pipeline };
type Expression = Word;
interface Command { words: Word[] }
interface Pipeline { declare: string[]; assign: boolean; commands: Command[] }

type Node =
  | { kind: "text"; text: string }
  | { kind: "print"; pipe: Pipeline }
  | { kind: "if" | "with" | "range"; pipe: Pipeline; body: Node[]; otherwise: Node[] }
  | { kind: "break" | "continue" };

/** A function callable from a template. */
export type TemplateFunction = (...args: unknown[]) => unknown;

/** Settings for {@link renderTemplate}. */
export interface TemplateOptions {
  /** Extra functions, added to the built-in ones. */
  functions?: Record<string, TemplateFunction>;
  /**
   * What a missing key gives. `error` rejects it, as Go does for struct fields; `empty` gives
   * an empty string, as Go does for a `map[string]string`.
   */
  missing?: "error" | "empty";
}

function fail(message: string): never {
  throw new MinikubeError("MK_TEMPLATE", `template: ${message}`);
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let position = 0;
  let trimNext = false;
  while (position < source.length) {
    const open = source.indexOf("{{", position);
    let text = open === -1 ? source.slice(position) : source.slice(position, open);
    if (trimNext) text = text.replace(/^[ \t\r\n]+/, "");
    trimNext = false;
    if (open === -1) {
      if (text) tokens.push({ kind: "text", text });
      break;
    }
    let start = open + 2;
    if (source[start] === "-" && /[ \t\r\n]/.test(source[start + 1] ?? "")) {
      text = text.replace(/[ \t\r\n]+$/, "");
      start += 2;
    }
    if (text) tokens.push({ kind: "text", text });
    const end = findClose(source, start);
    let body = source.slice(start, end);
    if (/[ \t\r\n]-$/.test(body)) {
      body = body.slice(0, -2);
      trimNext = true;
    }
    const trimmed = body.trim();
    if (!(trimmed.startsWith("/*") && trimmed.endsWith("*/"))) {
      tokens.push({ kind: "action", text: trimmed, offset: open });
    }
    position = end + 2;
  }
  return tokens;
}

function findClose(source: string, start: number): number {
  const comment = /^\s*\/\*/.exec(source.slice(start, start + 64));
  if (comment) {
    const end = source.indexOf("*/", start);
    if (end === -1) fail("unclosed comment");
    const close = source.indexOf("}}", end);
    if (close === -1) fail("unclosed action");
    return close;
  }
  let quote = "";
  for (let index = start; index < source.length; index++) {
    const char = source[index]!;
    if (quote) {
      if (char === "\\" && quote !== "`") index++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "`" || char === "'") {
      quote = char;
    } else if (char === "}" && source[index + 1] === "}") {
      return index;
    }
  }
  return fail("unclosed action");
}

const LEXEMES =
  /\s*(?:("(?:[^"\\]|\\.)*"|`[^`]*`|'(?:[^'\\]|\\.)*')|(:=|=|\||,|\(|\))|(-?(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))|(\$[\w]*(?:\.[\w]+)*)|((?:\.[\w]+)+|\.)|([A-Za-z_][\w]*))/y;

interface Lexeme { kind: "string" | "punct" | "number" | "variable" | "field" | "ident"; text: string; spaced: boolean }

function lex(text: string): Lexeme[] {
  const out: Lexeme[] = [];
  let position = 0;
  while (position < text.length) {
    if (/^\s*$/.test(text.slice(position))) break;
    LEXEMES.lastIndex = position;
    const match = LEXEMES.exec(text);
    if (!match) fail(`unexpected ${JSON.stringify(text.slice(position, position + 12))} in {{${text}}}`);
    const spaced = /^\s/.test(match[0]);
    position = LEXEMES.lastIndex;
    const kinds = ["string", "punct", "number", "variable", "field", "ident"] as const;
    const found = kinds.findIndex((_, index) => match[index + 1] !== undefined);
    out.push({ kind: kinds[found]!, text: match[found + 1]!, spaced });
  }
  return out;
}

function unquote(text: string): string | number {
  if (text.startsWith("`")) return text.slice(1, -1);
  if (text.startsWith("'")) return unescape(text.slice(1, -1)).codePointAt(0) ?? 0;
  return unescape(text.slice(1, -1));
}

function unescape(text: string): string {
  const simple: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\\": "\\", '"': '"', "'": "'", a: "\x07", b: "\b", f: "\f", v: "\v" };
  return text.replace(/\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|([0-7]{3})|(.))/g, (_, x: string | undefined, u: string | undefined, long: string | undefined, octal: string | undefined, char: string) => {
    const hex = x ?? u ?? long;
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    if (octal) return String.fromCodePoint(parseInt(octal, 8));
    return simple[char] ?? fail(`unknown escape \\${char}`);
  });
}

class Parser {
  private position = 0;
  constructor(private readonly tokens: Token[]) {}

  parse(): Node[] {
    const { nodes, end } = this.block();
    if (end !== undefined) fail(`unexpected {{${end}}}`);
    return nodes;
  }

  private block(): { nodes: Node[]; end?: string } {
    const nodes: Node[] = [];
    while (this.position < this.tokens.length) {
      const token = this.tokens[this.position++]!;
      if (token.kind === "text") {
        nodes.push(token);
        continue;
      }
      const keyword = /^(if|else|end|range|with|break|continue|define|template|block)\b/.exec(token.text)?.[1];
      const rest = keyword ? token.text.slice(keyword.length).trim() : token.text;
      switch (keyword) {
        case "end":
        case "else":
          return { nodes, end: token.text };
        case "if":
        case "with":
        case "range":
          nodes.push(this.control(keyword, rest));
          break;
        case "break":
        case "continue":
          nodes.push({ kind: keyword });
          break;
        case "define":
        case "template":
        case "block":
          return fail(`{{${keyword}}} is not supported`);
        default:
          nodes.push({ kind: "print", pipe: parsePipeline(rest) });
      }
    }
    return { nodes };
  }

  private control(kind: "if" | "with" | "range", header: string): Node {
    const pipe = parsePipeline(header);
    const first = this.block();
    if (first.end === undefined) return fail(`{{${kind}}} without {{end}}`);
    if (first.end === "end") return { kind, pipe, body: first.nodes, otherwise: [] };
    const chained = /^else\s+(if|with)\s+(.+)$/s.exec(first.end);
    if (chained) {
      return { kind, pipe, body: first.nodes, otherwise: [this.control(chained[1] as "if" | "with", chained[2]!)] };
    }
    const second = this.block();
    if (second.end !== "end") return fail(`{{else}} without {{end}}`);
    return { kind, pipe, body: first.nodes, otherwise: second.nodes };
  }
}

function parsePipeline(text: string): Pipeline {
  const lexemes = lex(text);
  const { pipe, next } = readPipeline(lexemes, 0);
  if (next !== lexemes.length) fail(`unexpected ${lexemes[next]!.text} in {{${text}}}`);
  return pipe;
}

function readPipeline(lexemes: Lexeme[], start: number): { pipe: Pipeline; next: number } {
  let index = start;
  const pipe: Pipeline = { declare: [], assign: false, commands: [] };
  const operator = (at: number): string | undefined => (lexemes[at]?.kind === "punct" ? lexemes[at].text : undefined);
  if (lexemes[index]?.kind === "variable") {
    if (operator(index + 1) === ":=" || operator(index + 1) === "=") {
      pipe.declare = [lexemes[index]!.text];
      pipe.assign = operator(index + 1) === "=";
      index += 2;
    } else if (operator(index + 1) === "," && lexemes[index + 2]?.kind === "variable" && operator(index + 3) === ":=") {
      pipe.declare = [lexemes[index]!.text, lexemes[index + 2]!.text];
      index += 4;
    }
  }
  let words: Word[] = [];
  for (; index < lexemes.length; index++) {
    const lexeme = lexemes[index]!;
    if (lexeme.kind === "punct") {
      if (lexeme.text === ")") break;
      if (lexeme.text === "|") {
        if (words.length === 0) fail("missing value for command");
        pipe.commands.push({ words });
        words = [];
        continue;
      }
      if (lexeme.text !== "(") fail(`unexpected ${lexeme.text}`);
      const inner = readPipeline(lexemes, index + 1);
      if (operator(inner.next) !== ")") fail("unclosed left paren");
      index = inner.next;
      const word: Word = { kind: "pipe", pipe: inner.pipe };
      const after = lexemes[index + 1];
      if (after?.kind === "field" && !after.spaced && after.text !== ".") {
        words.push({ kind: "field", path: after.text.slice(1).split("."), base: word });
        index++;
      } else {
        words.push(word);
      }
      continue;
    }
    words.push(toWord(lexeme));
  }
  if (words.length === 0) fail("missing value for command");
  pipe.commands.push({ words });
  return { pipe, next: index };
}

function toWord(lexeme: Lexeme): Word {
  switch (lexeme.kind) {
    case "string":
      return { kind: "literal", value: unquote(lexeme.text) };
    case "number":
      return { kind: "literal", value: Number(lexeme.text) };
    case "variable": {
      const [name, ...path] = lexeme.text.split(".");
      return { kind: "variable", name: name!, path };
    }
    case "field":
      return { kind: "field", path: lexeme.text === "." ? [] : lexeme.text.slice(1).split(".") };
    default:
      if (lexeme.text === "true" || lexeme.text === "false") return { kind: "literal", value: lexeme.text === "true" };
      if (lexeme.text === "nil") return { kind: "literal", value: null };
      return { kind: "function", name: lexeme.text };
  }
}

/** Reports whether Go would treat a value as true: not zero, not empty and not nil. */
export function isTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "object") {
    if (Array.isArray(value)) return value.length > 0;
    if (value instanceof Map) return value.size > 0;
    return Object.keys(value).length > 0;
  }
  return Boolean(value);
}

/** Formats a value the way Go's `fmt.Print` does. */
export function goPrint(value: unknown): string {
  if (value === null || value === undefined) return "<nil>";
  if (Array.isArray(value)) return `[${value.map(goPrint).join(" ")}]`;
  if (typeof value === "object") {
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    return `map[${entries.map(([key, item]) => `${key}:${goPrint(item)}`).join(" ")}]`;
  }
  return typeof value === "string" ? value : JSON.stringify(value);
}

function sprintf(format: unknown, args: unknown[]): string {
  let index = 0;
  return String(format).replace(/%([-+0 #]*)(\d+)?(?:\.(\d+))?([a-zA-Z%])/g, (whole, flags: string, width: string | undefined, precision: string | undefined, verb: string) => {
    if (verb === "%") return "%";
    if (index >= args.length) return `%!${verb}(MISSING)`;
    const value = args[index++];
    let text: string;
    if (verb === "d") text = String(Math.trunc(Number(value)));
    else if (verb === "q") text = JSON.stringify(String(value));
    else if (verb === "f") text = Number(value).toFixed(precision === undefined ? 6 : Number(precision));
    else if (verb === "x") text = typeof value === "number" ? value.toString(16) : Buffer.from(String(value)).toString("hex");
    else if (verb === "s" || verb === "v" || verb === "t") text = goPrint(value);
    else return whole;
    if (!width) return text;
    if (flags.includes("-")) return text.padEnd(Number(width));
    return text.padStart(Number(width), flags.includes("0") ? "0" : " ");
  });
}

function compare(left: unknown, right: unknown): number {
  if (typeof left !== typeof right) fail("incompatible types for comparison");
  if (typeof left === "number" || typeof left === "string") {
    return left < (right as typeof left) ? -1 : left > (right as typeof left) ? 1 : 0;
  }
  return fail("invalid type for comparison");
}

const BUILTINS: Record<string, TemplateFunction> = {
  not: (value) => !isTruthy(value),
  eq: (first, ...others) => {
    if (others.length === 0) fail("missing argument for comparison");
    return others.some((other) => first === other);
  },
  ne: (left, right) => left !== right,
  lt: (left, right) => compare(left, right) < 0,
  le: (left, right) => compare(left, right) <= 0,
  gt: (left, right) => compare(left, right) > 0,
  ge: (left, right) => compare(left, right) >= 0,
  len: (value) => {
    if (typeof value === "string") return Buffer.byteLength(value);
    if (Array.isArray(value)) return value.length;
    if (value !== null && typeof value === "object") return Object.keys(value).length;
    return fail("len of a value without a length");
  },
  index: (value, ...keys) => keys.reduce((current, key) => {
    if (Array.isArray(current)) {
      const at = Number(key);
      if (!Number.isInteger(at) || at < 0 || at >= current.length) fail(`index out of range: ${goPrint(key)}`);
      return current[at] as unknown;
    }
    if (current !== null && typeof current === "object") return own(current, String(key)) ?? "";
    return fail("index of a value that cannot be indexed");
  }, value),
  print: (...values) => values.map(goPrint).join(""),
  println: (...values) => `${values.map(goPrint).join(" ")}\n`,
  printf: (format, ...values) => sprintf(format, values),
  html: (value) => goPrint(value).replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&#34;", "'": "&#39;" })[char]!),
  urlquery: (value) => encodeURIComponent(goPrint(value)).replace(/%20/g, "+"),
};

function own(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
}

class LoopSignal {
  constructor(readonly kind: "break" | "continue") {}
}

class Renderer {
  private out: string[] = [];
  private scopes: Map<string, unknown>[] = [];

  constructor(private readonly options: TemplateOptions) {}

  render(nodes: Node[], data: unknown): string {
    this.scopes = [new Map([["$", data]])];
    this.walk(nodes, data);
    return this.out.join("");
  }

  private walk(nodes: Node[], dot: unknown): void {
    for (const node of nodes) {
      switch (node.kind) {
        case "text":
          this.out.push(node.text);
          break;
        case "print": {
          const value = this.pipeline(node.pipe, dot);
          if (node.pipe.declare.length === 0) this.out.push(value === undefined ? "<no value>" : goPrint(value));
          break;
        }
        case "if":
        case "with":
          this.scoped(() => {
            const value = this.pipeline(node.pipe, dot);
            if (isTruthy(value)) this.walk(node.body, node.kind === "with" ? value : dot);
            else this.walk(node.otherwise, dot);
          });
          break;
        case "range":
          this.scoped(() => this.range(node, dot));
          break;
        default:
          throw new LoopSignal(node.kind); // eslint-disable-line @typescript-eslint/only-throw-error
      }
    }
  }

  private range(node: Node & { kind: "range" | "if" | "with" }, dot: unknown): void {
    const value = this.pipeline({ ...node.pipe, declare: [] }, dot);
    let entries: [unknown, unknown][];
    if (Array.isArray(value)) entries = value.map((item, index) => [index, item]);
    else if (typeof value === "number") entries = Array.from({ length: value }, (_, index) => [index, index]);
    else if (value !== null && typeof value === "object") {
      entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    } else if (value === null || value === undefined || value === "") entries = [];
    else return fail(`range can't iterate over ${goPrint(value)}`);
    if (entries.length === 0) return this.walk(node.otherwise, dot);
    for (const [key, item] of entries) {
      const names = node.pipe.declare;
      const scope = this.scopes.at(-1)!;
      if (names.length === 2) scope.set(names[0]!, key).set(names[1]!, item);
      else if (names.length === 1) scope.set(names[0]!, item);
      try {
        this.scoped(() => this.walk(node.body, item));
      } catch (error) {
        if (!(error instanceof LoopSignal)) throw error;
        if (error.kind === "break") break;
      }
    }
  }

  private scoped(action: () => void): void {
    const depth = this.scopes.length;
    this.scopes.push(new Map());
    try {
      action();
    } finally {
      this.scopes.length = depth;
    }
  }

  private pipeline(pipe: Pipeline, dot: unknown): unknown {
    let value: unknown;
    pipe.commands.forEach((command, index) => {
      value = this.command(command, dot, index > 0 ? [value] : []);
    });
    for (const name of pipe.declare) {
      const scope = pipe.assign ? this.scopes.findLast((candidate) => candidate.has(name)) : this.scopes.at(-1);
      if (!scope) fail(`undefined variable ${name}`);
      scope.set(name, value);
    }
    return value;
  }

  private command(command: Command, dot: unknown, piped: unknown[]): unknown {
    const [head, ...rest] = command.words;
    if (head!.kind === "function") {
      const name = head!.name;
      if (name === "and" || name === "or") {
        const operands = [...rest.map((word) => () => this.word(word, dot)), ...piped.map((value) => () => value)];
        if (operands.length === 0) fail(`wrong number of args for ${name}`);
        let result: unknown;
        for (const operand of operands) {
          result = operand();
          if (isTruthy(result) === (name === "or")) break;
        }
        return result;
      }
      return this.call(name, [...rest.map((word) => this.word(word, dot)), ...piped]);
    }
    if (rest.length > 0 || piped.length > 0) fail("can't give argument to non-function");
    return this.word(head!, dot);
  }

  private call(name: string, args: unknown[]): unknown {
    const extra = this.options.functions;
    const target = extra && Object.hasOwn(extra, name) ? extra[name] : Object.hasOwn(BUILTINS, name) ? BUILTINS[name] : undefined;
    if (!target) return fail(`function "${name}" not defined`);
    return target(...args);
  }

  private word(word: Word, dot: unknown): unknown {
    switch (word.kind) {
      case "literal":
        return word.value;
      case "function":
        return this.call(word.name, []);
      case "pipe":
        return this.pipeline(word.pipe, dot);
      case "variable": {
        const scope = this.scopes.findLast((candidate) => candidate.has(word.name));
        if (!scope) return fail(`undefined variable "${word.name}"`);
        return this.fields(scope.get(word.name), word.path);
      }
      default:
        return this.fields(word.base ? this.word(word.base, dot) : dot, word.path);
    }
  }

  private fields(start: unknown, path: string[]): unknown {
    let value = start;
    for (const name of path) {
      if (value === null || value === undefined || typeof value !== "object") {
        return fail(`can't evaluate field ${name} in ${goPrint(value)}`);
      }
      // Data in a `Map` stands for a Go map, where a missing key is no mistake.
      const next = value instanceof Map ? (value as Map<string, unknown>).get(name) : own(value, name);
      if (next === undefined) {
        if (value instanceof Map && name === path.at(-1)) return undefined;
        if (this.options.missing === "empty") return "";
        return fail(`can't evaluate field ${name}`);
      }
      value = next;
    }
    return value;
  }
}

/** A parsed template that can be rendered many times. */
export class Template {
  private readonly nodes: Node[];

  /** Parses `source`; throws a `MK_TEMPLATE` error if it is not a valid template. */
  constructor(source: string, private readonly options: TemplateOptions = {}) {
    this.nodes = new Parser(tokenize(source)).parse();
  }

  /** Renders the template with `data` as its dot. */
  render(data: unknown): string {
    return new Renderer(this.options).render(this.nodes, data);
  }
}

/** Parses and renders a template in one step. */
export function renderTemplate(source: string, data: unknown, options: TemplateOptions = {}): string {
  return new Template(source, options).render(data);
}
