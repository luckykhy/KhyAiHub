'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const { runSlashCommandPath } = require('./replSessionSlash');

test('slash path returns control to the REPL after /new clears the session', async () => {
  const originalLoad = Module._load;
  const cleared = [];
  Module._load = function(request, parent, isMain) {
    if (request === './ai') return { clearHistory: () => cleared.push('history') };
    if (request === './sessionClear') {
      return { resetGatewayBreakerOnSessionClear: () => cleared.push('breaker') };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    const notices = [];
    let prompted = false;
    const result = await runSlashCommandPath({
      _getSlashCommands: () => [{ cmd: '/new' }],
      _flagArgEntry: null,
      _skillEntry: null,
      _ccEntry: null,
      trimmed: '/new',
      printInfo: (line) => notices.push(line),
      recoverReadlineInput() {},
      rl: { prompt() { prompted = true; } },
    });
    assert.deepEqual(cleared, ['history', 'breaker']);
    assert.equal(prompted, true);
    assert.ok(notices.some((line) => line.includes('会话已清空')));
    assert.deepEqual(result, { __replReturn: true, value: undefined });
  } finally {
    Module._load = originalLoad;
  }
});
