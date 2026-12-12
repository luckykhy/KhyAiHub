'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createParallelToolExecutor } = require('./toolUseLoopParallel');

test('parallel executor reads context lazily and counts the call', async () => {
  let reads = 0;
  let totalToolCalls = 0;
  const executor = createParallelToolExecutor(() => {
    reads += 1;
    return {
      get totalToolCalls() { return totalToolCalls; },
      set totalToolCalls(value) { totalToolCalls = value; },
      hookSys: { trigger: async () => ({ blocked: true, reason: 'blocked by test' }) },
      iteration: 3,
    };
  });
  assert.equal(reads, 0);
  const call = { name: 'write_file', params: { path: 'a.txt' } };
  const result = await executor(call);
  assert.equal(reads, 1);
  assert.equal(totalToolCalls, 1);
  assert.equal(result.tool, 'write_file');
  assert.equal(result.result.success, false);
  assert.match(result.result.error, /blocked by test/);
  assert.ok(call._toolUseId);
});

test('parallel executor reuses the context across calls', async () => {
  let reads = 0;
  const executor = createParallelToolExecutor(() => {
    reads += 1;
    return {
      totalToolCalls: 0,
      hookSys: { trigger: async () => ({ blocked: true }) },
      iteration: 1,
    };
  });
  await executor({ name: 'a', params: {} });
  await executor({ name: 'b', params: {} });
  assert.equal(reads, 1);
});
