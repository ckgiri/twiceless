import type { Core } from "../core.js";
import type { StoredResponse } from "../types.js";
import { concat, decodeBody, utf8 } from "../util.js";

/** The parts of an Express (or plain Node http) request twiceless reads. */
export interface ExpressLikeRequest {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers: Record<string, string | string[] | undefined>;
  body?: unknown;
}

/** The parts of an Express (or plain Node http) response twiceless uses. */
export interface ExpressLikeResponse {
  statusCode: number;
  setHeader(name: string, value: any): unknown;
  getHeaders(): Record<string, any>;
  write(...args: any[]): any;
  end(...args: any[]): any;
}

export type ExpressMiddleware = (req: any, res: any, next: (err?: unknown) => void) => void;

function headerOf(req: ExpressLikeRequest, name: string): string | undefined {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(", ") : value;
}

function chunkBytes(chunk: unknown, encoding?: unknown): Uint8Array {
  if (typeof chunk === "string") {
    if (typeof encoding === "string" && !/^utf-?8$/i.test(encoding)) {
      const B = (globalThis as { Buffer?: { from(s: string, e: string): Uint8Array } }).Buffer;
      if (B) return B.from(chunk, encoding);
    }
    return utf8(chunk);
  }
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  return utf8(String(chunk));
}

function send(res: ExpressLikeResponse, response: StoredResponse, replayed: boolean) {
  res.statusCode = response.status;
  // Node still says "Unprocessable Entity"; RFC 9110 renamed it.
  if (!replayed && response.status === 422) (res as { statusMessage?: string }).statusMessage = "Unprocessable Content";
  for (const [name, value] of Object.entries(response.headers)) res.setHeader(name, value);
  if (replayed) res.setHeader("Idempotent-Replayed", "true");
  res.end(decodeBody(response));
}

/**
 * Express middleware (also works with Connect and plain `node:http`-style handlers).
 * Put a body parser such as `express.json()` before it so the body is part of the fingerprint.
 */
export function expressAdapter(core: Core): ExpressMiddleware {
  return (req: ExpressLikeRequest, res: ExpressLikeResponse, next) => {
    core
      .begin({
        method: req.method ?? "GET",
        path: req.originalUrl ?? req.url ?? "/",
        header: (name) => headerOf(req, name),
        body: req.body,
        raw: req,
      })
      .then((decision) => {
        if (decision.action === "next") return next();
        if (decision.action === "respond") return send(res, decision.response, decision.replayed);

        // Capture what the handler writes, store it, then let the response finish.
        const chunks: Uint8Array[] = [];
        const write = res.write;
        const end = res.end;
        let ended = false;

        res.write = function (this: unknown, chunk: unknown, ...rest: unknown[]) {
          if (chunk !== undefined && chunk !== null && typeof chunk !== "function") {
            chunks.push(chunkBytes(chunk, rest[0]));
          }
          return write.call(res, chunk, ...rest);
        };
        res.end = function (this: unknown, chunk?: unknown, encoding?: unknown, callback?: unknown) {
          if (typeof chunk === "function") {
            callback = chunk;
            chunk = undefined;
          } else if (typeof encoding === "function") {
            callback = encoding;
            encoding = undefined;
          }
          res.write = write;
          res.end = end;
          if (ended) return end.call(res, chunk, encoding, callback);
          ended = true;
          if (chunk !== undefined && chunk !== null) chunks.push(chunkBytes(chunk, encoding));
          decision
            .complete({ status: res.statusCode, headers: res.getHeaders(), body: concat(chunks) })
            .catch(() => {})
            .finally(() => end.call(res, chunk, encoding, callback));
          return res;
        };
        // No release on "close": the client may be gone while the handler still runs, and its retry must not
        // start a second run. A handler that never ends the response leaves the lock to expire after lockTtl.
        next();
      })
      .catch(next);
  };
}
