const test = require('node:test');
const assert = require('node:assert/strict');
const au = require('../src/services/gateway/agentUpdater');

test('compareVersions', () => {
  assert.equal(au.compareVersions('1.2.3', '1.2.3'), 0);
  assert.equal(au.compareVersions('1.2.3', '1.3.0'), -1);
  assert.equal(au.compareVersions('v2.0.0', '1.9.9'), 1);
});

test('check outdated returns command', async () => {
  const u = au.createAgentUpdater({
    getInstalled: async () => ({ claude: '1.0.0' }),
    getLatest: async () => ({ claude: '1.1.0' }),
    methods: { claude: 'npm' },
  });
  const out = await u.check(['claude']);
  assert.equal(out[0].status, 'outdated');
  assert.match(out[0].updateCommand, /npm/);
});

test('check current', async () => {
  const u = au.createAgentUpdater({
    getInstalled: async () => ({ codex: '2.0.0' }),
    getLatest: async () => ({ codex: '2.0.0' }),
  });
  const out = await u.check(['codex']);
  assert.equal(out[0].status, 'current');
  assert.equal(out[0].updateCommand, null);
});

test('check not installed', async () => {
  const u = au.createAgentUpdater({
    getInstalled: async () => ({}),
    getLatest: async () => ({ gemini: '1.0.0' }),
  });
  const out = await u.check(['gemini']);
  assert.equal(out[0].status, 'not-installed');
});
