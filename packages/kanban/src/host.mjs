// dsh-kanban: the Host half.
//
// Owns the SQLite board, the scheduler, the role sessions, the HTTP surface and
// the config lifecycle. Every decision lives in a testable module; this file is
// the wiring: services in, routes out.

import { AsyncLocalStorage } from 'node:async_hooks';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineTool } from '@deepseek-ai/dsh-tools';

import { resolveConfig } from './config.mjs';
import { applyRoutes, prepareRoutes, staleEffortWarnings } from './routing.mjs';
import { KanbanStore, WRITE_MODES } from './store.mjs';
import { appendAcceptance, editTicket, replaceAcceptance, startedFailure } from './edit.mjs';
import { openDatabase } from './db.mjs';
import { SessionDriver } from './dispatch.mjs';
import { Engine } from './engine.mjs';
import { KanbanOrchestrator, TOOL_OUTPUT } from './orchestrator-host.mjs';
import { MANAGEMENT_TOOL_NAMES, MANAGEMENT_TOOL_SPECS, runManagementTool, MESSAGE_MODES, pendingQuestionFacts } from './orchestrator.mjs';
import { applyManagementToolVisibility, managementActor, managementToolWhen } from './agent-tools.mjs';
import { questionIdsFromCallArgs, validateQuestionAnswers } from './questions.mjs';
import { hashText, loadPrompts, shortHash } from './prompts.mjs';
import { TICKET_COLUMNS, SPAN_COLUMNS, USAGE_COLUMNS, toCsv, toJsonl, usageRows } from './export.mjs';
import { canMarkDone, canRerunReview } from './lifecycle.mjs';
import { attentionFacts } from './attention.mjs';
import { isQuestionPark, planRevisionState } from './recovery.mjs';
import { startPlanning } from './planning.mjs';
import { moveToColumn, startBuild } from './build.mjs';
import { presetDisplayName } from './preset-labels.mjs';
import { placement } from './ordering.mjs';
import { phaseSessions } from './board-view.mjs';
import { compactBoard, createBoardSnapshots, derivedFacts, digest, stableJson } from './board-snapshot.mjs';
import { BoardFeed } from './feed.mjs';
import { ALLOWED_MEDIA_TYPES, describeBodyImages, listTokens, prepareBodyImages, readImageFromStore, resolveAttachments } from './images.mjs';
import { createWorktree, isGitCheckout } from './worktrees.mjs';

const PLUGIN_NAME = 'dsh-kanban';
const API_BASE = '/api/kanban';
const STREAM_ENDPOINT = 'stream';
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

const ENDPOINTS = [
  'board',
  'workspaces',
  'ticket',
  'create',
  'update',
  'move',
  'resolve',
  'action',
  'reorder',
  'export',
  'analytics',
  'config',
  'setRoutes',
  'capabilities',
  'worktree',
  'events',
  'sessionInfo',
  'readImage',
  'orchestrator',
  'orchestratorSetPaused',
  'orchestratorDetach',
  'setWipCap',
  // KAN-94: the two things a person does on the ticket page while a ticket is
  // running — say something to its session, and answer what that session is
  // waiting on — now reachable by a caller that is not the page.
  'message',
  'answerQuestion',
];

const message = (error) => (error && error.message ? error.message : String(error));
const fail = (code, text, details = {}) => ({ ok: false, error: { code, message: text, details } });

