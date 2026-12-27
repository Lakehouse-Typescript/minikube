import { rm } from "node:fs/promises";
import { cancelScheduledStop, scheduleStop } from "../../cluster/background.js";
import { deleteAllClusters, deleteCluster } from "../../cluster/delete.js";
import { pauseCluster, unpauseCluster } from "../../cluster/pause.js";
import { clusterState, clusterStatus, nodeStatus, statusExitCode, type NodeStatus } from "../../cluster/status.js";
import { stopCluster } from "../../cluster/stop.js";
import { findNode } from "../../cluster/nodes.js";
import { DRIVERS } from "../../config/types.js";
import { MinikubeError, messageOf } from "../../errors.js";
import { profileFlag } from "../../cluster/context.js";
import { sleep } from "../../util/async.js";
import { goJson } from "../../util/json.js";
import { Template } from "../../util/gotemplate.js";
import { formatDuration } from "../../util/units.js";
import { loadCluster, print, printError, printLine, usage, type CommandTable, type Invocation } from "../invocation.js";

async function stop(run: Invocation): Promise<void> {
  const { context, flags } = run;
  const { report } = context;
  const names = flags.bool("all") ? (await context.profiles.list()).filter(({ config }) => config).map(({ name }) => name) : [run.profile];
  if (flags.bool("cancel-scheduled")) {
    for (const name of names) await cancelScheduledStop(context, name);
    report.begin("stop");
    report.reach("Done", "stopped", "All existing scheduled stops cancelled");
    return;
  }
  const delay = flags.duration("schedule");
  if (delay < 0) throw usage("--schedule cannot be negative");
  const keepContext = flags.bool("keep-context-active");
  if (delay > 0) {
    for (const name of names) {
      await scheduleStop(context, name, delay, keepContext);
      report.info("stopped", `Cluster "${name}" will stop in ${formatDuration(delay)}. To cancel this, run: "minikube stop${profileFlag(name)} --cancel-scheduled"`);
    }
    return;
  }
  for (const name of names) await stopCluster(context, name, { keepContext });
}

async function remove(run: Invocation): Promise<void> {
  const { context, flags, args, profile } = run;
  const { report } = context;
  if (args.length > 0) throw usage("Usage: minikube delete");
  const all = flags.bool("all");
  const purge = flags.bool("purge");
  const profiles = await context.profiles.list();
  if (purge && !all && profiles.some(({ name }) => name !== profile)) {
    throw usage(`Unable to delete the minikube home folder while other profiles exist: ${profiles.map(({ name }) => name).join(", ")}`, "Run 'minikube delete --all --purge' to remove everything");
  }
  if (all) {
    await deleteAllClusters(context, true);
    report.info("deletingHost", "Successfully deleted all profiles");
  } else {
    await deleteCluster(context, profile);
  }
  if (!purge) return;
  const remaining = await context.profiles.list();
  if (remaining.length > 0) throw usage(`Profiles still exist: ${remaining.map(({ name }) => name).join(", ")}`);
  try {
    await rm(context.home.path, { recursive: true, force: true });
  } catch (error) {
    throw new MinikubeError("HOST_PURGE", `unable to delete minikube config folder: ${messageOf(error)}`, { cause: error });
  }
  report.info("deleted", `Successfully purged minikube directory located at - [${context.home.path}]`);
  const commands = await Promise.all(DRIVERS.map(async (driver) => {
    const images = await context.engine(driver).nodeImages().catch(() => []);
    return images.length > 0 ? [`${driver} rmi ${images.join(" ")}`] : [];
  }));
  if (commands.flat().length === 0) return;
  report.info("notice", "Kicbase images have not been deleted. To delete images run:");
  for (const command of commands.flat()) report.info("command", command);
}

/** Namespaces that `pause` and `unpause` work on. */
function namespaces(run: Invocation): "all" | string[] {
  if (run.flags.bool("all-namespaces")) return "all";
  const list = run.flags.list("namespaces");
  if (list.length === 0) throw usage("Use -A to specify all namespaces");
  return list;
}

const WORKER_FORMAT = "{{.Name}}\ntype: Worker\nhost: {{.Host}}\nkubelet: {{.Kubelet}}\n\n";

function statusText(run: Invocation, statuses: readonly NodeStatus[]): string {
  const { flags } = run;
  const given = flags.source("format") !== "default";
  const [plane, worker] = [flags.string("format"), given ? flags.string("format") : WORKER_FORMAT].map((format) => new Template(format));
  return statuses.map((status) => (status.Worker ? worker! : plane!).render({ TimeToStop: "", DockerEnv: "", PodManEnv: "", ...status })).join("");
}

async function status(run: Invocation): Promise<number> {
  const { context, flags } = run;
  const output = flags.string("output").toLowerCase();
  const layout = flags.string("layout").toLowerCase();
  if (output !== "text" && flags.isSet("format")) throw usage("Cannot use both --output and --format options");
  if (!["text", "json"].includes(output)) throw usage(`invalid output format: ${output}. Valid values: 'text', 'json'`);
  if (!["nodes", "cluster"].includes(layout)) throw usage(`invalid layout: ${layout}. Valid values: 'nodes', 'cluster'`);
  if (layout === "cluster" && output === "text") throw usage("The cluster layout needs --output=json");
  const once = async (): Promise<number> => {
    const config = await loadCluster(run);
    const node = flags.string("node");
    const statuses = node ? [await nodeStatus(context, config, findNode(config, node))] : await clusterStatus(context, config);
    if (output === "text") {
      print(statusText(run, statuses));
      if (statuses.some(({ Kubeconfig }) => Kubeconfig === "Misconfigured")) {
        printError("\nWARNING: Your kubectl is pointing to stale minikube-vm.\nTo fix the kubectl context, run `minikube update-context`\n");
      }
    } else if (layout === "cluster") {
      print(goJson(await clusterState(context, config, statuses)));
    } else {
      print(goJson(statuses.length === 1 ? statuses[0] : statuses));
    }
    return statusExitCode(statuses);
  };
  const code = await once();
  if (!flags.isSet("watch")) return code;
  for (;;) {
    await sleep(flags.duration("watch"), run.signal);
    printLine();
    await once();
  }
}

export const lifecycle: CommandTable = {
  stop,
  delete: remove,
  status,
  pause: async (run) => {
    await pauseCluster(run.context, run.profile, { namespaces: namespaces(run) });
  },
  unpause: async (run) => {
    await unpauseCluster(run.context, run.profile, { namespaces: namespaces(run) });
  },
};
