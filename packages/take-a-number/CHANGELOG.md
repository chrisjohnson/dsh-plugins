# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.0] - 2026-12-29

### Added

- `instance` config key and `TAN_INSTANCE` override, so a profile that is not the web one can name itself on the board. `deriveInstance` reads `DSH_HOME` alone, which made
  every instance — the production web profile and the ACP profile an editor drives — register as `dsh/web`.
- A `queues` entry may now omit `queue`: the provider is gated and the daemon picks the queue. This is what a routed model alias needs (`smart-router`: the daemon resolves the
  alias to a candidate before admission), and leaving such a provider unmapped silently sent its calls through the admission proxy instead, which hard-queues them under
  `tan-proxy` — every card read `proxy · <model>` with no session in it at all.
- `src/label.mjs`: the card label. dsh's session title is used when it is a real title (a rename, or a title provider's); when it is only the deterministic first-message
  fallback, the label is re-derived from the session log with the harness blocks stripped, preferring a nested `<user_request>` block. Under T3 Code the fallback is
  `<t3_code_instructions> ## T3 Code intera`, because that is how the harness's own scaffolding starts the first human message.

### Changed

- The lease's `kind` says `subagent` for a call made by a delegated session. dsh still passes no `purpose` on `llm/stream`, so the session header (`origin`,
  `delegationDepth`) is the only thing that can tell them apart.
- `gatedStream` takes `gated` (is this provider queued at all) apart from `queueId` (which queue the config named). A caller that passes only `queueId` keeps the old meaning.

## [0.2.1] - 2026-12-19

### Fixed

- The Activity panel no longer ends dsh when the transport is HTTP. 0.2.0's `snapshot()` called `client.status()` and the push channel `client.events()`, which only the socket client has:
  opening the UI killed dsh with `fatal load failure: this.client?.status is not a function`. Over HTTP the panel now reads `GET /api/status` (bearer token from `TAN_AUTH_TOKEN`), degrades to
  its "unreachable" state when the daemon cannot be reached, and its push channel is a poll of that every 2 s. `cancelWaiter` tolerates a client without `cancel`. Tests for both helpers.

## [0.2.0] - 2026-12-19

### Added

- `http` config key (env `TAN_HTTP`): the base URL of the daemon's HTTP lease API. When set the plugin uses the library's `TanHttpClient` instead of the Unix
  socket / loopback TCP client, so a harness with no route to the daemon's socket (a pod, another host) can queue. The bearer token, if the daemon requires one,
  is read from `TAN_AUTH_TOKEN` (never from the config file). Empty (the default) keeps the socket client, so existing deployments are unchanged.
- `src/transport.mjs`: the choice of client in a module with no harness imports, with tests.

### Changed

- Depends on `take-a-number` `v0.13.0` (was `v0.4.1`): the HTTP client, and the socket client's error handler. With v0.4.1 and no daemon on loopback, a refused
  connection was an uncaught exception and killed dsh on its first model call (found moving dsh into a Kubernetes pod).

## [0.1.10] - 2026-12-01

### Fixed

- The in-chat "Waiting for model capacity" dock now counts the wait up in
  realtime (KAN-106). The daemon only flushes a status frame when queue state
  changes, and its 15 s keepalive frames are dropped by the client feed, so a
  session sitting alone in a static queue never received a new frame and the
  dock froze at the enqueue-time value — "0s" forever. The dock now renders
  `waitedMs + (Date.now() - snapshot.asOf)` (every status frame carries `asOf`,
  and `waitedMs` is exact at frame time) and re-renders on a local 1 s tick,
  armed only while this session has a queued main call and cleared on unmount.
  Client-half regression test added.

## [0.1.9] - 2026-11-18

### Fixed

- The sidebar "Activity" row rendered again. `QueueBadge` is a React component,
  so it receives its props object — the queue arrives as `props.queue`. The
  released half read `queue.active`/`queue.waiters` off the first argument
  (i.e. `props.active`, undefined) and threw
  `Cannot read properties of undefined (reading 'length')`, which crashed the
  whole `sidebar.panellist` slot so the Activity entry never appeared (KAN-105).
  `QueueBadge` now reads `props.queue` and guards the `active`/`waiters` arrays,
  so one malformed queue can no longer take the nav entry down. Client-half
  regression test added.

