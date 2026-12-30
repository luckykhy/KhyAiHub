'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { runToolUseLoop } = require('../../src/services/toolUseLoopCore');

test('greeting fast path forwards options.abortSignal', async () => {
  const controller = new AbortController();
  let seen;
  const result = await runToolUseLoop('你好', {
    abortSignal: controller.signal,
    chat: async (_message, opts) => {
      seen = opts.abortSignal;
      return { reply: '你好！', provider: 'mock' };
    },
  });
  assert.equal(seen, controller.signal);
  assert.equal(result.pureGreeting, true);
});

test('greeting fast path falls back to chatOpts.signal and never calls a pre-aborted model', async () => {
  const controller = new AbortController();
  controller.abort('stop');
  let calls = 0;
  const result = await runToolUseLoop('你好', {
    chatOpts: { signal: controller.signal },
    chat: async () => {
      calls += 1;
      return { reply: '不应调用', provider: 'mock' };
    },
  });
  assert.equal(calls, 0);
  assert.equal(result.cancelled, true);
  assert.equal(result.iterations, 0);
});

test('effective model signal is external, not the pause/resume parent cascade', async () => {
  const external = new AbortController();
  const chatOptsSignal = new AbortController();
  let seen;
  const result = await runToolUseLoop('请读取 package.json 并总结', {
    abortSignal: external.signal,
    chat: async (_message, opts) => {
      seen = opts.abortSignal;
      return { reply: '已读取 package.json，无需进一步操作。', provider: 'mock' };
    },
    chatOpts: { signal: chatOptsSignal.signal },
  });
  assert.equal(seen, external.signal);
  assert.notEqual(seen, chatOptsSignal.signal);
  assert.equal(result.finalResponse, '已读取 package.json，无需进一步操作。');
});
