'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const tool = require('../../src/tools/ScreenApiTool');
const { stripScreenshot, actionFromParams } = tool;

test('screen_api tool exposes name, aliases and protocol schema', () => {
  assert.equal(tool.constructor.toolName, 'screen_api');
  assert.ok(tool.constructor.aliases.includes('ScreenApi'));
  const schema = tool.inputSchema;
  assert.equal(schema.type, 'object');
  assert.ok(schema.properties.instruction);
  assert.ok(schema.properties.actionJson);
  assert.ok(schema.properties.maxSteps);
  assert.equal(tool.isReadOnly({ action: 'observe' }), true);
  assert.equal(tool.isReadOnly({ action: 'status' }), true);
  assert.equal(tool.isReadOnly({ action: 'run' }), false);
  assert.equal(tool.isDestructive({ action: 'run' }), true);
  assert.ok(tool.prompt().length > 0);
});

test('stripScreenshot keeps snapshot local unless explicitly requested', () => {
  const raw = {
    ok: true,
    screenshotBase64: 'AAAA',
    screenshotAvailable: true,
    treeNodes: [],
    ocrLines: [],
  };
  const trimmed = stripScreenshot(raw, false);
  assert.equal('screenshotBase64' in trimmed, false);
  assert.equal(trimmed.screenshotAvailable, true);
  assert.equal(trimmed.screenshotIncluded, false);
  const full = stripScreenshot(raw, true);
  assert.equal(full.screenshotBase64, 'AAAA');
  assert.equal(full.screenshotIncluded, true);
});

test('actionFromParams accepts actionJson or flattened protocol fields', () => {
  const fromJson = actionFromParams({ actionJson: '{"action":"back"}' });
  assert.deepEqual(fromJson, { action: 'back' });
  const fromFields = actionFromParams({
    action: 'tap',
    target: { type: 'node', ref: 'r.1' },
    reason: '点按钮',
    ignored: 'drop-me',
  });
  assert.equal(fromFields.action, 'tap');
  assert.equal(fromFields.target.ref, 'r.1');
  assert.equal('ignored' in fromFields, false);
  assert.ok(actionFromParams({ actionJson: '{' }).error);
});

test('tool execute maps observe/act/cancel to the phone client and strips screenshot by default', async () => {
  const calls = [];
  const fakeClient = {
    async observe(args, opts) {
      calls.push({ op: 'observe', args, opts });
      return {
        ok: true,
        result: { ok: true, code: 'ok', screenshotBase64: 'BBBB', screenshotAvailable: true, treeNodes: [], ocrLines: [], treeQuality: 'full' },
      };
    },
    async act(action, opts) {
      calls.push({ op: 'act', action, opts });
      return { ok: true, result: { ok: true, status: 'completed', changed: true, action: action.action } };
    },
    async cancel(reason, opts) {
      calls.push({ op: 'cancel', reason, opts });
      return { ok: true, result: { ok: true, status: 'CANCELLED', summary: '已取消' } };
    },
  };
  const original = tool._client;
  tool._client = async () => fakeClient;
  try {
    const obs = await tool.execute({ action: 'observe', newSession: true });
    assert.equal(obs.success, true);
    assert.equal(obs.snapshot.screenshotIncluded, false);
    assert.equal('screenshotBase64' in obs.snapshot, false);
    assert.equal(calls[0].args.newSession, true);

    const act = await tool.execute({ action: 'act', actionJson: '{"action":"back"}' });
    assert.equal(act.success, true);
    assert.equal(calls[1].action.action, 'back');

    const direct = await tool.execute({ action: 'back', reason: '返回' });
    assert.equal(direct.success, true);
    assert.equal(calls[2].action.action, 'back');

    const cancel = await tool.execute({ action: 'cancel' });
    assert.equal(cancel.status, 'CANCELLED');
    assert.equal(calls[3].reason, 'tool_cancel');
  } finally {
    tool._client = original;
  }
});

test('tool run drives ScreenPlanner through the existing aiGateway and returns steps', async () => {
  const gatewayPath = require.resolve('../../src/services/gateway/aiGateway');
  const previousGateway = require.cache[gatewayPath];
  const prompts = [];
  let stepIndex = 0;
  require.cache[gatewayPath] = {
    id: gatewayPath,
    filename: gatewayPath,
    loaded: true,
    exports: {
      getActiveAdapter: () => ({ activeModel: 'fake-model' }),
      async generate(prompt, options) {
        prompts.push({ prompt, options });
        if (prompt.includes('当前屏幕摘要')) {
          return { text: JSON.stringify({ taskType: 'settings', outline: [{ intent: '打开无线网络', doneWhen: '显示无线网络列表' }] }) };
        }
        if (stepIndex === 0) {
          stepIndex += 1;
          return { text: JSON.stringify({ action: 'tap', target: { type: 'node', ref: 'r.0.0.3.1' }, reason: '打开无线网络' }) };
        }
        return { text: JSON.stringify({ action: 'finish', status: 'complete', summary: '已打开无线网络页面', reason: '完成' }) };
      },
    },
  };
  const calls = [];
  const snapshot = {
    ok: true,
    foregroundPackage: 'com.android.settings',
    treeQuality: 'full',
    screenWidth: 1200,
    screenHeight: 2670,
    treeNodes: [{ ref: 'r.0.0.3.1', text: '无线网络', contentDescription: '', className: 'android.view.ViewGroup', clickable: true, enabled: true, editable: false, password: false, scrollable: false, boundsInScreen: { left: 25, top: 776, right: 550, bottom: 860 } }],
    ocrLines: [],
  };
  const fakeClient = {
    async observe(args) {
      calls.push({ op: 'observe', args });
      return { ok: true, result: { ...snapshot } };
    },
    async act(action) {
      calls.push({ op: 'act', action });
      return { ok: true, result: { ok: true, status: action.action === 'finish' ? 'finished' : 'completed', changed: action.action !== 'finish', action: action.action, reason: action.reason } };
    },
    async cancel(reason) {
      calls.push({ op: 'cancel', reason });
      return { ok: true, result: { ok: true, status: 'CANCELLED', summary: '已取消' } };
    },
  };
  const originalClient = tool._client;
  tool._client = async () => fakeClient;
  try {
    const result = await tool.execute({ action: 'run', instruction: '打开无线网络', model: 'fake-model', maxSteps: 4 });
    assert.equal(result.success, true);
    assert.equal(result.action, 'run');
    assert.equal(result.status, 'completed');
    assert.equal(result.summary, '已打开无线网络页面');
    assert.match(result.taskId, /^screen-/);
    assert.ok(Array.isArray(result.steps) && result.steps.length >= 2);
    for (const step of result.steps) {
      assert.ok(step.reason && step.action_result);
    }
    assert.ok(prompts.length >= 3);
    assert.ok(calls.some((c) => c.op === 'observe' && c.args.newSession === true));
  } finally {
    tool._client = originalClient;
    if (previousGateway) require.cache[gatewayPath] = previousGateway;
    else delete require.cache[gatewayPath];
  }
});