## [0.1.8] - 2026-11-16

### Fixed

- The browser-facing config accessor is now `browserConfig()`, not `config()`.
  The instance stores the resolved config object on `this.config`, and an own
  property shadows a same-named prototype method, so the config RPC called the
  object and threw `not a function`; the Activity panel then showed its
  "URL not configured" notice even with `dashboardUrl` set. Regression test
  added.

## [0.1.7] - 2026-11-16

### Changed

- The Activity panel iframes the daemon's standard dashboard, served at the new
  `dashboardUrl` config key, instead of re-rendering the queue cards, graph and
  animations in the browser half (782 → 365 lines). The in-chat `SessionWaitDock`
  and the sidebar queue badges stay dsh's own.
- Dead code removed: the `dsh-model-capacity` coexistence check (that plugin is
  gone) and the `forceRelease`/`setLimits` host endpoints (the standard
  dashboard calls the daemon's own `/api/*`). A `config` RPC endpoint was added
  so the browser half learns `dashboardUrl`.

## [0.1.6] - 2026-11-16

### Changed

- Depend on `take-a-number` v0.4.1, which fixes `withLease` holding a
  model-call stream's lease only until the stream object was created — the lease
  freed before the first token, so the admission proxy hard-queued the request
  under its own identity. No plugin code changes.

## [0.1.5] - 2026-11-16

### Changed

- Depend on `take-a-number` v0.4.0 (capability-aware admission: one-time claim
  tokens for dynamic clients + a 30 s grant TTL).
- Register this instance's capability as **`static`** explicitly. dsh cannot
  inject a per-call header (`GenerateOptions` has no `headers` field), so it is
  admitted by self-identity alone — one request per grant. No behavior change
  for dsh; the field makes the contract explicit.

## [0.1.4] - 2026-11-16

### Changed

- Depend on `take-a-number` v0.3.0 (adds the admission proxy and the daemon
  `checkout` op).

**No plugin code change.** The admission proxy's compliant path keys on the
client's **self-identity** — the instance name this plugin already registers
with the daemon (`web`, `lab-<name>`) — not a secret. The deployment only adds
a static `x-tan-client: <instance-name>` header to the litellm provider routes
so the proxy can check this instance's held lease out for its matching request.
This supersedes the 0.1.3 `clientToken` approach, which is not used.

## [0.1.3] - 2026-11-16

### Added

- `clientToken` config (or `TAN_CLIENT_TOKEN` env): a per-instance token stamped
  on every reservation for the admission proxy to claim the matching lease.

> Superseded by 0.1.4, which drops the token in favor of self-identity. Do not
> deploy 0.1.3.

## [0.1.2] - 2026-11-15

### Changed

- Depend on `take-a-number` v0.1.4: the panel's status-stream subscription is
  now anonymous (no `register` on the dedicated socket), so the panel's
  periodic re-subscription no longer churns daemon identities or audit lines.
  No plugin code change.

## [0.1.1] - 2026-11-15

### Changed

- Depend on `take-a-number` v0.1.2: the client now falls back to the TCP
  endpoint when it cannot write the daemon's UDS (EACCES), and the daemon
  creates its socket world-connectable. No plugin code change.

## [0.1.0] - 2026-11-15

### Added

- First release.
- `llm/stream` gate: mapped provider routes take a number in the machine's
  take-a-number queue (strict FIFO per GPU); unmapped providers pass through.
- Per-process identity leases (`dsh/web#<pid>@<host>`, `lab-<name>` for labs);
  a crashed dsh frees its leases on connection close.
- Acquire metadata: `kind`, composed `description`, `session`, `sessionTitle`,
  `turn` — surfaced in the daemon dashboard and audit trail.
- Composer dock: per-session queued-call banner with position and cancel.
- Box-wide Activity panel: per-queue capacity bars, 60 s busy graphs, active
  leases and FIFO waiters, cancel / force-release, fed by the daemon's live
  stream (poll fallback).
- Fail-open: daemon unreachable → pass-through after ~300 ms, logged.
- Coexistence guard: with `dsh-model-capacity` also mounted, gating is refused
  (logged) to avoid double-queueing.
