const test = require('node:test');
const assert = require('node:assert/strict');
const ws = require('../src/services/gateway/webSearchOrchestrator');

test('tries providers in order', async () => {
  const o = ws.createSearchOrchestrator({ providers: [
    { id: 'a', search: async () => { throw new Error('fail'); }, keys: ['k1'] },
    { id: 'b', search: async () => ['hit'], keys: ['k2'] },
  ]});
  const r = await o.search('q');
  assert.equal(r.ok, true);
  assert.equal(r.provider, 'b');
  assert.deepEqual(r.results, ['hit']);
});

test('rotates keys', async () => {
  const used = [];
  const o = ws.createSearchOrchestrator({ providers: [
    { id: 'a', keys: ['k1', 'k2'], search: async (q, k) => { used.push(k); return [k]; } },
  ]});
  await o.search('q');
  await o.search('q');
  assert.deepEqual(used, ['k1', 'k2']);
});

test('empty results fall through', async () => {
  const o = ws.createSearchOrchestrator({ providers: [
    { id: 'a', search: async () => [], keys: ['k1'] },
    { id: 'b', search: async () => ['x'], keys: ['k2'] },
  ]});
  const r = await o.search('q');
  assert.equal(r.provider, 'b');
});

test('all fail returns ok false', async () => {
  const o = ws.createSearchOrchestrator({ providers: [
    { id: 'a', search: async () => { throw new Error('x'); }, keys: ['k1'] },
  ]});
  const r = await o.search('q');
  assert.equal(r.ok, false);
});

test('disabled provider skipped', async () => {
  const o = ws.createSearchOrchestrator({ providers: [
    { id: 'a', enabled: false, search: async () => ['x'], keys: ['k1'] },
    { id: 'b', search: async () => ['y'], keys: ['k2'] },
  ]});
  const r = await o.search('q');
  assert.equal(r.provider, 'b');
});
