import { stringify } from "yaml";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { requirePrimary } from "../../cluster/context.js";
import { machineName, type ClusterConfig } from "../../config/types.js";
import { MinikubeError, messageOf } from "../../errors.js";
import { isAlive } from "../../util/fs.js";
import { run as execute } from "../../util/exec.js";
import { goJson } from "../../util/json.js";
import { detectShell, EXISTING_PREFIX, setScript, unsetScript } from "../shells.js";
import { explain, failureText } from "../failure.js";
import { print, printError, printLine, runningCluster, usage, type CommandTable, type Invocation } from "../invocation.js";
import { rememberHost } from "./nodes.js";

const DOCKER = ["DOCKER_TLS_VERIFY", "DOCKER_HOST", "DOCKER_CERT_PATH"];
const DOCKER_ALL = [...DOCKER, "MINIKUBE_ACTIVE_DOCKERD", "SSH_AUTH_SOCK", "SSH_AGENT_PID"];
const PODMAN_ALL = ["PODMAN_VARLINK_BRIDGE", "CONTAINER_HOST", "CONTAINER_SSHKEY", "MINIKUBE_ACTIVE_PODMAN"];
const MULTI_NODE = "Use the 'registry' add-on: https://minikube.sigs.k8s.io/docs/handbook/registry/";

/** Runs a command whose output a shell evaluates. An error becomes `false`, so that `eval` fails too. */
async function forShell(run: Invocation, action: () => Promise<void>): Promise<number> {
  try {
    await action();
    return 0;
  } catch (error) {
    if (process.stdout.isTTY) throw error;
    const failure = await explain(error);
    printLine(`false exit code ${failure.exitCode}`);
    printError(failureText(failure, run.emoji));
    return failure.exitCode;
  }
}

/** Prints variables as they are, for programs. Gives false when a shell script is wanted. */
function printPlain(output: string, value: Readonly<Record<string, string>> | readonly string[]): boolean {
  switch (output) {
    case "": return false;
    case "text":
      print((Array.isArray(value) ? (value as string[]) : Object.entries(value).map(([name, text]) => `${name}=${text}`)).map((line) => `${line}\n`).join(""));
      return true;
    case "json": printLine(goJson(value)); return true;
    case "yaml": print(stringify(value, { lineWidth: 0 })); return true;
    default: throw usage("error: --output must be 'text', 'yaml' or 'json'");
  }
}

/** What the variables held before a shell was pointed to minikube. */
function existing(env: NodeJS.ProcessEnv, active: string, names: readonly string[]): [string, string][] {
  if (env[active]) return [];
  return names.flatMap((name): [string, string][] => (env[name] ? [[`${EXISTING_PREFIX}${name}`, env[name]]] : []));
}

/** Starts an ssh agent that belongs to the profile, unless it runs. */
async function startAgent(run: Invocation, config: ClusterConfig): Promise<void> {
  if (config.SSHAgentPID && isAlive(config.SSHAgentPID)) return;
  if (process.platform === "win32") throw new MinikubeError("SSH_AGENT_START", "starting an SSH agent on Windows is not yet supported");
  let text: string;
  try {
    text = (await execute("ssh-agent", ["-s"], { env: run.context.env, timeout: 10_000 })).stdout;
  } catch (error) {
    throw new MinikubeError("SSH_AGENT_START", `failed starting ssh-agent: ${messageOf(error)}`, { cause: error, advice: "Install the OpenSSH client" });
  }
  const socket = /SSH_AUTH_SOCK=(.*?);/.exec(text)?.[1];
  const pid = /SSH_AGENT_PID=(\d+);/.exec(text)?.[1];
  if (!socket || !pid) throw new MinikubeError("SSH_AGENT_START", `failed to parse ssh-agent output: ${text}`);
  config.SSHAuthSock = socket;
  config.SSHAgentPID = Number(pid);
  await run.context.profiles.save(config);
}

/** Gives the ssh agent the key of a node. */
function addKey(run: Invocation, config: ClusterConfig, key: string, own: boolean): void {
  const env = own ? { ...run.context.env, SSH_AUTH_SOCK: config.SSHAuthSock, SSH_AGENT_PID: String(config.SSHAgentPID) } : run.context.env;
  const { status, error, stderr } = spawnSync("ssh-add", [key], { env, encoding: "utf8" });
  if (status !== 0) throw new MinikubeError("SSH_AGENT_START", `Error with ssh-add: ${error?.message ?? stderr.trim()}`, { advice: "Start an SSH agent: eval $(ssh-agent)" });
}

