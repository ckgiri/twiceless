import type { Core } from "../core.js";
import { pathOf, toFetchResponse } from "../util.js";

/** The parts of a Hono `Context` twiceless uses. */
export interface HonoLikeContext {
  req: { raw: Request };
  res: Response;
  error?: unknown;
}

export type HonoMiddleware = (c: any, next: () => Promise<void>) => Promise<Response | void>;

/** Hono middleware. `scope()` and `fingerprint()` receive the Hono context. */
export function honoAdapter(core: Core): HonoMiddleware {
  return async (c: HonoLikeContext, next) => {
    const request = c.req.raw;
    const decision = await core.begin({
      method: request.method,
      path: pathOf(request.url),
      header: (name) => request.headers.get(name),
      body: () => request.clone().arrayBuffer(),
      raw: c,
    });
    if (decision.action === "next") return next();
    if (decision.action === "respond") return toFetchResponse(decision.response, decision.replayed);

    try {
      await next();
    } catch (error) {
      await decision.abort();
      throw error;
    }
    // Hono catches handler errors itself and sets c.error: release the key so a retry can run.
    if (c.error) {
      await decision.abort();
      return;
    }
    const response = c.res;
    try {
      const body = new Uint8Array(await response.clone().arrayBuffer());
      await decision.complete({ status: response.status, headers: response.headers, body });
    } catch {
      await decision.abort().catch(() => {});
    }
  };
}
