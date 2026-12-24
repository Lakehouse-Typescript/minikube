import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { MinikubeError, messageOf } from "../errors.js";

/** Asks questions on the terminal, or reads the answers from a pipe. */
export class Prompt implements Disposable {
  private readonly lines: AsyncIterator<string>;
  private readonly reader;
  private hidden = false;

  constructor() {
    this.reader = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    const write = process.stdout.write.bind(process.stdout);
    // What is typed for a secret does not show.
    Object.assign(this.reader, { _writeToOutput: (text: string) => { if (!this.hidden) write(text); } });
    this.lines = this.reader[Symbol.asyncIterator]();
  }

  /** Asks until `accept` likes the answer. Only an optional answer may be empty. */
  async ask(question: string, options: { accept?: (answer: string) => string | undefined; secret?: boolean; optional?: boolean } = {}): Promise<string> {
    for (;;) {
      process.stdout.write(question);
      this.hidden = options.secret === true;
      const line = await this.lines.next();
      if (this.hidden) process.stdout.write("\n");
      this.hidden = false;
      if (line.done) throw new MinikubeError("MK_USAGE", "the input ended before all questions were answered");
      const answer = line.value.trim();
      if (answer === "" && options.optional) return answer;
      const complaint = answer === "" ? "--Error, please enter a value:" : options.accept?.(answer);
      if (complaint === undefined) return answer;
      process.stderr.write(`${complaint}\n`);
    }
  }

  /** Asks a question that is answered with yes or no. */
  async confirm(question: string): Promise<boolean> {
    const answer = await this.ask(`${question} [y/n]: `, { accept: (text) => (/^(y|yes|n|no)$/i.test(text) ? undefined : "Please type yes or no:") });
    return /^y/i.test(answer);
  }

  [Symbol.dispose](): void {
    this.reader.close();
  }
}

/** Opens a page in the default browser. */
export async function openBrowser(url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) throw new MinikubeError("HOST_BROWSER", `failed to open browser: ${url} is not a web address`);
  const [program, args]: [string, string[]] = process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(program, args, { stdio: "ignore", detached: true });
      child.once("error", reject);
      child.once("exit", (code) => (code === 0 ? resolve() : reject(new Error(`${program} exited with status ${code}`))));
      // A browser that keeps running in the foreground has opened the page.
      setTimeout(() => { child.unref(); resolve(); }, 5_000).unref();
    });
  } catch (error) {
    throw new MinikubeError("HOST_BROWSER", `failed to open browser: ${messageOf(error)}`, { cause: error, advice: `Open ${url} yourself, or use the --url option` });
  }
}
