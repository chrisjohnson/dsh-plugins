// Pure decision logic for continue-kicker: should this session be kicked, should
// its runaway counter reset, or should the plugin stop. Imports nothing from dsh;
// the Cordis wiring in host.mjs only feeds it a session's events and applies the
// verdict.
//
// Event shapes (dsh 0.2.0-rc.2, session format V4):
//   user/message       event.data IS the message: { id, role:'user', content,
//                      source:{ kind, ... } }, so the source is event.data.source.
//                      (@deepseek-ai/dsh-session types.d.ts: 'user/message': UserMessage;
//                      @deepseek-ai/dsh-tool-goal reads event.data.source.kind === 'user'.)
//   assistant/message  { turn, step, message:{ role:'assistant', content:[...] },
//                      stream: AssistantStreamRecord[] } — the attempt's compacted
//                      stream; delta runs are packed, but the terminal `finish`
//                      chunk is always a raw { type:'chunk', chunk:{ type:'finish',
//                      reason:{ kind } } } record (see streamFinishKind below).
//   turn/end           { turn, reason:{ kind } }; kind is one of completed, aborted,
//                      blocked, error, max-tokens, interrupted, forked. An error
//                      reason is { kind:'error', error:{ message, code, status?, ... } }
//                      (LlmFailure, @deepseek-ai/dsh-llm types.d.ts; TurnEndReasonMap in
//                      @deepseek-ai/dsh-session types.d.ts).
//   content blocks     { type:'text' | 'reasoning' | 'tool-call' | ... }
//                      (@deepseek-ai/dsh-llm types.d.ts).

import { DEFAULT_CONFIG } from './config.mjs'

/** V4 rejects the bare `plugin` kind; a plugin-owned source is `plugin:<name>`. */
export const PLUGIN_SOURCE_KIND = 'plugin:continue-kicker'

/** Source kind of a message the human typed. */
export const USER_SOURCE_KIND = 'user'

/** Turn-end kinds the plugin may kick on. */
const KICKABLE_KINDS = ['interrupted', 'max-tokens']


/**
 * Walks backward from just before `idx` for the assistant message that belongs
 * to the turn ending at `idx`; returns null on reaching a turn boundary or a
 * user message first, which would mean walking into a different turn.
 */
function lastAssistantMessageBefore(events, idx) {
  for (let i = idx - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === 'assistant/message') return e
    if (e.type === 'turn/end' || e.type === 'turn/start' || e.type === 'user/message') return null
  }
  return null
}

function contentOf(assistantEvent) {
  const content = assistantEvent?.data?.message?.content
  return Array.isArray(content) ? content : []
}

/** True when the message has a non-empty text block or any tool call. */
export function hasRealContent(assistantEvent) {
  return contentOf(assistantEvent).some((b) => {
    if (b?.type === 'tool-call') return true
    if (b?.type === 'text') return (b.text ?? '').trim().length > 0
    return false
  })
}

export function reasoningCharCount(assistantEvent) {
  return contentOf(assistantEvent).reduce((sum, b) => (b?.type === 'reasoning' ? sum + (b.text ?? '').length : sum), 0)
}

/** True for a completed turn whose final assistant message is reasoning only (a kickable halt). */
function isEmptyCompletion(events, turnEndIdx, settings) {
  if (!settings.kickOnEmptyCompletion) return false
  const msg = lastAssistantMessageBefore(events, turnEndIdx)
  return Boolean(msg) && !hasRealContent(msg) && reasoningCharCount(msg) >= settings.emptyCompletionMinReasoningChars
}

function firstText(message) {
  const block = Array.isArray(message?.content) ? message.content.find((b) => b?.type === 'text') : undefined
  return block?.text
}

/**
 * True for a user/message event this plugin sent. Current kicks carry source
 * kind PLUGIN_SOURCE_KIND. The retired bare kind 'plugin' (written before
 * session format V4) counts only when it names this plugin and carries one of
 * the known kick texts, so another plugin's bare-kind message is never miscounted.
 */
export function isKickMessage(event, settings) {
  if (event?.type !== 'user/message') return false
  const source = event.data?.source
  if (source?.kind === PLUGIN_SOURCE_KIND) return true
  if (source?.kind !== 'plugin' || source.plugin !== 'continue-kicker') return false
  const text = firstText(event.data)
  const known = [settings, DEFAULT_CONFIG].flatMap((c) => [c.interruptedKickText, c.maxTokensKickText, c.emptyCompletionKickText, c.errorKickText])
  return known.includes(text)
}

