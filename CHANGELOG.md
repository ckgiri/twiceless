# Changelog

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
