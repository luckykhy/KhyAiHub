'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runEnginePath } = require('./toolUseLoopEngine');

test('engine path records results and advances completed plan steps', async () => {
  const constructed = [];
  const progress = [];
  const result = { success: true };
  class Engine {
    constructor(options) { constructed.push(options); }
    async executeBatch(calls) {
      return calls.map((params) => ({ tool: 'read_file', params, result, elapsed: 2 }));
    }
  }
  const ctx = {
    ToolExecutionEngine: Engine,
    hookSys: {},
    loopDetector: {},
    traceAudit: {},
    _execApproval: {},
    executedCallKeys: new Map(),
    fileReadHashes: new Map(),
    traceSessionId: 'session',
    diagTraceId: 'trace',
    requestId: 'request',
    originalUserMessage: 'read files',
    iteration: 2,
    _onToolCallOnce: () => {},
    onToolResult: () => {},
    onControlRequest: () => {},
    _streamingExec: null,
    onParallelBatch: () => {},
    toolCalls: [{ path: 'a.js' }, { path: 'b.js' }],
    totalToolCalls: 0,
    toolResults: [],
    toolCallLog: [],
    executionPlan: { steps: [{ status: 'pending' }, { status: 'pending' }] },
    onPlanProgress: (...args) => progress.push(args),
    _matchToolCallToStep: (_tool, params) => params.path === 'a.js' ? 0 : 1,
    currentPlanStep: 0,
    path: require('node:path'),
  };

  const control = await runEnginePath(ctx);

  assert.deepEqual(control, { __loopControl: null });
  assert.equal(constructed.length, 1);
  assert.equal(ctx.totalToolCalls, 2);
  assert.equal(ctx.toolResults.length, 2);
  assert.equal(ctx.toolCallLog.length, 2);
  assert.equal(ctx.currentPlanStep, 2);
  assert.deepEqual(progress, [[0, 'completed'], [1, 'in_progress'], [1, 'completed']]);
});