/**
 * Consecutive kicks this plugin has sent, derived from the session's own events
 * so it survives restarts and agrees between the live and reopen paths. Walks
 * back from the tail counting kick messages (every flavor together) and stops
 * at the nearest reset signal: a genuine user message (source kind 'user'), or
 * a turn that completed normally. A reasoning-only completion is a kickable
 * halt, not progress, so it does not reset.
 */
export function countConsecutiveKicks(events, settings) {
  let count = 0
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === 'user/message') {
      if (e.data?.source?.kind === USER_SOURCE_KIND) break
      if (isKickMessage(e, settings)) count += 1
    } else if (e.type === 'turn/end' && e.data?.reason?.kind === 'completed' && !isEmptyCompletion(events, i, settings)) {
      break
    }
  }
  return count
}

/**
 * Classifies the tail of a session's event array.
 * Returns { action:'kick', flavor } or { action:'none', why }. A tail
 * user-role message means the session was already recovered (or a kick is
 * awaiting its result), so nothing is kicked. Reset signals are not decided
 * here; see countConsecutiveKicks.
 */
export function analyzeTail(events, settings) {
  if (!events || events.length === 0) return { action: 'none', why: 'empty session' }

  let boundary = null
  let boundaryIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === 'user/message') {
      const kind = e.data?.source?.kind
      if (kind === USER_SOURCE_KIND) {
        return { action: 'none', why: 'tail has a genuine user message (recovered or active)' }
      }
      return {
        action: 'none',
        why: kind === PLUGIN_SOURCE_KIND ? 'tail has a plugin kick awaiting its result' : `tail has a user-role message from source '${kind}'`,
      }
    }
    if (e.type === 'assistant/message') {
      return { action: 'none', why: 'tail has an assistant message after the last turn/end' }
    }
    if (e.type === 'turn/end') {
      boundary = e
      boundaryIdx = i
      break
    }
  }
  if (!boundary) return { action: 'none', why: 'no turn/end found' }

  const kind = boundary.data?.reason?.kind
  if (kind === 'completed') {
    if (isEmptyCompletion(events, boundaryIdx, settings)) return { action: 'kick', flavor: 'empty-completion' }
    return { action: 'none', why: 'last turn completed' }
  }
  if (kind === 'aborted') return { action: 'none', why: 'last turn aborted by user' }
  if (kind === 'error') {
    // A failed turn (`reason.error` is the LlmFailure: message, code, ...). The
    // other non-completing kinds are deliberate or have their own flavor and
    // never reach this branch: aborted is a user or system cancel, blocked is a
    // pre-step rejection, forked is a fork-seed marker.
    if (!settings.kickOnError) return { action: 'none', why: 'last turn errored (kickOnError disabled)' }
    return { action: 'kick', flavor: 'error' }
  }
  if (!KICKABLE_KINDS.includes(kind)) return { action: 'none', why: `unhandled reason kind '${kind}'` }

  if (kind === 'interrupted') {
    if (!settings.kickOnInterrupted) return { action: 'none', why: 'kickOnInterrupted disabled' }
    return { action: 'kick', flavor: 'interrupted' }
  }
  // max-tokens: the API reported this generation was cut off by the output
  // budget, never a model-chosen stop, so no content-shape check is needed.
  if (!settings.kickOnMaxTokens) return { action: 'none', why: 'kickOnMaxTokens disabled' }
  return { action: 'kick', flavor: 'max-tokens' }
}

function kickText(flavor, settings) {
  if (flavor === 'max-tokens') return settings.maxTokensKickText
  if (flavor === 'empty-completion') return settings.emptyCompletionKickText
  if (flavor === 'error') return settings.errorKickText
  return settings.interruptedKickText
}

/**
 * The guards every kicking verdict passes through before a message is sent:
 * the off switch, the runaway cap, and the cooldown. Shared by the two
 * analyses (the committed tail and the about-to-close turn) so a kick can
 * never bypass a guard by arriving through the other door.
 */
function kickGuards({ flavor }, { count, settings, lastKickAt, now, bypassCooldown }) {
  if (settings.maxConsecutiveKicks === 0) {
    return { action: 'skip', why: 'kicking disabled (maxConsecutiveKicks=0)', consecutive: count }
  }
  if (count >= settings.maxConsecutiveKicks) {
    return {
      action: 'stop',
      why: `${count} consecutive plugin kicks without progress (runaway guard, maxConsecutiveKicks=${settings.maxConsecutiveKicks})`,
      consecutive: count,
    }
  }

  const sinceLast = now - (lastKickAt ?? 0)
  if (!bypassCooldown && sinceLast < settings.cooldownMs) {
    return { action: 'skip', why: `within cooldown (${settings.cooldownMs - sinceLast}ms remaining)`, consecutive: count }
  }

  return {
    action: 'kick',
    why: `halt flavor ${flavor}`,
    flavor,
    consecutive: count + 1,
    text: kickText(flavor, settings),
    summary: kickSummary(flavor, count + 1, settings.maxConsecutiveKicks),
  }
}

