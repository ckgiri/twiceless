import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import express from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { createIdempotency, fastifyIdempotency, memoryStore, withIdempotency } from "../src/index.js";

describe("adapter details", () => {
  it("express: captures bodies written with res.write() + res.end()", async () => {
    const app = express();
    let calls = 0;
    app.post("/report", createIdempotency({ store: memoryStore() }).express(), (_req, res) => {
      calls++;
      res.status(200).type("text/plain");
      res.write("part one, ");
      res.write(Buffer.from("part two, "));
      res.end(`call ${calls}`);
    });
    const server = app.listen(0, "127.0.0.1");
    await new Promise((r) => server.once("listening", r));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/report`;
      const send = () => fetch(url, { method: "POST", headers: { "idempotency-key": "w1" } });
      const a = await send();
      const b = await send();
      expect(await a.text()).toBe("part one, part two, call 1");
      expect(await b.text()).toBe("part one, part two, call 1");
      expect(b.headers.get("idempotent-replayed")).toBe("true");
      expect(b.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(calls).toBe(1);
      const reused = await fetch(`${url}?format=pdf`, { method: "POST", headers: { "idempotency-key": "w1" } });
      expect(reused.status).toBe(422);
      expect(reused.statusText).toBe("Unprocessable Content");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("fastify: stream responses are not stored (the key is released)", async () => {
    const app = Fastify();
    await app.register(fastifyIdempotency({ store: memoryStore() }));
    let calls = 0;
    app.post("/export", async (_req, reply) => {
      calls++;
      reply.type("text/csv");
      return reply.send(Readable.from(["a,b\n", `${calls},2\n`]));
    });
    const send = () => app.inject({ method: "POST", url: "/export", headers: { "idempotency-key": "s1" } });
    expect((await send()).body).toBe("a,b\n1,2\n");
    const second = await send();
    expect(second.body).toBe("a,b\n2,2\n");
    expect(second.headers["idempotent-replayed"]).toBeUndefined();
    await app.close();
  });

  it("fastify: the plugin only covers the scope it is registered in", async () => {
    const app = Fastify();
    let calls = 0;
    await app.register(async (scoped) => {
      await scoped.register(fastifyIdempotency({ store: memoryStore() }));
      scoped.post("/payments", async () => ({ n: ++calls }));
    });
    app.post("/other", async () => ({ n: ++calls }));
    const send = (url: string) => app.inject({ method: "POST", url, headers: { "idempotency-key": "f1" } });
    await send("/payments");
    expect((await send("/payments")).headers["idempotent-replayed"]).toBe("true");
    await send("/other");
    await send("/other");
    expect(calls).toBe(3);
    await app.close();
  });

  it("fetch: passes extra handler arguments (env, ctx, route context) through", async () => {
    const handler = withIdempotency(
      async (_req: Request, env: { NAME: string }, ctx: { id: number }) => Response.json({ name: env.NAME, id: ctx.id }),
      { store: memoryStore() },
    );
    const res = await handler(new Request("http://x/", { method: "POST" }), { NAME: "worker" }, { id: 7 });
    expect(await res.json()).toEqual({ name: "worker", id: 7 });
  });

  it("createIdempotency().hono() uses the shared config and store", async () => {
    const idempotency = createIdempotency({ store: memoryStore() });
    let calls = 0;
    const hono = new Hono();
    hono.post("/h", idempotency.hono(), (c) => c.json({ n: ++calls }, 201));
    const send = () => hono.request("/h", { method: "POST", headers: { "idempotency-key": "shared" } });
    await send();
    const replay = await send();
    expect(replay.headers.get("idempotent-replayed")).toBe("true");
    expect(await replay.json()).toEqual({ n: 1 });
    expect(await idempotency.store.get("idem:k:shared")).toMatchObject({ state: "completed", response: { status: 201 } });
  });
});
