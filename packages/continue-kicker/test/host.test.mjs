// The real host half, mounted on a mock context: the synchronous door's
// wiring (kick at `agent/turn-stopping`, no double kick from the delayed
// watcher, never on an aborted signal, fail-open on a throwing door) and the
// delayed door's unchanged behaviour with the feature off. Needs
// @deepseek-ai/dsh-llm for createUserMessage; on a bare clone without a dsh
// installation these tests skip rather than fail.

import test from 'node:test'
import assert from 'node:assert/strict'
import { format } from 'node:util'

let host
try {
  await import('@deepseek-ai/dsh-llm')
  host = (await import('../src/host.mjs')).default
} catch {
  host = undefined
}
const skip = host === undefined ? 'no @deepseek-ai/dsh-llm installed' : false

const PLUGIN_SOURCE_KIND = 'plugin:continue-kicker'

function quietLog() {
  const lines = []
  // The host logger formats printf-style placeholders; the assertions read
  // the rendered line, so render it here too.
  const log = {
    info: (...args) => lines.push(['info', format(...args)]),
    warn: (...args) => lines.push(['warn', format(...args)]),
    error: (...args) => lines.push(['error', format(...args)]),
  }
  return { log, lines }
}

function mount({ config = {}, events = [] } = {}) {
  const { log, lines } = quietLog()
  const rootListeners = {}
  const provided = {}
  const root = {
    logger: Object.assign((() => log), { exporter: () => {} }),
    on: (name, fn) => (rootListeners[name] ??= []).push(fn),
    provide: (name, value) => (provided[name] = value),
    get: () => undefined,
  }
  const agentListeners = {}
  const kicks = []
  const agent = {
    id: 's1',
    session: { header: {}, snapshotEvents: () => events },
    ctx: { on: (name, fn) => (agentListeners[name] ??= []).push(fn) },
    followup: (message) => kicks.push(message),
  }
  host(root, config)
  for (const fn of rootListeners['agent/created'] ?? []) fn({ agent })
  return {
    agent,
    agentListeners,
    kicks,
    lines,
    provided,
    setEvents: (next) => (events = next),
    fireStopping: ({ turn = 1, signal = new AbortController().signal } = {}) => {
      for (const fn of agentListeners['agent/turn-stopping'] ?? []) fn({ agent, turn, signal })
    },
    fireSessionEvent: (event) => {
      for (const fn of agentListeners['session/event'] ?? []) fn(agent.session, event)
    },
  }
}

// Event shapes as in decide.test.mjs: a user/message event's data IS the
// message; the assistant message carries the compacted stream whose raw finish
// record reports why the model stopped. Turn numbers are explicit so the
// suppression check (sync-handled turn == committed turn/end) is exact.
let msgId = 0
const userMessage = (kind) => ({
  type: 'user/message',
  data: { id: `m${++msgId}`, role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind } },
})
const kickMessage = () => userMessage(PLUGIN_SOURCE_KIND)
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const turnEnd = (turn, kind) => ({ type: 'turn/end', data: { turn, reason: { kind } } })
const stepEnd = (turn) => ({ type: 'step/end', data: { turn, step: 1 } })
const assistant = (turn, content, finishKind, extra = {}) => ({
  type: 'assistant/message',
  data: {
    turn,
    step: 1,
    message: { role: 'assistant', content, source: { kind: 'model' } },
    stream: finishKind === undefined ? [] : [{ type: 'chunk', time: 2, chunk: { type: 'finish', reason: { kind: finishKind } } }],
    ...extra,
  },
})
const text = (t) => ({ type: 'text', text: t })
// One whole turn as the driver's log looks at its `agent/turn-stopping`
// moment: the model stopped, `step/end` is committed, `turn/end` is not yet.
const stoppingTurn = (turn, finishKind = 'max-tokens', content = [text('partial')]) => [
  turnStart(turn),
  assistant(turn, content, finishKind),
  stepEnd(turn),
]

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('sync mode kicks at the stopping boundary, in the handler, with the plugin source kind', { skip }, () => {
  const m = mount({ config: { kickSynchronouslyOnTurnEnd: true, cooldownMs: 0, liveKickDelayMs: 10_000 } })
  m.setEvents([userMessage('user'), ...stoppingTurn(1)])
  m.fireStopping({ turn: 1 })
  assert.equal(m.kicks.length, 1, 'the kick was sent synchronously inside the handler')
  const message = m.kicks[0]
  assert.equal(message.source.kind, PLUGIN_SOURCE_KIND)
  assert.ok(message.content[0].text.length > 0)
  assert.ok(m.lines.some(([level, args]) => level === 'info' && /live-sync: kicked session s1 \(flavor=max-tokens, consecutive=1\)/.test(args)))
})