/** Longest one-line notice summary V4 accepts without ellipsizing. */
export const SUMMARY_MAX_CHARS = 120

export function boundSummary(summary) {
  return summary.length > SUMMARY_MAX_CHARS ? `${summary.slice(0, SUMMARY_MAX_CHARS - 1)}…` : summary
}

function kickSummary(flavor, count, max) {
  if (flavor === 'max-tokens') return boundSummary(`Auto-resumed after a max-tokens halt (${count}/${max})`)
  if (flavor === 'empty-completion') return boundSummary(`Auto-resumed after a reasoning-only completion with no answer (${count}/${max})`)
  if (flavor === 'error') return boundSummary(`Auto-resumed after a failed turn (${count}/${max})`)
  return 'Auto-resumed after an interrupted turn'
}

/**
 * The whole decision for one analysis of one session. Stateless apart from the
 * cooldown: the consecutive-kick count comes from the events themselves.
 *
 * @param {object} input
 * @param {readonly object[]} input.events - the session's event snapshot.
 * @param {object} input.settings - resolved settings (src/config.mjs).
 * @param {number} input.lastKickAt - timestamp of this process's last kick for the session (0 if none).
 * @param {number} input.now - current timestamp.
 * @param {boolean} input.isSubagent - the session is a delegated child.
 * @param {boolean} [input.bypassCooldown] - ignore the cooldown gate. Used by the
 *   `continueKicker` kick service: a caller that just watched a turn fail and is
 *   asking for exactly one recovery kick is not a watcher re-analysing the same
 *   halt a second later. Every other gate (scope, kickable halt, the
 *   maxConsecutiveKicks runaway guard) still applies.
 * @param {number} [input.knownKicks] - consecutive kicks the caller has already
 *   sent for this session since its last reset. The event log stays the source of
 *   truth, but a follow-up message only reaches it when the turn it starts claims
 *   it, so a caller that asks for kicks back to back can be reading a log one
 *   kick behind itself. The higher of the two counts wins, which is what keeps the
 *   runaway guard un-out-runnable. A reset (a genuine user message or a normally
 *   completed turn) drops the log count to 0 and the caller resets this with it.
 * @returns {{ action:'kick'|'skip'|'stop', why:string, consecutive:number,
 *             flavor?:string, text?:string, summary?:string, scopeSkipped?:true }}
 *   `consecutive` is the count including the kick being sent; on 'kick' the
 *   caller records `now` as the session's lastKickAt.
 */
export function decide({ events, settings, lastKickAt, now, isSubagent, bypassCooldown = false, knownKicks = 0 }) {
  const verdict = analyzeTail(events, settings)
  const count = Math.max(countConsecutiveKicks(events, settings), knownKicks)

  if (isSubagent && !settings.includeSubagents) {
    return { action: 'skip', why: 'subagent session excluded (includeSubagents=false)', consecutive: count, scopeSkipped: true }
  }
  if (verdict.action !== 'kick') return { action: 'skip', why: verdict.why, consecutive: count }

  return kickGuards(verdict, { count, settings, lastKickAt, now, bypassCooldown })
}

// ---------------------------------------------------------------------------
// The synchronous door: deciding at `agent/turn-stopping`, before the turn/end
// event is committed.
//
// The driver dispatches `agent/turn-stopping` (typed, serial, awaited) at the
// moment a turn is about to close, then re-reads its inbox: a follow-up
// message committed by then makes the driver open the next turn itself, in
// the same activity, instead of going idle. That is the window a client that
// holds one prompt open across turns (the ACP bridge) needs the kick in.
//
// Two facts make the decision possible there, before any turn/end exists:
//
//   - The terminal finish reason is already durable. Each `assistant/message`
//     event carries the attempt's compacted stream, and a `finish` chunk is
//     never packed into a delta run, so the last raw chunk record of the last
//     assistant message reports why the model stopped (`max-tokens`, `stop`,
//     `tool-calls`, ...). The driver derives its turn/end reason from the same
//     chunk: `max-tokens` there always becomes a `max-tokens` turn end, and
//     anything else that reaches this door is a completed step.
//   - The turn's own events are already committed: the claimed kick message
//     (a `user/message`), the assistant message, and `step/end`. The runaway
//     count reads the same log as the delayed door.
//
// What can NOT be decided here, and stays on the delayed door: `error` and
// `aborted` turn ends never dispatch `agent/turn-stopping` (the driver throws
// past it), and `interrupted` is synthesized on load, never live. A user
// abort is therefore never continued synchronously, by construction.
// ---------------------------------------------------------------------------

