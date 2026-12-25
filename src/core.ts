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
    // Outlives the lock, so a changed request is still refused when the lock expired without a stored response.
    const fingerprintKey = `fp:${storeKey}`;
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

    const mismatch = () =>
      ({
        action: "respond",
        replayed: false,
        response: problem(
          422,
          "Unprocessable Content",
          `This ${header} was already used for a different request. Use a new key for a new request.`,
        ),
      }) as const;

    // One id per attempt, so an attempt that outlived its lock can't release what a newer one holds.
    const owner = globalThis.crypto.randomUUID();
    const claim = { fingerprint, owner };

    const differs = (seen: unknown) => isRecord(seen) && seen.fingerprint !== fingerprint;

    // Called with the lock held. Returns false when another attempt got in between because this one stalled past its lock.
    const claimFingerprint = async () => {
      if (await store.setIfAbsent(fingerprintKey, claim, ttl)) return true;
      const seen = await store.get(fingerprintKey);
      if (!isRecord(seen) || differs(seen)) return false;
      // A repeat after a crash: renew it. If this fails, the earlier fingerprint still stands.
      await store.set(fingerprintKey, claim, ttl).catch(() => {});
      return true;
    };

    const deleteIfOwn = async (name: string) => {
      const current = await store.get(name);
      if (isRecord(current) && current.owner === owner) await store.delete(name);
    };

    // Fingerprint first: once the lock is gone, the next request may already hold both.
    const release = async () => {
      await deleteIfOwn(fingerprintKey);
      await deleteIfOwn(storeKey);
    };

    for (let races = 0; ; ) {
      // Checked before locking so a changed request never holds the lock while the original is retried.
      if (differs(await store.get(fingerprintKey))) return mismatch();
      const lock: IdempotencyRecord = { state: "in_progress", fingerprint, createdAt: Date.now(), owner };
      if (await store.setIfAbsent(storeKey, lock, lockTtl)) {
        let claimed: boolean;
        try {
          claimed = await claimFingerprint();
        } catch (error) {
          await deleteIfOwn(storeKey).catch(() => {});
          throw error;
        }
        if (!claimed) {
          await deleteIfOwn(storeKey);
          if (++races > 10) return conflict();
          continue; // look again: answers 422, replays or takes the lock
        }
        let settled = false;
        return {
          action: "proceed",
          key,
          async complete(response) {
            if (settled) return;
            settled = true;
            if (!shouldCache(response.status)) {
              await release();
              return;
            }
            const record: IdempotencyRecord = {
              state: "completed",
              fingerprint,
              createdAt: lock.createdAt,
              owner,
              response: {
                status: response.status,
                headers: pickHeaders(response.headers, responseHeaders),
                ...encodeBody(response.body),
              },
            };
            try {
              await store.set(storeKey, record, ttl);
            } catch (error) {
              // The handler ran, so only the lock goes: the same request may retry, a changed one may not.
              await deleteIfOwn(storeKey).catch(() => {});
              throw error;
            }
            // The stored record has its own fingerprint. If this fails, the extra key expires by itself.
            await store.delete(fingerprintKey).catch(() => {});
          },
          async abort() {
            if (settled) return;
            settled = true;
            await release();
          },
        };
      }

      const existing = await store.get(storeKey);
      if (!isRecord(existing)) {
        // Expired or released between the two calls: try to take the lock again (bounded, in case the store misbehaves).
        if (++races > 10) return conflict();
        continue;
      }

      if (existing.fingerprint !== fingerprint) return mismatch();
      if (existing.state === "completed" && existing.response) {
        return { action: "respond", replayed: true, response: existing.response };
      }
      if (Date.now() >= deadline) return conflict();
      await sleep(Math.min(POLL_INTERVAL, Math.max(1, deadline - Date.now())));
    }
  }

  return { store, begin };
}
