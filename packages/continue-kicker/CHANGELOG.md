# Changelog

[Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
[semantic versioning](https://semver.org/).

## Unreleased

## 0.4.0

### Added

- `kickSynchronouslyOnTurnEnd` (default `false`): for the unambiguous halts — a `max-tokens` finish and a reasoning-only empty completion — send the kick at the turn's stop boundary (`agent/turn-stopping`, whose dispatch the driver awaits before re-reading its inbox) instead of `liveKickDelayMs` after the turn end. A kick committed there is claimed by the driver itself, so the continuation turn opens inside the same activity and the agent never goes idle in between: a client that holds one prompt open across turns (the ACP bridge) sees the continuation as part of that prompt, with the continuation's stop reason, instead of as unsolicited updates after a `max_tokens` result. The reason is read from the terminal finish chunk already durable in the last assistant message; `error` and `aborted` turn ends never reach the boundary (they keep the delayed path, and a user abort is never continued synchronously); every guard (the `kickOn*` switches, subagent scope, `maxConsecutiveKicks`, `cooldownMs`) still applies; a kick or a runaway stop through this door suppresses the delayed re-analysis of the same turn end, so a halt is never kicked or logged twice; and the door is fail-open (errors are logged and the halt falls back to the delayed path). See the README, "Kicking at the stop boundary".

## 0.3.0

### Added

- A provided service, `continueKicker`, so another plugin that owns a session's lifecycle can ask for one explicit recovery kick instead of waiting for the automatic doors: `kick(sessionId, { bypassCooldown })` runs the same `decide()` over the session's own event log, sends the same message with the same source kind, and is bounded by the same cooldown and runaway guard. It answers `{ kicked, flavor, consecutive }` or `{ kicked, why, stopped? }` and never throws; a caller that finds no service (this plugin not installed) is expected to degrade, exactly as it does for `betterGitWorktree`. `dsh-kanban` 0.4.0 is the first consumer.
- `decide()` accepts `bypassCooldown`, which opens only the cooldown gate. Every other gate — the per-kind switches, the subagent scope, `maxConsecutiveKicks` — still applies, so an explicit request cannot out-run the runaway guard.
- `decide()` accepts `knownKicks`, the number of consecutive kicks the caller has already sent for the session. A kick message only reaches the session's event log when the turn it starts claims it, so a caller that asks for kicks back to back (which `bypassCooldown` makes possible) can read a log one kick behind; the guard now takes the higher of the log count and that number, so the lag cannot buy an extra kick. Found by the lab's kanban-recovery smoke, which saw 4 kicks where the cap was 3.

### Changed

- None for existing users. The watcher and the `agent/created` door are untouched, so an interactive session behaves exactly as in 0.2.0; the service is additive and idle until something calls it.

## 0.2.0

### Added

- `kickOnError` (default `false`, so behaviour is unchanged): resume a turn that ended with `reason.kind === 'error'`, for example when the model backend dropped mid-turn. Error kicks use the new `errorKickText` key, count toward `maxConsecutiveKicks`, and follow the same cooldown, subagent and live-timer rules as the other flavors.
- `logToStderr` (default `false`): forwards this plugin's own log lines to stderr. dsh 0.2.0-rc.2 installs no console or file exporter, so without it the lines go only to an unread in-memory buffer. The README says where the lines go.

### Fixed

- The runaway counter now resets live on a genuine user message. 0.1.0 reset only when the genuine user message was the last event in the log, but a halted turn always ends in `turn/end`, so a new prompt after the cap halted again and was refused.
- The cap now survives restarts. 0.1.0 kept the count in memory, so repeated process restarts each allowed a fresh run of kicks.

### Changed

- The consecutive-kick count is derived from the session's event log (kick messages since the last genuine user message or normally completed turn) instead of memory, so the live and reopen paths agree.
- Interrupted kicks now count toward `maxConsecutiveKicks` (0.1.0 did not count them), so the cap also bounds crash loops. A reasoning-only completion is not a reset.

## 0.1.0

First public release, extracted from a running dsh deployment's in-tree plugin and ported to dsh 0.2.0-rc.2 (session format V4).

### Added

- Resumes a session whose last turn ended `max-tokens`, `interrupted`, or as a reasoning-only empty `completed` turn, with a per-session runaway guard.
- Pure decision module `src/decide.mjs` and configuration resolution `src/config.mjs`, with unit tests.
- New config keys for what was hard-coded: `emptyCompletionMinReasoningChars`, `interruptedKickText`, `maxTokensKickText`, `emptyCompletionKickText`.

### Fixed

- The kick message is written with source kind `plugin:continue-kicker` instead of the bare `plugin`, which session format V4 refuses on read (a session carrying it could not be reopened after a restart).
- Genuine-user detection read the wrong field (`data.message.source`; a V4 `user/message` event's data is the message itself, so the source is `data.source`). Whenever a user-role message was the tail event, including the plugin's own kick, it counted as genuine and reset the runaway counter. On the live path the tail after a re-halt is `turn/end`, so counting worked there; the guard was defeated on the `agent/created` / reopen path and whenever the kick was still the tail. Only a message with source kind `user` resets it now.
- Kick summaries are bounded to 120 characters like other notice summaries.
- Tool-call detection matched the V3 block type `tool_call`; V4 spells it `tool-call`, so a reasoning-plus-tool-call turn looked empty.

### Changed

- The `agent/disposed` listener is registered once rather than once per created agent.
- Default `maxConsecutiveKicks` is 5, as in the in-tree plugin's code; a deployment that wants 3 sets it on its row.
- `maxConsecutiveKicks: 0` now means "never kick" and skips quietly. The in-tree plugin still gave a fresh session one kick at 0 (`undefined >= 0` is false) and then logged the runaway error. Use the `kickOn*` flags for finer-grained control.
- Requires dsh 0.2.0-rc.2 or later.
