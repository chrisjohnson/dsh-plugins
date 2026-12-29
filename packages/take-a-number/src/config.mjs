// dsh-take-a-number: configuration defaults and strict validation.
//
// The plugin maps dsh provider routes onto take-a-number queues. The daemon
// (one per machine) owns the queues; this plugin only decides which of its
// model calls go through which queue. A provider with no mapping passes
// through un-gated — same as an unmapped model on the daemon.

export const DEFAULT_CONFIG = {
  /** When false the gate is inert (useful for rollout). */
  enabled: true,
  /** UDS path of the take-a-number daemon. // verify-allow: no-deployment-leaks */
  sock: '/run/take-a-number/tan.sock',
  /** TCP fallback of the take-a-number daemon (loopback only). // verify-allow: no-deployment-leaks */
  tcp: '127.0.0.1:4100',
  /**
   * Base URL of the daemon's HTTP lease API (for a harness that cannot reach the Unix socket or a loopback port, for example in a pod).
   * Empty (the default) keeps the socket/TCP client. When set, `sock` and `tcp` are not used. The bearer token, if the daemon needs one,
   * is read from the environment (TAN_AUTH_TOKEN), never from this file.
   */
  http: '',
  /** `{provider, queue}` entries: which take-a-number queue a provider route uses. */
  queues: [],
  /**
   * Public URL of the standard take-a-number dashboard (served by the daemon,
   * fronted by Caddy). The Activity panel iframes this instead of re-rendering
   * the queue itself. Empty = the panel shows a plain link fallback.
   */
  dashboardUrl: '',
  /**
   * This instance's name in the daemon's identity `dsh/<instance>#<pid>@<host>`,
   * overriding what `deriveInstance` reads off `DSH_HOME`. It must equal the
   * `x-tan-client` header of the provider routes: the admission proxy claims a
   * held lease by that name, and a header naming anything else misses the lease
   * and queues the call a second time under the proxy's own identity.
   */
  instance: '',
};

const TOP_LEVEL = new Set(Object.keys(DEFAULT_CONFIG));
const QUEUE_KEYS = new Set(['provider', 'queue']);

// An instance name goes into the daemon's identity string and into the proxy's
// lease lookup, so it stays a plain token: no `#`, `@`, `/` or whitespace.
const INSTANCE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

