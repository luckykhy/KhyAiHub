const test = require('node:test');
const assert = require('node:assert/strict');
const sc = require('../src/services/gateway/sessionCarryover');

test('builds packet with digest and recent turns', () => {
  const p = sc.createCarryoverPacket({
    agentId: 'claude-code', id: 's1', title: 'Fix login',
    turns: [
      { role: 'user', content: 'help with login bug' },
      { role: 'assistant', content: 'found it in auth.js' },
    ],
    toolTrace: [{ name: 'read', filePath: 'src/auth.js' }],
    files: ['src/auth.js'],
  });
  assert.equal(p.fromAgent, 'claude-code');
  assert.equal(p.sessionId, 's1');
  assert.equal(p.recentTurns.length, 2);
  assert.deepEqual(p.keyFiles, ['src/auth.js']);
});

test('render prompt includes digest and files', () => {
  const p = sc.createCarryoverPacket({ agentId: 'codex', digest: 'D', turns: [], files: ['a.js'] });
  const s = sc.renderCarryoverPrompt(p);
  assert.match(s, /Session carryover from codex/);
  assert.match(s, /a\.js/);
});

test('truncation note', () => {
  const s = sc.summarize('x'.repeat(100), 10);
  assert.match(s, /truncated/);
});

test('empty session safe', () => {
  const p = sc.createCarryoverPacket({});
  assert.equal(p.version, 1);
  assert.deepEqual(p.recentTurns, []);
});
