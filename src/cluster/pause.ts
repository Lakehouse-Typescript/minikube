import type { ClusterConfig } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import { completeAll } from "../util/async.js";
import type { Runtime } from "../runtime/index.js";
import type { NodeRunner } from "../node/runner.js";
import type { Context } from "./context.js";

/** Namespaces that `pause` freezes when nothing else is asked for. */
export const DEFAULT_PAUSED_NAMESPACES: readonly string[] = ["kube-system", "kubernetes-dashboard", "istio-operator"];

/** Which pods to freeze or thaw. */
export interface PauseOptions {
  /** Namespaces, or `"all"`. Default: those of the system. */
  namespaces?: readonly string[] | "all" | undefined;
}

/** A file on a node by which the original minikube knows that the cluster is frozen. */
export const PAUSED_FILE = "/paused";

/** Freezes a cluster: it stops using the processor but keeps its memory. Gives back the number of containers. */
export function pauseCluster(context: Context, name: string, options: PauseOptions = {}): Promise<number> {
  return change(context, name, options, {
    operation: "pause", step: "Pausing", verb: "Pausing", done: "Paused",
    // The kubelet would start frozen containers again, so it has to rest too.
    act: async (runner, runtime, namespaces) => {
      await runner.script("systemctl stop kubelet");
      const count = await runtime.pause(namespaces);
      if (count > 0 && coversSystem(namespaces)) await runner.script(`touch ${PAUSED_FILE}`, { allowFailure: true });
      return count;
    },
  });
}

/** Thaws a cluster. Gives back the number of containers. */
export function unpauseCluster(context: Context, name: string, options: PauseOptions = {}): Promise<number> {
  return change(context, name, options, {
    operation: "unpause", step: "Unpausing", verb: "Unpausing", done: "Unpaused",
    act: async (runner, runtime, namespaces) => {
      const count = await runtime.unpause(namespaces);
      await runner.script(`systemctl start kubelet${coversSystem(namespaces) ? `; rm -f ${PAUSED_FILE}` : ""}`);
      return count;
    },
  });
}

function coversSystem(namespaces: readonly string[]): boolean {
  return namespaces.length === 0 || namespaces.includes("kube-system");
}

interface Change {
  operation: "pause" | "unpause";
  step: "Pausing" | "Unpausing";
  verb: string;
  done: string;
  act: (runner: NodeRunner, runtime: Runtime, namespaces: readonly string[]) => Promise<number>;
}

async function change(context: Context, name: string, options: PauseOptions, how: Change): Promise<number> {
  return context.profiles.withLock(name, context.signal, async () => {
    const { profiles, report, home } = context;
    const config = await profiles.require(name);
    const namespaces = options.namespaces === "all" ? [] : options.namespaces ?? DEFAULT_PAUSED_NAMESPACES;
    if (options.namespaces !== "all" && namespaces.length === 0) throw new MinikubeError("MK_USAGE", "Use -A to specify all namespaces");
    await context.healthyControlPlane(config);
    report.begin(how.operation, home.eventLog(name));
    try {
      const counts = await completeAll((await context.runningNodes(config)).map(async ({ runner, runtime }) => {
        report.reach(how.step, "pause", `${how.verb} node ${runner.name} ... `);
        try {
          return await how.act(runner, runtime, namespaces);
        } catch (error) {
          if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
          throw new MinikubeError("GUEST_PAUSE", `${how.verb} ${runner.name} failed: ${messageOf(error)}`, { cause: error });
        }
      }));
      const total = counts.reduce((sum, count) => sum + count, 0);
      report.reach("Done", "unpause", `${how.done} ${total} containers${namespaces.length > 0 ? ` in: ${namespaces.join(", ")}` : ""}`);
      return total;
    } finally {
      report.end();
    }
  });
}

/** Reports whether the system pods of a cluster are frozen. */
export async function isPaused(context: Context, config: ClusterConfig): Promise<boolean> {
  const { runner } = await context.healthyControlPlane(config);
  return (await context.runtime(config, runner).containers({ namespaces: ["kube-system"], state: "paused" })).length > 0;
}
