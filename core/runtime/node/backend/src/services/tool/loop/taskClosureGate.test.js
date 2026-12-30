'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTaskClosureGate } = require('./taskClosureGate');

test('taskClosureGate: parsed description steps participate in closure', () => {
  const gate = createTaskClosureGate({ env: {} });
  const verdict = gate.evaluate({
    reply: '任务已完成。',
    totalToolCalls: 1,
    toolCallLog: [{ tool: 'readFile', result: { success: true } }],
    actionTask: true,
    executionPlan: { steps: [{ description: 'remaining step', status: 'pending' }] },
  });
  assert.equal(verdict.action, 'redrive');
  assert.equal(verdict.reason, 'steps-incomplete');
});

test('taskClosureGate: bypass carries reason and is counted in stats', () => {
  const gate = createTaskClosureGate({ env: {} });
  const base = {
    reply: '让我看看。',
    totalToolCalls: 1,
    toolCallLog: [{ tool: 'readFile', result: { success: true } }],
    actionTask: true,
  };
  gate.evaluate({ ...base, uphInfoRequestActive: true });
  gate.evaluate({ ...base, actionTask: false });
  assert.equal(gate.state.stats.bypass['uph-info-request'], 1);
  assert.equal(gate.state.stats.bypass['no-closure-signal'], 1);
  assert.equal(gate.state.stats.evaluations, 2);
});

test('taskClosureGate: echo never adds another model redrive', () => {
  const gate = createTaskClosureGate({ env: {} });
  const verdict = gate.evaluate({
    reply: '任务已完成。',
    totalToolCalls: 1,
    toolCallLog: [{ tool: 'readFile', result: { success: true } }],
    actionTask: true,
    echo: true,
    executionPlan: { steps: [{ description: 'remaining step', status: 'pending' }] },
  });
  assert.equal(verdict.action, 'close_partial');
  assert.equal(verdict.reason, 'echo-no-redrive');
});
