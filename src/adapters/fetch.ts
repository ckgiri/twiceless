import type { Core } from "../core.js";
import { pathOf, toFetchResponse } from "../util.js";

/**
 * Wraps a Fetch API handler `(request, ...rest) => Response` (Next.js route handlers,
 * Cloudflare Workers, Bun, Deno). Extra arguments such as `env`/`ctx` are passed through.
 */
export function fetchAdapter<R extends Request, A extends unknown[]>(
  core: Core,
  handler: (request: R, ...rest: A) => Response | Promise<Response>,
): (request: R, ...rest: A) => Promise<Response> {
  return async (request, ...rest) => {
    const decision = await core.begin({
      method: request.method,
      path: pathOf(request.url),
      header: (name) => request.headers.get(name),
      // Read a clone so the handler can still read the body.
      body: () => request.clone().arrayBuffer(),
      raw: request,
    });
    if (decision.action === "next") return handler(request, ...rest);
    if (decision.action === "respond") return toFetchResponse(decision.response, decision.replayed);

    let response: Response;
    try {
      response = await handler(request, ...rest);
    } catch (error) {
      await decision.abort();
      throw error;
    }
    try {
      const body = new Uint8Array(await response.clone().arrayBuffer());
      await decision.complete({ status: response.status, headers: response.headers, body });
    } catch {
      await decision.abort().catch(() => {});
    }
    return response;
  };
}
