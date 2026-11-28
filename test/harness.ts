import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import express from "express";
import Fastify from "fastify";
import { Hono } from "hono";
import {
  expressIdempotency,
  fastifyIdempotency,
  honoIdempotency,
  withIdempotency,
  type IdempotencyOptions,
} from "../src/index.js";

/** What the test handler does; tests change it between requests. */
export interface Behaviour {
  calls: number;
  status: number;
  throws: boolean;
  gate?: Promise<void>;
}

export interface SendOptions {
  method?: string;
  path?: string;
  key?: string;
  body?: unknown;
  user?: string;
}

export interface Reply {
  status: number;
  header(name: string): string | null;
  text: string;
  json(): any;
}

export interface Harness {
  send(options?: SendOptions): Promise<Reply>;
  close(): Promise<void>;
}

export type Factory = (options: IdempotencyOptions, behaviour: Behaviour) => Promise<Harness>;

/** Runs the shared handler logic and returns status + JSON body. */
async function run(behaviour: Behaviour, body: unknown) {
  behaviour.calls++;
  const call = behaviour.calls;
  if (behaviour.gate) await behaviour.gate;
  if (behaviour.throws) throw new Error("boom");
  const amount = (body as { amount?: number } | undefined)?.amount ?? null;
  return { status: behaviour.status, json: { charge: `ch_${call}`, amount } };
}

function requestInit(options: SendOptions): { url: string; init: RequestInit } {
  const headers: Record<string, string> = {};
  if (options.key !== undefined) headers["idempotency-key"] = options.key;
  if (options.user) headers["x-user"] = options.user;
  const method = options.method ?? "POST";
  let body: string | undefined;
  if (options.body !== undefined && method !== "GET") {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  return { url: options.path ?? "/charges", init: { method, headers, body } };
}

async function fromResponse(res: Response): Promise<Reply> {
  const text = await res.text();
  return { status: res.status, header: (n) => res.headers.get(n), text, json: () => JSON.parse(text) };
}

export const expressFactory: Factory = async (options, behaviour) => {
  const app = express();
  app.use(express.json());
  const idem = expressIdempotency({ scope: (req) => req.headers["x-user"], ...options });
  const handler = async (req: express.Request, res: express.Response) => {
    const out = await run(behaviour, req.body);
    res.status(out.status).location(`/charges/${out.json.charge}`).set("x-extra", "not-stored").json(out.json);
  };
  app.post("/charges", idem, handler);
  app.get("/charges", idem, handler);
  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    async send(o = {}) {
      const { url, init } = requestInit(o);
      return fromResponse(await fetch(base + url, init));
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

export const honoFactory: Factory = async (options, behaviour) => {
  const app = new Hono();
  app.onError((_err, c) => c.text("Internal Server Error", 500)); // quiet default logging
  const idem = honoIdempotency({ scope: (c) => c.req.header("x-user"), ...options });
  const handler = async (c: any) => {
    const body = c.req.method === "GET" ? undefined : await c.req.json().catch(() => undefined);
    const out = await run(behaviour, body);
    c.header("location", `/charges/${out.json.charge}`);
    c.header("x-extra", "not-stored");
    return c.json(out.json, out.status);
  };
  app.post("/charges", idem, handler);
  app.get("/charges", idem, handler);
  return {
    async send(o = {}) {
      const { url, init } = requestInit(o);
      return fromResponse(await app.request(url, init));
    },
    close: async () => {},
  };
};

export const fastifyFactory: Factory = async (options, behaviour) => {
  const app = Fastify();
  await app.register(fastifyIdempotency({ scope: (req) => req.headers["x-user"], ...options }));
  const handler = async (req: any, reply: any) => {
    const out = await run(behaviour, req.body);
    reply.code(out.status).header("location", `/charges/${out.json.charge}`).header("x-extra", "not-stored");
    return out.json;
  };
  app.post("/charges", handler);
  app.get("/charges", handler);
  await app.ready();
  return {
    async send(o = {}) {
      const { url, init } = requestInit(o);
      const res = await app.inject({
        method: init.method as "POST",
        url,
        headers: init.headers as Record<string, string>,
        payload: init.body as string | undefined,
      });
      return {
        status: res.statusCode,
        header: (n) => {
          const v = res.headers[n.toLowerCase()];
          return v === undefined ? null : Array.isArray(v) ? v.join(", ") : String(v);
        },
        text: res.body,
        json: () => JSON.parse(res.body),
      };
    },
    close: () => app.close(),
  };
};

export const fetchFactory: Factory = async (options, behaviour) => {
  const handler = withIdempotency(
    async (request: Request) => {
      const body = request.method === "GET" ? undefined : await request.json().catch(() => undefined);
      const out = await run(behaviour, body);
      return Response.json(out.json, {
        status: out.status,
        headers: { location: `/charges/${out.json.charge}`, "x-extra": "not-stored" },
      });
    },
    { scope: (req) => req.headers.get("x-user"), ...options },
  );
  return {
    async send(o = {}) {
      const { url, init } = requestInit(o);
      let res: Response;
      try {
        res = await handler(new Request(`http://edge.local${url}`, init));
      } catch {
        // A thrown handler reaches the runtime, which answers 500.
        res = new Response("Internal Server Error", { status: 500 });
      }
      return fromResponse(res);
    },
    close: async () => {},
  };
};
