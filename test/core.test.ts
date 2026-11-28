import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createIdempotency, memoryStore, withIdempotency, type IdempotencyRequest, type Store } from "../src/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function req(over: Partial<IdempotencyRequest> & { key?: string } = {}): IdempotencyRequest {
  const { key = "key-1", ...rest } = over;
  return {
    method: "POST",
    path: "/orders",
    header: (name) => (name.toLowerCase() === "idempotency-key" ? key : undefined),
    body: '{"a":1}',
    raw: {},
    ...rest,
  };
}

const ok = { status: 201, headers: { "content-type": "application/json" }, body: '{"ok":true}' };

describe("createIdempotency().begin()", () => {
  it("accepts the IETF structured-field form with quotes", async () => {
    const idem = createIdempotency({ store: memoryStore() });
    const first = await idem.begin(req({ key: '"abc-123"' }));
    expect(first.action).toBe("proceed");
    if (first.action === "proceed") {
      expect(first.key).toBe("abc-123");
      await first.complete(ok);
    }
    const replay = await idem.begin(req({ key: "abc-123" }));
    expect(replay).toMatchObject({ action: "respond", replayed: true, response: { status: 201, body: '{"ok":true}' } });
  });

  it("uses a custom header, methods and fingerprint", async () => {
    const idem = createIdempotency({
      store: memoryStore(),
      header: "X-Request-Id",
      methods: ["put"],
      fingerprint: (raw: { tenant: string }) => raw.tenant,
    });
    const header = (name: string) => (name === "X-Request-Id" ? "r1" : undefined);
    expect((await idem.begin(req({ method: "POST", header }))).action).toBe("next");
    const d = await idem.begin(req({ method: "PUT", header, raw: { tenant: "a" }, body: "one" }));
    if (d.action !== "proceed") throw new Error("expected proceed");
    await d.complete(ok);
    // Different body but same custom fingerprint: replayed.
    expect(await idem.begin(req({ method: "PUT", header, raw: { tenant: "a" }, body: "two" }))).toMatchObject({ replayed: true });
    expect(await idem.begin(req({ method: "PUT", header, raw: { tenant: "b" } }))).toMatchObject({ response: { status: 422 } });
  });

  it("the default fingerprint covers method, path and body", async () => {
    const idem = createIdempotency({ store: memoryStore(), methods: ["POST", "PATCH"] });
    const d = await idem.begin(req());
    if (d.action !== "proceed") throw new Error("expected proceed");
    await d.complete(ok);
    expect(await idem.begin(req({ path: "/other" }))).toMatchObject({ response: { status: 422 } });
    expect(await idem.begin(req({ method: "PATCH" }))).toMatchObject({ response: { status: 422 } });
    expect(await idem.begin(req({ body: '{"a":2}' }))).toMatchObject({ response: { status: 422 } });
    expect(await idem.begin(req({ body: () => Promise.resolve(new TextEncoder().encode('{"a":1}')) }))).toMatchObject({
      replayed: true,
    });
  });

  it("computes the fingerprint with Web Crypto (crypto.subtle.digest)", async () => {
    const spy = vi.spyOn(globalThis.crypto.subtle, "digest");
    try {
      await createIdempotency({ store: memoryStore() }).begin(req());
      expect(spy).toHaveBeenCalledWith("SHA-256", expect.anything());
    } finally {
      spy.mockRestore();
    }
  });

  it("shouldCache decides which statuses are stored", async () => {
    const idem = createIdempotency({ store: memoryStore(), shouldCache: (s) => s < 300 });
    const d = await idem.begin(req());
    if (d.action !== "proceed") throw new Error("expected proceed");
    await d.complete({ status: 409, headers: {}, body: "busy" });
    expect((await idem.begin(req())).action).toBe("proceed");
  });

  it("stores only the selected response headers and binary bodies intact", async () => {
    const idem = createIdempotency({ store: memoryStore(), responseHeaders: ["Content-Type", "X-Keep"] });
    const d = await idem.begin(req());
    if (d.action !== "proceed") throw new Error("expected proceed");
    const bytes = new Uint8Array([0, 255, 1, 254, 128]);
    await d.complete({
      status: 200,
      headers: { "Content-Type": "application/octet-stream", "x-keep": ["a", "b"], "x-drop": "no", location: "/x" },
      body: bytes,
    });
    const replay = await idem.begin(req());
    if (replay.action !== "respond") throw new Error("expected respond");
    expect(replay.response.headers).toEqual({ "content-type": "application/octet-stream", "x-keep": "a, b" });
    expect(replay.response.encoding).toBe("base64");
    const wrapped = withIdempotency(() => new Response(bytes, { status: 200 }), { store: memoryStore() });
    const r1 = await wrapped(new Request("http://x/", { method: "POST", headers: { "idempotency-key": "b" } }));
    const r2 = await wrapped(new Request("http://x/", { method: "POST", headers: { "idempotency-key": "b" } }));
    expect(new Uint8Array(await r1.arrayBuffer())).toEqual(bytes);
    expect(r2.headers.get("idempotent-replayed")).toBe("true");
    expect(new Uint8Array(await r2.arrayBuffer())).toEqual(bytes);
  });

  it("an abandoned lock expires after lockTtl; a finished response after ttl", async () => {
    let t = 1_000_000;
    const store = memoryStore({ now: () => t, sweepInterval: 0 });
    const idem = createIdempotency({ store, ttl: 5_000, lockTtl: 1_000 });
    expect((await idem.begin(req())).action).toBe("proceed"); // never completed (crash)
    expect(await idem.begin(req())).toMatchObject({ response: { status: 409 } });
    t += 1_001;
    const d = await idem.begin(req());
    if (d.action !== "proceed") throw new Error("expected proceed after lock expiry");
    await d.complete(ok);
    t += 4_999;
    expect(await idem.begin(req())).toMatchObject({ replayed: true });
    t += 2;
    expect((await idem.begin(req())).action).toBe("proceed");
  });

  it("releases the key if storing the response fails", async () => {
    const inner = memoryStore();
    const store: Store = { ...inner, set: async () => Promise.reject(new Error("store down")) };
    const idem = createIdempotency({ store });
    const d = await idem.begin(req());
    if (d.action !== "proceed") throw new Error("expected proceed");
    await expect(d.complete(ok)).rejects.toThrow("store down");
    expect((await idem.begin(req())).action).toBe("proceed");
  });

  it("waitForInFlight takes over when the first request fails, and times out with 409", async () => {
    const idem = createIdempotency({ store: memoryStore(), waitForInFlight: 300 });
    const first = await idem.begin(req());
    if (first.action !== "proceed") throw new Error("expected proceed");
    const waiting = idem.begin(req());
    setTimeout(() => void first.abort(), 30);
    expect((await waiting).action).toBe("proceed");

    const started = Date.now();
    expect(await idem.begin(req())).toMatchObject({ response: { status: 409 } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
  });

  it("per-route overrides share the store", async () => {
    const idem = createIdempotency({ store: memoryStore() });
    const strict = idem.fetch(() => new Response("ok"), { required: true });
    const res = await strict(new Request("http://x/", { method: "POST" }));
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toBe("application/problem+json");
    const route = idem.fetch(() => new Response("created", { status: 201 }));
    await route(new Request("http://x/", { method: "POST", headers: { "idempotency-key": "shared" } }));
    expect(await idem.store.get("idem:k:shared")).toMatchObject({ state: "completed" });
  });
});

describe("edge-runtime safety", () => {
  /** Every module reachable from src/index.ts, following relative imports. */
  function importGraph(): Map<string, string[]> {
    const graph = new Map<string, string[]>();
    const visit = (file: string) => {
      if (graph.has(file)) return;
      const source = readFileSync(file, "utf8");
      const specifiers = [...source.matchAll(/(?:import|export)[^"']*?from\s+["']([^"']+)["']/g)].map((m) => m[1]!);
      graph.set(file, specifiers);
      for (const s of specifiers) if (s.startsWith(".")) visit(resolve(dirname(file), s.replace(/\.js$/, ".ts")));
    };
    visit(join(root, "src", "index.ts"));
    return graph;
  }

  it("the source imports nothing but its own modules (no node: or packages)", () => {
    const graph = importGraph();
    expect(graph.size).toBe(readdirSync(join(root, "src"), { recursive: true }).filter((f) => String(f).endsWith(".ts")).length);
    for (const [file, specifiers] of graph) {
      for (const s of specifiers) expect(s.startsWith("."), `${file} imports ${s}`).toBe(true);
    }
  });

  it("the built bundle has no node: imports or require() calls", () => {
    let bundle: string;
    try {
      bundle = readFileSync(join(root, "dist", "index.js"), "utf8");
    } catch {
      return; // not built yet; the source check above still applies
    }
    expect(bundle).not.toMatch(/["']node:/);
    expect(bundle).not.toMatch(/\brequire\(/);
  });
});
