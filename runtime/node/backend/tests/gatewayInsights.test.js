const test = require('node:test');
const assert = require('node:assert/strict');
const gi = require('../src/services/gateway/gatewayInsights');

test('records routing decision', () => {
  const s = gi.createInsightsStore();
  s.recordDecision({ conversationId: 'c1', chosen: 'acc-2', affinity: true, mode: 'order' });
  const snap = s.snapshot();
  assert.equal(snap.count, 1);
  assert.equal(snap.events[0].type, 'routing');
  assert.equal(snap.events[0].chosen, 'acc-2');
});

test('masking totals accumulate, no originals stored', () => {
  const s = gi.createInsightsStore();
  s.recordMasking({ count: 2, kinds: { API_KEY: 1, EMAIL: 1 } });
  s.recordMasking({ count: 1, kinds: { API_KEY: 1 } });
  const snap = s.snapshot();
  assert.deepEqual(snap.maskingTotals, { API_KEY: 2, EMAIL: 1 });
  assert.equal(JSON.stringify(snap.events).includes('sk-'), false);
});

test('quota event', () => {
  const s = gi.createInsightsStore();
  s.recordQuota({ accountId: 'a', allowed: false, remaining: 0, limit: 100 });
  assert.equal(s.snapshot().events[0].allowed, false);
});

test('ring buffer cap', () => {
  const s = gi.createInsightsStore({ cap: 5 });
  for (let i = 0; i < 20; i++) s.recordDecision({ chosen: 'x' + i });
  const snap = s.snapshot();
  assert.equal(snap.count, 5);
  assert.equal(snap.events[0].chosen, 'x15');
});

test('filter by type and since', () => {
  const s = gi.createInsightsStore();
  s.recordDecision({ chosen: 'a' });
  s.recordMasking({ count: 1, kinds: {} });
  assert.equal(s.snapshot({ type: 'masking' }).events.length, 1);
});

test('subscribe receives events and unsubscribe stops', () => {
  const s = gi.createInsightsStore();
  const got = [];
  const off = s.on(e => got.push(e.type));
  s.recordDecision({});
  off();
  s.recordDecision({});
  assert.deepEqual(got, ['routing']);
});

test('listener throw does not break recording', () => {
  const s = gi.createInsightsStore();
  s.on(() => { throw new Error('ui gone'); });
  const e = s.recordDecision({ chosen: 'ok' });
  assert.equal(e.chosen, 'ok');
});
