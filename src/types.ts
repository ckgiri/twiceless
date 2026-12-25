/**
 * Where twiceless keeps idempotency records and once() results.
 * Values are plain JSON-serialisable objects. `setIfAbsent` must be atomic
 * (it is the lock), and every write takes a time-to-live in milliseconds.
 */
export interface Store {
  /** The stored value, or `undefined`/`null` when the key is missing or expired. */
  get(key: string): Promise<unknown>;
  /** Writes only if the key doesn't exist. Resolves to `true` when it wrote. */
  setIfAbsent(key: string, value: unknown, ttlMs: number): Promise<boolean>;
  /** Writes (or overwrites) the key. */
  set(key: string, value: unknown, ttlMs: number): Promise<void>;
  /** Removes the key. */
  delete(key: string): Promise<void>;
}

/** A response as twiceless stores and replays it. */
export interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** `utf8` for text bodies, `base64` for binary ones. */
  encoding: "utf8" | "base64";
}

/** What the store holds for an Idempotency-Key. */
export interface IdempotencyRecord {
  state: "in_progress" | "completed";
  fingerprint: string;
  createdAt: number;
  /** Identifies the attempt that wrote the record. Missing in records written by 1.1.0 and earlier. */
  owner?: string;
  response?: StoredResponse;
}

type Awaitable<T> = T | Promise<T>;

export interface IdempotencyOptions<Req = any> {
  /** Where records live. Default: a `memoryStore()` per `createIdempotency()` call. */
  store?: Store;
  /** Request header with the key. Default `"Idempotency-Key"`. */
  header?: string;
  /** HTTP methods that are handled; others pass straight through. Default `["POST", "PATCH"]`. */
  methods?: string[];
  /** Reject requests without the header with `400`. Default `false`. */
  required?: boolean;
  /** How long a finished response is kept for replays, in ms. Default 24 hours. */
  ttl?: number;
  /** How long an in-progress lock lives if the process never finishes the request (crash), in ms. Default 60 seconds. */
  lockTtl?: number;
  /**
   * A duplicate that arrives while the first request is still running gets `409` (default, `false`).
   * `true` waits up to 10 seconds for the first request and replays its response; a number sets the wait in ms.
   */
  waitForInFlight?: boolean | number;
  /** Custom request fingerprint. Default: SHA-256 of method, path (with query) and body. */
  fingerprint?: (req: Req) => Awaitable<string>;
  /** Namespace keys, e.g. per user or tenant, so two users can't collide. Return `undefined` for no scope. */
  scope?: (req: Req) => Awaitable<string | number | undefined | null>;
  /** Which statuses are stored for replay. Default: everything below 500. */
  shouldCache?: (status: number) => boolean;
  /** Response headers stored and replayed. Default `["content-type", "location"]`. */
  responseHeaders?: string[];
}

/** Framework-neutral request description that adapters pass to `begin()`. */
export interface IdempotencyRequest<Req = unknown> {
  method: string;
  /** Path including the query string. */
  path: string;
  header(name: string): string | null | undefined;
  /**
   * Body used for the default fingerprint: string, bytes, a parsed object (JSON-encoded),
   * or a function returning one of those (only called when a key is present).
   */
  body?: unknown;
  /** Framework request passed to `scope()` and `fingerprint()`. */
  raw: Req;
}

/** A response captured from the handler. */
export interface CapturedResponse {
  status: number;
  headers: Headers | Record<string, string | number | string[] | undefined>;
  body: Uint8Array | string | null | undefined;
}

export type IdempotencyDecision =
  | { action: "next" }
  | { action: "respond"; response: StoredResponse; replayed: boolean }
  | {
      action: "proceed";
      key: string;
      /** Store the handler's response (or release the key when it isn't cacheable). */
      complete(response: CapturedResponse): Promise<void>;
      /** Release the key without storing anything, e.g. after a thrown handler. */
      abort(): Promise<void>;
    };