test('sync mode: the delayed watcher does not re-kick or re-log the same turn end', { skip }, async () => {
  const m = mount({ config: { kickSynchronouslyOnTurnEnd: true, cooldownMs: 0, liveKickDelayMs: 5 } })
  m.setEvents([userMessage('user'), ...stoppingTurn(1)])
  m.fireStopping({ turn: 1 })
  assert.equal(m.kicks.length, 1)
  // The turn/end the driver commits right after the dispatch: the delayed
  // watcher must drop it instead of scheduling a re-analysis.
  m.fireSessionEvent(turnEnd(1, 'max-tokens'))
  await delay(30)
  assert.equal(m.kicks.length, 1, 'no second kick for the same halt')
  assert.ok(!m.lines.some(([, args]) => /live: (no kick|kicked)/.test(args)), 'the delayed door stayed silent for the handled turn')
})

test('sync mode never continues an aborted turn: an aborted signal decides nothing', { skip }, () => {
  const m = mount({ config: { kickSynchronouslyOnTurnEnd: true, cooldownMs: 0 } })
  m.setEvents([userMessage('user'), ...stoppingTurn(1)])
  const controller = new AbortController()
  controller.abort()
  m.fireStopping({ turn: 1, signal: controller.signal })
  assert.equal(m.kicks.length, 0)
})

test('sync mode honours the runaway cap: the stopping door logs the stop and suppresses the delayed door', { skip }, () => {
  const m = mount({ config: { kickSynchronouslyOnTurnEnd: true, cooldownMs: 0, maxConsecutiveKicks: 1 } })
  m.setEvents([userMessage('user'), ...stoppingTurn(1)])
  m.fireStopping({ turn: 1 })
  assert.equal(m.kicks.length, 1)
  // The kick landed, the next turn hit the same wall with no progress: the
  // guard stops. (The kick message is only in the log once claimed, so the
  // in-memory count is what bounds this.)
  m.setEvents([userMessage('user'), ...stoppingTurn(1), kickMessage(), ...stoppingTurn(2)])
  m.fireStopping({ turn: 2 })
  assert.equal(m.kicks.length, 1, 'the runaway cap held')
  assert.ok(m.lines.some(([level, args]) => level === 'error' && /live-sync: NOT kicking s1 - 1 consecutive plugin kicks/.test(args)))
  m.fireSessionEvent(turnEnd(2, 'max-tokens'))
  assert.ok(!m.lines.some(([, args]) => /live: NOT kicking/.test(args)), 'the delayed door did not log the same stop twice')
})

test('sync mode honours the cooldown', { skip }, () => {
  const m = mount({ config: { kickSynchronouslyOnTurnEnd: true, cooldownMs: 60_000 } })
  m.setEvents([userMessage('user'), ...stoppingTurn(1)])
  m.fireStopping({ turn: 1 })
  assert.equal(m.kicks.length, 1)
  m.setEvents([userMessage('user'), ...stoppingTurn(1), kickMessage(), ...stoppingTurn(2)])
  m.fireStopping({ turn: 2 })
  assert.equal(m.kicks.length, 1, 'the cooldown held')
})

test('sync mode fails open: a throwing door is logged and does not break the boundary', { skip }, () => {
  const m = mount({ config: { kickSynchronouslyOnTurnEnd: true, cooldownMs: 0 } })
  m.setEvents([userMessage('user'), ...stoppingTurn(1)])
  m.agent.followup = () => {
    throw new Error('inbox exploded')
  }
  assert.doesNotThrow(() => m.fireStopping({ turn: 1 }))
  assert.ok(m.lines.some(([level, args]) => level === 'error' && /live-sync watcher error for s1/.test(args)))
})

test('sync mode off (the default): no stopping listener, the delayed door kicks as before', { skip }, async () => {
  const m = mount({ config: { cooldownMs: 0, liveKickDelayMs: 5 } })
  assert.equal((m.agentListeners['agent/turn-stopping'] ?? []).length, 0, 'the synchronous door is not registered')
  m.setEvents([userMessage('user'), ...stoppingTurn(1, 'max-tokens'), turnEnd(1, 'max-tokens')])
  m.fireSessionEvent(turnEnd(1, 'max-tokens'))
  await delay(30)
  assert.equal(m.kicks.length, 1, 'the delayed door still kicks')
  assert.ok(m.lines.some(([level, args]) => level === 'info' && /live: kicked session s1 \(flavor=max-tokens/.test(args)))
})

test('a normally completed turn never kicks through either door', { skip }, async () => {
  const m = mount({ config: { kickSynchronouslyOnTurnEnd: true, cooldownMs: 0, liveKickDelayMs: 5 } })
  const completed = [turnStart(1), assistant(1, [text('done')], 'stop'), stepEnd(1), turnEnd(1, 'completed')]
  m.setEvents([userMessage('user'), ...completed])
  m.fireStopping({ turn: 1 })
  assert.equal(m.kicks.length, 0)
  m.fireSessionEvent(turnEnd(1, 'completed'))
  await delay(30)
  assert.equal(m.kicks.length, 0)
})