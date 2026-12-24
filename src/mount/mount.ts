import { randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { stopBackground } from "../cluster/background.js";
import type { Context } from "../cluster/context.js";
import type { ClusterConfig } from "../config/types.js";
import { CommandError, MinikubeError, messageOf } from "../errors.js";
import type { NodeRunner } from "../node/runner.js";
import { shellQuote } from "../util/exec.js";
import { errnoOf, readIfExists, writeFileAtomic } from "../util/fs.js";
import { NinePServer, PROTOCOL } from "./ninep.js";

/** Options for {@link Mount.open}. */
export interface MountOptions {
  /** Folder on this computer. */
  source: string;
  /** Absolute path in the node. */
  target: string;
  /** Address of this computer as the node sees it. Default: found out. */
  ip?: string | undefined;
  /** Port of the file server. Default: a free one. */
  port?: number | undefined;
  /** Owner of the files in the node, as a name or a number. Default `docker`. */
  uid?: string | undefined;
  /** Group of the files in the node. Default `docker`. */
  gid?: string | undefined;
  /** Bytes in one message. Default 262144. */
  messageSize?: number | undefined;
  /** More options for the mount command, such as `cache=loose` or `ro`. */
  options?: readonly string[] | undefined;
}

/** Bytes in one message unless something else is asked for. */
export const DEFAULT_MESSAGE_SIZE = 262_144;

const MIN_MESSAGE_SIZE = 4096;

/** Splits `/here:/there` into its two paths. */
export function parseMount(value: string): { source: string; target: string } {
  const at = value.lastIndexOf(":");
  if (at === -1) throw new MinikubeError("MK_USAGE", `mount argument "${value}" must be in form: <source directory>:<target directory>`);
  return { source: value.slice(0, at), target: value.slice(at + 1) };
}

/** A folder of this computer that a node sees for as long as this is open. */
export class Mount implements AsyncDisposable {
  private closing: Promise<void> | undefined;
  private readonly ended: Promise<void>;
  private end!: () => void;

  private constructor(
    private readonly context: Context,
    private readonly config: ClusterConfig,
    private readonly runner: NodeRunner,
    private readonly server: NinePServer,
    /** Folder on this computer. */
    readonly source: string,
    /** Path in the node. */
    readonly target: string,
    /** Address and port that the file server listens on. */
    readonly address: { host: string; port: number },
  ) {
    this.ended = new Promise((resolve) => { this.end = resolve; });
  }

  /** Starts a file server and mounts the folder in the primary node. */
  static async open(context: Context, config: ClusterConfig, options: MountOptions): Promise<Mount> {
    const source = resolve(options.source);
    try {
      if (!(await stat(source)).isDirectory()) throw new MinikubeError("MK_USAGE", `${source} is not a directory`);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") throw new MinikubeError("HOST_PATH_MISSING", `Cannot find directory ${options.source} for mount`);
      throw error;
    }
    const { target } = options;
    if (!target.startsWith("/")) throw new MinikubeError("MK_USAGE", `Target directory ${target} must be an absolute path`);
    if (/\/\.\.?(\/|$)/.test(target) || /^\/+$/.test(target)) throw new MinikubeError("MK_USAGE", `Target directory ${target} cannot be mounted over`);
    const messageSize = options.messageSize ?? DEFAULT_MESSAGE_SIZE;
    if (!Number.isInteger(messageSize) || messageSize < MIN_MESSAGE_SIZE) throw new MinikubeError("MK_USAGE", `the message size must be a number of at least ${MIN_MESSAGE_SIZE}`);
    const more = (options.options ?? []).map(checkOption);

    const { runner } = await context.healthyControlPlane(config);
    if (!(await runner.succeeds("grep -qw 9p /proc/filesystems || modprobe -q 9p"))) {
      throw new MinikubeError("GUEST_MOUNT", "The host does not support filesystem 9p.", {
        advice: "The Linux kernel that the node runs on needs the module 9p. A folder can be mounted without it when the cluster is created: minikube start --mount --mount-string=/here:/there",
      });
    }
    const [uid, gid] = await ownerIds(runner, options.uid ?? "docker", options.gid ?? "docker");
    const forwarded = await context.engine(config.Driver).needsPortForward();
    const seen = options.ip ?? await context.hostAddress(config, runner);
    if (!seen) throw new MinikubeError("IF_HOST_IP", "Error getting the host IP address to use from within the VM", { advice: "Name it with --ip" });
    const secret = randomBytes(16).toString("hex");
    const host = forwarded ? "127.0.0.1" : seen;
    const server = await NinePServer.open({
      root: source, host, port: options.port, uid, gid, secret, messageSize, readOnly: more.includes("ro"),
      onProblem: (message) => context.logger.log("W", `file server: ${message}`),
    });
    try {
      const mount = new Mount(context, config, runner, server, source, target, { host, port: server.port });
      await mount.attach(seen, secret, messageSize, more);
      await remember(context, config);
      return mount;
    } catch (error) {
      await server.close();
      throw error;
    }
  }

  private async attach(address: string, secret: string, messageSize: number, more: readonly string[]): Promise<void> {
    await unmount(this.runner, this.target);
    const flags = ["trans=tcp", `port=${this.server.port}`, `version=${PROTOCOL}`, `msize=${messageSize}`, `aname=${secret}`, ...more].join(",");
    try {
      await this.runner.script(`mkdir -p ${shellQuote(this.target)}\nmount -t 9p -o ${shellQuote(flags)} ${shellQuote(address)} ${shellQuote(this.target)}`, { timeout: 60_000 });
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      const detail = error.stderr.trim().replaceAll(secret, "…");
      const unreachable = this.server.clients === 0 && /timed out|refused|unreachable|no route/i.test(detail);
      throw new MinikubeError("GUEST_MOUNT", unreachable ? `mount could not connect: ${detail}` : `mount failed: ${detail}`, {
        ...(unreachable && { advice: `If the host has a firewall, allow a port through it and use '--port=<port_number>' to specify the port to use for the mount.` }),
      });
    }
  }

  /** Resolves when the mount is closed. */
  closed(): Promise<void> {
    return this.ended;
  }

  /** Unmounts the folder and stops the file server. */
  close(): Promise<void> {
    this.closing ??= this.shutDown();
    return this.closing;
  }

  private async shutDown(): Promise<void> {
    let problem: unknown;
    try {
      if ((await this.runner.engine.state(this.runner.name)) === "running") await unmount(this.runner, this.target);
    } catch (error) {
      problem = error;
    }
    await this.server.close();
    await forget(this.context, this.config);
    this.end();
    if (problem) throw new MinikubeError("GUEST_MOUNT", `Failed unmount: ${messageOf(problem)}`, { cause: problem });
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close();
  }
}

/** Options end up in one list that commas divide, and some would undo what this package sets. */
function checkOption(option: string): string {
  if (!/^[\w.-]+(=[^,\s\0]*)?$/.test(option)) throw new MinikubeError("MK_USAGE", `the mount option ${JSON.stringify(option)} is not valid`);
  if (/^(trans|port|version|msize|aname|dfltuid|dfltgid)(=|$)/.test(option)) throw new MinikubeError("MK_USAGE", `the mount option ${option.split("=")[0]} has a flag of its own or cannot be changed`);
  return option;
}

async function ownerIds(runner: NodeRunner, user: string, group: string): Promise<[number, number]> {
  const [uid, gid] = await Promise.all([
    /^\d*$/.test(user) ? Number(user) : runner.output(`id -u ${shellQuote(user)}`).then(Number, () => NaN),
    /^\d*$/.test(group) ? Number(group) : runner.output(`getent group ${shellQuote(group)} | cut -d: -f3`).then((text) => (text ? Number(text) : NaN), () => NaN),
  ]);
  if (!Number.isInteger(uid)) throw new MinikubeError("MK_USAGE", `the node has no user ${user}`);
  if (!Number.isInteger(gid)) throw new MinikubeError("MK_USAGE", `the node has no group ${group}`);
  return [uid, gid];
}

/** Takes away what is mounted at exactly this path. */
async function unmount(runner: NodeRunner, target: string): Promise<void> {
  await runner.script(`while mountpoint -q ${shellQuote(target)}; do umount -f -l ${shellQuote(target)}; done`);
}

const processFile = (context: Context, config: ClusterConfig): string => join(context.home.profile(config.Name), ".mount-process");

async function processes(context: Context, config: ClusterConfig): Promise<string[]> {
  return (await readIfExists(processFile(context, config)) ?? "").split(/\s+/).filter(Boolean);
}

/** Writes down that this process has to go on for the mount to work, so that `mount --kill`, `stop` and `delete` find it. */
async function remember(context: Context, config: ClusterConfig): Promise<void> {
  const others = await processes(context, config);
  await writeFileAtomic(processFile(context, config), [...others, String(process.pid)].join(" "), 0o644);
}

async function forget(context: Context, config: ClusterConfig): Promise<void> {
  const all = await processes(context, config);
  if (!all.includes(String(process.pid))) return;
  all.splice(all.indexOf(String(process.pid)), 1);
  await writeFileAtomic(processFile(context, config), all.join(" "), 0o644);
}

/** Ends the processes that serve the mounts of a cluster. */
export async function endMounts(context: Context, name: string): Promise<void> {
  await stopBackground(context, name, "mounts");
}
