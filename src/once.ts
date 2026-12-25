import { DEFAULT_LOCK_TTL, DEFAULT_TTL } from "./core.js";
import { memoryStore, type MemoryStore } from "./stores/memory.js";
import type { Store } from "./types.js";
import { sleep } from "./util.js";

export interface OnceOptions {
  /** Where the key and result live. Default: one shared in-process `memoryStore()`. */
  store?: Store;
  /** How long a finished key is remembered, in ms. Default 24 hours. */
  ttl?: number;
  /** How long a running key is held if the process dies before `fn` finishes, in ms. Default 60 seconds. */
  lockTtl?: number;
  /** How long a caller waits for a run in another process before throwing `OnceInProgressError`, in ms. Default 30 seconds. */
  wait?: number;
}

export interface OnceResult<T> {
  /** `true` when this call ran `fn`. */
  executed: boolean;
  /** `fn`'s return value; for repeats, the stored (JSON round-tripped) value. */
  result: T;
}

/** Thrown when another process is still running the same key after `wait`. */
export class OnceInProgressError extends Error {
  readonly code = "TWICELESS_IN_PROGRESS";
  constructor(readonly key: string) {
    super(`once("${key}") is still running elsewhere`);
    this.name = "OnceInProgressError";
  }
}

interface OnceRecord {
  state: "running" | "done";
  /** Identifies the run holding the key, so a run that outlived its lock can't release a newer one. */
  owner?: string;
  result?: unknown;
}

let sharedStore: MemoryStore | undefined;
const running = new WeakMap<Store, Map<string, Promise<unknown>>>();

/**
 * Runs `fn` at most once per key within `ttl`. Repeats get `{ executed: false, result }` with the stored result.
 * Concurrent callers wait for the first. If `fn` throws, the key is released and the error is rethrown,
 * so a retry can run it again.
 */
export async function once<T>(key: string, fn: () => T | Promise<T>, options: OnceOptions = {}): Promise<OnceResult<Awaited<T>>> {
  const store = options.store ?? (sharedStore ??= memoryStore());
  const ttl = options.ttl ?? DEFAULT_TTL;
  const lockTtl = options.lockTtl ?? DEFAULT_LOCK_TTL;
  const deadline = Date.now() + (options.wait ?? 30_000);
  const storeKey = `once:${key}`;
  let local = running.get(store);
  if (!local) running.set(store, (local = new Map()));

  const owner = globalThis.crypto.randomUUID();

  for (;;) {
    if (await store.setIfAbsent(storeKey, { state: "running", owner } satisfies OnceRecord, lockTtl)) {
      const run = (async () => {
        try {
          const result = await fn();
          await store.set(storeKey, { state: "done", result } satisfies OnceRecord, ttl);
          return result;
        } catch (error) {
          try {
            const current = (await store.get(storeKey)) as OnceRecord | undefined | null;
            if (current?.owner === owner) await store.delete(storeKey);
          } catch {
            // the key still expires after lockTtl
          }
          throw error;
        }
      })();
      local.set(storeKey, run);
      try {
        return { executed: true, result: await run };
      } finally {
        local.delete(storeKey);
      }
    }

    const record = (await store.get(storeKey)) as OnceRecord | undefined | null;
    if (record?.state === "done") return { executed: false, result: record.result as Awaited<T> };
    if (!record) continue; // released or expired in between: try to run it

    const inProcess = local.get(storeKey);
    if (inProcess) {
      // Same process: wait for the first caller, then read its stored result (or take over if it threw).
      await inProcess.catch(() => {});
      continue;
    }
    if (Date.now() >= deadline) throw new OnceInProgressError(key);
    await sleep(Math.min(50, Math.max(1, deadline - Date.now())));
  }
}
