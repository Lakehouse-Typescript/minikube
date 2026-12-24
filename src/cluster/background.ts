import { spawn } from "node:child_process";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MinikubeError, messageOf } from "../errors.js";
import { run } from "../util/exec.js";
import { readIfExists, writeFileAtomic } from "../util/fs.js";
import { toNanoseconds } from "../util/units.js";
import type { Context } from "./context.js";

/** Reports whether a process ID still belongs to minikube, since the system hands numbers out again. */
async function isMinikubeProcess(pid: number): Promise<boolean> {
  try {
    if (process.platform === "win32") {
      const { stdout } = await run("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { allowFailure: true, timeout: 10_000 });
      return /minikube|node/i.test(stdout);
    }
    const { stdout } = await run("ps", ["-ww", "-p", String(pid), "-o", "command="], { allowFailure: true, timeout: 10_000 });
    return /minikube/i.test(stdout);
  } catch {
    return false;
  }
}

/** Ends the processes whose IDs a file holds, and removes the file. */
async function endProcesses(path: string): Promise<void> {
  const text = await readIfExists(path);
  if (text === undefined) return;
  for (const pid of text.split(/\s+/).filter(Boolean).map(Number)) {
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || !(await isMinikubeProcess(pid))) continue;
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // It ended in the meantime.
    }
  }
  await rm(path, { force: true });
}

/** Ends what runs in the background for a profile: a scheduled stop and mounts, or only the mounts. */
export async function stopBackground(context: Context, name: string, what: "all" | "mounts" = "all"): Promise<void> {
  if (what === "all") await endProcesses(join(context.home.profile(name), "pid"));
  await endProcesses(join(context.home.profile(name), ".mount-process"));
}

/** Cancels a scheduled stop. Gives false when there was none. */
export async function cancelScheduledStop(context: Context, name: string): Promise<boolean> {
  const config = await context.profiles.require(name);
  await endProcesses(join(context.home.profile(name), "pid"));
  if (!config.ScheduledStop) return false;
  config.ScheduledStop = null;
  await context.profiles.save(config);
  return true;
}

/** Leaves a process behind that stops a cluster after a while. */
export async function scheduleStop(context: Context, name: string, milliseconds: number, keepContext = false): Promise<void> {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw new MinikubeError("MK_USAGE", "The time until a scheduled stop has to be more than 0");
  await cancelScheduledStop(context, name);
  const { home, env, profiles } = context;
  const extension = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const program = fileURLToPath(new URL(`./minikube-scheduled-stop.${extension}`, import.meta.url));
  await mkdir(home.join("logs"), { recursive: true });
  const log = await open(home.join("logs", "scheduled-stop.txt"), "a", 0o600);
  try {
    const child = spawn(process.execPath, [...process.execArgv, program, home.path, name, String(milliseconds), String(keepContext)], {
      detached: true, stdio: ["ignore", log.fd, log.fd], env, windowsHide: true,
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", (error) => reject(new MinikubeError("MK_DAEMONIZE", `cannot leave a process behind: ${messageOf(error)}`, { cause: error })));
    });
    child.unref();
    await writeFileAtomic(join(home.profile(name), "pid"), String(child.pid), 0o600);
  } finally {
    await log.close();
  }
  const config = await profiles.require(name);
  config.ScheduledStop = { InitiationTime: Math.floor(Date.now() / 1000), Duration: toNanoseconds(milliseconds) };
  await profiles.save(config);
}
