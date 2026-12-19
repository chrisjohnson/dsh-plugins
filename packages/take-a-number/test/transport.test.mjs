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
