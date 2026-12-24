import { nodeKubectl } from "../bootstrap/bootstrapper.js";
import { addonCatalog, isEnabled } from "../addons/index.js";
import type { ClusterConfig, NodeConfig } from "../config/types.js";
import type { NodeRunner } from "../node/runner.js";
import type { Context } from "./context.js";
import { requirePrimary } from "./context.js";

/** The output of one source of logs. */
export interface LogSection {
  /** Where the text is from, such as `kubelet` or `etcd [<container ID>]`. */
  name: string;
  text: string;
}

/** Which logs to get. */
export interface LogOptions {
  /** Lines from the end of each log. Default 60. */
  lines?: number | undefined;
  /** Node to look at. Default: the primary control plane. */
  node?: NodeConfig | undefined;
}

const PROBLEMS = new RegExp([
  "^error: ", "eviction manager: pods.* evicted", "unknown flag: --", "forbidden.*no providers available", "eviction manager:.*evicted", "tls: bad certificate",
  "kubelet.*no API client", "kubelet.*No api server", "STDIN.*127.0.0.1:8080", "failed to create listener", "address already in use", "unable to evict any pods",
  "eviction manager: unexpected error", "Resetting AnonymousAuth to false", "Unable to register node.*forbidden", "Failed to initialize CSINodeInfo.*forbidden",
  "Failed to admit pod", 'failed to "StartContainer"', "Failed to start ContainerManager", "kubelet.*forbidden.*cannot \\w+ resource", "leases.*forbidden.*cannot \\w+ resource",
  "failed to start daemon",
].join("|"));

const PODS = ["kube-apiserver", "etcd", "coredns", "kube-scheduler", "kube-proxy", "kube-controller-manager", "kindnet"];
const ADDON_PODS: Record<string, string> = { dashboard: "kubernetes-dashboard", "gcp-auth": "gcp-auth", ingress: "controller_ingress", "storage-provisioner": "storage-provisioner" };

/** Reports whether a line of a log points to a known problem. */
export function isProblem(line: string): boolean {
  return PROBLEMS.test(line) && !line.includes("error: no objects passed to apply");
}

async function commands(context: Context, config: ClusterConfig, runner: NodeRunner, lines: number, follow: boolean): Promise<Map<string, string>> {
  const runtime = context.runtime(config, runner);
  const tail = lines > 0 ? ` -n ${lines}` : "";
  const found = new Map<string, string>([
    ["kubelet", `journalctl --no-pager -u kubelet${tail}${follow ? " -f" : ""}`],
    ["dmesg", `dmesg -PH -L=never --level warn,err,crit,alert,emerg${follow ? " --follow" : ""}${lines > 0 ? ` | tail${tail}` : ""}`],
    [runtime.title, `journalctl --no-pager ${runtime.logUnits.map((unit) => `-u ${unit}`).join(" ")}${tail}${follow ? " -f" : ""}`],
  ]);
  if (!follow) {
    found.set("describe nodes", `${nodeKubectl(config)} describe nodes`);
    found.set("container status", "crictl --timeout=10s ps -a");
    found.set("kernel", "uptime && uname -a && grep PRETTY /etc/os-release");
  }
  const catalog = await addonCatalog();
  const names = [...PODS, ...Object.entries(ADDON_PODS).filter(([addon]) => isEnabled(config, addon, catalog[addon]!)).map(([, pod]) => pod)];
  const { stdout } = await runner.script(`crictl --timeout=10s ps -a -o json`, { allowFailure: true });
  let containers: { id: string; metadata: { name: string } }[] = [];
  try {
    containers = (JSON.parse(stdout) as { containers?: typeof containers }).containers ?? [];
  } catch {
    // The runtime does not answer, which the logs above will show.
  }
  for (const name of names) {
    for (const container of containers.filter(({ metadata }) => metadata.name.includes(name))) found.set(`${name} [${container.id}]`, runtime.logCommand(container.id, lines, follow));
  }
  return found;
}

/** Collects the logs of a node, in the order of their names. */
export async function collectLogs(context: Context, config: ClusterConfig, options: LogOptions = {}): Promise<LogSection[]> {
  const runner = context.runner(config, options.node ?? requirePrimary(config));
  const found = [...(await commands(context, config, runner, options.lines ?? 60, false))].sort(([left], [right]) => (left < right ? -1 : 1));
  return Promise.all(found.map(async ([name, command]) => {
    const { stdout, stderr, status } = await runner.script(`{ ${command}; } 2>&1`, { allowFailure: true, timeout: 60_000 });
    return { name, text: status === 0 ? stdout : `${stdout}${stderr}command failed with exit status ${status}: ${command}\n` };
  }));
}

/** Finds lines that point to known problems. */
export async function findProblems(context: Context, config: ClusterConfig, options: LogOptions = {}): Promise<LogSection[]> {
  const sections = await collectLogs(context, config, { ...options, lines: 400 });
  return sections.map(({ name, text }) => ({ name, text: text.split("\n").filter(isProblem).slice(-10).join("\n") })).filter((section) => section.text !== "");
}

/** Prints logs as they grow, until the signal of the context aborts. */
export async function followLogs(context: Context, config: ClusterConfig, onOutput: (chunk: Buffer) => void, options: LogOptions = {}): Promise<void> {
  const runner = context.runner(config, options.node ?? requirePrimary(config));
  const found = await commands(context, config, runner, options.lines ?? 0, true);
  await runner.script(`trap 'kill 0' EXIT\n${[...found.values()].map((command) => `{ ${command}; } 2>&1 &`).join("\n")}\nwait`, { onStdout: onOutput });
}