export class ConfigError extends Error {
  constructor(message, path) {
    super(path === undefined ? message : `${path}: ${message}`);
    this.name = 'ConfigError';
    this.code = 'TAKE_A_NUMBER_CONFIG_INVALID';
    this.path = path;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';

function clone(value) {
  if (Array.isArray(value)) return value.map(clone);
  if (isObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = clone(item);
    return out;
  }
  return value;
}

/**
 * Merge a deployment config over the defaults and validate it.
 * Unknown keys warn; wrong types and duplicate providers refuse the boot.
 * Environment overrides (TAN_SOCK, TAN_TCP, TAN_HTTP) are applied before deployment
 * config so the deployment wins.
 */
export function resolveConfig(input = {}, env = process.env) {
  if (input === null || input === undefined) input = {};
  if (!isObject(input)) throw new ConfigError('config must be an object');
  const warnings = [];
  for (const key of Object.keys(input)) {
    if (!TOP_LEVEL.has(key)) warnings.push(`unknown config key "${key}" (ignored)`);
  }
  const config = { ...clone(DEFAULT_CONFIG), ...clone(input) };

  if (typeof config.enabled !== 'boolean') throw new ConfigError('must be a boolean', 'enabled');
  if (!isNonEmptyString(config.sock)) throw new ConfigError('must be a non-empty string', 'sock');
  if (!isNonEmptyString(config.tcp)) throw new ConfigError('must be a non-empty string', 'tcp');
  if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(config.tcp)) {
    throw new ConfigError('must be a loopback address (127.0.0.1[:port] or localhost[:port])', 'tcp');
  }
  if (typeof config.http !== 'string') throw new ConfigError('must be a string', 'http');
  if (config.http !== '' && !/^https?:\/\/[^\s/]+(\/\S*)?$/.test(config.http)) throw new ConfigError('must be an http(s) URL', 'http');
  if (!Array.isArray(config.queues)) throw new ConfigError('must be an array', 'queues');
  if (typeof config.dashboardUrl !== 'string') throw new ConfigError('must be a string', 'dashboardUrl');
  if (config.dashboardUrl !== '' && !/^https?:\/\/\S+$/.test(config.dashboardUrl)) {
    throw new ConfigError('must be an http(s) URL', 'dashboardUrl');
  }
  if (typeof config.instance !== 'string') throw new ConfigError('must be a string', 'instance');
  config.instance = config.instance.trim();
  if (config.instance !== '' && !INSTANCE_PATTERN.test(config.instance)) {
    throw new ConfigError('must be a single token of letters, digits, ".", "_" or "-" (it is the identity name the admission proxy matches)', 'instance');
  }

  const seen = new Set();
  config.queues = config.queues.map((entry, index) => {
    const at = `queues[${index}]`;
    if (!isObject(entry)) throw new ConfigError('must be an object', at);
    for (const key of Object.keys(entry)) {
      if (!QUEUE_KEYS.has(key)) throw new ConfigError(`unknown key "${key}"`, at);
    }
    if (!isNonEmptyString(entry.provider)) throw new ConfigError('provider must be a non-empty string', at);
    // `queue` is optional: an entry that names only a provider gates it and lets
    // the daemon pick the queue, which is what a routed model alias needs (the
    // daemon resolves the alias to a candidate before admission, so the queue is
    // the candidate's, not something this file can know).
    if (entry.queue !== undefined && !isNonEmptyString(entry.queue)) throw new ConfigError('queue must be a non-empty string', at);
    if (seen.has(entry.provider)) throw new ConfigError(`duplicate provider "${entry.provider}"`, at);
    seen.add(entry.provider);
    return entry.queue === undefined ? { provider: entry.provider } : { provider: entry.provider, queue: entry.queue };
  });

  // Environment overrides, then the deployment config (already merged in).
  if (isNonEmptyString(env.TAN_SOCK)) config.sock = env.TAN_SOCK;
  if (isNonEmptyString(env.TAN_TCP)) config.tcp = env.TAN_TCP;
  if (isNonEmptyString(env.TAN_HTTP)) {
    if (!/^https?:\/\/[^\s/]+(\/\S*)?$/.test(env.TAN_HTTP)) throw new ConfigError('TAN_HTTP must be an http(s) URL', 'http');
    config.http = env.TAN_HTTP;
  }

  return { config, warnings };
}

/** The take-a-number queue for one provider route, or null (pass-through). */
export function queueFor(config, provider) {
  const entry = config.queues.find((item) => item.provider === provider);
  return entry?.queue ?? null;
}

/**
 * Whether one provider route is gated at all. Distinct from `queueFor`: a route
 * can be gated with no queue named here, because the daemon decides the queue of
 * a routed alias from the model it resolves to.
 */
export function gates(config, provider) {
  return config.queues.some((item) => item.provider === provider);
}

/**
 * When false the whole mechanism is inert. This exists so the plugin can be
 * mounted and inspected before it is allowed to gate production traffic.
 */
export function isEnabled(config) {
  return config.enabled !== false;
}

/**
 * This dsh instance's identity, for the daemon's per-process leases.
 * A lab instance (DSH_HOME under a `dsh-lab/<name>` root) reports as
 * `lab-<name>`; the production instance reports as `web`.
 */
export function deriveInstance(env = process.env) {
  const home = typeof env.DSH_HOME === 'string' ? env.DSH_HOME : '';
  const match = /\/dsh-lab\/([^/]+)\//.exec(home);
  if (match) return `lab-${match[1]}`;
  return 'web';
}

/**
 * The name this process registers with the daemon: the `instance` config, else
 * `TAN_INSTANCE`, else what `deriveInstance` reads off `DSH_HOME`. A profile that
 * is not the web one (the ACP profile T3 Code drives, for example) has to say so
 * here — deriving from `DSH_HOME` alone calls every instance `web`, and the
 * daemon's cards then cannot tell two harnesses apart.
 */
export function resolveInstance(config = {}, env = process.env) {
  const fromConfig = typeof config.instance === 'string' ? config.instance.trim() : '';
  if (fromConfig !== '') return fromConfig;
  const fromEnv = typeof env.TAN_INSTANCE === 'string' ? env.TAN_INSTANCE.trim() : '';
  if (fromEnv !== '') return fromEnv;
  return deriveInstance(env);
}
