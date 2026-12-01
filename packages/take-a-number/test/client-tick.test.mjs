// KAN-106 regression: the yellow "waiting Ns" dock froze at the enqueue-time
// value ("0s" forever). The take-a-number daemon only flushes a status frame
// when queue state changes, and its 15 s keepalive frames ({type:'keepalive'})
// are dropped by the client feed (TanClient.events forwards only type==='status'),
// so while a queue is static the browser never gets a new frame and the dock
// never re-renders. The fix extrapolates the wait from the frame's top-level
// `asOf` (waitedMs is exact at frame time) and re-renders on a local 1 s tick.
//
// There is no DOM here, so the browser half is loaded the way the client loader
// loads it (window.__ModuleLoader__.load) against a STATEFUL stub React: useState
// slots persist across renders (the hook order is stable because SessionWaitDock
// calls its hooks unconditionally — the Rules-of-Hooks gate), and useEffect is
// captured so the test can run it and grab the interval callback. `Date`,
// `setInterval` and `clearInterval` are shadowed through the module-loader
// Function's own parameters, so the test drives a fake clock without touching
// globals. Pattern: packages/loop-watchdog/test/client.test.mjs.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/client.mjs', import.meta.url), 'utf8')

/** Expand function components (with the fake hooks) down to plain elements. */
function expand(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(expand)
  const { type, props, children } = node
  if (typeof type === 'function') return expand(type({ ...props, children }))
  return { type, props, children: (children ?? []).map(expand) }
}

/** Flatten an expanded tree to every rendered string (text nodes). */
function collectText(node, out = []) {
  if (node === null || node === undefined) return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { node.forEach((n) => collectText(n, out)); return out }
  if (typeof node === 'object') {
    if (node.props && node.props.children != null) collectText(node.props.children, out)
    if (node.children != null) collectText(node.children, out)
  }
  return out
}

function sameDeps(a, b) {
  if (a === b) return true
  if (!Array.isArray(a) || !Array.isArray(b)) return false
  if (a.length !== b.length) return false
  return a.every((v, i) => Object.is(v, b[i]))
}

/**
 * Build a harness with a stateful React stub and a controllable fake clock.
 * `mount(snapshot)` loads the module and returns the conversation.input.dock
 * component; `render(component, props)` renders it once (running any effects
 * whose deps changed, like React) and returns the rendered text.
 */
function makeHarness() {
  const slots = []
  let hookIndex = 0
  const captured = { effects: [], intervals: [], cleared: 0, stateSets: 0 }
  const effectState = []
  const store = { value: null }
  const clock = { now: 0 }

  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'Fragment',
    useState: (initial) => {
      const i = hookIndex++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      const set = (v) => { slots[i] = typeof v === 'function' ? v(slots[i]) : v; captured.stateSets++ }
      return [slots[i], set]
    },
    useEffect: (fn, deps) => { captured.effects.push({ fn, deps }) },
    useRef: (initial) => ({ current: initial }),
    // The feed is bypassed: return whatever snapshot the test wants rendered.
    useSyncExternalStore: () => store.value,
  }

  const fakeDate = { now: () => clock.now }
  const setIntervalStub = (cb, ms) => { captured.intervals.push({ cb, ms }); return captured.intervals.length }
  const clearIntervalStub = () => { captured.cleared++ }

  return {
    captured,
    effectState,
    setNow(v) { clock.now = v },
    mount(snapshot) {
      store.value = { snapshot, error: null, mode: 'stream' }
      const registrations = []
      const slotService = {
        inject: (_name, fn) => { fn(); return () => {} },
        register: (spec, component) => { registrations.push({ spec, component }); return () => {} },
      }
      const ctxEffects = []
      const ctx = {
        connection: { rpc: { call: async () => ({ ok: true, value: {} }) } },
        slots: slotService,
        effect: (fn) => { ctxEffects.push(fn) },
        get: () => undefined,
      }
      const document = {
        hidden: false, addEventListener: () => {}, removeEventListener: () => {},
        getElementById: () => null, createElement: () => ({ dataset: {} }), head: { appendChild: () => {} },
      }
      const window = {
        __ModuleLoader__: { load: (spec) => { window.__loaded = spec } },
        fetch: undefined,
        setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
      }
      // eslint-disable-next-line no-new-func
      new Function('window', 'document', 'console', 'Date', 'setInterval', 'clearInterval', source)(
        window, document, { error() {}, warn() {}, log() {} }, fakeDate, setIntervalStub, clearIntervalStub)
      const exports = window.__loaded.factory((id) => (id === 'react' ? react : {}))
      exports.apply(ctx)
      ctxEffects.forEach((fn) => fn())
      const dock = registrations.find((r) => r.spec.name === 'conversation.input.dock')
      if (!dock) throw new Error('no conversation.input.dock registration')
      return dock.component
    },
    render(component, props) {
      hookIndex = 0
      const tree = expand(component(props))
      // Run effects whose deps changed since the last commit (React semantics).
      const pending = captured.effects.splice(0)
      pending.forEach((e, i) => {
        const prev = effectState[i]
        if (!prev || !sameDeps(prev.deps, e.deps)) {
          if (prev && typeof prev.cleanup === 'function') prev.cleanup()
          const cleanup = e.fn()
          effectState[i] = { deps: e.deps, cleanup }
        }
      })
      return collectText(tree).join(' ')
    },
  }
}

