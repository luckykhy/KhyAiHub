'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runLineAi } = require('./replSessionLineAi');

test('AI phase ignores UI echo input without dispatching a model turn', async () => {
  const ctx = {
    finalAiInput: 'hello',
    aiInput: 'hello',
    looksLikeUiEchoInput: () => true,
    printInfo: () => {},
    _turnHadVisibleOutput: false,
  };

  const result = await runLineAi(ctx);

  assert.deepEqual(result, { __replReturn: true, value: undefined });
  assert.equal(ctx._turnHadVisibleOutput, true);
});
