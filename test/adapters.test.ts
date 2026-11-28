import { afterEach, describe, expect, it } from "vitest";
import { memoryStore, type IdempotencyOptions, type MemoryStore } from "../src/index.js";
import { expressFactory, fastifyFactory, fetchFactory, honoFactory, type Behaviour, type Factory, type Harness } from "./harness.js";

const adapters: [string, Factory][] = [
  ["express", expressFactory],
  ["hono", honoFactory],
  ["fastify", fastifyFactory],
  ["fetch (withIdempotency)", fetchFactory],
];

async function until(check: () => boolean, ms = 2000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 2));
  }
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

describe.each(adapters)("%s adapter", (_name, factory) => {
  let harness: Harness | undefined;
  let store: MemoryStore;
  let b: Behaviour;

  async function setup(options: IdempotencyOptions = {}) {
    store = memoryStore();
    b = { calls: 0, status: 201, throws: false };
    harness = await factory({ store, ...options }, b);
    return harness;
  }

  afterEach(async () => {
    await harness?.close();
    harness = undefined;
    store?.dispose();
  });

  it("runs the handler once and replays the stored response for a retry", async () => {
    const h = await setup();
    const first = await h.send({ key: "k-1", body: { amount: 4200 } });
    expect(first.status).toBe(201);
    expect(first.json()).toEqual({ charge: "ch_1", amount: 4200 });
    expect(first.header("idempotent-replayed")).toBeNull();
    expect(b.calls).toBe(1);

    const retry = await h.send({ key: "k-1", body: { amount: 4200 } });
    expect(b.calls).toBe(1);
    expect(retry.status).toBe(201);
    expect(retry.header("idempotent-replayed")).toBe("true");
    expect(retry.text).toBe(first.text);
    expect(retry.header("content-type")).toBe(first.header("content-type"));
    expect(retry.header("location")).toBe("/charges/ch_1");
    expect(retry.header("x-extra")).toBeNull(); // only selected headers are stored
  });

  it("answers 422 when the same key is reused with a different body", async () => {
    const h = await setup();
    await h.send({ key: "k-2", body: { amount: 4200 } });
    const res = await h.send({ key: "k-2", body: { amount: 9900 } });
    expect(res.status).toBe(422);
    expect(res.header("content-type")).toContain("application/problem+json");
    expect(res.json()).toMatchObject({ type: "about:blank", title: "Unprocessable Content", status: 422 });
    expect(b.calls).toBe(1);
  });

  it("answers 409 with Retry-After for a duplicate while the first is still running", async () => {
    const h = await setup();
    const gate = deferred();
    b.gate = gate.promise;
    const first = h.send({ key: "k-3", body: { amount: 1 } });
    await until(() => b.calls === 1);
    const dup = await h.send({ key: "k-3", body: { amount: 1 } });
    expect(dup.status).toBe(409);
    expect(dup.header("retry-after")).toBe("1");
    expect(dup.json()).toMatchObject({ title: "Conflict", status: 409 });
    gate.resolve();
    expect((await first).status).toBe(201);
    expect(b.calls).toBe(1);
  });

  it("with waitForInFlight, waits for the first request and replays it", async () => {
    const h = await setup({ waitForInFlight: 2000 });
    const gate = deferred();
    b.gate = gate.promise;
    const first = h.send({ key: "k-4", body: { amount: 1 } });
    await until(() => b.calls === 1);
    const dup = h.send({ key: "k-4", body: { amount: 1 } });
    await new Promise((r) => setTimeout(r, 60));
    gate.resolve();
    const [a, d] = await Promise.all([first, dup]);
    expect(a.status).toBe(201);
    expect(d.status).toBe(201);
    expect(d.header("idempotent-replayed")).toBe("true");
    expect(d.text).toBe(a.text);
    expect(b.calls).toBe(1);
  });

  it("does not cache 5xx responses, so a retry runs the handler again", async () => {
    const h = await setup();
    b.status = 503;
    expect((await h.send({ key: "k-5", body: {} })).status).toBe(503);
    b.status = 201;
    const retry = await h.send({ key: "k-5", body: {} });
    expect(retry.status).toBe(201);
    expect(retry.header("idempotent-replayed")).toBeNull();
    expect(b.calls).toBe(2);
  });

  it("releases the key when the handler throws", async () => {
    const h = await setup();
    b.throws = true;
    expect((await h.send({ key: "k-6", body: {} })).status).toBe(500);
    b.throws = false;
    const retry = await h.send({ key: "k-6", body: {} });
    expect(retry.status).toBe(201);
    expect(b.calls).toBe(2);
    expect((await h.send({ key: "k-6", body: {} })).header("idempotent-replayed")).toBe("true");
  });

  it("passes requests without a key straight through", async () => {
    const h = await setup();
    await h.send({ body: {} });
    await h.send({ body: {} });
    expect(b.calls).toBe(2);
  });

  it("answers 400 for a missing key when required", async () => {
    const h = await setup({ required: true });
    const res = await h.send({ body: {} });
    expect(res.status).toBe(400);
    expect(res.json()).toMatchObject({ title: "Bad Request", status: 400 });
    expect(b.calls).toBe(0);
  });

  it("answers 400 for an invalid key", async () => {
    const h = await setup();
    expect((await h.send({ key: "x".repeat(256), body: {} })).status).toBe(400);
    expect((await h.send({ key: "a\tb", body: {} })).status).toBe(400);
    expect((await h.send({ key: "x".repeat(255), body: {} })).status).toBe(201);
    expect(b.calls).toBe(1);
  });

  it("does not touch GET requests", async () => {
    const h = await setup();
    const a = await h.send({ method: "GET", key: "k-7" });
    const c = await h.send({ method: "GET", key: "k-7" });
    expect(b.calls).toBe(2);
    expect(c.header("idempotent-replayed")).toBeNull();
    expect(a.status).toBe(201);
  });

  it("isolates users with scope()", async () => {
    const h = await setup();
    const alice = await h.send({ key: "same", body: { amount: 1 }, user: "alice" });
    const bob = await h.send({ key: "same", body: { amount: 1 }, user: "bob" });
    expect(b.calls).toBe(2);
    expect(alice.json().charge).toBe("ch_1");
    expect(bob.json().charge).toBe("ch_2");
    const aliceAgain = await h.send({ key: "same", body: { amount: 1 }, user: "alice" });
    expect(aliceAgain.header("idempotent-replayed")).toBe("true");
    expect(aliceAgain.json().charge).toBe("ch_1");
    expect(b.calls).toBe(2);
  });
});
