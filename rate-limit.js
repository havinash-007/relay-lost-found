/**
 * Fixed-window, in-memory rate limiter. Good enough for a single server instance; a multi-instance
 * deployment should move the counters to a shared store or rely on the platform's limits.
 */

/** Purge expired windows once the table grows past this many clients. */
const SWEEP_THRESHOLD = 10_000;

/**
 * @param {{limit: number, windowMs: number, now?: () => number}} options
 * @returns {(clientKey: string) => {allowed: boolean, retryAfterSeconds: number}}
 */
export function createRateLimiter({ limit, windowMs, now = Date.now }) {
  const windows = new Map();

  function sweep(time) {
    for (const [clientKey, window] of windows) {
      if (window.resetAt <= time) windows.delete(clientKey);
    }
  }

  return clientKey => {
    const time = now();
    if (windows.size > SWEEP_THRESHOLD) sweep(time);
    let window = windows.get(clientKey);
    if (!window || window.resetAt <= time) {
      window = { count: 0, resetAt: time + windowMs };
      windows.set(clientKey, window);
    }
    window.count += 1;
    return {
      allowed: window.count <= limit,
      retryAfterSeconds: Math.max(1, Math.ceil((window.resetAt - time) / 1000))
    };
  };
}
