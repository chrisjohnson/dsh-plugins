// dsh-take-a-number: the Host half.
//
// Owns one TanClient connection to the machine's take-a-number daemon and gates
// every `llm/stream` call: mapped provider routes take a number in their GPU's
// queue, unmapped routes pass through. The daemon is the single source of
// truth for the whole box (every dsh instance, opencode, …), so the panel this
 // plugin serves shows box-wide activity, not just this process.

import { Service } from '@deepseek-ai/cordis';
import { TanClient, TanHttpClient, withLease } from 'take-a-number/client';

import { ConfigError, gates, isEnabled, queueFor, resolveConfig, resolveInstance } from './config.mjs';
import { gatedStream } from './gate.mjs';
import { cleanLabel, sessionLabel } from './label.mjs';
import { buildClient, httpStatus, pollEvents } from './transport.mjs';

const PLUGIN_NAME = 'dsh-take-a-number';
const API_BASE = '/api/takeANumber';
const STREAM_ENDPOINT = 'stream';
const ENDPOINTS = ['snapshot', 'cancelWaiter', 'config'];
const META_MAX_AGE_MS = 10000;
// A session's label is the first thing its human typed, so it settles soon after
// the first turn and then does not change; a rename or a late title provider is
// picked up on the next expiry. A session with nothing to say yet is retried
// sooner, because the first prompt usually lands a moment after the first call.
const LABEL_TTL_MS = 30000;
const LABEL_MISS_TTL_MS = 5000;
const LABEL_CACHE_MAX = 256;

export default class TakeANumber extends Service {
  constructor(ctx, config = {}) {
    super(ctx, 'takeANumber');
    const { config: resolved, warnings } = resolveConfig(config);
    this.log = ctx.logger(PLUGIN_NAME);
    for (const warning of warnings) this.log.warn(warning);
    this.config = resolved;
    this.client = null;
    this.sessionMeta = new Map();
    this.labelCache = new Map();
    this.metaError = null;
    this.metaUpdatedAt = null;
    this.metaInFlight = false;
    this.metaTriedAt = 0;
    this.gateDisposer = null;
    this.started = false;

    ctx.effect(() => {
      void this.start().catch((error) => this.log.error('start failed: %s', String(error?.stack ?? error)));
      return () => this.stop();
    }, `${PLUGIN_NAME}: lifecycle`);
  }

  async start() {
    if (this.started) return;
    this.started = true;
    const instance = resolveInstance(this.config, process.env);
    const { client, transport } = buildClient(this.config, instance, { TanClient, TanHttpClient });
    this.client = client;
    this.transport = transport;
    // TanHttpClient has no status() or events() (the socket client's): the panel reads GET /api/status and polls it.
    this.httpStatus = transport === 'http' ? httpStatus(this.config, { token: process.env.TAN_AUTH_TOKEN ?? '' }) : null;
    this.log.info('take-a-number transport: %s', transport === 'http' ? this.config.http : this.config.sock + ' (tcp ' + this.config.tcp + ')');
    // The socket client reports outages as events; the HTTP client has no events (it degrades silently and retries after a pause).
    if (typeof this.client.on === 'function') {
      this.client.on('degraded', () => this.log.warn('take-a-number daemon unreachable — passing model calls through (fail-open)'));
      this.client.on('restored', () => this.log.info('take-a-number daemon restored — gating resumed'));
    }
    await this.client.connect();
    this.gateDisposer = this.ctx.on(
      'llm/stream',
      (options, next) => gatedStream(
        {
          enabled: this.#gatingEnabled(),
          gated: gates(this.config, options.provider),
          queueId: queueFor(this.config, options.provider),
          client: this.client,
          withLease,
          describe: (sessionId) => this.describe(sessionId),
        },
        options,
        next,
      ),
      { global: true, prepend: true },
    );
    this.#installRoutes();
    await this.refreshSessionMeta();
    this.log.info('applied: instance=%s queues=%s', instance, JSON.stringify(this.config.queues));
  }

