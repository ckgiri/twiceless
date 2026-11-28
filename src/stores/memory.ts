import type { Store } from "../types.js";

export interface MemoryStoreOptions {
  /** Maximum number of keys; the oldest are evicted first. Default `10000`. */
  maxEntries?: number;
  /** How often expired keys are swept, in ms (`0` turns the timer off; expired keys are still dropped on read). Default `60000`. */
  sweepInterval?: number;
  /** Clock in ms, for tests. Default `Date.now`. */
  now?: () => number;
}

export interface MemoryStore extends Store {
  /** Number of keys held (expired ones are swept first). */
  readonly size: number;
  /** Removes every key. */
  clear(): void;
  /** Stops the sweep timer and clears the store. */
  dispose(): void;
}

/**
 * In-process store with TTLs. Values are JSON-encoded, like in Redis, so callers never share object references.
 * The sweep timer starts on the first write (not at import, which edge runtimes forbid) and is unref'd in Node.
 */
export function memoryStore(options: MemoryStoreOptions = {}): MemoryStore {
  const maxEntries = options.maxEntries ?? 10_000;
  const sweepInterval = options.sweepInterval ?? 60_000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, { value: string; expiresAt: number }>();
  let timer: ReturnType<typeof setInterval> | undefined;

  function live(key: string) {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now()) {
      entries.delete(key);
      return undefined;
    }
    return entry;
  }

  function stopTimer() {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  }

  function sweep() {
    const t = now();
    for (const [key, entry] of entries) if (entry.expiresAt <= t) entries.delete(key);
    if (entries.size === 0) stopTimer();
  }

  function write(key: string, value: unknown, ttlMs: number) {
    entries.delete(key); // re-insert so Map order stays oldest-first for eviction
    entries.set(key, { value: JSON.stringify(value) ?? "null", expiresAt: now() + ttlMs });
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value as string;
      entries.delete(oldest);
    }
    if (timer === undefined && sweepInterval > 0) {
      timer = setInterval(sweep, sweepInterval);
      (timer as { unref?: () => void }).unref?.();
    }
  }

  return {
    async get(key) {
      const entry = live(key);
      return entry ? JSON.parse(entry.value) : undefined;
    },
    async setIfAbsent(key, value, ttlMs) {
      if (live(key)) return false;
      write(key, value, ttlMs);
      return true;
    },
    async set(key, value, ttlMs) {
      write(key, value, ttlMs);
    },
    async delete(key) {
      entries.delete(key);
    },
    get size() {
      sweep();
      return entries.size;
    },
    clear() {
      entries.clear();
      stopTimer();
    },
    dispose() {
      entries.clear();
      stopTimer();
    },
  };
}
