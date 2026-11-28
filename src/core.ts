// The framework-neutral engine every adapter uses. Runtime-neutral: no node: imports.
import { memoryStore } from "./stores/memory.js";
import type {
  CapturedResponse,
  IdempotencyDecision,
  IdempotencyOptions,
  IdempotencyRecord,
  IdempotencyRequest,
  Store,
  StoredResponse,
} from "./types.js";
import { bodyBytes, concat, encodeBody, sha256Hex, sleep, utf8 } from "./util.js";

export const DEFAULT_TTL = 24 * 60 * 60 * 1000;
export const DEFAULT_LOCK_TTL = 60 * 1000;
export const DEFAULT_WAIT = 10 * 1000;
const POLL_INTERVAL = 25;
const KEY_PATTERN = /^[\x20-\x7E]{1,255}$/;

export interface Core {
  readonly store: Store;
  begin(request: IdempotencyRequest<any>): Promise<IdempotencyDecision>;
}

/** RFC 9457 problem+json response. */
export function problem(status: number, title: string, detail: string, headers: Record<string, string> = {}): StoredResponse {
  return {
    status,
    headers: { "content-type": "application/problem+json", ...headers },
    body: JSON.stringify({ type: "about:blank", title, status, detail }),
    encoding: "utf8",
  };
}

function pickHeaders(source: CapturedResponse["headers"], names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of names) {
    let value: unknown;
    if (typeof (source as Headers).get === "function" && typeof (source as Headers).has === "function") {
      value = (source as Headers).get(name);
    } else {
      const record = source as Record<string, unknown>;
      value = record[name] ?? record[Object.keys(record).find((k) => k.toLowerCase() === name) ?? ""];
    }
    if (value === undefined || value === null) continue;
    out[name] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return out;
}

function isRecord(value: unknown): value is IdempotencyRecord {
  return typeof value === "object" && value !== null && typeof (value as IdempotencyRecord).fingerprint === "string";
}

export function createCore(options: IdempotencyOptions = {}): Core {
  const store = options.store ?? memoryStore();
  const header = options.header ?? "Idempotency-Key";
  const methods = new Set((options.methods ?? ["POST", "PATCH"]).map((m) => m.toUpperCase()));
  const ttl = options.ttl ?? DEFAULT_TTL;
  const lockTtl = options.lockTtl ?? DEFAULT_LOCK_TTL;
  const wait =
    options.waitForInFlight === true ? DEFAULT_WAIT : typeof options.waitForInFlight === "number" ? options.waitForInFlight : 0;
  const shouldCache = options.shouldCache ?? ((status: number) => status < 500);
  const responseHeaders = (options.responseHeaders ?? ["content-type", "location"]).map((h) => h.toLowerCase());

  async function fingerprintOf(request: IdempotencyRequest<any>): Promise<string> {
    if (options.fingerprint) return String(await options.fingerprint(request.raw));
    const raw = typeof request.body === "function" ? await (request.body as () => unknown)() : request.body;
    return sha256Hex(concat([utf8(`${request.method.toUpperCase()}\n${request.path}\n`), bodyBytes(raw)]));
  }

  async function begin(request: IdempotencyRequest<any>): Promise<IdempotencyDecision> {
    if (!methods.has(request.method.toUpperCase())) return { action: "next" };

    let key = request.header(header) ?? undefined;
    if (key === undefined || key === "") {
      if (!options.required) return { action: "next" };
      return {
        action: "respond",
        replayed: false,
        response: problem(400, "Bad Request", `This request requires an ${header} header.`),
      };
    }
    key = key.trim();
    // Accept the IETF draft's structured-field form too: Idempotency-Key: "8e03978e-..."
    if (key.length >= 2 && key.startsWith('"') && key.endsWith('"')) key = key.slice(1, -1);
    if (!KEY_PATTERN.test(key)) {
      return {
        action: "respond",
        replayed: false,
        response: problem(400, "Bad Request", `The ${header} header must be 1 to 255 printable ASCII characters.`),
      };
    }

    const scope = options.scope ? await options.scope(request.raw) : undefined;
    const storeKey =
      scope === undefined || scope === null || scope === ""
        ? `idem:k:${key}`
        : `idem:s:${encodeURIComponent(String(scope))}:${key}`;
    const fingerprint = await fingerprintOf(request);
    const deadline = Date.now() + wait;

    const conflict = () =>
      ({
        action: "respond",
        replayed: false,
        response: problem(409, "Conflict", `A request with this ${header} is still being processed. Retry it later.`, {
          "retry-after": "1",
        }),
      }) as const;

    for (let races = 0; ; ) {
      const lock: IdempotencyRecord = { state: "in_progress", fingerprint, createdAt: Date.now() };
      if (await store.setIfAbsent(storeKey, lock, lockTtl)) {
        let settled = false;
        return {
          action: "proceed",
          key,
          async complete(response) {
            if (settled) return;
            settled = true;
            if (!shouldCache(response.status)) {
              await store.delete(storeKey);
              return;
            }
            const record: IdempotencyRecord = {
              state: "completed",
              fingerprint,
              createdAt: lock.createdAt,
              response: {
                status: response.status,
                headers: pickHeaders(response.headers, responseHeaders),
                ...encodeBody(response.body),
              },
            };
            try {
              await store.set(storeKey, record, ttl);
            } catch (error) {
              await store.delete(storeKey).catch(() => {});
              throw error;
            }
          },
          async abort() {
            if (settled) return;
            settled = true;
            await store.delete(storeKey);
          },
        };
      }

      const existing = await store.get(storeKey);
      if (!isRecord(existing)) {
        // Expired or released between the two calls: try to take the lock again (bounded, in case the store misbehaves).
        if (++races > 10) return conflict();
        continue;
      }

      if (existing.fingerprint !== fingerprint) {
        return {
          action: "respond",
          replayed: false,
          response: problem(
            422,
            "Unprocessable Content",
            `This ${header} was already used for a different request. Use a new key for a new request.`,
          ),
        };
      }
      if (existing.state === "completed" && existing.response) {
        return { action: "respond", replayed: true, response: existing.response };
      }
      if (Date.now() >= deadline) return conflict();
      await sleep(Math.min(POLL_INTERVAL, Math.max(1, deadline - Date.now())));
    }
  }

  return { store, begin };
}
