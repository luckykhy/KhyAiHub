'use strict';

/**
 * visualControlAcceptance.test.js — 统一验收器 + 阈值单一真源（T-V2 / T-V3）。
 *
 * 锁：
 *   1. effect：changed/sizeChanged 的 pass/fail/skip（G-11 sizeChanged 不再丢失）；
 *   2. acceptance：off/observe/enforce 三档语义——observe 绝不阻断，enforce 才出 blockers；
 *      全部检查点未验证 → pending_review；半失败 → fail；
 *   3. checkpointVerifier：semantic 走注入验证器，缺注入时标记 unverified（不再假装 P6）；
 *   4. thresholds：默认读数 3 / 2.0 / 0.85 / 500，env 旋钮可覆盖且非法值回落。
 */

const test = require('node:test');
const assert = require('node:assert');

const { evaluateEffect } = require('../../src/services/domain/visualControl/effect');
const { verifyVisualTask, currentMode } = require('../../src/services/domain/visualControl/acceptance');
const thresholds = require('../../src/services/domain/visualControl/thresholds');
const { CheckpointVerifier } = require('../../src/services/domain/eval/guiEval/checkpointVerifier');

test('effect：sizeChanged 期望为 true 但未变 → fail（G-11 回归锁）', () => {
  const r = evaluateEffect({ sizeChanged: true }, { width: 800, height: 600 }, { sizeChanged: false });
  assert.strictEqual(r.status, 'fail');
  assert.ok(r.evidence.includes('sizeChanged=false'));
});

test('effect：宽高兜底（无显式 sizeChanged 字段）', () => {
  assert.strictEqual(evaluateEffect({ sizeChanged: true }, { width: 800, height: 600 }, { width: 1024, height: 768 }).status, 'pass');
  assert.strictEqual(evaluateEffect({ sizeChanged: false }, { width: 800, height: 600 }, { width: 800, height: 600 }).status, 'pass');
});

test('effect：未声明期望 → skip；缺 after → fail', () => {
  assert.strictEqual(evaluateEffect({}, {}, {}).status, 'skip');
  assert.strictEqual(evaluateEffect({ changed: true }, {}, null).status, 'fail');
});

test('acceptance：observe 档绝不阻断，enforce 档才出 blockers', async () => {
  const checkpoint = { id: 'C1', type: 'ui_element', params: {} };
  const failingVerifier = { verify: async () => ({ passed: false, evidence: 'element missing' }) };

  const observed = await verifyVisualTask({
    taskId: 'vn-1', mode: 'observe', checkpoints: [checkpoint], verifier: failingVerifier,
  });
  assert.strictEqual(observed.verdict, 'observed_fail');
  assert.deepStrictEqual(observed.blockers, []);
  assert.ok(observed.warnings.length >= 1);

  const enforced = await verifyVisualTask({
    taskId: 'vn-1', mode: 'enforce', checkpoints: [checkpoint], verifier: failingVerifier,
  });
  assert.strictEqual(enforced.verdict, 'fail');
  assert.strictEqual(enforced.blockers.length, 1);

  const off = await verifyVisualTask({ mode: 'off', checkpoints: [checkpoint] });
  assert.strictEqual(off.verdict, 'off');
  assert.deepStrictEqual(off.blockers, []);
});

test('acceptance：全部检查点未验证 → pending_review（不是 pass）', async () => {
  const unverified = { verify: async () => ({ passed: false, unverified: true, evidence: 'no model' }) };
  const r = await verifyVisualTask({
    mode: 'enforce', checkpoints: [{ id: 'S1', type: 'semantic' }], verifier: unverified,
  });
  assert.strictEqual(r.verdict, 'pending_review');
  assert.strictEqual(r.blockers.length, 1);
});

test('acceptance：expected-effect 计入检查并参与裁决', async () => {
  const okVerifier = { verify: async () => ({ passed: true, evidence: 'ok' }) };
  const r = await verifyVisualTask({
    mode: 'enforce',
    checkpoints: [{ id: 'C1', type: 'ui_element' }],
    verifier: okVerifier,
    expectedEffect: { sizeChanged: true },
    before: { width: 800, height: 600 },
    after: { width: 1024, height: 768 },
  });
  assert.strictEqual(r.verdict, 'pass');
  assert.ok(r.checks.some((c) => c.id === 'expected-effect' && c.passed));
});

test('checkpointVerifier.semantic：注入验证器可判 pass；缺注入 → unverified', async () => {
  const cp = { id: 'S1', type: 'semantic', params: {} };
  const injected = new CheckpointVerifier({ semanticVerifier: async () => ({ passed: true, evidence: 'looks right' }) });
  const ok = await injected.verify(cp, {});
  assert.strictEqual(ok.passed, true);
  assert.strictEqual(ok.unverified, false);

  const bare = new CheckpointVerifier();
  const missing = await bare.verify(cp, {});
  assert.strictEqual(missing.passed, false);
  assert.strictEqual(missing.unverified, true);
});

test('thresholds：默认读数与 env 旋钮', () => {
  assert.strictEqual(thresholds.screenChangeBits({}), 3);
  assert.strictEqual(thresholds.screenChangeLuma({}), 2.0);
  assert.strictEqual(thresholds.iouDedup({}), 0.85);
  assert.strictEqual(thresholds.safetyBudget({}), 500);
  assert.strictEqual(thresholds.screenChangeBits({ KHY_VISUAL_CHANGE_BITS: '5' }), 5);
  assert.strictEqual(thresholds.screenChangeBits({ KHY_VISUAL_CHANGE_BITS: 'nope' }), 3);
  assert.strictEqual(thresholds.screenChangeLuma({ KHY_VISUAL_CHANGE_LUMA: '-1' }), 0.1);
});

test('currentMode：默认 observe，显式档位可覆盖', () => {
  assert.strictEqual(currentMode({}), 'observe');
  assert.strictEqual(currentMode({ KHY_VISUAL_ACCEPTANCE: 'enforce' }), 'enforce');
  assert.strictEqual(currentMode({ KHY_VISUAL_ACCEPTANCE: 'off' }), 'off');
  assert.strictEqual(currentMode({ KHY_VISUAL_ACCEPTANCE: 'garbage' }), 'observe');
});
