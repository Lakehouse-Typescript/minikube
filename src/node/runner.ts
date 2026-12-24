import type { Readable } from "node:stream";
import type { Engine } from "../oci/engine.js";
import { CommandError, MinikubeError } from "../errors.js";
import type { CommandResult, RunOptions } from "../util/exec.js";
import { packTar, type TarFile } from "../util/tar.js";

/** A file to put on a node. */
export interface NodeFile {
  /** Absolute path on the node. */
  path: string;
  /** Content. */
  content: string | Uint8Array;
  /** Permission bits, `0o644` by default. */
  mode?: number;
}

/** Runs commands and moves files on one node, through `docker exec`. */
export class NodeRunner {
  constructor(
    /** Name of the node container. */
    readonly name: string,
    /** The engine the node runs on. */
    readonly engine: Engine,
  ) {}

  /** Runs a program as root. */
  exec(command: readonly string[], options: RunOptions & { user?: string; environment?: Record<string, string> } = {}): Promise<CommandResult> {
    const { user, environment, ...rest } = options;
    return this.engine.run([
      "exec", "--privileged", ...(rest.input === undefined ? [] : ["-i"]), ...(user ? ["--user", user] : []),
      ...Object.entries(environment ?? {}).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
      this.name, ...command,
    ], rest);
  }

  /** Runs a bash script as root. It stops at the first command that fails. */
  script(script: string, options: RunOptions & { environment?: Record<string, string> } = {}): Promise<CommandResult> {
    return this.exec(["/bin/bash", "-c", `set -euo pipefail\n${script}`], { title: `script on ${this.name}`, ...options });
  }

  /** Runs a bash script and gives back what it printed, without the last line break. */
  async output(script: string, options: RunOptions = {}): Promise<string> {
    return (await this.script(script, options)).stdout.trimEnd();
  }

  /** Reports whether a bash script succeeds. */
  async succeeds(script: string, options: RunOptions = {}): Promise<boolean> {
    return (await this.script(script, { ...options, allowFailure: true })).status === 0;
  }

  /** Writes files, making their folders. Everything goes over in one step. */
  async write(files: readonly NodeFile[]): Promise<void> {
    if (files.length === 0) return;
    const members = files.map((file): TarFile => {
      if (!file.path.startsWith("/")) throw new MinikubeError("MK_INTERNAL", `node path ${file.path} is not absolute`);
      return { path: file.path.slice(1), content: typeof file.content === "string" ? Buffer.from(file.content) : file.content, mode: file.mode ?? 0o644 };
    });
    await this.unpack(packTar(members));
  }

  /**
   * Unpacks a tar archive onto the root folder of the node, or onto another folder.
   *
   * @param compression option by which tar decompresses the archive, which it cannot find out from a pipe
   */
  async unpack(archive: Uint8Array | Readable, folder = "/", compression?: string): Promise<void> {
    await this.exec(["tar", "--extract", ...(compression ? [compression] : []), "--no-overwrite-dir", "--keep-directory-symlink", "--file=-", "-C", folder], { input: archive, title: `unpacking files on ${this.name}` });
  }

  /** Reads a text file, or gives `undefined` when there is none. */
  async read(path: string): Promise<string | undefined> {
    const { status, stdout, stderr } = await this.exec(["cat", "--", path], { allowFailure: true });
    if (status === 0) return stdout;
    if (/no such file|not a directory/i.test(stderr)) return undefined;
    throw new CommandError(["cat", path], status, stdout, stderr);
  }

  /** Reports whether a path exists. */
  async exists(path: string): Promise<boolean> {
    return (await this.exec(["test", "-e", path], { allowFailure: true })).status === 0;
  }
}
