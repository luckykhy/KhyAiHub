'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { buildObservationNudge, appendNudge, isEnabled } = require('./observationNudge');

test('nudge is on by default and asks for observe → reassess → act', () => {
  const text = buildObservationNudge({});
  assert.equal(isEnabled({}), true);
  assert.match(text, /Observation check/);
  assert.match(text, /contradict/i);
  assert.match(text, /revise the remaining steps/i);
});

test('explicit off values disable it byte-for-byte (empty string)', () => {
  for (const v of ['0', 'false', 'off', 'no', ' OFF ']) {
    assert.equal(isEnabled({ KHY_LOOP_REASSESS: v }), false, `value ${v}`);
    assert.equal(buildObservationNudge({ KHY_LOOP_REASSESS: v }), '', `value ${v}`);
  }
});

test('other values leave it on', () => {
  assert.equal(isEnabled({ KHY_LOOP_REASSESS: '1' }), true);
  assert.equal(isEnabled({ KHY_LOOP_REASSESS: 'yes' }), true);
});

test('appendNudge keeps the result text and appends one system note', () => {
  const out = appendNudge('result body', {});
  assert.ok(out.startsWith('result body\n\n[SYSTEM: Observation check'));
  assert.equal(appendNudge('result body', { KHY_LOOP_REASSESS: 'off' }), 'result body');
  assert.equal(appendNudge('', {}), '\n\n' + buildObservationNudge({}));
});
