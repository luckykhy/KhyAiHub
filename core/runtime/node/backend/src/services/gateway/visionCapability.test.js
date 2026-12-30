'use strict';

/**
 * visionCapability.test.js — 视觉判定的单一真源契约（node:test，共置）。
 *
 * 锁住的东西（每条都写成「实现退回到旧行为就会红」）：
 *   ① **灰度关 → 与历史逐字节一致**。这是"不许一刀切"红线的机器判据：门关时
 *      名字命中即 true，与重构前完全相同的布尔结果（含 env 覆盖、内置表、
 *      text-only 纠正、custom provider、measured 各层优先级）。
 *   ② **灰度开 → 查不到显式声明就拒绝放行并给出可读原因**，而不是按名字猜。
 *      已显式声明的（env / 实测 / 内置表 / custom provider / curated 修正）不受影响。
 *   ③ 拒绝原因里要点名模型、点名命中的启发式片段、并说明灰度已开。
 *   ④ explainVisionCapability 给出出处，且与 isVisionCapableModel 永不矛盾。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const vc = require('./visionCapability');

/** 门关（默认）。 */
const OFF = {};
/** 灰度开。 */
const ON = { KHY_VISION_EXPLICIT_ONLY: '1' };

/** 名字含 vision 但**没有**任何显式声明的型号 —— 判据 A 的主角。 */
const NAME_ONLY = 'acme-vision-xl';
/** 不含任何 hint 片段、也无显式声明的型号。 */
const PLAIN = 'acme-text-7b';

test('灰度总闸默认关；0/false/off/no 四种写法都认', () => {
  assert.equal(vc.isExplicitOnlyEnabled({}), false, '默认必须关（一刀切红线）');
  for (const v of ['0', 'false', 'off', 'no', 'OFF']) {
    assert.equal(vc.isExplicitOnlyEnabled({ KHY_VISION_EXPLICIT_ONLY: v }), false, v);
  }
  for (const v of ['1', 'true', 'on', 'yes']) {
    assert.equal(vc.isExplicitOnlyEnabled({ KHY_VISION_EXPLICIT_ONLY: v }), true, v);
  }
});

test('① 灰度关：名字命中即 true —— 与历史逐字节一致', () => {
  assert.equal(vc.isVisionCapableModel(NAME_ONLY, { env: OFF }), true);
  assert.equal(vc.isVisionCapableModel('gpt-4o', { env: OFF }), true);
  assert.equal(vc.isVisionCapableModel('qwen-vl-max', { env: OFF }), true);
  // 无 hint、无声明 → false
  assert.equal(vc.isVisionCapableModel(PLAIN, { env: OFF }), false);
});

test('① 灰度关：各层优先级与历史一致（env 覆盖 / 内置表 / text-only 纠正 / measured）', () => {
  // 强制纯文本压过名字启发式
  assert.equal(
    vc.isVisionCapableModel(NAME_ONLY, { env: { ...OFF, KHY_TEXT_ONLY_MODELS: NAME_ONLY } }),
    false
  );
  // 显式视觉集压过内置纯文本集
  assert.equal(
    vc.isVisionCapableModel('sensenova-6.7-flash-image', {
      env: { ...OFF, KHY_VISION_MODELS: 'sensenova-6.7-flash-image' },
    }),
    true
  );
  // 内置纯文本集纠正 'image' 片段
  assert.equal(vc.isVisionCapableModel('sensenova-6.7-flash-image', { env: OFF }), false);
  // 内置视觉精确表
  assert.equal(vc.isVisionCapableModel('step-3.7-flash', { env: OFF }), true);
  // measured 覆盖静态先验（两个方向）
  assert.equal(vc.isVisionCapableModel(PLAIN, { env: OFF, measured: 'supported' }), true);
  assert.equal(vc.isVisionCapableModel('gpt-4o', { env: OFF, measured: 'unsupported' }), false);
  // measured='unknown' 刻意穿透到静态先验
  assert.equal(vc.isVisionCapableModel('gpt-4o', { env: OFF, measured: 'unknown' }), true);
  // 空 model → false
  assert.equal(vc.isVisionCapableModel('', { env: OFF }), false);
  assert.equal(vc.isVisionCapableModel(null, { env: OFF }), false);
});

