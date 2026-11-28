import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryStore, redisStore, withIdempotency } from "../src/index.js";

describe("memoryStore", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("expires keys after their TTL (injected clock)", async () => {
    let t = 0;
    const store = memoryStore({ now: () => t, sweepInterval: 0 });
    await store.set("a", { v: 1 }, 100);
    expect(await store.get("a")).toEqual({ v: 1 });
    t = 99;
    expect(await store.get("a")).toEqual({ v: 1 });
    t = 100;
    expect(await store.get("a")).toBeUndefined();
  });

  it("setIfAbsent is a lock until the key expires or is deleted", async () => {
    let t = 0;
    const store = memoryStore({ now: () => t, sweepInterval: 0 });
    expect(await store.setIfAbsent("k", 1, 50)).toBe(true);
    expect(await store.setIfAbsent("k", 2, 50)).toBe(false);
    expect(await store.get("k")).toBe(1);
    t = 50;
    expect(await store.setIfAbsent("k", 3, 50)).toBe(true);
    await store.delete("k");
    expect(await store.setIfAbsent("k", 4, 50)).toBe(true);
    expect(await store.get("k")).toBe(4);
  });

  it("returns copies, never shared references", async () => {
    const store = memoryStore();
    const value = { list: [1] };
    await store.set("k", value, 1000);
    value.list.push(2);
    const read = (await store.get("k")) as { list: number[] };
    read.list.push(3);
    expect(await store.get("k")).toEqual({ list: [1] });
    store.dispose();
  });

  it("evicts the oldest keys beyond maxEntries", async () => {
    const store = memoryStore({ maxEntries: 2, sweepInterval: 0 });
    await store.set("a", 1, 1000);
    await store.set("b", 2, 1000);
    await store.set("a", 1, 1000); // rewrite makes "a" the newest
    await store.set("c", 3, 1000);
    expect(await store.get("b")).toBeUndefined();
    expect(await store.get("a")).toBe(1);
    expect(await store.get("c")).toBe(3);
    expect(store.size).toBe(2);
  });

  it("sweeps expired keys periodically and dispose() stops the timer", async () => {
    vi.useFakeTimers();
    const store = memoryStore({ sweepInterval: 1000 });
    await store.set("short", 1, 500);
    await store.set("long", 2, 5000);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(1000);
    expect(store.size).toBe(1);
    store.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(store.size).toBe(0);
  });

  it("starts no timer until the first write", () => {
    vi.useFakeTimers();
    memoryStore();
    expect(vi.getTimerCount()).toBe(0);
  });
});

/** Shared fake Redis data: string values, PX expiry on an injected clock, atomic NX. */
class FakeRedisData {
  t = 0;
  map = new Map<string, { value: string; expiresAt: number }>();
  read(key: string): string | null {
    const e = this.map.get(key);
    if (!e || e.expiresAt <= this.t) {
      this.map.delete(key);
      return null;
    }
    return e.value;
  }
  write(key: string, value: unknown, px: number, nx: boolean): "OK" | null {
    if (typeof value !== "string") throw new Error("ERR value must be a string");
    if (!Number.isInteger(px) || px <= 0) throw new Error("ERR invalid expire time");
    if (nx && this.read(key) !== null) return null;
    this.map.set(key, { value, expiresAt: this.t + px });
    return "OK";
  }
}

/** Mimics ioredis: set(key, value, "PX", ms, "NX"?) and a `status` string. */
function fakeIORedis(data = new FakeRedisData()) {
  return {
    data,
    status: "ready",
    get: async (key: string) => data.read(key),
    set: async (key: string, value: string, ...args: unknown[]) => {
      if (args[0] !== "PX" || typeof args[1] !== "number" || args.length > 3 || (args.length === 3 && args[2] !== "NX")) {
        throw new Error(`ERR syntax error ${JSON.stringify(args)}`);
      }
      return data.write(key, value, args[1], args[2] === "NX");
    },
    del: async (key: string) => (data.map.delete(key) ? 1 : 0),
  };
}

/** Mimics node-redis v4+: set(key, value, { PX, NX }) and an `isOpen` boolean. */
function fakeNodeRedis(data = new FakeRedisData(), withIsOpen = true) {
  return {
    data,
    ...(withIsOpen ? { isOpen: true } : {}),
    get: async (key: string) => data.read(key),
    set: async (key: string, value: string, options?: { PX?: number; NX?: boolean }) => {
      if (typeof options !== "object" || options === null || typeof options.PX !== "number") {
        throw new TypeError("options must be an object with PX");
      }
      return data.write(key, value, options.PX, options.NX === true);
    },
    del: async (key: string) => (data.map.delete(key) ? 1 : 0),
  };
}

describe.each([
  ["ioredis", () => fakeIORedis()],
  ["node-redis", () => fakeNodeRedis()],
])("redisStore with a %s-style client", (_name, make) => {
  it("uses the client's own SET signature, with a prefix and JSON values", async () => {
    const fake = make();
    const store = redisStore(fake);
    expect(await store.setIfAbsent("k", { a: [1, "two"], n: null }, 1000)).toBe(true);
    expect([...fake.data.map.keys()]).toEqual(["twiceless:k"]);
    expect(fake.data.map.get("twiceless:k")!.value).toBe('{"a":[1,"two"],"n":null}');
    expect(await store.get("k")).toEqual({ a: [1, "two"], n: null });
    expect(await store.get("missing")).toBeUndefined();
  });

  it("setIfAbsent is atomic NX and keys expire with PX", async () => {
    const fake = make();
    const store = redisStore(fake, { prefix: "app:" });
    const results = await Promise.all([store.setIfAbsent("lock", 1, 100), store.setIfAbsent("lock", 2, 100)]);
    expect(results.sort()).toEqual([false, true]);
    expect([...fake.data.map.keys()]).toEqual(["app:lock"]);
    await store.set("lock", 3, 100.4); // fractional TTLs are rounded up to whole ms
    expect(await store.get("lock")).toBe(3);
    fake.data.t = 101;
    expect(await store.get("lock")).toBeUndefined();
    expect(await store.setIfAbsent("lock", 4, 100)).toBe(true);
    await store.delete("lock");
    expect(fake.data.map.size).toBe(0);
  });

  it("works end to end as an idempotency store", async () => {
    let calls = 0;
    const handler = withIdempotency(() => Response.json({ n: ++calls }, { status: 201 }), {
      store: redisStore(make()),
    });
    const send = () =>
      handler(new Request("http://x/pay", { method: "POST", headers: { "idempotency-key": "r-1" }, body: "{}" }));
    const a = await send();
    const b = await send();
    expect(calls).toBe(1);
    expect(await b.json()).toEqual(await a.json());
    expect(b.headers.get("idempotent-replayed")).toBe("true");
  });
});

it("redisStore can be told the client style explicitly", async () => {
  const bare = fakeNodeRedis(undefined, false); // no isOpen: auto-detection would pick ioredis
  await expect(redisStore(bare).set("x", 1, 10)).rejects.toThrow(/options/);
  const store = redisStore(bare, { client: "node-redis" });
  expect(await store.setIfAbsent("x", 1, 10)).toBe(true);
  expect(await store.get("x")).toBe(1);
});
