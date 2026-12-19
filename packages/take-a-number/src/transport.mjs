// dsh-take-a-number: which client talks to the daemon. Kept free of harness imports so a bare clone can test the choice.
//
// `http` set -> TanHttpClient (the lease API over HTTP: works from a pod with no route to the socket, and is fail-open: an unreachable daemon
// degrades the client to a pass-through, it never throws into a model call). Otherwise -> TanClient (Unix socket, loopback TCP fallback).

/**
 * @param {object} config the resolved plugin config (src/config.mjs)
 * @param {string} instance the instance name this dsh registers with the daemon
 * @param {{TanClient: Function, TanHttpClient: Function}} classes the take-a-number client classes
 * @returns {{client: object, transport: 'http' | 'socket'}}
 */
export function buildClient(config, instance, { TanClient, TanHttpClient }) {
  // dsh cannot inject a per-call header (GenerateOptions has no `headers` field), so it admits by self-identity alone: one request per grant.
  const common = { harness: 'dsh', instance, capability: 'static' };
  if (typeof config.http === 'string' && config.http !== '') {
    return { client: new TanHttpClient({ ...common, url: config.http }), transport: 'http' };
  }
  return { client: new TanClient({ ...common, sock: config.sock, tcp: config.tcp }), transport: 'socket' };
}

/**
 * The daemon's status over HTTP (GET /api/status, the same document the dashboard reads), for the Activity panel: TanHttpClient has no `status()` or `events()`
 * (those are the socket client's). Resolves to the status object, or null when the daemon is unreachable or answers an error: the panel then shows its degraded
 * state, it never throws into dsh.
 * @param {{http: string}} config
 * @param {{token?: string, fetchImpl?: typeof fetch, timeoutMs?: number}} [options]
 * @returns {() => Promise<object|null>}
 */
export function httpStatus(config, { token = '', fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 3000 } = {}) {
  const url = String(config.http).replace(/\/+$/, '') + '/api/status';
  return async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const response = await fetchImpl(url, {
        headers: { accept: 'application/json', ...(token !== '' ? { authorization: `Bearer ${token}` } : {}) },
        signal: controller.signal,
      });
      if (!response.ok) return null;
      const body = await response.json();
      return body !== null && typeof body === 'object' ? body : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * A push channel made of polls, for a transport with no event stream: calls `produce()` every `intervalMs` and hands each non-null result to `cb`.
 * Returns the function that stops it. A producer that throws or hangs does not stop the polling and never overlaps itself.
 */
export function pollEvents(produce, cb, { intervalMs = 2000, setIntervalImpl = setInterval, clearIntervalImpl = clearInterval } = {}) {
  let busy = false;
  const timer = setIntervalImpl(async () => {
    if (busy) return;
    busy = true;
    try {
      const frame = await produce();
      if (frame !== null && frame !== undefined) cb(frame);
    } catch {
      // the next poll tries again
    } finally {
      busy = false;
    }
  }, intervalMs);
  if (typeof timer?.unref === 'function') timer.unref();
  return () => clearIntervalImpl(timer);
}