function queuedSnapshot(sessionId, { asOf, waitedMs }) {
  return {
    asOf,
    queues: [{
      id: 'apu', limit: 1, unlimited: false, used: 0, active: [],
      waiters: [{ session: sessionId, kind: 'call', waiterId: 'w1', model: 'big-moe', position: 1, waitedMs }],
    }],
  }
}

test('the dock extrapolates the wait from a stale frame (asOf 45 s ago shows 45 s)', () => {
  const h = makeHarness()
  const NOW = 1_700_000_000_000
  h.setNow(NOW)
  const Dock = h.mount(queuedSnapshot('sess-A', { asOf: NOW - 45000, waitedMs: 0 }))
  const text = h.render(Dock, { sessionId: 'sess-A' })
  assert.match(text, /waiting 45s/, `expected 'waiting 45s' in: ${text}`)
})

test('the displayed wait advances across one 1 s tick (KAN-106)', () => {
  const h = makeHarness()
  const NOW = 1_700_000_000_000
  h.setNow(NOW)
  const Dock = h.mount(queuedSnapshot('sess-A', { asOf: NOW - 45000, waitedMs: 0 }))

  const first = h.render(Dock, { sessionId: 'sess-A' })
  assert.match(first, /waiting 45s/, `expected 'waiting 45s' in: ${first}`)
  // While this session is queued the dock arms exactly one 1000 ms interval.
  assert.equal(h.captured.intervals.length, 1, 'expected one interval armed while waiting')
  assert.equal(h.captured.intervals[0].ms, 1000, 'the tick interval must be 1000 ms')

  // One second of wall-clock passes and the tick fires: setTick bumps state (a
  // re-render request in React), and the re-rendered dock shows a larger wait.
  h.setNow(NOW + 1000)
  const setsBefore = h.captured.stateSets
  h.captured.intervals[0].cb()
  assert.ok(h.captured.stateSets > setsBefore, 'the tick callback must bump state to force a re-render')

  const second = h.render(Dock, { sessionId: 'sess-A' })
  assert.match(second, /waiting 46s/, `expected 'waiting 46s' after a tick in: ${second}`)
  assert.notEqual(first, second, 'the displayed time must change across a tick')
  // Deps ([waiting]) are unchanged, so React would not re-arm the interval.
  assert.equal(h.captured.intervals.length, 1, 'the interval is not re-armed while waiting is unchanged')
})

test('the tick effect cleans up its interval (unmount path)', () => {
  const h = makeHarness()
  const NOW = 1_700_000_000_000
  h.setNow(NOW)
  const Dock = h.mount(queuedSnapshot('sess-A', { asOf: NOW - 10000, waitedMs: 0 }))
  h.render(Dock, { sessionId: 'sess-A' })
  assert.equal(h.captured.intervals.length, 1)
  const cleanup = h.effectState[0] && h.effectState[0].cleanup
  assert.equal(typeof cleanup, 'function', 'the effect returns a cleanup')
  cleanup()
  assert.equal(h.captured.cleared, 1, 'the cleanup clears the tick interval')
})

test('no tick interval is armed when the session has no call waiter', () => {
  const h = makeHarness()
  const NOW = 1_700_000_000_000
  h.setNow(NOW)
  // sess-A is not queued: the only waiter belongs to another session.
  const snapshot = {
    asOf: NOW,
    queues: [{
      id: 'apu', limit: 1, unlimited: false, used: 1, active: [{ session: 'other' }],
      waiters: [{ session: 'sess-B', kind: 'call', waiterId: 'w9', position: 1, waitedMs: 5000 }],
    }],
  }
  const Dock = h.mount(snapshot)
  const text = h.render(Dock, { sessionId: 'sess-A' })
  assert.equal(text, '', 'the dock renders nothing when this session is not queued')
  assert.equal(h.captured.intervals.length, 0, 'no interval is armed when not waiting')
})

test('without a usable asOf the dock falls back to the frame waitedMs', () => {
  const h = makeHarness()
  h.setNow(1_700_000_000_000)
  const snapshot = {
    // no asOf at all
    queues: [{
      id: 'apu', limit: 1, unlimited: false, used: 0, active: [],
      waiters: [{ session: 's', kind: 'call', waiterId: 'w', position: 1, waitedMs: 30000 }],
    }],
  }
  const Dock = h.mount(snapshot)
  const text = h.render(Dock, { sessionId: 's' })
  assert.match(text, /waiting 30s/, `expected fallback 'waiting 30s' in: ${text}`)
})
