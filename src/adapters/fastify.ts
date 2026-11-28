import type { Core } from "../core.js";
import type { IdempotencyDecision } from "../types.js";
import { decodeBody } from "../util.js";

/** The parts of a Fastify request twiceless reads. */
export interface FastifyLikeRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

/** The parts of a Fastify reply twiceless uses. */
export interface FastifyLikeReply {
  statusCode: number;
  code(status: number): FastifyLikeReply;
  header(name: string, value: any): FastifyLikeReply;
  getHeaders(): Record<string, any>;
  send(payload?: any): FastifyLikeReply;
}

export type FastifyPlugin = (instance: any, options?: any) => Promise<void>;

type Pending = Extract<IdempotencyDecision, { action: "proceed" }>;

/**
 * Fastify plugin. It adds a `preHandler` hook (lock or replay) and an `onSend` hook (store the response)
 * to the scope it is registered in, so it covers every route of that scope.
 */
export function fastifyAdapter(core: Core): FastifyPlugin {
  const pending = new WeakMap<object, Pending>();

  const plugin = async (instance: {
    addHook(name: string, hook: (...args: any[]) => unknown): unknown;
  }) => {
    instance.addHook("preHandler", async (request: FastifyLikeRequest, reply: FastifyLikeReply) => {
      const decision = await core.begin({
        method: request.method,
        path: request.url,
        header: (name) => {
          const value = request.headers[name.toLowerCase()];
          return Array.isArray(value) ? value.join(", ") : value;
        },
        body: request.body,
        raw: request,
      });
      if (decision.action === "next") return;
      if (decision.action === "proceed") {
        pending.set(request, decision);
        return;
      }
      const { response, replayed } = decision;
      reply.code(response.status);
      for (const [name, value] of Object.entries(response.headers)) reply.header(name, value);
      if (replayed) reply.header("Idempotent-Replayed", "true");
      const body = decodeBody(response);
      const B = (globalThis as { Buffer?: { from(b: Uint8Array): Uint8Array } }).Buffer;
      reply.send(typeof body === "string" || !B ? body : B.from(body));
      return reply;
    });

    instance.addHook("onSend", async (request: FastifyLikeRequest, reply: FastifyLikeReply, payload: unknown) => {
      const decision = pending.get(request);
      if (!decision) return payload;
      pending.delete(request);
      const isBody = payload === null || payload === undefined || typeof payload === "string" || payload instanceof Uint8Array;
      if (!isBody) {
        // Streams can't be captured without buffering them: don't store, release the key.
        await decision.abort();
        return payload;
      }
      try {
        await decision.complete({ status: reply.statusCode, headers: reply.getHeaders(), body: payload as string | Uint8Array | null });
      } catch {
        await decision.abort().catch(() => {});
      }
      return payload;
    });

    // The response never reached onSend (e.g. the client went away): release the key.
    const release = async (request: FastifyLikeRequest) => {
      const decision = pending.get(request);
      if (decision) {
        pending.delete(request);
        await decision.abort();
      }
    };
    instance.addHook("onResponse", release);
    try {
      instance.addHook("onRequestAbort", release); // Fastify 4.18+
    } catch {
      // older Fastify: the lock still expires after lockTtl
    }
  };

  // Same as wrapping with fastify-plugin: apply the hooks to the scope that registers the plugin.
  (plugin as unknown as Record<symbol, unknown>)[Symbol.for("skip-override")] = true;
  (plugin as unknown as Record<symbol, unknown>)[Symbol.for("fastify.display-name")] = "twiceless";
  return plugin;
}
