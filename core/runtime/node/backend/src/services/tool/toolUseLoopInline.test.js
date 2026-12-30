'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runInlineToolPath } = require('./toolUseLoopInline');

test('inline execution handles an empty batch without dispatching tools', async () => {
  const events = [];
  const ctx = {
    toolCalls: [],
    iteration: 1,
    effectiveChatOpts: {},
    _loopBreadcrumb: (...args) => events.push(args),
  };

  const result = await runInlineToolPath(ctx);

  assert.deepEqual(result, { __loopControl: null });
  assert.deepEqual(events, [['tool-exec-batching', { iteration: 1, calls: 0 }]]);
});
