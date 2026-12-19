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
