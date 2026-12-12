'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLineCommand } = require('./replSessionLineCommand');

test('command phase routes ai-status and returns control to readline', async () => {
  const events = [];
  const ctx = {
    _featureCapabilityMap: {
      markCommandParsed: (parsed) => events.push(['parsed', parsed.command]),
      markRouteResult: (result) => events.push(['result', result]),
    },
    parsed: { command: 'ai-status' },
    route: async () => 'ai-status',
    recoverReadlineInput: () => events.push(['recover']),
    ai: () => ({ handleAiStatus: async () => events.push(['status']) }),
    rl: { prompt: () => events.push(['prompt']) },
    _promptMode: '',
  };

  const result = await runLineCommand(ctx);

  assert.deepEqual(result, { __replReturn: true, value: undefined });
  assert.equal(ctx._promptMode, 'command');
  assert.deepEqual(events, [
    ['parsed', 'ai-status'],
    ['result', 'ai-status'],
    ['recover'],
    ['status'],
    ['prompt'],
  ]);
});
