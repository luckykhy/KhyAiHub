'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  validateOutline,
  validateAction,
  applySafety,
  buildOutlinePrompt,
  buildStepPrompt,
  createScreenPlanner,
} = require('../../src/services/crossPlatform/screenApi/screenPlanner');
const { isSensitivePackage, isCredentialNode, isCredentialText } = require('../../src/services/crossPlatform/screenApi/screenPolicy');

function snapshot(overrides = {}) {
  return {
    foregroundPackage: 'com.android.settings',
    treeQuality: 'full',
    screenWidth: 1200,
    screenHeight: 2670,
    imageWidth: 575,
    imageHeight: 1280,
    scale: 0.4791666666666667,
    scaleY: 0.4794007490636704,
    treeNodes: [
      {
        ref: 'r.0.0.0.1',
        text: '搜索',
        contentDescription: '',
        className: 'android.widget.EditText',
        clickable: true,
        enabled: true,
        editable: true,
        password: false,
        scrollable: false,
        boundsInScreen: { left: 87, top: 253, right: 525, bottom: 321 },
      },
      {
        ref: 'r.0.0.3.1',
        text: '无线网络',
        contentDescription: '',
        className: 'android.view.ViewGroup',
        clickable: true,
        enabled: true,
        editable: false,
        password: false,
        scrollable: false,
        boundsInScreen: { left: 25, top: 776, right: 550, bottom: 860 },
      },
    ],
    ocrLines: [],
    ...overrides,
  };
}

test('policy mirrors sensitive package and credential rules', () => {
  assert.equal(isSensitivePackage('com.eg.android.AlipayGphone'), true);
  assert.equal(isSensitivePackage('com.icbc'), true);
  assert.equal(isSensitivePackage('com.android.settings'), false);
  assert.equal(isCredentialNode({ editable: true, password: true, className: 'android.widget.EditText' }), true);
  assert.equal(isCredentialNode({ editable: true, text: '请输入验证码', className: 'android.widget.EditText' }), true);
  assert.equal(isCredentialNode({ editable: false, text: '验证码', className: 'android.widget.Button' }), false);
  assert.equal(isCredentialText('Verification Code'), true);
  assert.equal(isCredentialText('无线网络'), false);
});

test('validateOutline keeps 1-5 intent-only steps and rejects coordinates', () => {
  const ok = validateOutline({
    taskType: 'settings',
    outline: [{ intent: '打开无线网络页面', doneWhen: '页面标题显示无线网络' }],
  });
  assert.equal(ok.outline.length, 1);
  assert.equal(ok.outline[0].intent, '打开无线网络页面');
  assert.throws(() => validateOutline({ outline: [] }), /1-5/);
  assert.throws(() => validateOutline({ outline: Array.from({ length: 6 }, (_, i) => ({ intent: `step ${i}` })) }), /5 步/);
  assert.throws(() => validateOutline({ outline: [{ intent: '点击 287,818 坐标' }] }), /坐标|ref/);
});

test('validateAction enforces targets, priority and strict fields', () => {
  const snap = snapshot();
  const tap = validateAction({
    action: 'tap',
    target: { type: 'node', ref: 'r.0.0.3.1' },
    reason: '打开无线网络',
  }, snap);
  assert.deepEqual(tap.target, { type: 'node', ref: 'r.0.0.3.1' });
  assert.throws(() => validateAction({ action: 'tap', reason: 'no target' }, snap), /target/);
  assert.throws(() => validateAction({ action: 'tap', target: { type: 'node', ref: 'missing' } }, snap), /不在当前快照/);
  assert.throws(() => validateAction({ action: 'tap', target: { type: 'coordinate', x: 10, y: 10 } }, snap), /坐标是最后兜底/);
  assert.throws(() => validateAction({ action: 'tap', target: { type: 'node', ref: 'r.0.0.3.1' }, extra: 1 }, snap), /不允许字段/);
  assert.throws(() => validateAction({ action: 'type', text: 'abc', target: { type: 'node', ref: 'r.0.0.3.1' } }, snap), /可编辑/);
  assert.throws(() => validateAction({ action: 'scroll', direction: 'diagonal' }, snap), /direction/);
  assert.throws(() => validateAction({ action: 'finish', status: 'complete', summary: '' }, snap), /summary/);
  assert.equal(validateAction({ action: 'wait', ms: 1000 }, snap).ms, 1000);
  assert.equal(validateAction({ action: 'finish', status: 'complete', summary: '已打开 WLAN' }, snap).status, 'complete');
});

test('coordinate target is accepted only when tree and OCR cannot supply a target', () => {
  const snap = snapshot({
    treeQuality: 'partial',
    treeNodes: [{ ref: 'r.0', text: '', clickable: false, enabled: true, editable: false, className: 'android.view.View' }],
    ocrLines: [],
  });
  const action = validateAction({ action: 'tap', target: { type: 'coordinate', x: 120, y: 300 }, reason: '兜底' }, snap);
  assert.deepEqual(action.target, { type: 'coordinate', x: 120, y: 300 });
});