/**
 * The terminal finish reason kind recorded in one `assistant/message` event's
 * persisted stream, or undefined when the stream carries no `finish` chunk.
 * Delta runs are compacted; `finish` chunks are always raw `chunk` records
 * (`AssistantStreamRecord` in @deepseek-ai/dsh-llm), so scanning backward for
 * the last one is exact.
 */
export function streamFinishKind(assistantEvent) {
  const stream = assistantEvent?.data?.stream
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i--) {
    const record = stream[i]
    if (record?.type !== 'chunk') continue
    const kind = record.chunk?.type === 'finish' ? record.chunk?.reason?.kind : undefined
    if (typeof kind === 'string') return kind
  }
  return undefined
}

/**
 * The assistant message at the tail of a stopping turn: the last event that
 * may sit between it and the door is its own `step/end`. Anything else
 * (a user message, a turn boundary, an interrupted-stream prefix) means the
 * tail is not a plain model stop, and nothing is decided here.
 */
function assistantAtStoppingTail(events) {
  for (let i = (events?.length ?? 0) - 1; i >= 0; i--) {
    const e = events[i]
    if (e.type === 'assistant/message') return e.data?.interrupted === true ? null : { event: e, idx: i }
    if (e.type === 'step/end') continue
    return null
  }
  return null
}

/**
 * Classifies the about-to-close turn at `agent/turn-stopping`. Same verdict
 * shape as {@link analyzeTail}, derived from the terminal finish chunk instead
 * of a committed `turn/end` reason. Kicks only when the turn end the driver
 * is about to commit would be kickable: a `max-tokens` finish always becomes
 * a `max-tokens` turn end; any other finish that reaches this door is a
 * completed step, of which only a reasoning-only empty one is a halt.
 */
export function analyzeStoppingTail(events, settings) {
  if (!events || events.length === 0) return { action: 'none', why: 'empty session' }
  const tail = assistantAtStoppingTail(events)
  if (!tail) return { action: 'none', why: 'stopping tail is not a plain model stop' }

  const finishKind = streamFinishKind(tail.event)
  if (finishKind === 'max-tokens') {
    if (!settings.kickOnMaxTokens) return { action: 'none', why: 'kickOnMaxTokens disabled' }
    return { action: 'kick', flavor: 'max-tokens' }
  }
  if (finishKind === 'error' || finishKind === 'aborted') {
    // Defensive: the driver throws past this door on those finishes.
    return { action: 'none', why: `stream finished '${finishKind}'` }
  }
  // 'stop', 'tool-calls', or no finish chunk (the assembler defaults to stop):
  // the step completed, so only a reasoning-only empty completion is a halt.
  if (isEmptyCompletion(events, tail.idx + 1, settings)) return { action: 'kick', flavor: 'empty-completion' }
  return { action: 'none', why: 'last turn completed' }
}

/**
 * The whole decision for one `agent/turn-stopping` analysis. The synchronous
 * twin of {@link decide}: same guards (scope, off switches, runaway cap,
 * cooldown, knownKicks), same message and summary, but the verdict comes from
 * the finish chunk of the turn that is about to close rather than a committed
 * `turn/end`. There is no `bypassCooldown` here: this door never re-analyses
 * a halt it kicked moments ago.
 *
 * @param {object} input - same fields as {@link decide} minus `bypassCooldown`.
 */
export function decideAtTurnStopping({ events, settings, lastKickAt, now, isSubagent, knownKicks = 0 }) {
  const verdict = analyzeStoppingTail(events, settings)
  const count = Math.max(countConsecutiveKicks(events, settings), knownKicks)

  if (isSubagent && !settings.includeSubagents) {
    return { action: 'skip', why: 'subagent session excluded (includeSubagents=false)', consecutive: count, scopeSkipped: true }
  }
  if (verdict.action !== 'kick') return { action: 'skip', why: verdict.why, consecutive: count }

  return kickGuards(verdict, { count, settings, lastKickAt, now, bypassCooldown: false })
}
