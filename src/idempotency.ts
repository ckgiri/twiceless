import { expressAdapter, type ExpressMiddleware } from "./adapters/express.js";
import { fastifyAdapter, type FastifyPlugin } from "./adapters/fastify.js";
import { fetchAdapter } from "./adapters/fetch.js";
import { honoAdapter, type HonoMiddleware } from "./adapters/hono.js";
import { createCore } from "./core.js";
import type { IdempotencyDecision, IdempotencyOptions, IdempotencyRequest, Store } from "./types.js";

export interface Idempotency {
  /** The store in use (the default memory store if none was given). */
  readonly store: Store;
  /** Low-level entry point for custom adapters. */
  begin(request: IdempotencyRequest<any>): Promise<IdempotencyDecision>;
  /** Express middleware. `overrides` are merged over the shared options (same store). */
  express<Req = any>(overrides?: IdempotencyOptions<Req>): ExpressMiddleware;
  /** Hono middleware; `scope()`/`fingerprint()` receive the Hono context. */
  hono<Req = any>(overrides?: IdempotencyOptions<Req>): HonoMiddleware;
  /** Fastify plugin for `app.register()`. */
  fastify<Req = any>(overrides?: IdempotencyOptions<Req>): FastifyPlugin;
  /** Wraps a Fetch API handler. */
  fetch<R extends Request, A extends unknown[]>(
    handler: (request: R, ...rest: A) => Response | Promise<Response>,
    overrides?: IdempotencyOptions<R>,
  ): (request: R, ...rest: A) => Promise<Response>;
}

/** Shared configuration (store, TTLs, header…) for several routes or adapters. */
export function createIdempotency(options: IdempotencyOptions = {}): Idempotency {
  const core = createCore(options);
  const derive = (overrides?: IdempotencyOptions<any>) =>
    overrides && Object.keys(overrides).length > 0 ? createCore({ ...options, store: core.store, ...overrides }) : core;
  return {
    store: core.store,
    begin: core.begin,
    express: (overrides) => expressAdapter(derive(overrides)),
    hono: (overrides) => honoAdapter(derive(overrides)),
    fastify: (overrides) => fastifyAdapter(derive(overrides)),
    fetch: (handler, overrides) => fetchAdapter(derive(overrides), handler),
  };
}

/** Express middleware: `app.post("/checkout", expressIdempotency({ store }), handler)`. */
export function expressIdempotency<Req = any>(options: IdempotencyOptions<Req> = {}): ExpressMiddleware {
  return expressAdapter(createCore(options));
}

/** Hono middleware: `app.post("/checkout", honoIdempotency({ store }), handler)`. */
export function honoIdempotency<Req = any>(options: IdempotencyOptions<Req> = {}): HonoMiddleware {
  return honoAdapter(createCore(options));
}

/** Fastify plugin: `await app.register(fastifyIdempotency({ store }))`. */
export function fastifyIdempotency<Req = any>(options: IdempotencyOptions<Req> = {}): FastifyPlugin {
  return fastifyAdapter(createCore(options));
}

/** Fetch API handler wrapper: `export const POST = withIdempotency(handler, { store })`. */
export function withIdempotency<R extends Request, A extends unknown[]>(
  handler: (request: R, ...rest: A) => Response | Promise<Response>,
  options: IdempotencyOptions<R> = {},
): (request: R, ...rest: A) => Promise<Response> {
  return fetchAdapter(createCore(options), handler);
}
