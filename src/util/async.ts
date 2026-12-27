import { setTimeout as delay } from "node:timers/promises";
import { MinikubeError, messageOf } from "../errors.js";

/** Waits, and stops waiting with an `MK_INTERRUPTED` error when the signal aborts. */
export async function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  try {
    await delay(milliseconds, undefined, signal ? { signal } : {});
  } catch {
    throwIfAborted(signal);
  }
}

/** Throws `MK_INTERRUPTED` when the signal has aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (!signal?.aborted) return;
  const reason: unknown = signal.reason;
  if (reason instanceof MinikubeError) throw reason;
  throw new MinikubeError("MK_INTERRUPTED", "The operation was cancelled", { cause: reason });
}

/** Wait for sibling operations to finish before a caller can retry or roll back a failed change. */
export async function completeAll<T extends readonly unknown[]>(work: T): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
  try {
    return await Promise.all(work);
  } catch (error) {
    await Promise.allSettled(work);
    throw error;
  }
}

/** Limits for {@link retry}. */
export interface RetryOptions {
  /** Give up after this many milliseconds. */
  timeout: number;
  /** First pause between attempts, in milliseconds. It doubles up to `maxInterval`. */
  interval?: number;
  /** Longest pause between attempts, in milliseconds. */
  maxInterval?: number;
  /** Cancels the wait. */
  signal?: AbortSignal | undefined;
  /** Return false to stop at once and pass the error on. */
  retryable?: (error: unknown) => boolean;
}

/** Calls `action` until it succeeds or the time is up, then throws its last error. */
export async function retry<T>(action: (attempt: number) => Promise<T>, options: RetryOptions): Promise<T> {
  const { timeout, interval = 250, maxInterval = 4000, signal, retryable = () => true } = options;
  const deadline = Date.now() + timeout;
  let pause = interval;
  for (let attempt = 1; ; attempt++) {
    throwIfAborted(signal);
    try {
      return await action(attempt);
    } catch (error) {
      throwIfAborted(signal);
      if (!retryable(error) || Date.now() + pause > deadline) throw error;
    }
    await sleep(pause, signal);
    pause = Math.min(pause * 2, maxInterval);
  }
}

/** Calls `check` until it returns something other than `undefined`, or throws what `onTimeout` makes. */
export async function poll<T>(
  check: () => Promise<T | undefined>,
  options: { timeout: number; interval?: number; signal?: AbortSignal | undefined; onTimeout: (lastError: string | undefined) => Error },
): Promise<T> {
  const deadline = Date.now() + options.timeout;
  let lastError: string | undefined;
  for (;;) {
    throwIfAborted(options.signal);
    try {
      const value = await check();
      throwIfAborted(options.signal);
      if (value !== undefined) return value;
    } catch (error) {
      throwIfAborted(options.signal);
      lastError = messageOf(error);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw options.onTimeout(lastError);
    await sleep(Math.min(options.interval ?? 250, remaining), options.signal);
    if (Date.now() >= deadline) throw options.onTimeout(lastError);
  }
}