async function dockerVariables(run: Invocation): Promise<{ variables: [string, string][]; proxy: [string, string][] }> {
  const { context, flags, profile } = run;
  const { env, home, report } = context;
  const config = await runningCluster(run);
  if (config.Nodes.length > 1) throw new MinikubeError("ENV_MULTINODE_CONFLICT", `The docker-env command is incompatible with multi-node clusters. ${MULTI_NODE}`);
  const { ContainerRuntime: runtime } = config.KubernetesConfig;
  if (runtime !== "docker" && runtime !== "containerd") throw usage("the docker-env command only supports the docker and containerd runtimes");
  const node = requirePrimary(config);
  const runner = context.runner(config);
  const engine = context.engine(config.Driver);
  const machine = machineName(config, node);
  const key = join(home.machine(machine), "id_rsa");
  const containerd = runtime === "containerd";
  if (containerd) {
    if (config.Driver !== "docker") throw usage("the docker-env command only supports the containerd runtime with the docker driver");
    report.warning("Using the docker-env command with the containerd runtime is a highly experimental feature, please provide feedback or contribute to make it better");
    // sshd runs commands without a login shell, which reads only the start of .bashrc.
    await runner.script("systemctl start nerdctl.socket\ncd /home/docker\ngrep -q '^export DOCKER_HOST=' .bashrc || sed -i '4i export DOCKER_HOST=unix:///var/run/nerdctl.sock' .bashrc");
    await startAgent(run, config);
  } else if (!(await runner.succeeds("systemctl is-active --quiet docker"))) {
    await runner.script("systemctl reload docker || systemctl restart docker", { timeout: 120_000 });
  }
  const overSsh = containerd || flags.bool("ssh-host");
  const host = engine.daemonHost();
  const direct = !(await engine.needsPortForward());
  const variables: [string, string][] = overSsh
    ? [["DOCKER_HOST", `ssh://docker@${host}:${await engine.publishedPort(machine, 22)}`]]
    : [["DOCKER_TLS_VERIFY", "1"], ["DOCKER_HOST", `tcp://${direct ? node.IP : host}:${direct ? 2376 : await engine.publishedPort(machine, 2376)}`], ["DOCKER_CERT_PATH", home.join("certs")]];
  if (!overSsh) variables.push(...existing(env, "MINIKUBE_ACTIVE_DOCKERD", DOCKER));
  variables.push(["MINIKUBE_ACTIVE_DOCKERD", profile]);
  const proxy: [string, string][] = [];
  if (flags.bool("no-proxy")) {
    const name = env["no_proxy"] ? "no_proxy" : "NO_PROXY";
    const list = (env[name] ?? "").split(",").filter(Boolean);
    const address = direct ? node.IP : host;
    proxy.push([name, (list.includes(address) ? list : [...list, address]).join(",")]);
  }
  if (config.SSHAuthSock) variables.push(["SSH_AUTH_SOCK", config.SSHAuthSock]);
  if (config.SSHAgentPID) variables.push(["SSH_AGENT_PID", String(config.SSHAgentPID)]);
  if (overSsh && (containerd || flags.bool("ssh-add"))) {
    addKey(run, config, key, containerd);
    if (containerd) await rememberHost(run, config, node);
  } else if (flags.bool("ssh-add")) {
    addKey(run, config, key, false);
  }
  return { variables, proxy };
}

async function dockerEnv(run: Invocation): Promise<void> {
  const { flags, profile } = run;
  const { env } = run.context;
  const shell = flags.string("shell") || detectShell(env);
  const output = flags.string("output").toLowerCase();
  if (flags.bool("unset")) {
    const names = [...DOCKER_ALL, ...(flags.bool("no-proxy") ? [env["no_proxy"] ? "no_proxy" : "NO_PROXY"] : [])];
    if (!printPlain(output, names)) print(unsetScript(shell, names, env));
    return;
  }
  const { variables, proxy } = await dockerVariables(run);
  if (printPlain(output, Object.fromEntries(variables))) return;
  const command = `minikube -p ${profile} docker-env${variables.some(([name, value]) => name === "DOCKER_HOST" && value.startsWith("ssh:")) ? " --ssh-host" : ""}`;
  const at = variables.findIndex(([name]) => name === "MINIKUBE_ACTIVE_DOCKERD") + 1;
  print(setScript(shell, [...variables.slice(0, at), ...proxy, ...variables.slice(at)], "To point your shell to minikube's docker-daemon, run:", command));
}

async function podmanEnv(run: Invocation): Promise<void> {
  const { context, flags, profile } = run;
  const { env } = context;
  const shell = flags.string("shell") || detectShell(env);
  if (flags.bool("unset")) return print(unsetScript(shell, PODMAN_ALL, env));
  const config = await runningCluster(run);
  if (config.Nodes.length > 1) throw usage(`The podman-env command is incompatible with multi-node clusters. ${MULTI_NODE}`);
  const { ContainerRuntime: runtime } = config.KubernetesConfig;
  if (runtime !== "crio") throw usage(`The podman-env command is only compatible with the "crio" runtime, but this cluster was configured to use the "${runtime}" runtime.`);
  const engine = context.engine(config.Driver);
  const machine = machineName(config, requirePrimary(config));
  await context.runner(config).script("systemctl start podman.socket");
  print(setScript(shell, [
    ["CONTAINER_HOST", `ssh://docker@${engine.daemonHost()}:${await engine.publishedPort(machine, 22)}/run/podman/podman.sock`],
    ["CONTAINER_SSHKEY", join(context.home.machine(machine), "id_rsa")],
    ...existing(env, "MINIKUBE_ACTIVE_PODMAN", ["CONTAINER_HOST"]),
    ["MINIKUBE_ACTIVE_PODMAN", profile],
  ], "To point your shell to minikube's podman service, run:", `minikube -p ${profile} podman-env`));
}

export const environment: CommandTable = {
  "docker-env": (run) => forShell(run, () => dockerEnv(run)),
  "podman-env": (run) => forShell(run, () => podmanEnv(run)),
};
