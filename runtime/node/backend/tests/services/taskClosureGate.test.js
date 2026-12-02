'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createTaskClosureGate } = require('../../src/services/tool/loop/taskClosureGate');
const fs = require('node:fs');
const path = require('node:path');

const base = {
  reply: '任务已完成，全部搞定。',
  totalToolCalls: 1,
  toolCallLog: [{ tool: 'readFile', result: { success: true } }],
  actionTask: true,
  nudges: true,
  signature: 'sig-1',
  taskDescription: '读取并总结文件',
};

test('gate: resolved secondary failure does not downgrade a completed delivery', () => {
  const gate = createTaskClosureGate({ env: {} });
  const verdict = gate.evaluate({
    ...base,
    reply: '已完成重构；未能访问付费文档，已用公开资料补充。',
  });
  assert.equal(verdict.action, 'close');
  assert.equal(verdict.reason, 'concluded');
});

test('gate: incomplete plan redrives, then exhausted budget closes partial', () => {
  const gate = createTaskClosureGate({ env: {} });
  const input = { ...base, executionPlan: { steps: [{ description: '第二步', status: 'pending' }] } };
  assert.equal(gate.evaluate(input).action, 'redrive');
  const end = gate.evaluate({ ...input, reply: '任务已完成。' });
  assert.equal(end.action, 'close_partial');
  assert.equal(end.redrives, 1);
  assert.match(end.note, /第二步/);
});

test('gate: live taskboard pending redrives even without an execution plan', () => {
  const gate = createTaskClosureGate({
    env: {},
    listTasks: () => [{ subject: '待办', status: 'pending' }],
  });
  const verdict = gate.evaluate({
    ...base,
    toolCallLog: [{ tool: 'TaskCreate', result: { success: true } }],
  });
  assert.equal(verdict.action, 'redrive');
  assert.match(verdict.message, /待办/);
});

test('gate: ordinary info tool response is bypassed, not newly challenged', () => {
  const gate = createTaskClosureGate({ env: {} });
  assert.equal(gate.evaluate({ ...base, reply: '让我看看。', actionTask: false }).action, 'bypass');
});

test('gate: echo would-be redrive becomes close_partial with zero redrives', () => {
  const gate = createTaskClosureGate({ env: {} });
  const verdict = gate.evaluate({
    ...base,
    echo: true,
    executionPlan: { steps: [{ description: '未做完', status: 'pending' }] },
  });
  assert.equal(verdict.action, 'close_partial');
  assert.equal(verdict.reason, 'echo-no-redrive');
  assert.equal(verdict.redrives, 0);
  assert.match(verdict.note, /未做完/);
});

test('gate: zero-tool echo is evaluated despite soft-redrive suppression', () => {
  const gate = createTaskClosureGate({ env: {} });
  const verdict = gate.evaluate({
    ...base,
    totalToolCalls: 0,
    toolCallLog: [],
    echo: true,
    softRedriveSuppressed: true,
    executionPlan: { steps: [{ description: '回声未完成', status: 'pending' }] },
  });
  assert.equal(verdict.action, 'close_partial');
  assert.match(verdict.note, /回声未完成/);
});

test('gate: echo partial preserves verification-missing evidence gap', () => {
  const gate = createTaskClosureGate({ env: {} });
  const verdict = gate.evaluate({
    ...base,
    reply: '任务已完成，测试全部通过。',
    echo: true,
  });
  assert.equal(verdict.action, 'close_partial');
  assert.match(verdict.note, /未经证实/);
});

test('gate: same-signature repeat closes partial instead of another redrive', () => {
  const gate = createTaskClosureGate({ env: { KHY_TASK_CLOSURE_REDRIVE_MAX: '2' } });
  const input = { ...base, reply: '让我看看。' };
  assert.equal(gate.evaluate(input).action, 'redrive');
  const verdict = gate.evaluate(input);
  assert.equal(verdict.action, 'close_partial');
  assert.equal(verdict.reason, 'repeated-signature');
  assert.equal(verdict.redrives, 1);
});

test('gate: zero-tool eligibility preserved; info/circuit/nudges-off bypass', () => {
  for (const extra of [
    { uphInfoRequestActive: true },
    { circuitBrokenHandled: true },
    { softRedriveSuppressed: true },
    { nudges: false },
  ]) {
    const gate = createTaskClosureGate({ env: {} });
    assert.equal(gate.evaluate({ ...base, totalToolCalls: 0, ...extra }).action, 'bypass');
  }
  const gate = createTaskClosureGate({ env: {} });
  assert.equal(gate.evaluate({ ...base, totalToolCalls: 0, reply: '让我看看。' }).action, 'redrive');
});

test('gate: explicit disable and store failure are fail-soft', () => {
  const off = createTaskClosureGate({ env: { KHY_TASK_CLOSURE: '0' } });
  assert.equal(off.evaluate(base).action, 'bypass');
  const broken = createTaskClosureGate({
    env: {},
    listTasks: () => {
      throw new Error('store down');
    },
  });
  assert.equal(
    broken.evaluate({
      ...base,
      toolCallLog: [{ tool: 'TaskUpdate', result: { success: true } }],
    }).action,
    'close' // final delivery with no readable board evidence fails soft, never throws
  );
});

test('core: partial closure cannot auto-complete remaining plan steps', () => {
  const core = fs.readFileSync(
    path.resolve(__dirname, '../../src/services/tool/toolUseLoopCore.js'),
    'utf8'
  );
  assert.match(
    core,
    /executionPlan\s*&&\s*onPlanProgress\s*&&\s*_taskClosureGate\.state\.result\?\.action\s*!==\s*'close_partial'/
  );
  assert.match(core, /onPlanProgress\(i, 'completed'\)/);
});
