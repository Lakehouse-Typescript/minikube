import { machineName, type ClusterConfig, type NodeConfig } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import { completeAll, retry } from "../util/async.js";
import { ownsScheduledStop, stopBackground } from "./background.js";
import type { Context } from "./context.js";

/** Stops one node. Gives false when it was not there. */
export async function stopNode(context: Context, config: ClusterConfig, node: NodeConfig): Promise<boolean> {
  const { report, signal } = context;
  const engine = context.engine(config.Driver);
  const name = machineName(config, node);
  const state = await engine.state(name, config.Name);
  if (state === "missing") {
    report.info("meh", `"${name}" does not exist, nothing to stop`);
    return false;
  }
  report.reach("Stopping", "stopping", `Stopping node "${name}"  ...`);
  if (state === "stopped") return true;
  if (state === "paused") await engine.run(["unpause", name]);
  // Frozen processes cannot react to a shutdown, so everything that `pause` froze is thawed first.
  const runner = context.runner(config, node);
  await context.runtime(config, runner).unpause([]).catch(() => 0);
  try {
    await retry(() => engine.stopNode(name), { timeout: 120_000, interval: 1000, signal, retryable: (error) => !isMinikubeError(error, "MK_INTERRUPTED") });
  } catch (error) {
    if (isMinikubeError(error, "MK_INTERRUPTED", "GUEST_STOP_TIMEOUT")) throw error;
    throw new MinikubeError("GUEST_STOP_TIMEOUT", `Unable to stop ${name}: ${messageOf(error)}`, { cause: error });
  }
  return true;
}

/** Stops a cluster and keeps its data. Gives back how many nodes it stopped. */
export async function stopCluster(context: Context, name: string, options: { keepContext?: boolean | undefined; scheduled?: boolean } = {}): Promise<number> {
  return context.profiles.withLock(name, context.signal, async () => {
    const { home, profiles, report, kubeconfig } = context;
    if (options.scheduled && !(await ownsScheduledStop(context, name))) return 0;
    const config = await profiles.require(name);
    if (options.scheduled && !config.ScheduledStop) return 0;
    report.begin("stop", home.eventLog(name));
    try {
      // Check the full profile before clearing schedules or stopping any worker.
      // stopNode checks again because containers can change during shutdown.
      const engine = context.engine(config.Driver);
      await completeAll(config.Nodes.map((node) => engine.state(machineName(config, node), config.Name)));
      await stopBackground(context, name);
      if (config.ScheduledStop) {
        config.ScheduledStop = null;
        await profiles.save(config);
      }
      // Workers go first, so that their last messages still reach a control plane.
      const workers = await completeAll(config.Nodes.filter((node) => !node.ControlPlane).map((node) => stopNode(context, config, node)));
      const planes = await completeAll(config.Nodes.filter((node) => node.ControlPlane).map((node) => stopNode(context, config, node)));
      if (!options.keepContext) await kubeconfig.remove(name);
      const count = [...workers, ...planes].filter(Boolean).length;
      report.reach("Done", "stopped", `${count} node${count === 1 ? "" : "s"} stopped.`);
      return count;
    } catch (error) {
      if (error instanceof MinikubeError) report.recordFailure(error);
      throw error;
    } finally {
      report.end();
    }
  });
}