export default async function kanban(ctx, config = {}) {
  // `AgentToolRegistry` exists only on dsh >= 0.3.0, and on 0.2.x the `@deepseek-ai/dsh-tools/pipeline`
  // subpath is not even exported, so a static import (named or namespace) would fail the whole module at
  // link time on the 0.2.x hosts the declared peer range still admits. A dynamic import that falls back to
  // an empty namespace means "legacy registration below".
  const toolPipeline = await import('@deepseek-ai/dsh-tools/pipeline').catch(() => ({}));
  const log = ctx.logger(PLUGIN_NAME);
  const { config: initial, warnings } = resolveConfig(config);
  for (const warning of warnings) log.warn(warning);
  const configHash = shortHash(hashText(JSON.stringify(initial)));

  const dshHome = process.env.DSH_HOME ?? process.env.DSH_HOME_DIR ?? join(homedir(), '.dsh');
  const dbPath = initial.dbPath ?? join(dshHome, 'kanban', 'kanban.db');
  const promptsDir = initial.promptsDir === null ? join(PACKAGE_DIR, 'prompts') : isAbsolute(initial.promptsDir) ? initial.promptsDir : resolve(process.cwd(), initial.promptsDir);

  // Per-run config snapshot: a reload must not change the rules of a run that
  // already started. ALS makes the snapshot flow through every async step
  // without threading a parameter through the engine.
  const als = new AsyncLocalStorage();
  let live = initial;
  let prompts = await loadPrompts(initial, PACKAGE_DIR);
  const getConfig = () => als.getStore() ?? live;
  const getPrompts = () => als.getStore()?.__prompts ?? prompts;

  const llm = ctx.get('llm');
  if (llm === undefined || llm === null) {
    throw new Error('dsh-kanban needs the host LLM service (ctx.llm); every model call routes through it');
  }

  // ---- boot validation: refuse to run a route the host does not offer ------
  await validateRoutes(initial, llm, log);

  const db = openDatabase(dbPath);
  // Set once the push channel exists; a committed event asks it to check soon.
  const boardFeedRef = { current: null };
  // Set just below, as soon as the engine exists: every committed board event
  // is offered to the orchestrator's digest feed, which decides what to keep.
  const orchestratorRef = { current: null };
  const store = new KanbanStore(db, {
    onEvent: (event) => {
      if (process.env.DSH_KANBAN_DEBUG === '1') log.info('event %s %s', event.kind, event.ticketId ?? '-');
      boardFeedRef.current?.notify();
      orchestratorRef.current?.ingest(event);
    },
  });

  // The durable image bytes ride in DSH core's content-addressed attachment
  // store; the ticket body only carries `kanban-image:<id>` refs (src/images.mjs).
  // Looked up lazily so a profile without the service still boots and only an
  // actual image write says anything about it.
  const attachments = () => resolveAttachments(ctx);

  const driver = new SessionDriver({
    ctx,
    log,
    getConfig,
    store,
  });
  const engine = new Engine({ ctx, store, driver, getConfig, getPrompts, log });
  engine.configHash = configHash;
  engine.runInConfig = (snapshot, fn) => als.run({ ...snapshot, __prompts: prompts }, fn);

  const engineRef = { current: engine };
  const reloadState = { lastJson: null, timer: null };

  // KAN-77: the last workspace a ticket was created with, remembered for the life
  // of the process and handed to the New-ticket form through `capabilities` so the
  // next one opens pointed at the same place. Deliberately not persisted and not
  // configurable: it is a convenience, and a restart starts it blank again. Only a
  // create with a non-empty workspace updates it — an edit never does, and neither
  // does a create that left the field empty (that one means "engine default").
  let lastWorkspace = null;

  // KAN-60: the permanent orchestrator session. It rides the engine's lifetime
  // because it is the engine's counterpart — it watches what the engine does and
  // pushes the tickets the engine left stuck.
  orchestratorRef.current = new KanbanOrchestrator({
    ctx,
    store,
    engine,
    driver,
    getConfig,
    getPrompts,
    log,
  });

  ctx.effect(() => {
    engineRef.current.start();
    orchestratorRef.current?.start();
    return () => {
      orchestratorRef.current?.stop();
      engineRef.current.stop();
    };
  }, `${PLUGIN_NAME}: engine`);

  // ---- the management tools on every session that is not the board's own -----
  //
  // KAN-81: the five ticket-management tools the permanent orchestrator has
  // always had — read the board, read one ticket, file one, fix one nothing has
  // started, discard one with a reason — are registered globally, so any
  // interactive session can put work it discovers onto the board instead of
  // mentioning it in a chat nobody files a ticket from.
  //
  // Three things make this safe rather than a wide-open write surface:
  //
  //   - The specs are the orchestrator's own, imported not copied, so the same
  //     guards refuse a blank discard reason or an empty title here as there, and
  //     the same store/engine paths apply the same pristine lock and the same
  //     WIP rules. `runManagementTool` differs from `runOrchestratorTool` only in
  //     ignoring the orchestrator's paused flag: pausing the engine's driver is
  //     not a reason the board must go unread to everyone else.
  //   - A session the board already owns is never offered the five (src/
  //     agent-tools.mjs) — a planner or build session must not edit or discard
  //     the card it is working. On dsh >= 0.3.0 that exclusion is a per-agent
  //     tool set (`AgentToolRegistry.set`): the tools live in a registry only
  //     the offered agents are given, decided at `agent/created`, re-decided
  //     whenever the board writes a session row, and swept over the agents that
  //     existed before this wiring loaded. On a 0.2.x host inside the declared
  //     peer range the same decision rides the removed step-time `when` option.
  //     The orchestrator session itself is unaffected: its scoped registration
  //     shadows the shared one for its own scope.
  //   - Writes are credited to the calling session (`agent:<id>`), so the
  //     ticket's event log says who did it.
  //
  // `agentManagementTools: false` in the deployment's row is the kill switch; it
  // is read once at composition, so flipping it takes effect on the next boot.
  ctx.inject(['tools'], (toolScope) => {
    if (getConfig().agentManagementTools === false) return;
    const tools = toolScope?.tools;
    if (tools === undefined || tools === null) {
      log.error('tools service is missing; the board management tools cannot be registered');
      return;
    }
    const defineManagementTool = (spec) => defineTool({
      name: spec.name,
      description: spec.description,
      parameters: spec.parameters,
      output: TOOL_OUTPUT,
      execute: async (args, exec) => {
        const orchestrator = orchestratorRef.current;
        if (orchestrator === null || orchestrator === undefined) {
          throw new Error('dsh-kanban is not mounted, so the board cannot be read');
        }
        return runManagementTool(spec.name, args ?? {}, orchestrator.managementApi(managementActor(exec?.agent)));
      },
    });
    const AgentToolRegistry = toolPipeline.AgentToolRegistry;
    if (typeof AgentToolRegistry === 'function') {
      // dsh >= 0.3.0: `register(tool, { when })` is gone; the per-agent tool
      // set is `AgentToolRegistry` (dsh-tools/pipeline). An agent sees the
      // five only after being given them, so the default is hidden and every
      // offer is an explicit decision — the same question the `when` used to
      // ask per step, asked when the answer can change instead.
      const registry = new AgentToolRegistry();
      for (const spec of MANAGEMENT_TOOL_SPECS) {
        ctx.effect(() => registry.register(defineManagementTool(spec)), `${PLUGIN_NAME}: agent tool ${spec.name}`);
      }
      // Included after registration, so a name conflict fails this service at
      // load rather than shadowing silently (the plan-mode registry's own rule).
      ctx.effect(() => tools.include(registry), `${PLUGIN_NAME}: agent tool registry`);
      const apply = (agent) => applyManagementToolVisibility({ registry, store, agent, names: MANAGEMENT_TOOL_NAMES, log });
      ctx.effect(() => {
        // Agents that existed before this wiring loaded get no creation event.
        for (const agent of ctx.get('agents')?.list?.() ?? []) apply(agent);
        return ctx.on('agent/created', (payload) => {
          apply(payload?.agent);
        });
      }, `${PLUGIN_NAME}: agent tool gating`);
      // Ownership can be established after `agent/created`: the engine writes
      // the session row once the role session exists, and a person can attach
      // a live session from the ticket page. Re-decide on every row write, so
      // neither path leaves a board session holding its own ticket's tools.
      ctx.effect(() => store.onSessionAttached((sessionId) => {
        apply(ctx.get('agents')?.get?.(sessionId));
      }), `${PLUGIN_NAME}: agent tool ownership watch`);
      log.info('registered %d board management tools, offered per agent (AgentToolRegistry gating)', MANAGEMENT_TOOL_SPECS.length);
      return;
    }
    // A host older than 0.3.0 (still inside the declared peer range): the
    // legacy step-time `when` option, exactly the registration this package
    // shipped before. `managementToolWhen` asks the same decision as above.
    const when = managementToolWhen(store);
    for (const spec of MANAGEMENT_TOOL_SPECS) {
      ctx.effect(
        () => tools.register(defineManagementTool(spec), { when }),
        `${PLUGIN_NAME}: agent tool ${spec.name}`,
      );
    }
    log.info('registered %d board management tools for every non-board session (legacy when gating)', MANAGEMENT_TOOL_SPECS.length);
  }, `${PLUGIN_NAME}: agent management tools`);

  // ---- config reload (atomic, validated, never half-applied) ---------------
  const configEditor = ctx.get('configEditor');
  if (configEditor !== undefined) {
    const tryReload = async () => {
      try {
        const rows = configEditor.configuration();
        const row = rows.find((item) => item.entry?.id === 'kanban');
        if (row === undefined) return;
        const json = JSON.stringify(row.override ?? {});
        if (reloadState.lastJson === null) {
          reloadState.lastJson = json;
          return;
        }
        if (json === reloadState.lastJson) return;
        const next = resolveConfig(row.override ?? {});
        for (const warning of next.warnings) log.warn(warning);
        const nextPrompts = await loadPrompts(next.config, PACKAGE_DIR);
        await validateRoutes(next.config, llm, log);
        live = next.config;
        prompts = nextPrompts;
        engineRef.current.configHash = shortHash(hashText(JSON.stringify(next.config)));
        reloadState.lastJson = json;
        try {
          orchestratorRef.current?.reconcile();
        } catch (error) {
          log.warn('config reload: orchestrator reconcile failed: %s', message(error));
        }
        log.info('config reloaded atomically (%d key(s))', Object.keys(next.config).length);
      } catch (error) {
        // Keep the previous config; never half-apply an invalid one.
        log.error('config reload rejected, keeping the previous config: %s', message(error));
      }
    };
    const timer = setInterval(() => void tryReload(), 5000);
    if (typeof timer.unref === 'function') timer.unref();
    reloadState.timer = timer;
    ctx.effect(() => () => clearInterval(timer), `${PLUGIN_NAME}: config watch`);
  }

  // ---- HTTP surface --------------------------------------------------------
  ctx.inject(['connection'], (scope) => {
    const connection = scope.connection;
    if (connection === undefined || connection === null) {
      log.error('connection service is missing; the board UI cannot reach the Host');
      return;
    }

    const requireTicket = (id) => {
      const ticket = store.getTicket(id);
      if (ticket === undefined) throw Object.assign(new Error('no such ticket'), { status: 'not_found' });
      return ticket;
    };

    /**
     * A human retry is a fresh budget, not one more round of a budget the engine
     * already spent. Both retry endpoints share the engine's one path so the
     * reset cannot be forgotten by one of them.
     */
    const retryWithFreshBudget = (ticket, { instruction, patch } = {}) =>
      engineRef.current.retry(ticket, { instruction, patch });

    /**
     * The human recovery actions both endpoints accept: close a ticket whose work
     * happened outside the engine, resume a parked one at review, and ask the
     * plan session for a revised plan. Returns undefined for any other action so
     * the caller keeps its own routing.
     */
    const recoveryAction = async (ticket, action, p) => {
      if (action === 'markDone') {
        const updated = await engineRef.current.markDone(ticket.id, typeof p.reason === 'string' ? p.reason : '');
        return { ok: true, value: { ticket: updated } };
      }
      if (action === 'rerunReview') {
        const updated = await engineRef.current.rerunReview(ticket.id, typeof p.instruction === 'string' ? p.instruction : '');
        return { ok: true, value: { ticket: updated } };
      }
      if (action === 'revisePlan') {
        const started = await engineRef.current.revisePlan(ticket.id, typeof p.instruction === 'string' ? p.instruction : '');
        return { ok: true, value: { ticket: started.ticket } };
      }
      return undefined;
    };

    /**
     * True while any session of this ticket is paused mid-turn on an unanswered
     * ask_user_question — in any phase, on an engine- or a human-driven turn
     * (KAN-17 generalized what used to be a plan-phase-only waiter scan).
     */
    const isAwaitingUser = (ticket) => driver.isAwaitingQuestion(ticket.id);

    /** True while any session of this ticket sits on an unanswered approval prompt (KAN-17). */
    const isAwaitingApproval = (ticket) => driver.isAwaitingApproval(ticket.id);

    /** The card-level visual status: attention | active | idle. Never a column. */
    const statusOf = (ticket) => attentionFacts(ticket, { engine, driver }).status;

    /** The facts a card shows that no ticket column holds: phase path, working time, attempt wording, jump target. */
    const derived = (ticket, telemetry, now) => derivedFacts(ticket, telemetry, now, { driver });

    // The board is built by one module (src/board-snapshot.mjs) for the RPC and
    // the push channel alike, so both always say the same thing. The WIP block
    // rides with it: the cap is one cheap read, and the occupancy and queue are
    // worked out from the ticket rows the board already has.
    const snapshots = createBoardSnapshots({
      store,
      driver,
      engine,
      orchestratorPaused: () => store.isOrchestratorPaused(),
      wipCap: () => engine.wip.cap(),
    });
    const feed = new BoardFeed({ token: snapshots.token, build: snapshots.build });
    boardFeedRef.current = feed;
    ctx.effect(() => () => {
      boardFeedRef.current = null;
      feed.close();
    }, `${PLUGIN_NAME}: board feed`);

    /** A board answer: the whole board, or, when the caller already holds this exact state, a one-line "unchanged". */
    const boardAnswer = (p) => {
      if (typeof p.since === 'string' && p.since !== '') {
        const current = snapshots.token();
        if (current === p.since) return { unchanged: true, token: current };
      }
      const snapshot = snapshots.build();
      const body = p.compact === true ? compactBoard(snapshot.board) : snapshot.board;
      return { ...body, seq: snapshot.seq, boot: snapshot.boot, token: snapshot.token, asOf: snapshot.asOf };
    };

    const detail = (id, { withEvents = true } = {}) => {
      const ticket = requireTicket(id);
      const spans = store.listSpans(ticket.id);
      const events = store.listEvents(ticket.id, { limit: 300 });
      // Artifact bodies ride only inside the timeline steps they belong to.
      const artifacts = store.listArtifactsWithContent(ticket.id, { limit: 40 });
      const plan = store.latestArtifact(ticket.id, 'plan');
      const review = store.latestArtifact(ticket.id, 'review');
      const verification = store.latestArtifact(ticket.id, 'verification');
      const awaitingQuestion = isAwaitingUser(ticket);
      const parkedOnQuestion = isQuestionPark(ticket.needsAttentionReason);
      const awaitingApproval = isAwaitingApproval(ticket);
      // KAN-17: the session holding the pending ask, so the detail can open the
      // prompt itself. The verify-phase fallback below stays: a parked approval
      // has no in-flight wait, and its panel still opens the build session.
      const pendingWait = driver.humanWaitSession(ticket.id);
      // `editable` is the lock the client renders: the pencil is dead the moment
      // any engine has touched the ticket (see store.isEditable).
      const editable = store.isEditableTicket(ticket);
      const sessions = store.listSessions(ticket.id);
      const conditions = store.listConditions(ticket.id);
      const value = {
        ticket: {
          ...(awaitingQuestion && !ticket.needsAttentionReason
            ? { ...ticket, needsAttentionReason: 'Waiting on your answer' }
            : ticket),
          editable,
          ...derived(ticket, store.boardTelemetry(ticket.id).get(ticket.id), Date.now()),
        },
        // Where each progress step opens: plan -> the latest plan session,
        // implement / review / approval -> the build session.
        phaseSessions: phaseSessions(sessions),
        // KAN-31: the client used to render "5 / 3" because it had the attempt
        // count and a hard-coded cap. The cap is configuration; the detail payload
        // is where the client can read the one the engine is actually enforcing.
        maxAttempts: getConfig().maxAttempts,
        awaitingQuestion,
        parkedOnQuestion,
        // KAN-98: the question behind the boolean, in the same shape the
        // orchestrator's reads and the board cards use — ids included, so an
        // outside caller can answer it with `answerQuestion` without opening the
        // session. Built from the stored row, not the display-patched copy above:
        // that patch writes a synthetic wait reason for a live ask, and a park
        // read must only fire on a park the engine actually wrote.
        pendingQuestion: pendingQuestionFacts(ticket, driver.pendingQuestionFor(ticket.id) ?? null),
        awaitingApproval,
        status: statusOf(ticket),
        // What the human may do right now. The engine owns every rule; the
        // client only draws the buttons these name.
        actions: {
          markDone: canMarkDone(ticket).ok,
          rerunReview: canRerunReview(ticket, { hasConditions: conditions.length > 0 }).ok,
          revisePlan: engine.planRevisionBlock(ticket) === null,
        },
        planRevision: planRevisionState(events),
        // Approval runs inside the build session, so the session the panel opens
        // while a ticket waits is that same one. The field name is the client's
        // contract and stays.
        approvalSessionId: pendingWait?.sessionId
          ?? (ticket.phase === 'verify' ? (driver.liveTicketSession(ticket.id, 'build') ?? null) : null)
          ?? (parkedOnQuestion ? (driver.liveTicketSession(ticket.id, ticket.phase === 'plan' ? 'plan' : 'build') ?? null) : null),
        acceptance: store.listAcceptance(ticket.id),
        conditions,
        sessions,
        spans,
        timeline: timelineView(spans, artifacts, events),
        usage: store.rollup(ticket.id),
        // One entry per distinct `kanban-image:` ref in the body, in order;
        // `available: false` means the bytes no longer resolve and the client
        // renders the ref broken rather than hiding the human's reference.
        images: describeBodyImages(attachments(), ticket.body ?? ''),
        plan: plan === undefined ? null : safeJson(plan.content),
        review: review === undefined ? null : safeJson(review.content),
        verification: verification === undefined ? null : safeJson(verification.content),
      };
      // The lifecycle log is the Events tab's alone: a page that is not showing
      // it asks without it and the payload stays a fraction of the size.
      if (withEvents) value.events = events;
      return value;
    };

    /**
     * A detail answer. The token is a digest of the content with only the
     * clock's contribution removed, so a caller holding the current token is
     * told "unchanged" in one line instead of being sent the whole ticket again.
     * A ticket with a running step also folds in a ten-second bucket, so its
     * live bars keep advancing.
     */
    const detailAnswer = (p) => {
      const value = detail(String(p.id), { withEvents: p.events !== false });
      const running = value.ticket.accruing === true || value.timeline.some((item) => item.status === 'running');
      const token = digest(`${stableJson(value)}|${running ? Math.floor(Date.now() / 10000) : 0}`);
      if (typeof p.since === 'string' && p.since === token) return { unchanged: true, token };
      return { ...value, token };
    };

    const handler = async (endpoint, payload) => {
      try {
        const p = payload !== null && typeof payload === 'object' ? payload : {};
        switch (endpoint) {
          case 'board':
            return { ok: true, value: boardAnswer(p) };
          case 'workspaces': {
            const registry = ctx.get('workspaceRegistry');
            const items = registry === undefined || typeof registry.list !== 'function' ? [] : registry.list().map((workspace) => ({
              id: workspace.id,
              path: workspace.path,
              title: workspace.title,
            }));
            return { ok: true, value: { items } };
          }
          case 'ticket':
            return { ok: true, value: detailAnswer(p) };
          case 'events':
            return { ok: true, value: store.listEvents(String(p.id), { limit: p.limit ?? 300, before: p.before ?? null }) };
          case 'readImage': {
            // Bytes for one body ref, for the detail view's <img> tags. The id
            // is content-addressed and re-digest-verified on the way out
            // (src/images.mjs); `name` is echoed from the request because the
            // display name lives in the body's alt text, not the object store.
            const out = await readImageFromStore(attachments(), String(p.attachmentId ?? ''));
            if (!out.ok) return fail(out.code, out.error);
            const declared = ALLOWED_MEDIA_TYPES.includes(p.mediaType) ? p.mediaType : 'application/octet-stream';
            return {
              ok: true,
              value: {
                base64: out.value.base64,
                mediaType: out.value.mediaType ?? declared,
                name: typeof p.name === 'string' && p.name !== '' ? p.name : null,
                width: out.value.width,
                height: out.value.height,
              },
            };
          }
          case 'sessionInfo': {
            // Read-only projection of the ticket a session belongs to. The chat
            // banner asks "did this turn's kanban_* call actually move the
            // ticket?" and answers it from the board's real state, never from
            // what the tool call claimed. Unknown sessions say so plainly.
            const sessionId = String(p.sessionId ?? '');
            if (sessionId === '') return fail('bad_request', 'sessionId is required');
            const session = store.findSession(sessionId);
            if (session === undefined || session.ticketId === null || session.ticketId === undefined) {
              return fail('not_found', `no kanban ticket is attached to session ${sessionId}`);
            }
            const ticket = store.getTicket(session.ticketId);
            if (ticket === undefined) return fail('not_found', `no such ticket ${session.ticketId}`);
            const planArtifact = store.latestArtifact(ticket.id, 'plan');
            const reviewArtifact = store.latestArtifact(ticket.id, 'review');
            const feedbackArtifact = store.latestArtifact(ticket.id, 'review_feedback');
            return {
              ok: true,
              value: {
                session: { sessionId: session.sessionId, role: session.role, purpose: session.purpose },
                ticket: {
                  id: ticket.id,
                  key: ticket.key,
                  title: ticket.title,
                  column: ticket.column,
                  phase: ticket.phase,
                  planTiming: ticket.planTiming ?? null,
                  needsAttentionReason: ticket.needsAttentionReason ?? null,
                },
                plan: planArtifact === undefined ? null : safeJson(planArtifact.content),
                conditions: store.listConditions(ticket.id),
                review: reviewArtifact === undefined ? null : safeJson(reviewArtifact.content),
                reviewFeedback: feedbackArtifact === undefined ? null : feedbackArtifact.content,
                // Did the LATEST review get sent back? The engine always writes
                // the `review` artifact before the `review_feedback` that rejects
                // it, and artifact ids are AUTOINCREMENT, so a feedback row newer
                // than the review row can only mean that review was rejected. This
                // is the one thing the client cannot infer from content alone: a
                // ticket sitting in `implement` with a passing latest review is
                // either a pass the code check bounced, or a pass that landed and
                // was later returned to implement by an approval follow-up plan —
                // and those two deserve opposite banners.
                reviewRejected: reviewArtifact !== undefined
                  && feedbackArtifact !== undefined
                  && Number(feedbackArtifact.id) > Number(reviewArtifact.id),
                acceptance: store.listAcceptance(ticket.id),
              },
            };
          }
          case 'orchestrator': {
            // The Work page asks this before it tries to open anything: which
            // session is the orchestrator, and is it there. A click while it is
            // still starting also nudges an attempt, so a boot that failed (no
            // route yet, agents service not up) is recoverable from the board
            // rather than waiting on a service restart.
            const orchestrator = orchestratorRef.current;
            if (orchestrator === null) return fail('unavailable', 'the kanban orchestrator is not running in this host');
            const answer = orchestrator.state();
            if (answer.state === 'starting') void Promise.resolve(orchestrator.ensure()).catch(() => {});
            return { ok: true, value: answer };
          }
          case 'orchestratorSetPaused': {
            // A human pause: nothing flows between the engine and the
            // orchestrator session until it is lifted. Persisted, so it
            // survives a restart.
            const orchestrator = orchestratorRef.current;
            if (orchestrator === null) return fail('unavailable', 'the kanban orchestrator is not running in this host');
            if (typeof p.paused !== 'boolean') return fail('bad_request', 'paused must be true or false');
            const answer = orchestrator.setPaused(p.paused);
            boardFeedRef.current?.notify();
            return { ok: true, value: answer };
          }
          case 'orchestratorDetach': {
            // KAN-65: the Work page's refresh for the orchestrator session. A
            // session's tools and prompt are decorated when it is created, so a
            // tool shipped by a release does not exist in the live session until
            // the service restarts — which ends every session on the box. This
            // archives just the orchestrator and starts a fresh one carrying the
            // current preset, prompt and tools, greeted with a board snapshot.
            const orchestrator = orchestratorRef.current;
            if (orchestrator === null) return fail('unavailable', 'the kanban orchestrator is not running in this host');
            const result = await orchestrator.detach();
            if (result?.ok !== true) return fail('bad_request', result?.error ?? 'the orchestrator session could not be restarted');
            return { ok: true, value: { previousId: result.previousId, sessionId: result.sessionId, state: result.state } };
          }
          case 'setWipCap': {
            // KAN-72: the board owner changes the Working cap from the page.
            // Persisted in the board db and read by every entry point, so it is
            // in force on the next move with no restart; lowering it below what
            // is in Working re-queues the overflow, and the answer reports the
            // new state so the pill can redraw from it.
            const answer = engineRef.current.setWipCap(p.cap, { actor: 'human' });
            boardFeedRef.current?.notify();
            return { ok: true, value: answer };
          }
          case 'create': {
            const column = p.column ?? 'backlog';
            if (!['backlog', 'working'].includes(column)) return fail('bad_request', 'column must be backlog or working');
            // KAN-15: the write mode is a closed vocabulary the store also
            // enforces; the preset id can only be checked against the live
            // registry, so the host does it here before a row exists.
            if (p.writeMode !== undefined && p.writeMode !== null && !WRITE_MODES.includes(p.writeMode)) {
              return fail('bad_request', `writeMode must be one of ${WRITE_MODES.join(', ')}`);
            }
            if (p.preset !== undefined && p.preset !== null) {
              const presets = ctx.get('agentPresets');
              if (typeof presets?.resolve !== 'function') return fail('unavailable', 'the agent preset registry is not mounted');
              try {
                await presets.resolve(String(p.preset));
              } catch {
                return fail('unknown_preset', `unknown agent preset: ${p.preset}`);
              }
            }
            // Images first: every pending ref must resolve to a stored attachment
            // before a ticket exists. A failed save creates nothing.
            const { images: uploads, ...fields } = p;
            // KAN-77: remember it for the next New-ticket form (see `lastWorkspace`).
            if (typeof fields.workspaceCwd === 'string' && fields.workspaceCwd !== '') {
              lastWorkspace = fields.workspaceCwd;
            }
            const prepared = await prepareBodyImages({
              body: typeof fields.body === 'string' ? fields.body : '',
              images: uploads,
              attachments: attachments(),
            });
            if (!prepared.ok) return fail('bad_request', prepared.error);
            // A ticket without its own worktree runs its sessions inside the workspace
            // itself, which for a live checkout is unusable for builds. Kanban cuts the
            // copy itself now, so the intent defaults to ON whenever there is a git
            // checkout to cut one from; an explicit `worktree: false` still turns it
            // off, and a plain directory keeps planning where it always planned.
            if (fields.worktree === undefined || fields.worktree === null) {
              fields.worktree = await isGitCheckout(
                typeof fields.workspaceCwd === 'string' && fields.workspaceCwd !== ''
                  ? fields.workspaceCwd
                  : live.defaultWorkspaceCwd ?? process.cwd(),
              );
            }
            // KAN-72: filing straight into Working obeys the same cap as a drag
            // does. At the cap the ticket is created in Backlog wearing the
            // queue notice instead — the intent is recorded, nothing is lost,
            // and the engine starts it when a slot frees.
            const queued = column === 'working' ? engineRef.current.wip.arrivalRefusal() : null;
            const ticket = store.createTicket({ ...fields, body: prepared.body, column: queued === null ? column : 'backlog' });
            appendConfigFingerprint(store, ticket.id);
            // The answer carries the parked row, not the row as created: a card
            // that says it is queued has to show the notice it is queued with.
            const parked = queued === null
              ? ticket
              : store.setNeedsAttention(ticket.id, queued.reason, { queued: true, cap: queued.cap, position: queued.position });
            void engineRef.current.tick();
            return { ok: true, value: queued === null ? { ticket } : { ticket: parked, queued } };
          }
          case 'update': {
            // The human edit boundary: a ticket any engine has touched is locked
            // (src/edit.mjs). Engine-internal writes go to the store directly.
            const patch = p.patch !== null && typeof p.patch === 'object' ? { ...p.patch } : {};
            const uploads = Array.isArray(p.images) ? p.images : [];
            const current = store.getTicket(String(p.id));
            const draftBody = typeof patch.body === 'string' ? patch.body : (current?.body ?? '');
            // Any body write goes through the ref gate, so a saved body can only
            // ever hold well-formed `kanban-image:` refs; an unresolvable
            // pending token applies no patch at all.
            if (current !== undefined && (uploads.length > 0 || patch.body !== undefined || listTokens(draftBody).length > 0)) {
              if (!store.isEditable(current.id)) return startedFailure(current);
              const prepared = await prepareBodyImages({ body: draftBody, images: uploads, attachments: attachments() });
              if (!prepared.ok) return fail('bad_request', prepared.error);
              if (patch.body !== undefined || prepared.body !== draftBody) patch.body = prepared.body;
            }
            const result = editTicket(store, String(p.id), patch, { reason: p.reason ?? 'ticket edit' });
            if (result.ok) void engineRef.current.tick();
            return result;
          }
          case 'move': {
            const column = String(p.column);
            if (!['backlog', 'working', 'done', 'discarded'].includes(column)) {
              return fail('bad_request', 'column must be backlog, working, done, or discarded');
            }
            if (column === 'done') return fail('bad_request', 'done is set by human approval, not by dragging');
            if (column === 'discarded') {
              const t = store.getTicket(String(p.id));
              if (t === undefined) return fail('not_found', 'no such ticket');
              await engineRef.current.abortTicket(t.id);
            }
            // A column move is an unconditional human statement of intent:
            // into Working starts the engine (any park is cleared by the move),
            // back into Backlog parks it. KAN-72: into Working is also where the
            // WIP cap is enforced — at the cap the card stays put, wears the
            // queue notice that names the cap and its position, and the engine
            // starts it the moment a slot frees. The answer says so plainly
            // instead of failing, because the move was understood.
            const moved = moveToColumn({
              store,
              engine: engineRef.current,
              id: String(p.id),
              column,
              reason: p.reason,
              wip: engineRef.current.wip,
            });
            return { ok: true, value: moved.queued === undefined ? { ticket: moved.ticket } : { ticket: moved.ticket, queued: moved.queued } };
          }
          case 'resolve': {
            const ticket = requireTicket(String(p.id));
            if (!ticket.needsAttentionReason) return fail('bad_request', 'ticket is not parked for attention');
            const action = String(p.action ?? 'retry');
            if (action === 'discard') {
              if (ticket.phase === 'verify') {
                const updated = await engineRef.current.discard(ticket.id, typeof p.reason === 'string' ? p.reason : '');
                return { ok: true, value: { ticket: updated } };
              }
              await engineRef.current.abortTicket(ticket.id);
              const updated = store.transitionTicket(ticket.id, { column: 'discarded' }, { actor: 'human', reason: p.reason ?? 'discarded' });
              return { ok: true, value: { ticket: updated } };
            }
            if (action === 'approve') {
              const updated = await engineRef.current.approve(ticket.id, typeof p.message === 'string' ? p.message : '');
              return { ok: true, value: { ticket: updated } };
            }
            // KAN-30: the one-time approval of a plan that declared sandbox
            // grants. The park this action lifts is what kept the build from
            // starting; approving starts it with its grants live.
            if (action === 'approvePlan') {
              const updated = await engineRef.current.approvePlan(ticket.id, typeof p.message === 'string' ? p.message : '');
              void engineRef.current.tick();
              return { ok: true, value: { ticket: updated } };
            }
            if (action === 'recoverSession') {
              if (typeof p.sessionId !== 'string') return fail('bad_request', 'sessionId is required');
              const attached = await driver.attachExistingSession(p.sessionId);
              return { ok: true, value: { attached } };
            }
            if (action === 'retry') {
              return { ok: true, value: { ticket: retryWithFreshBudget(ticket, { instruction: p.instruction, patch: p.patch }) } };
            }
            const recovered = await recoveryAction(ticket, action, p);
            if (recovered !== undefined) return recovered;
            return fail('bad_request', `unknown resolution action ${action}`);
          }
          case 'action': {
            const ticket = requireTicket(String(p.id));
            const action = String(p.action);
            if (action === 'discard') {
              if (ticket.phase === 'verify') {
                const updated = await engineRef.current.discard(ticket.id, typeof p.reason === 'string' ? p.reason : '');
                return { ok: true, value: { ticket: updated } };
              }
              await engineRef.current.abortTicket(ticket.id);
              const updated = store.transitionTicket(ticket.id, { column: 'discarded' }, { actor: 'human', reason: p.reason ?? 'discarded' });
              return { ok: true, value: { ticket: updated } };
            }
            if (action === 'approve') {
              const updated = await engineRef.current.approve(ticket.id, typeof p.message === 'string' ? p.message : '');
              return { ok: true, value: { ticket: updated } };
            }
            // KAN-30: same approval of a plan's sandbox grants as on the
            // resolve endpoint, for callers that act on a ticket without
            // reading its park state first.
            if (action === 'approvePlan') {
              const updated = await engineRef.current.approvePlan(ticket.id, typeof p.message === 'string' ? p.message : '');
              void engineRef.current.tick();
              return { ok: true, value: { ticket: updated } };
            }
            if (action === 'recoverSession') {
              if (typeof p.sessionId !== 'string') return fail('bad_request', 'sessionId is required');
              const attached = await driver.attachExistingSession(p.sessionId);
              return { ok: true, value: { attached } };
            }
            // KAN-31: the same fresh-budget retry the resolve endpoint performs,
            // for callers that act on a ticket without reading its park state.
            // One shared path, so both endpoints reset the budget identically.
            if (action === 'retry') {
              if (!ticket.needsAttentionReason) return fail('bad_request', 'ticket is not parked for attention');
              return { ok: true, value: { ticket: retryWithFreshBudget(ticket, { instruction: p.instruction, patch: p.patch }) } };
            }
            const recovered = await recoveryAction(ticket, action, p);
            if (recovered !== undefined) return recovered;
            if (action === 'startPlanning') {
              // KAN-16: plan this Backlog ticket in place. The decision, and
              // every guard on it, lives in src/planning.mjs so it is testable
              // without the HTTP surface.
              const result = startPlanning({ store, driver, engine: engineRef.current, ticket });
              if (!result.ok) return fail(result.code, result.message);
              return { ok: true, value: { ticket: result.ticket } };
            }
            if (action === 'startBuild') {
              // Start the build of a planned Backlog ticket: the same move into
              // Working that dragging it there makes (src/build.mjs), and so the
              // same WIP cap on it — at the cap the button queues the ticket and
              // the answer says where it stands.
              const result = startBuild({ store, engine: engineRef.current, ticket, reason: p.reason, wip: engineRef.current.wip });
              if (!result.ok) return fail(result.code, result.message);
              return {
                ok: true,
                value: result.queued === undefined ? { ticket: result.ticket } : { ticket: result.ticket, queued: result.queued },
              };
            }
            if (action === 'addAcceptance') {
              if (typeof p.statement !== 'string' || p.statement.trim() === '') return fail('bad_request', 'statement is required');
              return appendAcceptance(store, ticket.id, p.statement);
            }
            if (action === 'setAcceptance') {
              if (!Array.isArray(p.statements)) return fail('bad_request', 'statements must be an array');
              return replaceAcceptance(store, ticket.id, p.statements);
            }
            if (action === 'attachSession') {
              if (typeof p.sessionId !== 'string') return fail('bad_request', 'sessionId is required');
              store.attachSession({
                ticketId: ticket.id,
                dshSessionId: p.sessionId,
                role: typeof p.role === 'string' ? p.role : 'implementer',
              });
              return { ok: true, value: { ticket: requireTicket(ticket.id) } };
            }
            if (action === 'detachSession') {
              if (typeof p.sessionId !== 'string') return fail('bad_request', 'sessionId is required');
              store.detachSession(p.sessionId);
              return { ok: true, value: { ticket: requireTicket(ticket.id) } };
            }
            return fail('bad_request', `unknown action ${action}`);
          }
          case 'message': {
            // KAN-94: the note a person types into a running ticket's session,
            // posted from outside the page. The delivery decision and every seam
            // it uses are the orchestrator's own — `managementApi('api')` is the
            // same `kanban_message` path, so a note posted here lands exactly
            // like one the board's driver posts, and the only difference is who
            // the ticket event names.
            const ticket = requireTicket(String(p.id));
            const text = typeof p.text === 'string' ? p.text : '';
            if (text.trim() === '') return fail('bad_request', 'text is required: say what to send to that session');
            const mode = p.mode === undefined || p.mode === null ? 'queue' : String(p.mode);
            if (!MESSAGE_MODES.includes(mode)) {
              return fail('bad_request', `mode must be one of ${MESSAGE_MODES.join(' or ')}`);
            }
            const orchestrator = orchestratorRef.current;
            if (orchestrator === null || orchestrator === undefined) {
              return fail('unavailable', 'the kanban orchestrator is not running in this host');
            }
            const delivery = orchestrator.managementApi('api').message(ticket, text, null, mode);
            try {
              store.appendEvent(ticket.id, 'note_sent', {
                actor: 'api',
                phaseFrom: ticket.phase,
                phaseTo: ticket.phase,
                payload: {
                  text,
                  mode,
                  delivery: delivery.delivery,
                  sessionId: delivery.sessionId ?? null,
                  purpose: delivery.purpose ?? null,
                  ...(delivery.reason === undefined ? {} : { reason: delivery.reason }),
                },
              });
            } catch (error) {
              // The note is already in the session by now; refusing the call
              // would only invite a resend. The gap in the log is reported.
              log.warn('kanban message: could not record note_sent for %s: %s', ticket.id, message(error));
            }
            boardFeedRef.current?.notify();
            return { ok: true, value: delivery };
          }
          case 'answerQuestion': {
            // KAN-94: answer the ask a ticket's session is sitting on. The wait
            // is the driver's, the ids are the ones the model asked with, and
            // the answer goes through the same core service the browser card
            // calls — so this is the card's answer, not a second mechanism that
            // can drift from it.
            //
            // KAN-103: there are two kinds of pending ask, and core only has one
            // method for one of them. While the `ask_user_question` call is
            // still open, `userQuestions.answer` refuses it — its first line
            // looks the call up among the session's *continued* questions, and
            // an in-flight call is not one; while the call is open the only
            // answer path core offers is the waterfall request the ask is
            // itself waiting on. So the open case goes through the driver's
            // parked wait (`settleOpenQuestion`), and the continued case keeps
            // using the service. Whichever answers first wins; the other finds
            // the question no longer pending.
            const ticket = requireTicket(String(p.id));
            if (ticket.column === 'done' || ticket.column === 'discarded') {
              return fail('bad_request', `${ticket.key} is ${ticket.column}; a closed ticket has nothing to answer`);
            }
            const wait = driver.pendingQuestionFor(ticket.id);
            if (wait === null) {
              // The approval prompt is the other thing a card waits on, and it
              // is answered by `approve`/`discard`, not here.
              return fail('bad_request', isAwaitingApproval(ticket)
                ? `${ticket.key} is waiting on an approval prompt, not a question — that one is answered with approve or discard`
                : `${ticket.key} has no question pending`);
            }
            if (wait.id === null || wait.id === undefined) {
              return fail('bad_request', 'the pending ask carries no call id, so there is nothing to answer it against');
            }
            const decision = validateQuestionAnswers({
              pendingIds: questionIdsFromCallArgs(wait.callArgs),
              answers: p.answers,
            });
            if (!decision.ok) return fail('bad_request', decision.reason);
            // The open case first, because it is the common one: a session
            // paused on a fresh ask. The event is written inside the driver,
            // before the answer is admitted, so a refusal here costs nothing.
            const open = driver.settleOpenQuestion(wait.sessionId, wait.id, decision.answers);
            if (open.ok) {
              boardFeedRef.current?.notify();
              return { ok: true, value: { answered: true, callId: wait.id, sessionId: wait.sessionId } };
            }
            if (open.reason === 'not-recorded') {
              return fail('internal', `the answer was not recorded, so it was not sent: ${open.error ?? 'the ticket event failed'}`);
            }
            // Not open, so it is continued: the tool call returned pending (the
            // unattended foreground timeout) or the process that owned it ended,
            // and the reply is steered into the agent as a message.
            const agent = ctx.get('agents')?.get?.(wait.sessionId);
            if (agent === undefined || agent === null) {
              return fail('bad_request', `the session holding the question (${wait.sessionId}) is no longer live in this process`);
            }
            const service = ctx.get('userQuestions');
            if (typeof service?.answer !== 'function') {
              return fail('unavailable', 'the user-questions service is not mounted, so a pending question cannot be answered over HTTP');
            }
            // KAN-103: the event follows the claim, it does not precede it. The
            // old order wrote `question_answered_by_api` and then refused with
            // "the question is no longer pending", so the audit trail claimed an
            // answer that had not happened. A refusal now records nothing.
            let claimed;
            try {
              claimed = service.answer(agent, wait.id, { answers: decision.answers });
            } catch (error) {
              const code = error?.code;
              if (code === 'REPLY_QUEUED') {
                return fail('bad_request', 'an answer for that question is already queued; the session has not admitted it yet');
              }
              if (code === 'BAD_ANSWER') {
                return fail('bad_request', `the answer does not match the pending question: ${message(error)}`);
              }
              return fail('bad_request', message(error));
            }
            if (claimed !== true) {
              return fail('bad_request', 'the question is no longer pending');
            }
            try {
              store.appendEvent(ticket.id, 'question_answered_by_api', {
                actor: 'api',
                phaseFrom: ticket.phase,
                phaseTo: ticket.phase,
                payload: { callId: wait.id, answers: decision.answers },
              });
            } catch (error) {
              // The reply is already queued in the session; refusing the call
              // would only invite a resend that fails with REPLY_QUEUED. The gap
              // in the log is reported, as the `message` endpoint reports its own.
              log.warn('kanban answerQuestion: could not record question_answered_by_api for %s: %s', ticket.id, message(error));
            }
            boardFeedRef.current?.notify();
            return { ok: true, value: { answered: true, callId: wait.id, sessionId: wait.sessionId } };
          }
          case 'reorder': {
            // Drop a ticket before another one of its column (or at the end when
            // beforeId is absent or null). The arithmetic lives in src/ordering.mjs.
            const ticket = requireTicket(String(p.id));
            const beforeId = p.beforeId === undefined || p.beforeId === null ? null : requireTicket(String(p.beforeId)).id;
            const siblings = store.listTickets({ columns: [ticket.column] });
            const plan = placement(siblings, ticket.id, beforeId);
            if (!plan.ok) return fail(plan.code, plan.message);
            for (const other of plan.renumber) store.updateTicket(other.id, { sortOrder: other.sortOrder }, { actor: 'human', reason: 'reorder' });
            const patch = { sortOrder: plan.sortOrder };
            if (plan.priority !== ticket.priority) patch.priority = plan.priority;
            const updated = store.updateTicket(ticket.id, patch, { actor: 'human', reason: 'reorder' });
            void engineRef.current.tick();
            return { ok: true, value: { ticket: updated } };
          }
          case 'export': {
            const ticket = p.id === undefined ? undefined : requireTicket(String(p.id));
            const format = p.format === 'csv' ? 'csv' : 'jsonl';
            const kind = p.kind === 'spans' ? 'spans' : p.kind === 'usage' ? 'usage' : 'tickets';
            let rows;
            let columns;
            if (kind === 'spans') {
              rows = ticket === undefined ? store.listAllSpans() : store.listSpans(ticket.id);
              columns = SPAN_COLUMNS;
            } else if (kind === 'usage') {
              rows = ticket === undefined ? store.listTickets().flatMap((t) => usageRows(t, store.usageForTicket(t.id))) : usageRows(ticket, store.usageForTicket(ticket.id));
              columns = USAGE_COLUMNS;
            } else {
              rows = ticket === undefined ? store.listTickets() : [ticket];
              columns = TICKET_COLUMNS;
            }
            if (format === 'csv') return { ok: true, value: { format, kind, mime: 'text/csv', body: toCsv(rows, columns) } };
            return { ok: true, value: { format, kind, mime: 'application/x-ndjson', body: toJsonl(rows) } };
          }
          case 'analytics':
            return {
              ok: true,
              value: {
                attemptsToDone: store.attemptsToDone(),
                modelSuccessRate: store.modelSuccessRate(),
                calibration: store.calibration(),
                timeInPhase: store.timeInPhase(),
                costPerTicket: store.costPerTicket(),
                stallRate: store.stallRate(),
                counts: store.counts(),
              },
            };
          case 'capabilities':
            return {
              ok: true,
              value: {
                // Whether the New-ticket Worktree switch has anything to do: the
                // workspace kanban would cut from is a git checkout. Same fact
                // the create-case default above uses.
                worktree: await isGitCheckout(live.defaultWorkspaceCwd ?? process.cwd()),
                continueKicker: typeof ctx.get('continueKicker')?.kick === 'function',
                // KAN-15: the New-ticket preset picker reads this. `default` is
                // the harness default id (what a null preset tracks), `items`
                // every registered preset with its activation diagnostic, so a
                // broken one can be labelled instead of silently failing.
                presets: await presetsCapability(ctx, log),
                writeModes: WRITE_MODES,
                // KAN-77: what the New-ticket workspace box defaults to — the last
                // workspace a ticket was created with in this process, or null.
                lastWorkspace,
              },
            };
          case 'worktree': {
            const ticket = p.id === undefined ? undefined : requireTicket(String(p.id));
            const base = typeof p.workspaceCwd === 'string' && p.workspaceCwd !== ''
              ? p.workspaceCwd
              : ticket?.workspaceCwd ?? live.defaultWorkspaceCwd ?? process.cwd();
            const title = typeof p.title === 'string' && p.title.trim() !== '' ? p.title.trim() : (ticket?.title ?? 'Kanban worktree');
            // Kanban owns the lifecycle now, so this is the same call the planning
            // round makes — a human asking early instead of at plan start. git's
            // own reason (not a repository, a failed fetch) is the answer.
            let created;
            try {
              created = await createWorktree({ path: base });
            } catch (error) {
              return fail('unavailable', message(error));
            }
            try {
              await ctx.get('workspaceRegistry')?.create?.(created.path, title);
            } catch (error) {
              log.warn('worktree workspace registration failed: %s', message(error));
            }
            const updated = ticket === undefined
              ? undefined
              : store.updateTicket(ticket.id, { workspaceCwd: created.path }, { actor: 'human', reason: 'worktree created' });
            return { ok: true, value: { worktree: created, ticket: updated ?? null } };
          }
          case 'config': {
            const configEditor = ctx.get('configEditor');
            let groups = [];
            const sessionController = ctx.get('sessionController');
            if (sessionController?.modelCatalog !== undefined) {
              try {
                groups = (await sessionController.modelCatalog()).groups ?? [];
              } catch (error) {
                log.warn('could not load the session model catalog: %s', message(error));
              }
            }
            return {
              ok: true,
              value: {
                providers: live.providers,
                groups,
                writable: configEditor !== undefined,
                revision: null,
                routes: Object.fromEntries(
                  Object.keys(live.roles).map((role) => [role, engineRef.current.resolveRoute(role, 1)]),
                ),
                roles: Object.fromEntries(
                  Object.entries(live.roles).map(([role, entry]) => [
                    role,
                    { provider: entry.provider, model: entry.model, reasoningEffort: entry.reasoningEffort },
                  ]),
                ),
                confidenceThreshold: live.confidenceThreshold,
                maxAttempts: live.maxAttempts,
                tickIntervalMs: live.tickIntervalMs,
                stallTimeoutMs: live.stallTimeoutMs,
                // KAN-72: the cap the engine is enforcing right now, which is
                // the board db's value once a person has set one — answering the
                // YAML here would show a number nothing obeys.
                wipCap: engineRef.current.wip.cap().cap,
                wipCapSource: engineRef.current.wip.cap().source,
                escalationLadder: live.escalationLadder,
                promptsDir,
                promptHashes: prompts.hashes,
                dbPath,
              },
            };
          }
          case 'setRoutes': {
            const configEditor = ctx.get('configEditor');
            if (configEditor === undefined) return fail('forbidden', 'this profile does not accept configuration edits');
            const row = configEditor.configuration().find((item) => item.entry?.id === 'kanban' || item.entry?.id?.endsWith(':kanban'));
            if (row === undefined) return fail('not_found', 'kanban has no config entry');
            const prepared = await prepareRoutes({
              items: p.routes,
              roles: live.roles,
              providers: llm.listProviders().map((provider) => provider.id),
              listModels: (provider) => llm.listModels(provider),
              resolveModel: (provider, model) => llm.resolveModelInfo(provider, model),
            });
            if (!prepared.ok) return fail(prepared.code, prepared.message);
            const routes = prepared.routes;
            await configEditor.edit(row.entry, (current, inherited) => applyRoutes(current, inherited, routes));
            return { ok: true, value: { saved: routes.length } };
          }
          default:
            return fail('unknown_endpoint', `unknown endpoint ${endpoint}`);
        }
      } catch (error) {
        log.warn('kanban endpoint %s failed: %s', endpoint, message(error));
        const code = error?.status ?? error?.code ?? 'internal';
        return fail(String(code), message(error));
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

    for (const endpoint of ENDPOINTS) {
      connection.fetch.register({
        path: `${API_BASE}/${endpoint}`,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: apiFetch(endpoint),
      });
    }
    // The push channel: a long-lived response of newline-delimited board frames.
    // The browser holds one for as long as a board is visible; the feed behind it
    // does no work when none is open. A frame is dropped rather than queued when
    // the reader is behind, because the next one supersedes it.
    connection.fetch.register({
      path: `${API_BASE}/${STREAM_ENDPOINT}`,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => openBoardStream(feed, request),
    });
    log.info('applied: db=%s routes=%s/{%s,%s}', dbPath, API_BASE, ENDPOINTS.join(','), STREAM_ENDPOINT);
  });

  // ---- shutdown ------------------------------------------------------------
  ctx.effect(
    () => () => {
      engineRef.current.stop();
      store.close();
    },
    `${PLUGIN_NAME}: close store`,
  );
}

// ---------------------------------------------------------------------------

/**
 * Hold one board stream open: newline-delimited JSON frames from the feed until
 * the reader goes away. A frame is dropped rather than queued when the reader is
 * behind; the next one supersedes it.
 */
function openBoardStream(feed, request) {
  const encoder = new TextEncoder();
  let unsubscribe = null;
  const stop = () => {
    if (unsubscribe !== null) unsubscribe();
    unsubscribe = null;
  };
  const body = new ReadableStream({
    start: (controller) => {
      unsubscribe = feed.subscribe((line) => {
        if (controller.desiredSize !== null && controller.desiredSize <= 0) return;
        controller.enqueue(encoder.encode(line));
      });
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



const TIMELINE_LABELS = {
  planner: 'Plan',
  implementer: 'Build',
  reviewer: 'Review',
  approver: 'Approval',
};

/**
 * Timeline blocks are plugin-owned workflow steps, not the session's individual
 * turns/tools. Agent spans are collapsed per role+attempt, so grilling includes
 * the human answer gap; judge calls and plugin steps stay separate and coloured.
 */
function timelineView(spans, artifacts = [], events = [], now = Date.now()) {
  const groups = new Map();
  const items = [];
  const artifactsBySpan = new Map();
  for (const artifact of artifacts) {
    if (artifact.spanId === null || artifact.spanId === undefined) continue;
    const list = artifactsBySpan.get(artifact.spanId) ?? [];
    list.push({ kind: artifact.kind, content: artifact.content, createdAt: artifact.createdAt });
    artifactsBySpan.set(artifact.spanId, list);
  }
  for (const span of spans) {
    const start = Date.parse(span.startedAt);
    if (!Number.isFinite(start)) continue;
    const end = span.endedAt === null || span.endedAt === undefined ? now : Date.parse(span.endedAt);
    const finish = Number.isFinite(end) ? Math.max(start, end) : now;
    if (span.kind === 'agent' && typeof span.role === 'string' && span.role !== 'orchestrator') {
      const attemptKey = span.role === 'griller' ? 1 : (span.attempt ?? 0);
      const key = `${span.role}|${attemptKey}`;
      const found = groups.get(key);
      if (found === undefined) {
        groups.set(key, {
          kind: 'phase',
          role: span.role,
          name: TIMELINE_LABELS[span.role] ?? span.role,
          attempt: attemptKey,
          start,
          end: finish,
          status: span.status,
          provider: span.provider ?? null,
          model: span.model ?? null,
          spans: 1,
          spanIds: [span.id],
          lastEnd: finish,
          maxGap: 0,
        });
      } else {
        found.start = Math.min(found.start, start);
        found.maxGap = Math.max(found.maxGap, Math.max(0, start - found.lastEnd));
        found.end = Math.max(found.end, finish);
        found.lastEnd = Math.max(found.lastEnd, finish);
        found.spans += 1;
        found.spanIds.push(span.id);
        if (span.status === 'failed' || span.status === 'abandoned') found.status = span.status;
      }
    } else if (span.kind === 'judge') {
      items.push({
        kind: 'judge', role: span.role, name: span.name, attempt: span.attempt ?? 0,
        start, end: finish, status: span.status, provider: span.provider ?? null, model: span.model ?? null,
        spanIds: [span.id],
        artifacts: artifactsBySpan.get(span.id) ?? [],
      });
    } else if (span.kind === 'workflow') {
      items.push({
        kind: 'plugin', role: null, name: span.name, attempt: span.attempt ?? 0,
        start, end: finish, status: span.status, provider: null, model: null,
        spanIds: [span.id],
        artifacts: artifactsBySpan.get(span.id) ?? [],
      });
    }
  }
  const rolePhase = { planner: 'plan', implementer: 'implement', reviewer: 'review', approver: 'verify' };
  const EVENT_KINDS = new Set([
    'phase_changed', 'conditions_set', 'planned', 'implemented', 'review', 'verification_failed', 'done',
    'retry_scheduled', 'needs_attention_reason', 'stalled', 'recovered',
    'awaiting_human', 'attempt_started', 'attempt_history',
    'session_reactivated', 'session_settled',
  ]);
  for (const group of groups.values()) {
    const phase = rolePhase[group.role];
    const related = events
      .filter((event) => {
        if (!EVENT_KINDS.has(event.kind)) return false;
        if (event.phaseFrom === phase) return true;
        const at = Date.parse(event.at);
        return Number.isFinite(at) && at >= group.start && at <= group.end + 1500;
      })
      .map((event) => ({
        kind: event.kind,
        at: event.at,
        actor: event.actor,
        phaseFrom: event.phaseFrom,
        phaseTo: event.phaseTo,
        payload: event.payload,
      }))
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .slice(-20);
    const relatedArtifacts = (group.spanIds ?? []).flatMap((id) => artifactsBySpan.get(id) ?? []);
    items.push({ ...group, includesWait: group.maxGap > 2000, artifacts: relatedArtifacts, events: related });
  }
  return items
    .map((item) => ({
      kind: item.kind,
      role: item.role,
      name: item.name,
      attempt: item.attempt,
      provider: item.provider,
      model: item.model,
      status: item.status,
      spans: item.spans ?? 1,
      includesWait: item.includesWait === true,
      artifacts: item.artifacts ?? [],
      events: item.events ?? [],
      startedAt: new Date(item.start).toISOString(),
      endedAt: new Date(item.end).toISOString(),
      durationMs: item.end - item.start,
    }))
    .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function appendConfigFingerprint(store, ticketId) {
  // The run row records the config hash; this event just marks the creation
  // context so an old ticket remains explainable after a YAML change.
  try {
    store.db.prepare('INSERT INTO events (ticket_id, at, kind, phase_from, phase_to, actor, payload_json) VALUES (?, ?, ?, NULL, NULL, ?, ?)').run(
      ticketId,
      new Date().toISOString(),
      'config_snapshot',
      'engine',
      JSON.stringify({}),
    );
  } catch {
    // best effort
  }
}

/**
 * The preset roster for the capabilities endpoint: the harness default id plus
 * every registered preset, with its activation diagnostic kept as a boolean so
 * the client can label a broken entry without parsing it. Null when the
 * registry is unavailable — the client then offers only the harness default.
 *
 * `name` is display copy and carries the harness wording (KAN-56): a shipped
 * preset publishes no name of its own, so the raw id would otherwise be what a
 * human reads. The id stays the id — it is what a ticket stores and what the
 * registry resolves.
 */
async function presetsCapability(ctx, log) {
  const presets = ctx.get('agentPresets');
  if (presets === undefined || presets === null || typeof presets.list !== 'function') return null;
  try {
    const items = await presets.list();
    return {
      default: presets.defaultId ?? null,
      items: items.map((row) => ({ id: row.id, name: presetDisplayName(row.id, row.name), broken: row.broken !== undefined && row.broken !== null })),
    };
  } catch (error) {
    log.warn('capabilities: preset roster failed: %s', message(error));
    return null;
  }
}

/** Verify every configured route against the host's live catalog. */
async function validateRoutes(config, llm, log) {
  const providers = new Map(llm.listProviders().map((provider) => [provider.id, provider]));
  const declared = new Set(config.providers.map((p) => p.name));
  for (const name of declared) {
    if (!providers.has(name)) {
      throw new Error(`kanban config: provider "${name}" is not offered by the host`);
    }
  }
  for (const [role, entry] of Object.entries(config.roles)) {
    if (entry.provider === null || entry.provider === undefined) continue;
    if (!providers.has(entry.provider)) {
      throw new Error(`kanban config: roles.${role}.provider "${entry.provider}" is not offered by the host`);
    }
    if (entry.model === null || entry.model === undefined) continue;
    const models = await llm.listModels(entry.provider);
    if (models.length > 0 && !models.some((model) => model.id === entry.model)) {
      throw new Error(`kanban config: roles.${role}.model "${entry.model}" is not offered by provider "${entry.provider}"`);
    }
  }
  // A level the live catalog no longer offers is a warning, never a boot failure:
  // the request path already rejects it with UNSUPPORTED_REASONING_EFFORT, and a
  // provider-config swap must not be able to take the profile down.
  if (log === undefined) return;
  for (const warning of await staleEffortWarnings(config.roles, (provider, model) => llm.resolveModelInfo(provider, model))) {
    log.warn(warning);
  }
}
