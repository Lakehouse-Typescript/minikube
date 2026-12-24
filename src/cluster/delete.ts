import { rm } from "node:fs/promises";
import { DEFAULT_PROFILE } from "../config/home.js";
import { assertProfileName } from "../config/profiles.js";
import { DRIVERS, machineName, type ClusterConfig, type DriverName } from "../config/types.js";
import { MinikubeError, isMinikubeError, messageOf } from "../errors.js";
import { CREATED_BY_LABEL, PROFILE_LABEL } from "../oci/engine.js";
import { statIfExists } from "../util/fs.js";
import type { Context } from "./context.js";
import { stopBackground } from "./background.js";

/** Deletes a cluster with everything that belongs to it. Gives false when there was nothing. */
export async function deleteCluster(context: Context, name: string): Promise<boolean> {
  assertProfileName(name);
  const { home, report, profiles, settings, kubeconfig } = context;
  const known = await profiles.exists(name);
  report.begin("delete", known ? home.eventLog(name) : undefined);
  const problems: unknown[] = [];
  const attempt = async (work: () => Promise<unknown>): Promise<void> => {
    try {
      await work();
    } catch (error) {
      if (isMinikubeError(error, "MK_INTERRUPTED")) throw error;
      problems.push(error);
    }
  };
  let config: ClusterConfig | undefined;
  let found = known;
  try {
    // A profile that cannot be read has to be deletable too. Labels lead to its containers.
    config = known ? await profiles.load(name).catch(() => undefined) : undefined;
    const drivers: readonly DriverName[] = config && DRIVERS.includes(config.Driver) ? [config.Driver] : DRIVERS;
    if (known) report.reach("Deleting", "deletingHost", config ? `Deleting "${name}" in ${config.Driver} ...` : `Trying to delete invalid profile ${name}`);
    else report.problem("meh", `"${name}" profile does not exist, trying anyways.`);
    await stopBackground(context, name);
    const machines = new Set(config?.Nodes.map((node) => machineName(config!, node)) ?? [name]);
    for (const driver of drivers) {
      const engine = context.engine(driver);
      if (!engine.isInstalled()) continue;
      const label = `${PROFILE_LABEL}=${name}`;
      await attempt(async () => {
        const names = await engine.listByLabel("container", label);
        // The node of another cluster may have the name of this profile, so labels decide unless the profile is known.
        const owned = new Set([...names, ...(config ? machines : [])]);
        const present = (await Promise.all([...owned].map(async (machine) => ((await engine.state(machine)) === "missing" ? undefined : machine)))).filter((machine) => machine !== undefined);
        found ||= present.length > 0;
        await Promise.all(present.map(async (machine) => {
          report.info("deletingHost", `Deleting container "${machine}" ...`);
          await engine.removeNode(machine);
        }));
        for (const machine of names) machines.add(machine);
      });
      for (const kind of ["volume", "network"] as const) {
        const left = await engine.removeByLabel(kind, label);
        if (left.length > 0) problems.push(new MinikubeError("GUEST_DELETION", `cannot remove ${left.join(", ")}`));
      }
    }
    for (const machine of machines) {
      await attempt(async () => {
        const folder = home.machine(machine);
        if (!(await statIfExists(folder))) return;
        report.info("deletingHost", `Removing ${folder} ...`);
        await rm(folder, { recursive: true, force: true });
      });
    }
    if (problems.length > 0) {
      // The profile stays, so that the deletion can be tried again.
      throw new MinikubeError("GUEST_DELETION", `Failed to delete cluster ${name}: ${problems.map(messageOf).join("; ")}`, { cause: problems[0], advice: `Try again: minikube delete${name === DEFAULT_PROFILE ? "" : ` -p ${name}`}` });
    }
    report.end();
    await profiles.remove(name);
    await kubeconfig.remove(name);
    if ((await settings.get("profile")) === name) await settings.unset("profile");
    report.info("deleted", `Removed all traces of the "${name}" cluster.`);
    return found;
  } finally {
    report.end();
  }
}

/**
 * Deletes all clusters that this home folder knows. Gives back their names.
 *
 * @param strays also delete the containers, volumes and networks of clusters whose profile is gone or in another home folder
 */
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
  for (const driver of strays ? DRIVERS : []) {
    const engine = context.engine(driver);
    if (!engine.isInstalled()) continue;
    const label = `${CREATED_BY_LABEL}=true`;
    for (const name of await engine.listByLabel("container", label)) {
      await engine.removeNode(name).catch((error: unknown) => problems.push(error));
    }
    for (const kind of ["volume", "network"] as const) {
      const left = await engine.removeByLabel(kind, label);
      if (left.length > 0) problems.push(new MinikubeError("GUEST_DELETION", `cannot remove ${left.join(", ")}`));
    }
  }
  if (problems.length > 0) throw new MinikubeError("GUEST_DELETION", `Failed to delete all clusters: ${problems.map(messageOf).join("; ")}`, { cause: problems[0] });
  return names;
}
