export interface DedupeOptions<A extends unknown[]> {
  /** Key for a call. Calls with the same key share one in-flight promise. Default: `JSON.stringify(args)`. */
  key?: (...args: A) => string;
}

/**
 * Wraps an async function so concurrent calls with the same key share one in-flight promise.
 * Nothing is cached: once the promise settles, the next call runs the function again.
 */
export function dedupe<A extends unknown[], R>(
  fn: (...args: A) => R | Promise<R>,
  options: DedupeOptions<A> = {},
): (...args: A) => Promise<R> {
  const keyOf = options.key ?? ((...args: A) => JSON.stringify(args));
  const inFlight = new Map<string, Promise<R>>();
  return (...args: A) => {
    const key = keyOf(...args);
    const existing = inFlight.get(key);
    if (existing) return existing;
    // Start fn on the next microtask so even a synchronous throw is registered and cleaned up like a rejection.
    const promise = Promise.resolve()
      .then(() => fn(...args))
      .finally(() => {
        if (inFlight.get(key) === promise) inFlight.delete(key);
      });
    inFlight.set(key, promise);
    return promise;
  };
}
