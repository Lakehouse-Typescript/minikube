import { rm } from "node:fs/promises";
import { DEFAULT_PROFILE } from "../config/home.js";
import { DRIVERS, machineName, type ClusterConfig, type DriverName } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import type { Engine } from "../oci/engine.js";
import { completeAll } from "../util/async.js";
import { readIfExists, statIfExists } from "../util/fs.js";
import type { Context } from "./context.js";
import { stopBackground } from "./background.js";

/** Deletes a cluster with everything that belongs to it. Gives false when there was nothing. */
export async function deleteCluster(context: Context, name: string, temporaryId?: string): Promise<boolean> {
  return context.profiles.withLock(name, context.signal, async () => {
    if (temporaryId !== undefined && await readIfExists(context.home.temporaryId(name)) !== temporaryId) return false;
    return deleteLocked(context, name);
  });
}

/** Also used for rollback while start holds the profile lock. */
export async function deleteLocked(context: Context, name: string): Promise<boolean> {
  const { home, report, profiles, settings, kubeconfig } = context;
  const known = await profiles.exists(name);
  report.begin("delete", known ? home.eventLog(name) : undefined);
  try {
    // A broken profile can still be cleaned up using the engine's labels.
    const config = known ? await profiles.load(name).catch(() => undefined) : undefined;
    const drivers: readonly DriverName[] = config && DRIVERS.includes(config.Driver) ? [config.Driver] : DRIVERS;
    if (known) report.reach("Deleting", "deletingHost", config ? `Deleting "${name}" in ${config.Driver} ...` : `Trying to delete invalid profile ${name}`);
    else report.problem("meh", `"${name}" profile does not exist, trying anyways.`);
    await stopBackground(context, name);
    const machines = new Set(config?.Nodes.map((node) => machineName(config, node)));
    let found = known;
    try {
      for (const driver of drivers) {
        const engine = context.engine(driver);
        if (!engine.isInstalled()) {
          if (config?.Driver === driver) throw new MinikubeError("PROVIDER_NOT_FOUND", `Cannot find ${driver} on the PATH`);
          continue;
        }
        const removed = await removeResources(context, engine, name, config);
        for (const machine of removed.containers) machines.add(machine);
        found ||= removed.found;
      }
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
      throw new MinikubeError("GUEST_DELETION", `Failed to delete cluster ${name}: ${messageOf(error)}`, {
        cause: error, advice: `Try again: minikube delete${name === DEFAULT_PROFILE ? "" : ` -p ${name}`}`,
      });
    }
    // Keep the profile until every step that may need a retry has finished.
    if (known) {
      await kubeconfig.remove(name);
      const current = await settings.get("profile").catch((error: unknown) => {
        if (!isMinikubeError(error, "HOST_CONFIG_LOAD")) throw error;
        return undefined;
      });
      if (current === name) await settings.unset("profile");
    }
    for (const machine of machines) {
      const folder = home.machine(machine);
      if (!(await statIfExists(folder))) continue;
      report.info("deletingHost", `Removing ${folder} ...`);
      await rm(folder, { recursive: true, force: true });
    }
    report.end();
    if (known) await profiles.remove(name);
    report.info("deleted", `Removed all traces of the "${name}" cluster.`);
    return found;
  } finally {
    report.end();
  }
}

/** Inventory all resources before removing any. Finish all container removals before touching their storage. */
async function removeResources(context: Context, engine: Engine, name?: string, config?: ClusterConfig) {
  const [containers, volumes, networks] = await completeAll([
    engine.resources("container", name), engine.resources("volume", name), engine.resources("network", name),
  ] as const);
  for (const machine of config?.Nodes.map((node) => machineName(config, node)) ?? []) {
    if (!containers.includes(machine) && await engine.state(machine) !== "missing") {
      throw new MinikubeError("GUEST_DELETION", `Container ${machine} belongs to another owner`);
    }
  }
  await completeAll(containers.map(async (machine) => {
    context.report.info("deletingHost", `Deleting container "${machine}" ...`);
    await engine.removeNode(machine, name);
  }));
  for (const volume of volumes) await engine.run(["volume", "rm", volume]);
  for (const network of networks) await engine.run(["network", "rm", network]);
  return { containers, found: containers.length + volumes.length + networks.length > 0 };
}

/** Deletes every profile in this home. The CLI can also request labeled leftovers across homes. */
export async function deleteAllClusters(context: Context, strays = false): Promise<string[]> {
  const names = (await context.profiles.list()).map((profile) => profile.name);
  const problems: unknown[] = [];
  for (const name of names) {
    try {
      await deleteCluster(context, name);
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
      problems.push(error);
    }
  }
  if (problems.length > 0) throw new MinikubeError("GUEST_DELETION", `Failed to delete all clusters: ${problems.map(messageOf).join("; ")}`, { cause: problems[0] });
  if (strays) {
    for (const driver of DRIVERS) {
      const engine = context.engine(driver);
      if (engine.isInstalled()) await removeResources(context, engine);
    }
  }
  return names;
}
