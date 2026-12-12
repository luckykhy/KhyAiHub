'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runObservabilityPath } = require('./toolUseLoopObservability');

test('observability path returns plan approval control without dispatching tools', async () => {
  const exits = [];
  const phases = [];
  const ctx = {
    _envFlagEnabled: () => false,
    iteration: 1,
    isComplex: false,
    aiResult: { reply: '', provider: 'test', tokenUsage: { total: 3 } },
    toolCalls: [{ name: 'ExitPlanMode', params: { action: 'approve', plan: 'steps' } }],
    _rewriteShellCallsForAppLaunch: (calls) => calls,
    userMessage: 'make a plan',
    planMode: true,
    onExitPlanMode: (params) => exits.push(params),
    onPhase: (event) => phases.push(event),
    _loopFsm: { fire: () => {} },
    _stripToolCalls: (text) => text,
    _stripExecutionPlan: (text) => text,
    _buildLoopEndFallbackReply: () => 'fallback plan',
    _finalExit: (reason, ok, value) => ({ reason, ok, value }),
    toolCallLog: [],
    originalUserMessage: 'make a plan',
    _usageTotals: {},
    _cumulativeUsage: (_totals, usage) => usage,
    conversationMessages: [],
    _harnessProfile: {},
  };

  const result = await runObservabilityPath(ctx);

  assert.equal(result.__loopControl, 'return');
  assert.equal(result.value.reason, 'plan-exit');
  assert.equal(result.value.value.finalResponse, 'fallback plan');
  assert.deepEqual(exits, [{ action: 'approve', plan: 'steps' }]);
  assert.equal(phases[0].kind, 'fork');
});
