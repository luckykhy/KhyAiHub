const test = require('node:test');
const assert = require('node:assert/strict');
const mr = require('../src/services/gateway/mcpRouter');

test('register and list tools', async () => {
  const r = mr.createMcpRouter();
  r.register('search-server', { web_search: async () => ['hit'] });
  assert.deepEqual(r.listTools(), [{ tool: 'web_search', server: 'search-server' }]);
  assert.deepEqual(await r.callTool('web_search', {}), ['hit']);
});

test('conflict throws', () => {
  const r = mr.createMcpRouter();
  r.register('a', { t: async () => 1 });
  assert.throws(() => r.register('b', { t: async () => 2 }), /conflict/);
});

test('unknown tool throws', async () => {
  const r = mr.createMcpRouter();
  await assert.rejects(() => r.callTool('nope', {}), /unknown tool/);
});

test('unregister frees tools', () => {
  const r = mr.createMcpRouter();
  r.register('a', { t: async () => 1 });
  r.unregister('a');
  assert.deepEqual(r.listTools(), []);
});
