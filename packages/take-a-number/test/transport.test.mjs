import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildClient } from '../src/transport.mjs';

class FakeSocketClient { constructor(opts) { this.kind = 'socket'; this.opts = opts; } }
class FakeHttpClient { constructor(opts) { this.kind = 'http'; this.opts = opts; } }
const classes = { TanClient: FakeSocketClient, TanHttpClient: FakeHttpClient };

test('no http: the socket client, with sock and tcp', () => {
  const { client, transport } = buildClient({ http: '', sock: '/run/tan.sock', tcp: '127.0.0.1:4100' }, 'web', classes);
  assert.equal(transport, 'socket');
  assert.equal(client.kind, 'socket');
  assert.deepEqual(client.opts, { harness: 'dsh', instance: 'web', capability: 'static', sock: '/run/tan.sock', tcp: '127.0.0.1:4100' });
});

test('http set: the HTTP client, never the socket one, and no sock/tcp passed', () => {
  const { client, transport } = buildClient({ http: 'https://tan.example.net', sock: '/run/tan.sock', tcp: '127.0.0.1:4100' }, 'web', classes);
  assert.equal(transport, 'http');
  assert.equal(client.kind, 'http');
  assert.deepEqual(client.opts, { harness: 'dsh', instance: 'web', capability: 'static', url: 'https://tan.example.net' });
});

test('a config without an http key (an older deployment row) keeps the socket client', () => {
  assert.equal(buildClient({ sock: '/s', tcp: '127.0.0.1:1' }, 'web', classes).transport, 'socket');
});

import { httpStatus, pollEvents } from '../src/transport.mjs';

test('httpStatus reads GET /api/status with the bearer token and returns the document', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return { ok: true, json: async () => ({ asOf: 1, queues: [] }) }; };
  const status = await httpStatus({ http: 'https://tan.example.net/' }, { token: 'T', fetchImpl })();
  assert.deepEqual(status, { asOf: 1, queues: [] });
  assert.equal(calls[0].url, 'https://tan.example.net/api/status');
  assert.equal(calls[0].init.headers.authorization, 'Bearer T');
});

test('httpStatus is null (never throws) when the daemon is unreachable, errors, or answers junk', async () => {
  const cfg = { http: 'https://tan.example.net' };
  assert.equal(await httpStatus(cfg, { fetchImpl: async () => { throw new Error('ECONNREFUSED'); } })(), null);
  assert.equal(await httpStatus(cfg, { fetchImpl: async () => ({ ok: false, json: async () => ({}) }) })(), null);
  assert.equal(await httpStatus(cfg, { fetchImpl: async () => ({ ok: true, json: async () => 'nope' }) })(), null);
  assert.equal((await (async () => { const f = httpStatus(cfg, { fetchImpl: async (u, i) => { assert.equal(i.headers.authorization, undefined); return { ok: true, json: async () => ({}) }; } }); return f(); })()) !== null, true);
});

test('pollEvents hands each non-null frame to the callback, survives a throwing producer, and stops', async () => {
  let tick; const timer = { id: 1 };
  const impl = (fn) => { tick = fn; return timer; };
  let cleared = null;
  const got = []; let n = 0;
  const stop = pollEvents(async () => { n += 1; if (n === 1) throw new Error('boom'); if (n === 2) return null; return { n }; }, (f) => got.push(f),
    { setIntervalImpl: impl, clearIntervalImpl: (t) => { cleared = t; } });
  await tick(); await tick(); await tick();
  assert.deepEqual(got, [{ n: 3 }]);
  stop();
  assert.equal(cleared, timer);
});
