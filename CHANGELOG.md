# Changelog

## 1.1.1

- Fixed: a request with a different method, path or body could run under a used key when the first request's lock had expired without a stored response (the process died, or the handler ran longer than `lockTtl`). It now gets `422` for `ttl`, and the original request can still be retried. Reported by Prajyot More ([@prajyotdev530](https://github.com/prajyotdev530)).
- An unfinished request uses a second store key, `fp:` plus the record's key, deleted when the response is stored or the key is released. A first request now makes 5 store calls instead of 2, and a replay 3 instead of 2. Custom stores need no changes.
- Fixed (Express): the key was released when the client disconnected, even if the handler was still running, so a client that timed out and retried could run it a second time. The key is now held until the handler ends the response. The same early release was removed from the Fastify plugin's `onRequestAbort` hook.
- Fixed: a request or `once()` run that outlived its lock and then failed could release the key held by a newer attempt, or delete a stored response.
- README: when a handler can run twice, and how to choose `lockTtl`.

## 1.1.0

- Source code now on GitHub: https://github.com/ckgiri/twiceless
- Added repository, homepage, issues and funding links.
- README screenshots now display on npm.

## 1.0.0

First release.

- `Idempotency-Key` handling that follows the IETF draft (draft-ietf-httpapi-idempotency-key-header): the first request runs the handler and its response (status, body, `content-type`, `location`) is stored; a retry with the same key and request gets it back with `Idempotent-Replayed: true`; the same key with a different method, path or body gets `422`; a duplicate while the first is still running gets `409` with `Retry-After: 1`, or waits and replays with `waitForInFlight`. 5xx responses and thrown handlers release the key so the client can retry. Errors are RFC 9457 problem+json.
- Options: `header`, `methods` (default POST and PATCH), `required`, `ttl` (24h), `lockTtl` (60s), `waitForInFlight`, `fingerprint` (default SHA-256 via Web Crypto), `scope` (per user or tenant), `shouldCache`, `responseHeaders`.
- Adapters: `expressIdempotency()`, `honoIdempotency()`, `fastifyIdempotency()` (plugin with `preHandler` and `onSend` hooks) and `withIdempotency()` for Fetch API handlers (Next.js route handlers, Cloudflare Workers, Bun, Deno). `createIdempotency()` shares one configuration across routes and exposes `begin()` for custom adapters.
- Stores: `memoryStore()` with TTLs, `maxEntries` and a lazy, unref'd sweep timer; `redisStore()` for ioredis and node-redis v4+ (style detected). Custom stores implement `get`, `setIfAbsent`, `set` and `delete`.
- `once(key, fn)` runs `fn` at most once per key within `ttl` and returns `{ executed, result }`, for de-duplicating webhook events and jobs. Concurrent callers wait; a throw releases the key.
- `dedupe(fn)` shares one in-flight promise between concurrent calls with the same key.
- Zero runtime dependencies and no `node:` imports (Web Crypto, `TextEncoder` and Fetch API types only), for Node 20+ and edge runtimes. ESM and CommonJS, with TypeScript types.
