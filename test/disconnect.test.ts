import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { expressIdempotency, fastifyIdempotency } from "../src/index.js";

interface Shop {
  calls: number;
  status: number;
  closed: number;
  gate: Promise<void>;
}

async function startExpress(shop: Shop) {
  const app = express();
  app.use(express.json());
  app.post("/pay", expressIdempotency(), async (req, res) => {
    res.on("close", () => shop.closed++);
    const call = ++shop.calls;
    const status = shop.status;
    await shop.gate;
    res.status(status).json({ call });
  });
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { port: (server.address() as AddressInfo).port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

async function startFastify(shop: Shop) {
  const app = Fastify();
  await app.register(fastifyIdempotency());
  app.post("/pay", async (_req, reply) => {
    reply.raw.on("close", () => shop.closed++);
    const call = ++shop.calls;
    const status = shop.status;
    await shop.gate;
    return reply.code(status).send({ call });
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  return { port: (app.server.address() as AddressInfo).port, close: () => app.close() };
}

describe.each([
  ["express", startExpress],
  ["fastify", startFastify],
])("%s: the client disconnects while the handler runs", (_name, start) => {
  async function disconnected(status: number) {
    let open!: () => void;
    const shop: Shop = { calls: 0, status, closed: 0, gate: new Promise((r) => (open = r)) };
    const server = await start(shop);
    const send = (signal?: AbortSignal) =>
      fetch(`http://127.0.0.1:${server.port}/pay`, {
        method: "POST",
        headers: { "idempotency-key": "k", "content-type": "application/json" },
        body: '{"amount":100}',
        signal,
      });
    const client = new AbortController();
    const first = send(client.signal).catch(() => "gone");
    await vi.waitFor(() => expect(shop.calls).toBe(1));
    client.abort();
    expect(await first).toBe("gone");
    await vi.waitFor(() => expect(shop.closed).toBe(1));
    return { shop, server, send, open };
  }

  it("holds the key until the handler finishes, then replays its response", async () => {
    const { shop, server, send, open } = await disconnected(201);
    // Answered at once while the key is held; without that, a second run would wait on the gate.
    const early = await Promise.race([send(), new Promise<undefined>((r) => setTimeout(r, 2_000))]);
    open();
    expect(early?.status).toBe(409);
    await vi.waitFor(async () => {
      const retry = await send();
      expect(retry.headers.get("idempotent-replayed")).toBe("true");
      expect(await retry.json()).toEqual({ call: 1 });
    });
    expect(shop.calls).toBe(1);
    await server.close();
  });

  it("releases the key when the handler then answers 5xx", async () => {
    const { shop, server, send, open } = await disconnected(500);
    open();
    await vi.waitFor(async () => {
      shop.status = 201;
      expect((await send()).status).toBe(201);
    });
    expect(shop.calls).toBe(2);
    await server.close();
  });
});
