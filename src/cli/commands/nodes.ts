import { createReadStream } from "node:fs";
import { appendFile, mkdir, open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, posix } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { nodeKubectl } from "../../bootstrap/bootstrapper.js";
import { addClusterNode, deleteClusterNode, findNode, startClusterNode, stopClusterNode } from "../../cluster/nodes.js";
import { requirePrimary, withoutKubernetes, type Context } from "../../cluster/context.js";
import { goArch, goOs } from "../../config/home.js";
import { hasKubernetes, machineName, type ClusterConfig, type NodeConfig } from "../../config/types.js";
import { MinikubeError, messageOf } from "../../errors.js";
import { readIfExists, statIfExists } from "../../util/fs.js";
import { runInteractive, shellQuote } from "../../util/exec.js";
import { DEFAULT_KUBERNETES_VERSION } from "../../version.js";
import { loadCluster, printError, printLine, runningCluster, usage, type CommandTable, type Invocation } from "../invocation.js";

/** The node that `--node` names, or the primary one. */
function chosenNode(run: Invocation, config: ClusterConfig, name = run.flags.string("node")): NodeConfig {
  if (!name) return requirePrimary(config);
  try {
    return findNode(config, name);
  } catch (error) {
    throw new MinikubeError("GUEST_NODE_RETRIEVE", `Node ${name} does not exist.`, { cause: error, advice: "To see all nodes, run: minikube node list" });
  }
}

/** Where a node takes ssh connections. */
async function sshAddress(run: Invocation, config: ClusterConfig, node: NodeConfig): Promise<{ host: string; port: number }> {
  const engine = run.context.engine(config.Driver);
  return { host: engine.daemonHost(), port: await engine.publishedPort(machineName(config, node), 22) };
}

/** Runs a command on a node, or opens a shell there. */
async function shell(run: Invocation, config: ClusterConfig, node: NodeConfig, args: readonly string[], native: boolean): Promise<number> {
  const { context } = run;
  const terminal = process.stdin.isTTY && (args.length === 0 || process.stdout.isTTY);
  const machine = machineName(config, node);
  if (!native) {
    const { host, port } = await sshAddress(run, config, node);
    return runInteractive("ssh", [
      "-F", "/dev/null", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=quiet", "-o", "IdentitiesOnly=yes",
      "-i", join(context.home.machine(machine), "id_rsa"), "-p", String(port), ...(terminal ? ["-t"] : []), `docker@${host}`, ...(args.length > 0 ? ["--", ...args] : []),
    ], { env: context.env });
  }
  // Like sshd, the words are joined, and the shell of the user splits them again.
  const command = args.length > 0 ? ["bash", "-lc", args.join(" ")] : ["bash", "-l"];
  const terminalType = context.env["TERM"];
  const [program, ...prefix] = context.engine(config.Driver).command;
  return runInteractive(program, [
    ...prefix, "exec", "-i", ...(terminal ? ["-t"] : []), ...(terminal && terminalType ? ["-e", `TERM=${terminalType}`] : []), "-u", "docker", "-w", "/home/docker", machine, ...command,
  ], { env: context.env });
}

/** A path on a node (`m02:/etc/hosts`) or on this computer. */
interface CopyPath {
  node: string;
  path: string;
}

function copyPath(text: string): CopyPath {
  const at = text.indexOf(":");
  if (at > 0 && !text.slice(0, at).includes("/") && text[at + 1] === "/") return { node: text.slice(0, at), path: text.slice(at + 1) };
  return { node: "", path: text };
}

async function copy(run: Invocation): Promise<void> {
  const { args, context } = run;
  if (args.length !== 2) {
    throw usage('Please specify the path to copy:\n\tminikube cp <source file path> <target file absolute path> (example: "minikube cp a/b.txt /copied.txt")');
  }
  const [source, target] = args.map(copyPath) as [CopyPath, CopyPath];
  if (!source.path) throw usage("Source path can not be empty");
  if (!target.path) throw usage("Target path can not be empty");
  if (!source.node && !target.node && !target.path.startsWith("/")) {
    throw usage('Target <remote file path> must be an absolute Path. Relative Path is not allowed (example: "minikube:/home/docker/copied.txt")');
  }
  if (target.path.endsWith("/")) target.path = posix.join(target.path, source.node ? posix.basename(source.path) : basename(source.path));
  const config = await runningCluster(run);
  const nodeRunner = (name: string): ReturnType<typeof context.runner> => context.runner(config, chosenNode(run, config, name));

  const local = source.node ? undefined : await statIfExists(source.path);
  if (!source.node && !local) throw new MinikubeError("HOST_PATH_MISSING", `Cannot find directory ${source.path} for copy`);
  if (local?.isDirectory()) throw usage(`${source.path} is a folder: "minikube cp" copies single files`, "To share a folder with the cluster, run: minikube mount");
  const mode = local ? (local.mode & 0o777).toString(8).padStart(4, "0") : "0644";
  const receive = async (input: Readable): Promise<void> => {
    if (target.node || !source.node) {
      const path = shellQuote(target.path);
      await nodeRunner(target.node).script(`mkdir -p -- "$(dirname -- ${path})"\ncat > ${path}\nchmod ${mode} -- ${path}`, { input });
      return;
    }
    const file = await open(target.path, "w").catch((error: unknown) => {
      throw new MinikubeError("HOST_PATH_MISSING", `Cannot write ${target.path}: ${messageOf(error)}`, { cause: error });
    });
    await pipeline(input, file.createWriteStream());
  };
  if (!source.node) return receive(createReadStream(source.path));
  const from = nodeRunner(source.node);
  if (!(await from.exists(source.path))) throw new MinikubeError("HOST_PATH_MISSING", `Cannot find ${source.path} on node ${source.node} for copy`);
  const pipe = new PassThrough();
  const send = from.exec(["cat", "--", source.path], {
    onStdout: async (chunk) => {
      if (!pipe.write(chunk)) await new Promise((resolve) => pipe.once("drain", resolve));
    },
  }).then(() => pipe.end(), (error: unknown) => {
    pipe.destroy(error instanceof Error ? error : new Error(String(error)));
    throw error;
  });
  await Promise.all([send, receive(pipe)]);
}

