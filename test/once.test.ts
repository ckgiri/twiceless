import { describe, expect, it, vi } from "vitest";
import { dedupe, memoryStore, once, OnceInProgressError } from "../src/index.js";

describe("once()", () => {
  it("runs once; a repeat returns the stored result with executed: false", async () => {
    const store = memoryStore();
    let runs = 0;
    const handle = () => ({ handled: ++runs, at: new Date(0) });
    const first = await once("stripe:evt_1", handle, { store });
    expect(first).toEqual({ executed: true, result: { handled: 1, at: new Date(0) } });
    const again = await once("stripe:evt_1", handle, { store });
    expect(again.executed).toBe(false);
    expect(again.result).toEqual({ handled: 1, at: "1970-01-01T00:00:00.000Z" }); // JSON round trip
    expect(runs).toBe(1);
    expect((await once("stripe:evt_2", handle, { store })).executed).toBe(true);
  });

  it("concurrent callers wait for the first and share its result", async () => {
    const store = memoryStore();
    let runs = 0;
    const slow = async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 30));
      return "done";
    };
    const results = await Promise.all([1, 2, 3, 4].map(() => once("job", slow, { store })));
    expect(runs).toBe(1);
    expect(results.filter((r) => r.executed)).toHaveLength(1);
    expect(results.map((r) => r.result)).toEqual(["done", "done", "done", "done"]);
  });

  it("releases the key when fn throws, so a retry runs it", async () => {
    const store = memoryStore();
    await expect(once("evt", () => Promise.reject(new Error("db down")), { store })).rejects.toThrow("db down");
    const retry = await once("evt", () => "ok", { store });
    expect(retry).toEqual({ executed: true, result: "ok" });
  });

  it("a concurrent waiter takes over when the first run throws", async () => {
    const store = memoryStore();
    const failing = once(
      "evt",
      async () => {
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("first failed");
      },
      { store },
    );
    const second = once("evt", () => "second ran", { store });
    await expect(failing).rejects.toThrow("first failed");
    expect(await second).toEqual({ executed: true, result: "second ran" });
  });

  it("forgets the key after ttl", async () => {
    let t = 0;
    const store = memoryStore({ now: () => t, sweepInterval: 0 });
    let runs = 0;
    await once("k", () => ++runs, { store, ttl: 1000 });
    t = 999;
    expect((await once("k", () => ++runs, { store, ttl: 1000 })).executed).toBe(false);
    t = 1000;
    expect(await once("k", () => ++runs, { store, ttl: 1000 })).toEqual({ executed: true, result: 2 });
  });

  it("waits for a run in another process, then returns its result", async () => {
    const store = memoryStore();
    await store.setIfAbsent("once:remote", { state: "running" }, 60_000); // another process holds it
    setTimeout(() => void store.set("once:remote", { state: "done", result: 42 }, 60_000), 40);
    expect(await once("remote", () => -1, { store })).toEqual({ executed: false, result: 42 });
  });

  it("throws OnceInProgressError when another process is still running after `wait`", async () => {
    const store = memoryStore();
    await store.setIfAbsent("once:stuck", { state: "running" }, 60_000);
    const error = await once("stuck", () => 1, { store, wait: 60 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OnceInProgressError);
    expect(error).toMatchObject({ code: "TWICELESS_IN_PROGRESS", key: "stuck" });
  });

  it("a run that outlived its lock and threw does not release a newer run", async () => {
    let t = 0;
    const store = memoryStore({ now: () => t, sweepInterval: 0 });
    let failOld!: (e: Error) => void;
    let finishNew!: (v: string) => void;
    const old = once("k", () => new Promise<string>((_, reject) => (failOld = reject)), { store, lockTtl: 1_000 });
    await vi.waitFor(() => expect(failOld).toBeTypeOf("function"));
    t = 1_001;
    const newer = once("k", () => new Promise<string>((resolve) => (finishNew = resolve)), { store, lockTtl: 1_000 });
    await vi.waitFor(() => expect(finishNew).toBeTypeOf("function"));
    failOld(new Error("late failure"));
    await expect(old).rejects.toThrow("late failure");
    expect(await store.get("once:k")).toMatchObject({ state: "running" });
    finishNew("done");
    expect(await newer).toEqual({ executed: true, result: "done" });
    expect(await once("k", async () => "again", { store })).toEqual({ executed: false, result: "done" });
  });

  it("uses a shared in-process store by default", async () => {
    let runs = 0;
    const key = `default-${Math.random()}`;
    await once(key, () => ++runs);
    await once(key, () => ++runs);
    expect(runs).toBe(1);
  });
});

describe("dedupe()", () => {
  it("concurrent calls with the same key share one promise", async () => {
    let runs = 0;
    const load = dedupe(async (id: string) => {
      runs++;
      await new Promise((r) => setTimeout(r, 20));
      return { id, runs };
    });
    const [a, b, c] = await Promise.all([load("u1"), load("u1"), load("u2")]);
    expect(runs).toBe(2);
    expect(a).toBe(b);
    expect(c).toEqual({ id: "u2", runs: 2 });
  });

  it("caches nothing: a later call runs again", async () => {
    let runs = 0;
    const fn = dedupe(async () => ++runs);
    expect(await fn()).toBe(1);
    expect(await fn()).toBe(2);
  });

  it("shares rejections and then forgets them, even for synchronous throws", async () => {
    let runs = 0;
    const fn = dedupe((): number => {
      runs++;
      throw new Error("nope");
    });
    const results = await Promise.allSettled([fn(), fn()]);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(runs).toBe(1);
    await expect(fn()).rejects.toThrow("nope");
    expect(runs).toBe(2);
  });

  it("supports a custom key", async () => {
    let runs = 0;
    const fn = dedupe(async (user: { id: number; name: string }) => ++runs + user.id, { key: (u) => String(u.id) });
    await Promise.all([fn({ id: 1, name: "a" }), fn({ id: 1, name: "b" })]);
    expect(runs).toBe(1);
  });
});