test('OCR target resolves by ref or text and priority rejects coordinate when OCR exists', () => {
  const snap = snapshot({
    treeQuality: 'partial',
    treeNodes: [],
    ocrLines: [{ ref: 'ocr:0', text: '登录', center: { x: 120, y: 200 } }],
  });
  const action = validateAction({ action: 'tap', target: { type: 'ocr', ref: '登录' } }, snap);
  assert.equal(action.target.ref, 'ocr:0');
  assert.throws(() => validateAction({ action: 'tap', target: { type: 'coordinate', x: 1, y: 1 } }, snap), /OCR 行/);
});

test('applySafety converts sensitive packages and credential targets to ask_user', () => {
  const sensitive = snapshot({ foregroundPackage: 'com.eg.android.AlipayGphone' });
  const converted = applySafety({ action: 'tap', target: { type: 'node', ref: 'r.0.0.3.1' }, reason: '继续' }, sensitive);
  assert.equal(converted.action, 'ask_user');
  assert.match(converted.question, /支付\/银行\/券商/);

  const passwordSnapshot = snapshot({
    treeNodes: [{
      ref: 'r.0.0.0.1', text: '', contentDescription: '密码', className: 'android.widget.EditText',
      clickable: true, enabled: true, editable: true, password: true,
    }],
  });
  const typed = applySafety({
    action: 'type', target: { type: 'node', ref: 'r.0.0.0.1' }, text: 'secret', reason: '填密码',
  }, passwordSnapshot);
  assert.equal(typed.action, 'ask_user');
  assert.match(typed.question, /密码|验证码/);

  const ocrSnapshot = snapshot({
    treeQuality: 'partial', treeNodes: [], ocrLines: [{ ref: 'ocr:0', text: '请输入验证码' }],
  });
  const ocrTap = applySafety({ action: 'tap', target: { type: 'ocr', ref: 'ocr:0' }, reason: '点验证码' }, ocrSnapshot);
  assert.equal(ocrTap.action, 'ask_user');
});

test('planner prompts never include screenshot base64 and redact password node text', () => {
  const snap = snapshot({
    screenshotBase64: 'SHOULD_NEVER_ENTER_PROMPT',
    treeNodes: [{
      ref: 'r.1', text: 'hunter2', contentDescription: '密码', className: 'android.widget.EditText',
      clickable: true, enabled: true, editable: true, password: true,
    }],
  });
  const outlinePrompt = buildOutlinePrompt('查看设置', snap);
  const stepPrompt = buildStepPrompt({
    instruction: '查看设置', outline: [{ intent: '打开设置' }], stepIndex: 0, snapshot: snap, lastResult: null, history: [],
  });
  for (const prompt of [outlinePrompt, stepPrompt]) {
    assert.equal(prompt.includes('SHOULD_NEVER_ENTER_PROMPT'), false);
    assert.equal(prompt.includes('hunter2'), false);
  }
  assert.ok(stepPrompt.includes('r.1'));
});

test('createScreenPlanner validates model JSON and converts unsafe planner output', async () => {
  let calls = 0;
  const gateway = {
    async json(prompt, options) {
      calls += 1;
      assert.ok(options.system.includes('严格 JSON'));
      if (prompt.includes('当前屏幕摘要')) {
        return { value: { taskType: 'settings', outline: [{ intent: '打开无线网络', doneWhen: '显示 WLAN 列表' }] }, text: '{}' };
      }
      return {
        value: { action: 'tap', target: { type: 'node', ref: 'r.0.0.3.1' }, reason: '点 WLAN' },
        text: '{}',
      };
    },
  };
  const planner = createScreenPlanner({ gateway });
  const snap = snapshot();
  const outline = await planner.planOutline({ instruction: '打开无线网络', snapshot: snap });
  assert.equal(outline.value.outline.length, 1);
  const step = await planner.planStep({ instruction: '打开无线网络', outline: outline.value.outline, stepIndex: 0, snapshot: snap });
  assert.equal(step.value.action, 'tap');
  assert.equal(calls, 2);

  const sensitivePlanner = createScreenPlanner({
    gateway: {
      async json() {
        return { value: { action: 'tap', target: { type: 'node', ref: 'r.0.0.3.1' }, reason: '点' }, text: '{}' };
      },
    },
  });
  const risky = await sensitivePlanner.planStep({
    instruction: '继续', outline: [{ intent: '继续' }], stepIndex: 0,
    snapshot: snapshot({ foregroundPackage: 'com.eg.android.AlipayGphone' }),
  });
  assert.equal(risky.value.action, 'ask_user');
});