/** Reads the public ssh key of a node, as a line for `known_hosts`. */
async function hostKey(run: Invocation, config: ClusterConfig, node: NodeConfig): Promise<{ host: string; line: string }> {
  const { host, port } = await sshAddress(run, config, node);
  const [type, key] = (await run.context.runner(config, node).output("cat /etc/ssh/ssh_host_rsa_key.pub")).split(" ");
  const name = port === 22 ? host : `[${host}]:${port}`;
  return { host: name, line: `${name} ${type} ${key?.trim()}\n` };
}

/** Lets ssh trust a node. */
export async function rememberHost(run: Invocation, config: ClusterConfig, node: NodeConfig): Promise<void> {
  const { host, line } = await hostKey(run, config, node);
  const folder = join(run.context.env["HOME"] || homedir(), ".ssh");
  const path = join(folder, "known_hosts");
  const known = (await readIfExists(path)) ?? "";
  if (known.split("\n").includes(line.trim())) return;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await appendFile(path, `${known && !known.endsWith("\n") ? "\n" : ""}${line}`, { mode: 0o600 });
  printError(`Host added: ${path} (${host})\n`);
}

/** Gives the path of a kubectl that fits a cluster, downloading it the first time. */
export function cachedKubectl(context: Context, config: ClusterConfig | undefined): Promise<string> {
  const version = config && hasKubernetes(config) ? config.KubernetesConfig.KubernetesVersion : DEFAULT_KUBERNETES_VERSION;
  return context.downloader.binary("kubectl", version, goOs(), goArch(), config?.BinaryMirror);
}

/** The option that points kubectl to a cluster. A context knows the user and the namespace too, whichever context is the current one. */
export async function kubectlTarget(context: Context, profile: string): Promise<string> {
  const known = await context.kubeconfig.server(profile).catch(() => undefined);
  return known === undefined ? `--cluster=${profile}` : `--context=${profile}`;
}

async function kubectl(run: Invocation): Promise<number> {
  const { context, flags, profile } = run;
  const config = await context.profiles.load(profile);
  const args = [...run.args];
  if (flags.bool("ssh")) {
    const cluster = await runningCluster(run);
    return shell(run, cluster, requirePrimary(cluster), [`sudo ${nodeKubectl(cluster)} --kubeconfig=/etc/kubernetes/admin.conf ${args.map(shellQuote).join(" ")}`], true);
  }
  if (config && !hasKubernetes(config)) throw withoutKubernetes(config);
  // The cluster goes before the first option, so that kubectl can still complain about a wrong command.
  const completing = args[0] === "__complete" || args[0] === "__completeNoDesc";
  const option = args.findIndex((word) => word.startsWith("-"));
  if (args.length > 0) args.splice(completing ? 1 : option < 0 ? args.length : option, 0, await kubectlTarget(context, profile));
  return runInteractive(await cachedKubectl(context, config), args, { env: context.env });
}

function nodeArgument(run: Invocation, action: string): string {
  const [name] = run.args;
  if (!name) throw usage(`Usage: minikube node ${action} NODE_NAME`);
  return name;
}

export const nodes: CommandTable = {
  "node add": async (run) => {
    const { flags } = run;
    await addClusterNode(run.context, run.profile, { controlPlane: flags.bool("control-plane"), worker: flags.bool("worker"), deleteOnFailure: flags.bool("delete-on-failure") });
  },
  "node delete": (run) => deleteClusterNode(run.context, run.profile, nodeArgument(run, "delete")),
  "node start": (run) => startClusterNode(run.context, run.profile, nodeArgument(run, "start")),
  "node stop": (run) => stopClusterNode(run.context, run.profile, nodeArgument(run, "stop")),
  "node list": async (run) => {
    if (run.args.length > 0) throw usage("Usage: minikube node list");
    const config = await loadCluster(run);
    for (const node of config.Nodes) printLine(`${machineName(config, node)}\t${node.IP}`);
  },
  ip: async (run) => {
    const config = await runningCluster(run);
    printLine(chosenNode(run, config).IP);
  },
  ssh: async (run) => {
    const config = await runningCluster(run);
    const code = await shell(run, config, chosenNode(run, config), run.args, run.flags.bool("native-ssh"));
    if (code !== 0 && run.args.length > 0) printError(`ssh: Process exited with status ${code}\n`);
    return code;
  },
  "ssh-key": async (run) => {
    const config = await loadCluster(run);
    printLine(join(run.context.home.machine(machineName(config, chosenNode(run, config))), "id_rsa"));
  },
  "ssh-host": async (run) => {
    const config = await runningCluster(run);
    const node = chosenNode(run, config);
    if (run.flags.bool("append-known")) await rememberHost(run, config, node);
    else process.stdout.write((await hostKey(run, config, node)).line);
  },
  cp: copy,
  kubectl,
};

