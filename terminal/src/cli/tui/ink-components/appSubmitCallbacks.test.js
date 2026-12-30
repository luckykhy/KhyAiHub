'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createHandleSubmit,
  createHandleFlag,
  createRunMemory,
  createRefreshFooter,
} = require('./appSubmitCallbacks');

test('submit callback routes shell, memory and slash input without contacting the model', () => {
  const calls = [];
  const submit = createHandleSubmit(() => ({
    planPhase: null,
    pendingImages: [],
    runBash: (text) => calls.push(['bash', text]),
    runMemory: (text) => calls.push(['memory', text]),
    runRouted: (text) => calls.push(['route', text]),
  }));
  submit('!echo hi');
  submit('#remember this');
  submit('/help');
  assert.deepEqual(calls, [
    ['bash', '!echo hi'],
    ['memory', '#remember this'],
    ['route', '/help'],
  ]);
});

test('submit callback ignores busy plan phases', () => {
  let planCalls = 0;
  const submit = createHandleSubmit(() => ({
    planPhase: 'executing',
    handlePlanCommand: () => { planCalls += 1; },
  }));
  submit('anything');
  assert.equal(planCalls, 0);
});

test('remaining submit callbacks read render context lazily', async () => {
  for (const factory of [createHandleFlag, createRunMemory, createRefreshFooter]) {
    let reads = 0;
    const callback = factory(() => {
      reads += 1;
      throw new Error('context read');
    });
    assert.equal(reads, 0);
    await assert.rejects(() => Promise.resolve().then(() => callback('x')), /context read/);
    assert.equal(reads, 1);
  }
});
