'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { runScreenTask } = require('../../src/services/crossPlatform/screenApi/screenApiRunner');
const { createScreenApiPhoneClient } = require('../../src/services/crossPlatform/screenApi/screenApiClient');

function oval(ok = true, extra = {}) {
  return { ok, result: { ok, code: 'ok', foregroundPackage: 'com.android.settings', treeNodes: [], ocrLines: [], treeQuality: 'full', taskStatus: 'RUNNING', ...extra } };
}

function fakeClient(script = {}) {
  const calls = [];
  let actions = 0;
  let observes = 0;
  let cancels = 0;
  const client = {
    async observe(args) {
      observes += 1;
      calls.push({ op: 'observe', args });
      if (typeof script.observe === 'function') return script.observe(observes, args);
      return oval();
    },
    async act(action) {
      actions += 1;
      calls.push({ op: 'act', action });
      if (typeof script.act === 'function') return script.act(actions, action);
      return { ok: true, result: { ok: true, status: 'completed', changed: true, action: action.action, reason: action.reason, executed: [], summary: 'ok' } };
    },
    async cancel(reason) {
      cancels += 1;
      calls.push({ op: 'cancel', reason });
      return { ok: true, result: { ok: true, status: 'CANCELLED', summary: '已取消', executed: [], incomplete: [] } };
    },
  };
  return { client, calls, getCounts: () => ({ actions, observes, cancels }) };
}

function plannerWithSteps(actions) {
  let index = 0;
  return {
    async planOutline() {
      return { value: { taskType: 'test', outline: [{ intent: '完成任务', doneWhen: '完成' }] }, modelInfo: { provider: 'fake' } };
    },
    async planStep() {
      const value = actions[Math.min(index, actions.length - 1)];
      index += 1;
      return { value, modelInfo: { provider: 'fake' } };
    },
  };
}

test('runner executes outline → strict actions → finish and returns verifiable steps', async () => {
  const { client, calls } = fakeClient();
  const planner = plannerWithSteps([
    { action: 'tap', target: { type: 'node', ref: 'r.1' }, reason: '点击目标' },
    { action: 'finish', status: 'complete', summary: '已打开目标页面', reason: '完成' },
  ]);
  const result = await runScreenTask({ client, planner, instruction: '打开目标页面', maxSteps: 5 });
  assert.equal(result.success, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, '已打开目标页面');
  assert.equal(result.steps.length, 2);
  for (const step of result.steps) {
    assert.equal(typeof step.reason, 'string');
    assert.ok(step.reason.length > 0);
    assert.ok(step.action_result && typeof step.action_result === 'object');
  }
  assert.equal(calls.filter((c) => c.op === 'act').length, 2);
  assert.equal(calls.filter((c) => c.op === 'observe').length, 2);
});

test('runner stops on phone ask_user and cancels the phone session', async () => {
  const { client, calls } = fakeClient({
    act: () => ({ ok: true, result: { ok: false, status: 'ask_user', guard: 'sensitive_package', question: '敏感界面，是否继续？', message: '敏感界面' } }),
  });
  const planner = plannerWithSteps([{ action: 'tap', target: { type: 'node', ref: 'r.1' }, reason: '点击' }]);
  const result = await runScreenTask({ client, planner, instruction: '在支付界面点击', maxSteps: 3 });
  assert.equal(result.status, 'ask_user');
  assert.equal(result.guard, 'sensitive_package');
  assert.match(result.question, /敏感界面/);
  assert.equal(calls.filter((c) => c.op === 'cancel' && c.reason === 'ask_user').length, 1);
});

test('runner reports CANCELLED from executor boundary summary', async () => {
  const { client } = fakeClient({
    act: () => ({
      ok: true,
      result: {
        ok: false, status: 'CANCELLED', code: 'cancelled',
        summary: '已执行 1 步；任务被用户取消（stop_button）',
        executed: [{ seq: 1, action: 'tap', status: 'completed' }],
        incomplete: ['任务已取消，后续动作未执行'],
      },
    }),
  });
  const planner = plannerWithSteps([{ action: 'tap', target: { type: 'node', ref: 'r.1' }, reason: '点击' }]);
  const result = await runScreenTask({ client, planner, instruction: '点击', maxSteps: 3 });
  assert.equal(result.status, 'CANCELLED');
  assert.equal(result.executed.length, 1);
  assert.match(result.summary, /stop_button/);
  assert.deepEqual(result.incomplete, ['任务已取消，后续动作未执行']);
});

test('runner auto-waits and re-observes on repeated same action with no progress', async () => {
  const { client, calls } = fakeClient({
    act: (_n, action) => {
      if (action.action === 'wait') {
        return { ok: true, result: { ok: false, status: 'completed', changed: false, action: 'wait', reason: action.reason, message: '等待完成', summary: 'ok' } };
      }
      return { ok: true, result: { ok: false, status: 'no_effect', code: 'no_effect', changed: false, action: action.action, reason: action.reason, message: '无变化' } };
    },
    observe: () => oval(),
  });
  const planner = plannerWithSteps([
    { action: 'tap', target: { type: 'node', ref: 'r.1' }, reason: '点一次' },
    { action: 'tap', target: { type: 'node', ref: 'r.1' }, reason: '再点一次' },
    { action: 'finish', status: 'failed', summary: '界面无变化，任务失败', reason: '结束' },
  ]);
  const result = await runScreenTask({ client, planner, instruction: '点按钮', maxSteps: 4 });
  assert.equal(result.status, 'failed');
  const waitStep = result.steps.find((s) => s.auto === true && s.action.action === 'wait');
  assert.ok(waitStep, 'expected an automatic wait step');
  assert.equal(waitStep.reason, '连续同动作且界面无变化，自动等待后重感知');
  assert.ok(waitStep.action_result);
  assert.ok(calls.some((c) => c.op === 'act' && c.action.action === 'wait' && c.action.ms === 1000));
  assert.ok(result.steps.every((s) => s.reason && s.action_result));
});

test('runner stops at max steps and cancels the phone task', async () => {
  const { client, calls } = fakeClient();
  const planner = plannerWithSteps([{ action: 'tap', target: { type: 'node', ref: 'r.1' }, reason: '反复点' }]);
  const result = await runScreenTask({ client, planner, instruction: '一直点', maxSteps: 2 });
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'max_steps');
  assert.equal(result.steps.length, 2);
  assert.ok(calls.some((c) => c.op === 'cancel' && c.reason === 'max_steps'));
});

test('screenApiClient maps the three bridge operations to signed POST paths', async () => {
  const seen = [];
  const client = createScreenApiPhoneClient({
    request: async (path, payload, options) => {
      seen.push({ path, payload, options });
      return { ok: true, status: 200, result: { ok: true, path } };
    },
  });
  const obs = await client.observe({ newSession: true });
  assert.equal(obs.ok, true);
  const act = await client.act({ action: 'back' });
  assert.equal(act.ok, true);
  const cancel = await client.cancel('stop_button');
  assert.equal(cancel.ok, true);
  assert.deepEqual(seen.map((s) => s.path), ['/screen_api/observe', '/screen_api/act', '/screen_api/cancel']);
  assert.deepEqual(seen[0].payload, { newSession: true });
  assert.deepEqual(seen[1].payload, { action: 'back' });
  assert.deepEqual(seen[2].payload, { reason: 'stop_button' });
});
