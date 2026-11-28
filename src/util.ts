// Runtime-neutral helpers: only Web APIs (TextEncoder, crypto.subtle, btoa/atob), no node: imports.
import type { StoredResponse } from "./types.js";

const encoder = new TextEncoder();

export function utf8(s: string): Uint8Array {
  return encoder.encode(s);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  let length = 0;
  for (const p of parts) length += p.byteLength;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** Normalises a request body to bytes for fingerprinting. Objects are JSON-encoded. */
export function bodyBytes(body: unknown): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array(0);
  if (typeof body === "string") return utf8(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  return utf8(JSON.stringify(body) ?? "");
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data as unknown as BufferSource);
  let hex = "";
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, "0");
  return hex;
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(s: string): Uint8Array {
  const binary = atob(s);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

const strictDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Encodes a body for storage: UTF-8 text stays readable, anything else becomes base64. */
export function encodeBody(body: Uint8Array | string | null | undefined): Pick<StoredResponse, "body" | "encoding"> {
  if (body === null || body === undefined) return { body: "", encoding: "utf8" };
  if (typeof body === "string") return { body, encoding: "utf8" };
  try {
    return { body: strictDecoder.decode(body), encoding: "utf8" };
  } catch {
    return { body: toBase64(body), encoding: "base64" };
  }
}

/** The stored body as a string (text) or bytes (binary). */
export function decodeBody(response: StoredResponse): string | Uint8Array {
  return response.encoding === "base64" ? fromBase64(response.body) : response.body;
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/** Builds a Fetch API Response from a stored one. */
export function toFetchResponse(response: StoredResponse, replayed: boolean): Response {
  const headers = new Headers(response.headers);
  if (replayed) headers.set("Idempotent-Replayed", "true");
  const body = NULL_BODY_STATUS.has(response.status) ? null : decodeBody(response);
  return new Response(body as BodyInit | null, { status: response.status, headers });
}

/** Path plus query string of a URL. */
export function pathOf(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
