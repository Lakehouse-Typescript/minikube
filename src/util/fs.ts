import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { chmod, link, mkdir, open, readFile, rename, rm, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { MinikubeError } from "../errors.js";
import { sleep, throwIfAborted } from "./async.js";

/** The `code` of a Node.js system error, such as `ENOENT`. */
export function errnoOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

/** Runs a file operation; a missing file gives `undefined` in place of an error. */
export async function ifExists<T>(operation: Promise<T>): Promise<T | undefined> {
  try {
    return await operation;
  } catch (error) {
    const code = errnoOf(error);
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** Reads a text file, or gives `undefined` when there is none. */
export function readIfExists(path: string): Promise<string | undefined> {
  return ifExists(readFile(path, "utf8"));
}

/** File status, or `undefined` when there is none. */
export function statIfExists(path: string): Promise<Stats | undefined> {
  return ifExists(stat(path));
}

/** Writes a file so that readers see either the old or the new content, never a part of it. */
export async function writeFileAtomic(path: string, content: string | Uint8Array, mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    const file = await open(temporary, "wx", mode);
    try {
      await file.writeFile(content);
      await file.sync();
    } finally {
      await file.close();
    }
    await chmod(temporary, mode);
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Runs `action` while holding `<path>.lock`. kubectl uses the same file name and rule for
 * kubeconfig files, so both respect each other. A lock whose process is gone, or that is older
 * than `staleAfter`, is taken over.
 */
export async function withFileLock<T>(path: string, action: () => Promise<T>, options: { timeout?: number; staleAfter?: number; signal?: AbortSignal | undefined } = {}): Promise<T> {
  const { timeout = 60_000, staleAfter = 30_000, signal } = options;
  throwIfAborted(signal);
  const lock = `${path}.lock`;
  await mkdir(dirname(path), { recursive: true });
  const deadline = Date.now() + timeout;
  for (;;) {
    try {
      const file = await open(lock, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        await file.writeFile(String(process.pid));
      } catch (error) {
        await ifExists(unlink(lock));
        throw error;
      } finally {
        await file.close();
      }
      break;
    } catch (error) {
      if (errnoOf(error) !== "EEXIST") throw error;
    }
    const owner = await staleOwner(lock, staleAfter);
    if (owner !== undefined) {
      await removeStale(lock, owner);
      continue;
    }
    if (Date.now() > deadline) {
      throw new MinikubeError("MK_LOCK_TIMEOUT", `${lock} is still held by another process`, {
        advice: `If no other minikube or kubectl is running, remove it: rm ${lock}`,
      });
    }
    await sleep(50 + Math.random() * 50, signal);
  }
  try {
    throwIfAborted(signal);
    return await action();
  } finally {
    await ifExists(unlink(lock));
  }
}

/** Content of a lock file that nobody holds any more, or `undefined` when the lock counts. */
async function staleOwner(lock: string, staleAfter: number): Promise<string | undefined> {
  const status = await statIfExists(lock);
  const text = await readIfExists(lock);
  if (!status || text === undefined) return undefined;
  const owner = Number(text);
  const stale = Number.isInteger(owner) && owner > 0 ? !isAlive(owner) : Date.now() - status.mtimeMs > staleAfter;
  return stale ? text : undefined;
}

/** Removes a lock file, unless another process took it over in the meantime. */
async function removeStale(lock: string, owner: string): Promise<void> {
  const aside = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}`;
  if ((await ifExists(rename(lock, aside).then(() => true))) === undefined) return;
  if ((await readIfExists(aside)) !== owner) await link(aside, lock).catch(() => undefined);
  await rm(aside, { force: true });
}

/** Reports whether a process exists. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoOf(error) === "EPERM";
  }
}
