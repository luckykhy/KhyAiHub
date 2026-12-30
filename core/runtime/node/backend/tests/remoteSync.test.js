const test = require('node:test');
const assert = require('node:assert/strict');
const rs = require('../src/services/gateway/remoteSync');

test('pull merges sources', async () => {
  const s = rs.createRemoteSync({ sources: [
    { id: 'file', fetch: async () => ({ providers: [{ id: 'p1' }], groups: [{ id: 'g1' }], settings: { theme: 'dark' } }) },
    { id: 'webdav', fetch: async () => ({ providers: [{ id: 'p2' }], groups: [], settings: { lang: 'zh' } }) },
  ]});
  const { merged, perSource } = await s.pull();
  assert.equal(merged.providers.length, 2);
  assert.equal(merged.groups.length, 1);
  assert.equal(merged.settings.theme, 'dark');
  assert.equal(perSource.length, 2);
});

test('dedupe by id first-wins', async () => {
  const s = rs.createRemoteSync({ sources: [
    { id: 'a', fetch: async () => ({ providers: [{ id: 'p1', v: 1 }] }) },
    { id: 'b', fetch: async () => ({ providers: [{ id: 'p1', v: 2 }] }) },
  ]});
  const { merged } = await s.pull();
  assert.equal(merged.providers.length, 1);
  assert.equal(merged.providers[0].v, 1);
});

test('failed source recorded', async () => {
  const s = rs.createRemoteSync({ sources: [
    { id: 'bad', fetch: async () => { throw new Error('net'); } },
    { id: 'good', fetch: async () => ({ providers: [{ id: 'p1' }] }) },
  ]});
  const { merged, perSource } = await s.pull();
  assert.equal(perSource[0].ok, false);
  assert.equal(merged.providers.length, 1);
});