test('② 灰度开：名字含 vision 但无显式声明 → 拒绝放行（false）', () => {
  assert.equal(vc.isVisionCapableModel(NAME_ONLY, { env: ON }), false);
  assert.equal(vc.isVisionCapableModel('gpt-4o', { env: ON }), false);
  assert.equal(vc.isVisionCapableModel('qwen-vl-max', { env: ON }), false);
});

test('② 灰度开：已显式声明的一律不受影响', () => {
  // env 显式视觉集
  assert.equal(vc.isVisionCapableModel(NAME_ONLY, { env: { ...ON, KHY_VISION_MODELS: NAME_ONLY } }), true);
  // 实测
  assert.equal(vc.isVisionCapableModel(NAME_ONLY, { env: ON, measured: 'supported' }), true);
  // 内置视觉精确表
  assert.equal(vc.isVisionCapableModel('step-3.7-flash', { env: ON }), true);
  // Claude tier alias
  assert.equal(vc.isVisionCapableModel('opus', { env: ON }), true);
  // 内置纯文本集在灰度开时依旧纠正
  assert.equal(vc.isVisionCapableModel('sensenova-6.7-flash-image', { env: ON }), false);
});

test('② 灰度开：pickVisionCandidate 只挑得到显式声明过的候选', () => {
  const cands = [NAME_ONLY, 'step-3.7-flash'];
  // 门关 → 第一个（名字命中）被挑中
  assert.equal(vc.pickVisionCandidate(cands, { env: OFF }), NAME_ONLY);
  // 门开 → 第一个被拒，落到第二个（内置表）
  assert.equal(vc.pickVisionCandidate(cands, { env: ON }), 'step-3.7-flash');
  // 全无显式声明 → null
  assert.equal(vc.pickVisionCandidate([NAME_ONLY, PLAIN], { env: ON }), null);
});

test('③ 拒绝原因点名模型、点名启发式片段、说明灰度已开', () => {
  const r = vc.explainVisionCapability(NAME_ONLY, { env: ON });
  assert.equal(r.supported, false);
  assert.equal(r.source, 'explicit_only_refusal');
  assert.equal(r.model, NAME_ONLY);
  assert.ok(r.reason.includes(NAME_ONLY), '原因里要点名模型');
  assert.ok(r.reason.includes('vision'), '原因里要点名命中的启发式片段');
  assert.ok(r.reason.includes('KHY_VISION_EXPLICIT_ONLY'), '原因里要说明灰度已开');
  // 并给出补救动作
  assert.ok(r.reason.includes('KHY_VISION_MODELS'), '原因里要说明怎么补显式声明');
});

test('③ 无 hint 的型号在灰度开下也有可读原因', () => {
  const r = vc.explainVisionCapability(PLAIN, { env: ON });
  assert.equal(r.supported, false);
  assert.equal(r.source, 'explicit_only_refusal');
  assert.ok(r.reason.includes('查不到任何显式视觉声明'), r.reason);
});

test('④ explainVisionCapability 与 isVisionCapableModel 永不矛盾', () => {
  const cases = [
    [NAME_ONLY, OFF],
    [NAME_ONLY, ON],
    [PLAIN, OFF],
    [PLAIN, ON],
    ['step-3.7-flash', ON],
    ['sensenova-6.7-flash-image', ON],
    ['gpt-4o', { ...ON, KHY_TEXT_ONLY_MODELS: 'gpt-4o' }],
    ['gpt-4o', { ...OFF, measured: 'unsupported' }],
  ];
  for (const [model, env] of cases) {
    const bool = vc.isVisionCapableModel(model, { env });
    const explained = vc.explainVisionCapability(model, { env });
    assert.equal(explained.supported, bool, `${model} / ${JSON.stringify(env)} 两种口径矛盾`);
    assert.ok(typeof explained.reason === 'string' && explained.reason.length > 0, '必须有原因');
    assert.ok(typeof explained.source === 'string' && explained.source.length > 0, '必须有出处');
  }
});

test('空 model：explain 走 empty_model 分支，不抛', () => {
  const r = vc.explainVisionCapability('', { env: ON });
  assert.equal(r.supported, false);
  assert.equal(r.source, 'empty_model');
  assert.doesNotThrow(() => vc.explainVisionCapability(null, { env: ON }));
  assert.doesNotThrow(() => vc.explainVisionCapability(undefined));
});
