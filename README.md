# twiceless

**Do it once, never twice.** Stripe-style `Idempotency-Key` handling for Express, Hono, Fastify and any Fetch API runtime, plus `once()` for de-duplicating webhook events and jobs. Zero dependencies.

[![npm version](https://img.shields.io/npm/v/twiceless.svg)](https://www.npmjs.com/package/twiceless)
[![node](https://img.shields.io/node/v/twiceless.svg)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/twiceless.svg)](./LICENSE)

![twiceless: a real Express checkout run where a double-click is replayed instead of charging twice](https://raw.githubusercontent.com/ckgiri/twiceless/main/assets/demo.png)

## Quick start

```sh
npm i twiceless
```

```js
import express from "express";
import { expressIdempotency } from "twiceless";

const app = express();
app.use(express.json()); // before twiceless, so the body is part of the fingerprint
app.post("/checkout", expressIdempotency(), async (req, res) => {
  const charge = await payments.charge(req.body.amount);
  res.status(201).json(charge);
});
```

The client sends `Idempotency-Key: <uuid>` with the request and the same key on every retry. The first request runs your handler. A retry gets the stored response back, with `Idempotent-Replayed: true`, and your handler doesn't run again.

## Why

- 💸 **Double charges are real.** A double-clicked "Pay" button or a mobile app retrying on a bad network sends the same request twice, and the customer is charged twice.
- 📬 **Webhooks arrive more than once.** Providers retry deliveries and routinely send the same event twice. `once()` makes your handler run once per event id.
- 📜 **Follows the standard.** Stripe made the `Idempotency-Key` header popular and the IETF is standardising it ([draft-ietf-httpapi-idempotency-key-header](https://datatracker.ietf.org/doc/draft-ietf-httpapi-idempotency-key-header/)). twiceless follows the draft: `409` while the first request is running, `422` when a key is reused for a different request, RFC 9457 problem+json errors.
- 🧩 **Any framework.** The existing npm options are small or tied to one framework (`@node-idempotency/core` about 17K weekly downloads, `express-idempotency` about 4.5K and Express only). twiceless has adapters for Express, Hono, Fastify and Fetch API handlers (Next.js route handlers, Cloudflare Workers, Bun, Deno), with memory and Redis stores or your own.
- 📦 **Zero dependencies**, ESM and CommonJS, TypeScript types. Framework types are structural, so you never install a framework you don't use.

## The webhook suite

**[hooksend](https://www.npmjs.com/package/hooksend) sends → [hookseal](https://www.npmjs.com/package/hookseal) verifies → twiceless processes once.**

A receiver that verifies a Stripe webhook and handles each event once, even when Stripe delivers it twice:

```js
import { verify } from "hookseal";
import { once } from "twiceless";

app.post("/webhooks/stripe", express.text({ type: "*/*" }), async (req, res) => {
  const { valid, event } = await verify({ provider: "stripe", payload: req.body, headers: req.headers, secret });
  if (!valid) return res.status(401).end();
  await once(`stripe:${event.id}`, () => handleEvent(event), { store, ttl: 3 * 24 * 60 * 60 * 1000 });
  res.status(200).end();
});
```

## Recipes

### Express

```js
import { createIdempotency, redisStore } from "twiceless";

const idempotency = createIdempotency({ store: redisStore(redis) }); // shared options for many routes

app.use(express.json());
app.post("/orders", idempotency.express(), createOrder);
app.post("/refunds", idempotency.express({ required: true }), createRefund); // per-route overrides
```

`expressIdempotency(options)` is the same as `createIdempotency(options).express()`. It also works with Connect and plain `node:http` handlers.

### Hono

```js
import { Hono } from "hono";
import { honoIdempotency } from "twiceless";

const app = new Hono();
app.post("/checkout", honoIdempotency({ store }), async (c) => {
  const { amount } = await c.req.json(); // twiceless reads a clone, so the body is still yours
  return c.json(await payments.charge(amount), 201);
});
```

### Fastify

```js
import Fastify from "fastify";
import { fastifyIdempotency } from "twiceless";

const app = Fastify();
await app.register(fastifyIdempotency({ store }));
app.post("/checkout", async (req, reply) => reply.code(201).send(await payments.charge(req.body.amount)));
```

The plugin adds a `preHandler` hook (replay or lock) and an `onSend` hook (store the response) to the scope that registers it, so it covers every POST and PATCH route there. To cover only some routes, register it inside an encapsulated plugin with those routes:

```js
await app.register(async (payments) => {
  await payments.register(fastifyIdempotency({ store }));
  payments.post("/checkout", checkout);
});
```

### Next.js route handler

```js
// app/api/checkout/route.js
import { withIdempotency, redisStore } from "twiceless";

export const POST = withIdempotency(
  async (request) => {
    const { amount } = await request.json(); // the body is still unread
    return Response.json(await payments.charge(amount), { status: 201 });
  },
  { store: redisStore(redis) },
);
```

### Cloudflare Workers, Bun, Deno

`withIdempotency()` wraps any `(request, ...rest) => Response` handler and passes the extra arguments (such as `env` and `ctx`) through. The core, the Fetch adapter and the memory store use only Web APIs (`crypto.subtle`, `TextEncoder`, `Headers`), no `node:` imports.

```js
import { withIdempotency } from "twiceless";

export default {
  fetch: withIdempotency(async (request, env, ctx) => handle(request, env), { store }),
};
```

On Workers, a memory store only lives as long as one isolate, so for real protection give it a shared `store` (four methods, see [Store](#api-reference)) backed by something with an atomic "set if absent", such as a Durable Object.

### Redis store

```js
import Redis from "ioredis"; // or: import { createClient } from "redis"
import { redisStore } from "twiceless";

const store = redisStore(new Redis(process.env.REDIS_URL), { prefix: "myapp:idem:" });
```

Works with ioredis (`SET key value PX ms NX`) and node-redis v4+ (`SET key value { PX, NX }`); the client style is detected. Values are stored as JSON.

### De-duplicate webhook events with once()

```js
import { once } from "twiceless";

const { executed } = await once(`stripe:${event.id}`, () => fulfilOrder(event), { store });
if (!executed) console.log("duplicate delivery, already handled");
```

`once(key, fn)` runs `fn` at most once per key within `ttl` and returns `{ executed, result }`. Repeats get the stored result and `executed: false`. Callers that arrive while it is running wait for it. If `fn` throws, the key is released and the error is rethrown, so the provider's retry can run it again. Use the same `store` across instances (Redis) so a duplicate on another server is caught too.

It works for jobs as well: ``once(`invoice:${month}:${customerId}`, sendInvoice)``.

### Share in-flight calls with dedupe()

```js
import { dedupe } from "twiceless";

const getRates = dedupe((currency) => fetch(`https://rates.example/${currency}`).then((r) => r.json()));

await Promise.all([getRates("INR"), getRates("INR"), getRates("USD")]); // two requests, not three
```

Concurrent calls with the same arguments share one promise. Nothing is cached: once it settles, the next call runs again. No store needed.

### Per-user scope

Two users could pick the same key. `scope` puts each key in its own namespace:

```js
app.post("/checkout", authenticate, expressIdempotency({ store, scope: (req) => req.user.id }), checkout);
```

`scope` receives the framework's request (the Hono context for Hono, the `Request` for `withIdempotency`).

## How it responds

| Situation | Response | Handler runs? |
| --- | --- | --- |
| First request with a key | Your response, stored for `ttl` (24h) | Yes |
| Same key, same request | Stored status, body, `content-type` and `location`, plus `Idempotent-Replayed: true` | No |
| Same key, different method, path or body | `422 Unprocessable Content` | No |
| Same key, same request, after the process died or the handler ran past `lockTtl` (60s) | Your response; no stored one exists yet | Yes, again |
| Same key while the first is still running | `409 Conflict` with `Retry-After: 1`, or with `waitForInFlight` the first one's response once it finishes | No |
| Handler answered 5xx or threw | Your error response; nothing is stored, the key is released so a retry runs again | Yes, again on retry |
| No key | Passes through (or `400` with `required: true`) | Yes |
| Invalid key (empty, over 255 chars, not printable ASCII) | `400 Bad Request` | No |
| GET, PUT, DELETE… | Passes through (configure with `methods`) | Yes |

Errors are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) `application/problem+json`:

```json
{ "type": "about:blank", "title": "Conflict", "status": 409, "detail": "A request with this Idempotency-Key is still being processed. Retry it later." }
```

## API reference

<details>
<summary><b>Options</b> (for <code>createIdempotency</code>, <code>expressIdempotency</code>, <code>honoIdempotency</code>, <code>fastifyIdempotency</code>, <code>withIdempotency</code>)</summary>

| Option | Default | Description |
| --- | --- | --- |
| `store` | `memoryStore()` | Where records live. Use a shared store (Redis) with several instances |
| `header` | `"Idempotency-Key"` | Request header with the key. A quoted value (`"abc"`, the IETF structured-field form) is accepted too |
| `methods` | `["POST", "PATCH"]` | Methods that are handled; others pass through |
| `required` | `false` | Answer `400` when the header is missing |
| `ttl` | `86400000` (24h) | How long a finished response is kept for replays, in ms. An unfinished request's fingerprint is kept this long too, counted from its latest attempt |
| `lockTtl` | `60000` (60s) | How long an in-progress lock lives, in ms. It is not renewed, so set it above your slowest handler |
| `waitForInFlight` | `false` | `true` waits up to 10s for the first request and replays its response instead of `409`; a number sets the wait in ms |
| `fingerprint` | SHA-256 of method, path with query, body | `(req) => string`. Requests with the same key must have the same fingerprint, or they get `422` |
| `scope` | none | `(req) => string \| undefined`, namespaces keys per user or tenant |
| `shouldCache` | `(status) => status < 500` | Which responses are stored. Others release the key |
| `responseHeaders` | `["content-type", "location"]` | Response headers stored and replayed |

The default fingerprint uses the parsed body for Express and Fastify (`JSON.stringify(req.body)`; without a body parser in front, Express has no body to include) and the raw bytes for Hono and `withIdempotency`.

</details>

<details>
<summary><b>Adapters</b></summary>

| Function | Returns |
| --- | --- |
| `expressIdempotency(options)` | Express middleware `(req, res, next)`. Captures the response through `res.write`/`res.end`, stores it, then finishes the response |
| `honoIdempotency(options)` | Hono middleware. A handler error (`c.error`) releases the key |
| `fastifyIdempotency(options)` | Fastify plugin for `app.register()` (tested with Fastify 5). Stream payloads aren't stored: the key is released |
| `withIdempotency(handler, options)` | `(request, ...rest) => Promise<Response>`. A thrown handler releases the key and the error is rethrown |
| `createIdempotency(options)` | `{ express(overrides?), hono(overrides?), fastify(overrides?), fetch(handler, overrides?), store, begin(request) }`. Overrides share the store |

`begin({ method, path, header(name), body, raw })` is the core the adapters use, for writing your own. It resolves to `{ action: "next" }`, `{ action: "respond", response, replayed }`, or `{ action: "proceed", complete(response), abort() }`.

</details>

<details>
<summary><b>Stores</b></summary>

A store is four async methods; values are JSON-serialisable objects:

```ts
interface Store {
  get(key: string): Promise<unknown>; // undefined or null when missing
  setIfAbsent(key: string, value: unknown, ttlMs: number): Promise<boolean>; // atomic: this is the lock
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
  delete(key: string): Promise<void>;
}
```

**`memoryStore(options?)`**

| Option | Default | Description |
| --- | --- | --- |
| `maxEntries` | `10000` | Oldest keys are evicted beyond this |
| `sweepInterval` | `60000` | Expired keys are swept on this timer (started on the first write, unref'd in Node) and on read; `0` turns the timer off |
| `now` | `Date.now` | Clock, for tests |

Also has `size`, `clear()` and `dispose()` (stops the timer).

**`redisStore(client, options?)`**

| Option | Default | Description |
| --- | --- | --- |
| `prefix` | `"twiceless:"` | Prefix for every key |
| `client` | detected | `"ioredis"` or `"node-redis"`, if detection (a `status` string vs an `isOpen` property) gets it wrong |

</details>

<details>
<summary><b><code>once(key, fn, options?)</code> and <code>dedupe(fn, options?)</code></b></summary>

`once` resolves to `{ executed: boolean, result }`. For `executed: true`, `result` is what `fn` returned; for repeats it is the stored copy (JSON round trip, so a `Date` comes back as a string).

| Option | Default | Description |
| --- | --- | --- |
| `store` | a shared in-process `memoryStore()` | Use Redis to de-duplicate across instances |
| `ttl` | `86400000` (24h) | How long a finished key is remembered. Providers can retry for days (Stripe up to 3 days), so set it to cover their retry window |
| `lockTtl` | `60000` | How long a running key is held if the process dies |
| `wait` | `30000` | How long to wait for a run in another process before throwing `OnceInProgressError` (`code: "TWICELESS_IN_PROGRESS"`) |

`dedupe(fn, { key? })` returns a function with the same arguments. `key` defaults to `JSON.stringify(args)`.

</details>

## Good to know

- **The memory store is per process.** With several instances, serverless functions or a restart in between, retries can land somewhere else. Use `redisStore()` (or your own store) in production.
- **A crash can run the handler twice.** If the process dies after charging the card but before the response is stored, a retry of the same request runs the handler again once `lockTtl` has passed. A handler that takes longer than `lockTtl` has the same problem without a crash. Pass the key on to your payment provider, or record it in the same database transaction as the order. A different body under that key still gets `422`, except in the rare case below.
- **A small race remains.** The store interface has no atomic "compare and set" or "compare and delete". If a process stalls between two store calls until its lock expires, it can overwrite or delete what a newer attempt has stored under the same key. The handler may then run again, or a request with a different body may be accepted. A `lockTtl` well above your slowest handler makes this less likely.
- **A client that disconnects doesn't free the key.** The handler keeps running, a retry in the meantime gets `409`, and a later one gets the stored response. If your handler never ends the response after a disconnect, the key stays locked until `lockTtl` passes.
- **Clients choose the key.** Reuse the same key for every retry of one operation and create a new one for each new operation, e.g. `crypto.randomUUID()` when the checkout form loads. A new key per click defeats the purpose.
- **Responses are stored and replayed.** Anyone who sends the same key (within the same `scope`) gets the stored response for `ttl`, so don't return secrets you wouldn't want replayed, and use `scope` for per-user endpoints.
- Only `content-type` and `location` are replayed by default; `set-cookie` and other headers aren't (add them to `responseHeaders` if you need them).
- Express: the response is stored before it is sent, so a retry never arrives before the record exists. Put `express.json()` (or another body parser) before the middleware so the body is fingerprinted.
- Node 20+. The whole package uses only Web APIs (no `node:` imports, checked in the tests), so it also suits Bun, Deno and Cloudflare Workers; the test suite itself runs on Node. ESM and CommonJS, with TypeScript types.

## License

MIT © CK Giri
