'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runAllFailedPath } = require('./toolUseLoopAllFailed');

test('failed web lookup injects alternative-query guidance and continues', async () => {
  const ctx = {
    _allWebRound: true,
    consecutiveWebLookupFailureIterations: 0,
    consecutiveFailureIterations: 4,
    MAX_WEB_LOOKUP_FAILURES: 2,
    toolResults: [],
    _fsl: null,
    _loopBreadcrumb: () => {},
    iteration: 2,
    allFailed: true,
    _buildToolResultMessage: () => ({ text: 'web failed' }),
    currentMessage: '',
    _injectSteerIfPresent: (message) => message,
    getSteerMessages: () => [],
  };

  const result = await runAllFailedPath(ctx);

  assert.deepEqual(result, { __loopControl: 'continue' });
  assert.equal(ctx.consecutiveWebLookupFailureIterations, 1);
  assert.equal(ctx.consecutiveFailureIterations, 0);
  assert.match(ctx.currentMessage, /Try one alternative query formulation/);
});
