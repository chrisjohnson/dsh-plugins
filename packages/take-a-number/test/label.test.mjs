import { test } from 'node:test';
import assert from 'node:assert/strict';

import { LABEL_MAX_CHARS, cleanLabel, labelFromEvents, labelFromText, sessionLabel } from '../src/label.mjs';

// The shape T3 Code actually sends: one human message whose first block is its own
// scaffolding, with the human's words nested in <user_request>. dsh's title
// fallback takes the first words of the whole thing, which is what made the queue
// cards read "<t3_code_instructions> ## T3 Code intera".
const T3_MESSAGE = [
  '<t3_code_instructions>',
  '## T3 Code interaction mode: Default',
  'Prefer making reasonable assumptions and carrying out the user\'s request.',
  '</t3_code_instructions>',
  '<runtime_info>In case you\'re asked: you are running in T3 Code.</runtime_info>',
  '<user_request>',
  'Fix the tan cards so the prompt shows up.',
  '</user_request>',
].join('\n');

const userEvent = (text, kind = 'user') => ({ type: 'user/message', seq: 1, data: { source: { kind }, content: [{ type: 'text', text }] } });

test('cleanLabel: one line, clamped, null when empty', () => {
  assert.equal(cleanLabel('  fix   the\n deploy  '), 'fix the deploy');
  assert.equal(cleanLabel('   '), null);
  assert.equal(cleanLabel(null), null);
  assert.equal(cleanLabel(undefined), null);
  const long = cleanLabel('x'.repeat(400));
  assert.equal(long.length, LABEL_MAX_CHARS);
  assert.ok(long.endsWith('…'));
});

test('labelFromText: prefers the nested request block over the harness scaffolding', () => {
  assert.equal(labelFromText(T3_MESSAGE), 'Fix the tan cards so the prompt shows up.');
});

test('labelFromText: strips harness blocks when no request block exists', () => {
  assert.equal(labelFromText('<system-reminder>ignore me</system-reminder>\nthe real question'), 'the real question');
  // An unterminated block (a truncated title) drops everything after its opening tag.
  assert.equal(labelFromText('<t3_code_instructions> ## T3 Code intera'), null);
});

test('labelFromText: a plain prompt is its own label', () => {
  assert.equal(labelFromText('Why is the pod crash-looping?'), 'Why is the pod crash-looping?');
});

test('labelFromEvents: first human message that says something, ignoring harness-injected kinds', () => {
  const events = [
    { type: 'session', id: 's' },
    userEvent('<system-reminder>workspace notes</system-reminder>', 'agent-instructions'),
    userEvent('', 'user'),
    userEvent(T3_MESSAGE, 'user'),
    userEvent('a later turn', 'user'),
  ];
  assert.equal(labelFromEvents(events), 'Fix the tan cards so the prompt shows up.');
  assert.equal(labelFromEvents([]), null);
  assert.equal(labelFromEvents(undefined), null);
});

test('sessionLabel: a renamed or provider-written title is authoritative', () => {
  assert.equal(sessionLabel({ title: 'Pod crash-loop triage', source: 'user', events: [userEvent('ignore')] }), 'Pod crash-loop triage');
  assert.equal(sessionLabel({ title: 'Deploy script fix', source: 'provider', events: null }), 'Deploy script fix');
});

test('sessionLabel: dsh\'s fallback is re-derived from the log, and a plain one survives cleaning', () => {
  // The T3 case: the fallback is scaffolding, so the log wins.
  assert.equal(
    sessionLabel({ title: '<t3_code_instructions> ## T3 Code intera', source: 'fallback', events: [userEvent(T3_MESSAGE)] }),
    'Fix the tan cards so the prompt shows up.',
  );
  // The standalone case: the fallback already is the prompt's first words.
  assert.equal(sessionLabel({ title: 'Why is the pod crash', source: 'fallback', events: [userEvent('Why is the pod crash-looping?')] }), 'Why is the pod crash-looping?');
  // No log available (the session is not live here): keep whatever cleaned title there is.
  assert.equal(sessionLabel({ title: 'Why is the pod crash', source: 'fallback', events: null }), 'Why is the pod crash');
  assert.equal(sessionLabel({ title: null, source: null, events: null }), null);
});