  #gatingEnabled() {
    return isEnabled(this.config);
  }

  stop() {
    if (this.gateDisposer !== null) {
      try {
        this.gateDisposer();
      } catch {
        // already detached
      }
      this.gateDisposer = null;
    }
    if (this.client !== null) {
      this.client.close();
      this.client = null;
    }
    this.started = false;
  }

  // ------------------------------------------------------------------ metadata

  #touchMeta() {
    if (this.metaInFlight) return;
    if (Date.now() - this.metaTriedAt < META_MAX_AGE_MS) return;
    this.metaTriedAt = Date.now();
    this.metaInFlight = true;
    void this.refreshSessionMeta()
      .catch(() => {})
      .finally(() => {
        this.metaInFlight = false;
      });
  }

  async refreshSessionMeta() {
    const controller = this.ctx.get('sessionController');
    if (controller === undefined || typeof controller.list !== 'function') return;
    let items = [];
    try {
      const listed = await controller.list({}, AbortSignal.timeout(5000));
      items = listed?.items ?? [];
    } catch (error) {
      this.metaError = String(error?.message ?? error);
      return;
    }
    const next = new Map();
    for (const item of items) {
      next.set(item.sessionId, { title: item.projections?.values?.title ?? null, source: item.projections?.values?.titleSource ?? null });
    }
    this.sessionMeta = next;
    this.metaError = null;
    this.metaUpdatedAt = Date.now();
  }

  /** Session title + current turn for the acquire metadata. */
  describe(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return { sessionTitle: null, turn: null, purpose: null };
    let title = this.sessionMeta.get(sessionId)?.title ?? null;
    let source = this.sessionMeta.get(sessionId)?.source ?? null;
    let turn = null;
    let purpose = null;
    let live = null;
    try {
      live = this.ctx.get('sessions')?.get?.(sessionId) ?? null;
      if (live !== undefined && live !== null) {
        const snapshot = this.ctx.get('sessionTitle')?.get?.(live);
        if (typeof snapshot?.title === 'string' && snapshot.title !== '') {
          title = snapshot.title;
          source = snapshot.source?.kind ?? source;
        }
        // dsh gives `llm/stream` no purpose, so the session is the only thing that
        // can say "this call is a subagent working for someone else".
        const header = live.header ?? null;
        if (header?.origin === 'subagent' || (Number.isInteger(header?.delegationDepth) && header.delegationDepth > 0)) {
          purpose = 'subagent';
        }
      }
      const boundary = this.ctx.get('sessionProjections')?.stateOf?.(live ?? null, 'turnBoundary');
      if (typeof boundary?.lastTurn === 'number' && boundary.lastTurn >= 1) turn = boundary.lastTurn;
    } catch {
      // best effort
    }
    return { sessionTitle: this.#labelFor(sessionId, live, title, source), turn, purpose };
  }

  /**
   * The card label, cached per session: reading the session log is the only
   * expensive part and it runs on the model-call path.
   */
  #labelFor(sessionId, live, title, source) {
    const now = Date.now();
    const cached = this.labelCache.get(sessionId);
    const ttl = cached?.label === null || cached?.label === undefined ? LABEL_MISS_TTL_MS : LABEL_TTL_MS;
    if (cached !== undefined && now - cached.at < ttl) return cached.label;
    let events = null;
    if (live !== null && live !== undefined && typeof live.snapshotEvents === 'function') {
      try {
        events = live.snapshotEvents();
      } catch {
        events = null;
      }
    }
    let label = null;
    try {
      label = sessionLabel({ title, source, events });
    } catch {
      label = cleanLabel(title);
    }
    if (this.labelCache.size >= LABEL_CACHE_MAX) {
      for (const [key, entry] of this.labelCache) if (now - entry.at > LABEL_TTL_MS) this.labelCache.delete(key);
    }
    this.labelCache.set(sessionId, { label, at: now });
    return label;
  }

  // -------------------------------------------------------------------- panel

  async snapshot() {
    this.#touchMeta();
    const status = this.httpStatus !== null && this.httpStatus !== undefined ? await this.httpStatus() : await this.client?.status?.();
    if (status === null || status === undefined) {
      return {
        ok: false,
        asOf: Date.now(),
        totals: { active: 0, waiting: 0 },
        queues: [],
        identities: [],
        degraded: true,
        metadata: { sessions: this.sessionMeta.size, updatedAt: this.metaUpdatedAt, error: this.metaError },
      };
    }
    return {
      ok: true,
      asOf: status.asOf,
      version: status.version,
      uptimeMs: status.uptimeMs,
      totals: status.totals,
      queues: status.queues,
      identities: status.identities,
      degraded: false,
      metadata: { sessions: this.sessionMeta.size, updatedAt: this.metaUpdatedAt, error: this.metaError },
    };
  }

  async cancelWaiter(waiterId) {
    return { cancelled: (await this.client?.cancel?.(waiterId))?.cancelled === true };
  }

  /** Browser-facing config: the dashboard URL the Activity panel iframes. */
  browserConfig() {
    return { dashboardUrl: this.config.dashboardUrl };
  }

  // -------------------------------------------------------------------- routes

  #installRoutes() {
    this.ctx.inject(['connection'], (scope) => {
      const connection = scope.connection;
      if (connection === undefined || connection === null) {
        this.log.error('connection service is missing; the take-a-number panel stays unavailable');
        return;
      }
      const handler = async (endpoint, payload) => {
        const p = payload !== null && typeof payload === 'object' ? payload : {};
        try {
          switch (endpoint) {
            case 'snapshot':
              return { ok: true, value: await this.snapshot() };
            case 'cancelWaiter':
              if (typeof p.waiterId !== 'string') return { ok: false, error: { code: 'bad_request', message: 'waiterId is required', details: {} } };
              return { ok: true, value: await this.cancelWaiter(p.waiterId) };
            case 'config':
              return { ok: true, value: this.browserConfig() };
            default:
              return { ok: false, error: { code: 'unknown_endpoint', message: `unknown endpoint ${endpoint}`, details: {} } };
          }
        } catch (error) {
          return { ok: false, error: { code: error?.code ?? 'internal', message: String(error?.message ?? error), details: {} } };
        }
      };
      const apiFetch = (endpoint) => async (request) => {
        let body;
        try {
          body = await request.json();
        } catch {
          body = {};
        }
        const envelope = body && typeof body === 'object' && body.type === 'client-request' && typeof body.rpcId === 'string' ? body : null;
        const result = await handler(endpoint, envelope ? envelope.payload : body);
        const response = envelope ? { type: 'server-response', rpcId: envelope.rpcId, result } : result;
        return Response.json(response, { headers: { 'cache-control': 'no-store' } });
      };
      connection.fetch.register({
        path: `${API_BASE}/${STREAM_ENDPOINT}`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: async (request) => this.#openStream(request),
      });
      for (const endpoint of ENDPOINTS) {
        connection.fetch.register({
          path: `${API_BASE}/${endpoint}`,
          methods: ['POST'],
          requestBody: 'buffered',
          fetch: apiFetch(endpoint),
        });
      }
    });
  }

  /**
   * The push channel: the daemon's NDJSON status stream, re-served to the
   * browser. The host holds the daemon subscription only while a panel is
   * listening.
   */
  #openStream(request) {
    const encoder = new TextEncoder();
    let unsubscribe = null;
    let clientSub = null;
    const stop = () => {
      if (clientSub !== null) {
        try {
          clientSub();
        } catch {
          // already gone
        }
        clientSub = null;
      }
      unsubscribe = null;
    };
    const body = new ReadableStream({
      start: (controller) => {
        const push = (frame) => {
          if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
          controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
        };
        try {
          clientSub = this.httpStatus
            ? pollEvents(() => this.snapshot(), (frame) => push(frame))
            : this.client?.events((frame) => push(frame));
        } catch {
          clientSub = null;
        }
        // Seed the panel immediately so the first paint is current.
        void this.snapshot().then((snap) => push(snap));
        request.signal?.addEventListener('abort', () => {
          stop();
          try {
            controller.close();
          } catch {
            // already closed
          }
        }, { once: true });
      },
      cancel: stop,
    });
    return new Response(body, {
      headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' },
    });
  }
}

export { ConfigError, gates, queueFor, deriveInstance, resolveInstance } from './config.mjs';
export { KIND_MAP, kindFor, composeDescription } from './gate.mjs';
export { cleanLabel, labelFromText, labelFromEvents, sessionLabel } from './label.mjs';
