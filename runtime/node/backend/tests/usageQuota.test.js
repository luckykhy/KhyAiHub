const test = require('node:test');
const assert = require('node:assert/strict');
const uq = require('../src/services/gateway/usageQuota');

test('recordUsage and getTotals', () => {
  const t = uq.createUsageTracker();
  t.recordUsage({ accountId: 'a', provider: 'p', model: 'm', tokens: 10, cost: 0.1 });
  t.recordUsage({ accountId: 'a', provider: 'p', model: 'm', tokens: 5, cost: 0.05 });
  const tot = t.getTotals({ accountId: 'a' });
  assert.equal(tot.tokens, 15);
  assert.equal(tot.count, 2);
});

test('getTotals filters by provider', () => {
  const t = uq.createUsageTracker();
  t.recordUsage({ accountId: 'a', provider: 'p1', model: 'm', tokens: 10 });
  t.recordUsage({ accountId: 'a', provider: 'p2', model: 'm', tokens: 7 });
  assert.equal(t.getTotals({ provider: 'p2' }).tokens, 7);
});

test('quota check allows within limit', () => {
  const t = uq.createUsageTracker();
  t.setQuota('a', { limit: 10, windowMs: 1000, resetAt: 10000 });
  t.recordUsage({ accountId: 'a', provider: 'p', model: 'm', tokens: 3 });
  const c = t.checkQuota('a', 5000);
  assert.equal(c.allowed, true);
  assert.equal(c.remaining, 7);
});

test('quota check blocks when exhausted', () => {
  const t = uq.createUsageTracker();
  t.setQuota('a', { limit: 5, windowMs: 1000, resetAt: 10000 });
  t.recordUsage({ accountId: 'a', provider: 'p', model: 'm', tokens: 5 });
  const c = t.checkQuota('a', 5000);
  assert.equal(c.allowed, false);
  assert.equal(c.remaining, 0);
});

test('quota resets after window', () => {
  const t = uq.createUsageTracker();
  t.setQuota('a', { limit: 5, windowMs: 1000, resetAt: 5000 });
  t.recordUsage({ accountId: 'a', provider: 'p', model: 'm', tokens: 5 });
  const c = t.checkQuota('a', 6000);
  assert.equal(c.allowed, true);
  assert.equal(c.remaining, 5);
});

test('unknown account allowed', () => {
  const t = uq.createUsageTracker();
  const c = t.checkQuota('nope', 1000);
  assert.equal(c.allowed, true);
});

test('toOtlpMetrics shape', () => {
  const t = uq.createUsageTracker();
  t.recordUsage({ accountId: 'a', provider: 'p', model: 'm', tokens: 3 });
  const o = t.toOtlpMetrics();
  assert.ok(Array.isArray(o.resourceMetrics));
  assert.equal(o.resourceMetrics[0].scopeMetrics[0].metrics[0].name, 'gen_ai.client.token.usage');
});
