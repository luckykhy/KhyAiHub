const test = require('node:test');
const assert = require('node:assert/strict');
const ap = require('../src/services/gateway/accountPool');

test('acquire returns account', () => {
  const p = ap.createAccountPool({ accounts: [{ id: 'a1', provider: 'claude', quotaLeft: 1 }] });
  const a = p.acquire('claude');
  assert.equal(a.id, 'a1');
});

test('exclusive blocks second acquire', () => {
  const p = ap.createAccountPool({ accounts: [{ id: 'a1', provider: 'claude', quotaLeft: 1 }] });
  p.acquire('claude');
  const b = p.acquire('claude');
  assert.equal(b, null);
});

test('release allows re-acquire', () => {
  const p = ap.createAccountPool({ accounts: [{ id: 'a1', provider: 'claude', quotaLeft: 1 }] });
  p.acquire('claude');
  p.release('a1');
  assert.equal(p.acquire('claude').id, 'a1');
});

test('markExhausted removes from rotation', () => {
  const p = ap.createAccountPool({ accounts: [
    { id: 'a1', provider: 'claude', quotaLeft: 1 },
    { id: 'a2', provider: 'claude', quotaLeft: 1 },
  ]});
  p.markExhausted('a1');
  const a = p.acquire('claude');
  assert.equal(a.id, 'a2');
});

test('failover returns next account', () => {
  const p = ap.createAccountPool({ accounts: [
    { id: 'a1', provider: 'openai', quotaLeft: 1 },
    { id: 'a2', provider: 'openai', quotaLeft: 1 },
  ]});
  p.acquire('openai'); // a1 exclusive
  const next = p.failover('openai', 'a1');
  assert.equal(next.id, 'a2');
  assert.equal(next.provider, 'openai');
});

test('provider filter', () => {
  const p = ap.createAccountPool({ accounts: [
    { id: 'a1', provider: 'claude', quotaLeft: 1 },
    { id: 'b1', provider: 'openai', quotaLeft: 1 },
  ]});
  assert.equal(p.acquire('openai').provider, 'openai');
});
