import type { Store } from "../types.js";

/** Any ioredis or node-redis (v4+) client. Typed loosely so neither package's types are needed. */
export interface RedisLikeClient {
  get(key: string): Promise<unknown>;
  set(...args: any[]): Promise<unknown>;
  del(...args: any[]): Promise<unknown>;
}

export interface RedisStoreOptions {
  /** Prefix for every key. Default `"twiceless:"`. */
  prefix?: string;
  /**
   * Which `SET` signature the client uses. Detected by default:
   * node-redis clients have an `isOpen` property, ioredis clients a `status` string.
   */
  client?: "ioredis" | "node-redis";
}

function detect(client: RedisLikeClient): "ioredis" | "node-redis" {
  const c = client as unknown as Record<string, unknown>;
  if (typeof c.status === "string") return "ioredis";
  if ("isOpen" in c || "isReady" in c) return "node-redis";
  return "ioredis";
}

/**
 * Store backed by Redis. Works with ioredis (`set(key, value, "PX", ms, "NX")`) and
 * node-redis v4+ (`set(key, value, { PX: ms, NX: true })`). Values are JSON-encoded.
 */
export function redisStore(client: RedisLikeClient, options: RedisStoreOptions = {}): Store {
  const prefix = options.prefix ?? "twiceless:";
  const style = options.client ?? detect(client);
  const ms = (ttlMs: number) => Math.max(1, Math.ceil(ttlMs));

  const set = (key: string, value: string, ttlMs: number, nx: boolean) =>
    style === "ioredis"
      ? nx
        ? client.set(key, value, "PX", ms(ttlMs), "NX")
        : client.set(key, value, "PX", ms(ttlMs))
      : client.set(key, value, nx ? { PX: ms(ttlMs), NX: true } : { PX: ms(ttlMs) });

  return {
    async get(key) {
      const raw = await client.get(prefix + key);
      if (raw === null || raw === undefined) return undefined;
      return JSON.parse(typeof raw === "string" ? raw : String(raw));
    },
    async setIfAbsent(key, value, ttlMs) {
      const result = await set(prefix + key, JSON.stringify(value), ttlMs, true);
      return result === "OK";
    },
    async set(key, value, ttlMs) {
      await set(prefix + key, JSON.stringify(value), ttlMs, false);
    },
    async delete(key) {
      await client.del(prefix + key);
    },
  };
}
