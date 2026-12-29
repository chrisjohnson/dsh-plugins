import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ConfigError, deriveInstance, gates, isEnabled, queueFor, resolveConfig, resolveInstance } from '../src/config.mjs';

test('defaults: enabled, loopback endpoints, no queue mappings', () => {
  const { config, warnings } = resolveConfig({}, {});
  assert.equal(config.enabled, true);
  assert.equal(config.sock, '/run/take-a-number/tan.sock');
  assert.equal(config.tcp, '127.0.0.1:4100');
  assert.deepEqual(config.queues, []);
  assert.deepEqual(warnings, []);
});

test('queue mappings validate: provider required, queue optional, duplicates rejected', () => {
  const { config } = resolveConfig({ queues: [{ provider: 'local-ai-machine (apu)', queue: 'strix-apu' }] }, {});
  assert.equal(queueFor(config, 'local-ai-machine (apu)'), 'strix-apu');
  assert.equal(queueFor(config, 'other'), null);
  assert.throws(() => resolveConfig({ queues: [{ provider: 'a', queue: 'q' }, { provider: 'a', queue: 'r' }] }, {}), ConfigError);
  assert.throws(() => resolveConfig({ queues: [{ provider: 'a', queue: 'q', bogus: 1 }] }, {}), ConfigError);
  assert.throws(() => resolveConfig({ queues: [{ provider: 'a', queue: '' }] }, {}), ConfigError);
});

test('non-loopback tcp is refused', () => {
  assert.throws(() => resolveConfig({ tcp: '192.168.1.21:4100' }, {}), ConfigError);
  assert.throws(() => resolveConfig({ tcp: '0.0.0.0:4100' }, {}), ConfigError);
  const { config } = resolveConfig({ tcp: '127.0.0.1:9999' }, {});
  assert.equal(config.tcp, '127.0.0.1:9999');
});



test('dashboardUrl: empty by default, http(s) accepted, bare string rejected', () => {
  assert.equal(resolveConfig({}, {}).config.dashboardUrl, '');
  assert.equal(resolveConfig({ dashboardUrl: 'https://take-a-number.local-ai-machine.johnsonlab.dev' }, {}).config.dashboardUrl, 'https://take-a-number.local-ai-machine.johnsonlab.dev');
  assert.throws(() => resolveConfig({ dashboardUrl: 'not a url' }, {}), ConfigError);
  assert.throws(() => resolveConfig({ dashboardUrl: 123 }, {}), ConfigError);
});

test('environment overrides TAN_SOCK and TAN_TCP', () => {
  const { config } = resolveConfig({}, { TAN_SOCK: '/tmp/tan.sock', TAN_TCP: '127.0.0.1:4200' });
  assert.equal(config.sock, '/tmp/tan.sock');
  assert.equal(config.tcp, '127.0.0.1:4200');
});

test('unknown keys warn, do not throw', () => {
  const { config, warnings } = resolveConfig({ enabled: true, bogus: 1 }, {});
  assert.equal(config.enabled, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /bogus/);
});

test('deriveInstance: lab instances under a dsh-lab root, production is web', () => {
  assert.equal(deriveInstance({ DSH_HOME: '/home/dsh/dsh-deploy/.dsh' }), 'web');
  assert.equal(deriveInstance({ DSH_HOME: '/home/dsh/dsh-lab/bench/.dsh' }), 'lab-bench');
  assert.equal(deriveInstance({}), 'web');
  assert.equal(deriveInstance({ DSH_HOME: '' }), 'web');
});

test('isEnabled', () => {
  const on = resolveConfig({}, {}).config;
  const off = resolveConfig({ enabled: false }, {}).config;
  assert.equal(isEnabled(on), true);
  assert.equal(isEnabled(off), false);
});

// HTTP transport (the lease API over HTTP, for a harness with no route to the daemon's socket).
test('http defaults to empty (the socket client) and accepts an http(s) URL', async () => {
  const { resolveConfig } = await import('../src/config.mjs');
  assert.equal(resolveConfig({}, {}).config.http, '');
  assert.equal(resolveConfig({ http: 'https://take-a-number.k.example.net' }, {}).config.http, 'https://take-a-number.k.example.net');
});

test('http rejects a non-URL or a non-string', async () => {
  const { resolveConfig } = await import('../src/config.mjs');
  assert.throws(() => resolveConfig({ http: 'take-a-number.k.example.net' }, {}), /http/);
  assert.throws(() => resolveConfig({ http: 5 }, {}), /http/);
});

test('TAN_HTTP overrides the config, and a bad TAN_HTTP refuses the boot', async () => {
  const { resolveConfig } = await import('../src/config.mjs');
  assert.equal(resolveConfig({}, { TAN_HTTP: 'http://tan.internal:4100' }).config.http, 'http://tan.internal:4100');
  assert.throws(() => resolveConfig({}, { TAN_HTTP: 'nope' }), /TAN_HTTP/);
});

// A routed model alias (the daemon resolves it to a candidate before admission, so
// no queue can be named for it here) still has to be gated, or the admission proxy
// hard-queues the call under its own identity and the card reads `proxy · <model>`.
test('a queue entry may name no queue: gated, the daemon decides', () => {
  const { config } = resolveConfig({ queues: [{ provider: 'rhystic-study', queue: 'rhystic-study' }, { provider: 'router' }] }, {});
  assert.deepEqual(config.queues, [{ provider: 'rhystic-study', queue: 'rhystic-study' }, { provider: 'router' }]);
  assert.equal(gates(config, 'router'), true);
  assert.equal(queueFor(config, 'router'), null);
  assert.equal(gates(config, 'cloud'), false);
  assert.equal(queueFor(config, 'cloud'), null);
});

test('instance: the config wins, then TAN_INSTANCE, then the DSH_HOME derivation', () => {
  assert.equal(resolveInstance({ instance: 'acp' }, {}), 'acp');
  assert.equal(resolveInstance({ instance: '  acp  ' }, {}), 'acp');
  assert.equal(resolveInstance({}, { TAN_INSTANCE: 'lab-x' }), 'lab-x');
  assert.equal(resolveInstance({ instance: 'acp' }, { TAN_INSTANCE: 'ignored' }), 'acp');
  assert.equal(resolveInstance({}, { DSH_HOME: '/srv/dsh-lab/try1/.dsh' }), 'lab-try1');
  assert.equal(resolveInstance({}, { DSH_HOME: '/home/dsh/.dsh' }), 'web');
  assert.equal(resolveInstance({}, {}), 'web');
});

test('instance validates: a plain token, because it is the identity the proxy matches', () => {
  assert.throws(() => resolveConfig({ instance: 'two words' }, {}), ConfigError);
  assert.throws(() => resolveConfig({ instance: 'a/b' }, {}), ConfigError);
  assert.throws(() => resolveConfig({ instance: `${'x'.repeat(41)}` }, {}), ConfigError);
  assert.throws(() => resolveConfig({ instance: 7 }, {}), ConfigError);
  assert.equal(resolveConfig({ instance: '' }, {}).config.instance, '');
  assert.equal(resolveConfig({ instance: 'acp' }, {}).config.instance, 'acp');
});
