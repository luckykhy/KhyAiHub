'use strict';

const test = require('node:test');
const assert = require('node:assert');

const cs = require('../src/services/confidenceSpotCheck');

const ON = {}; // KHY_CONFIDENCE_SPOT_CHECK 未设 → 默认开
const OFF = { KHY_CONFIDENCE_SPOT_CHECK: 'off' };

// ── 门控 ─────────────────────────────────────────────────────────────────────

test('isEnabled: 默认开(未设)', () => {
  assert.strictEqual(cs.isEnabled({}), true);
  assert.strictEqual(cs.isEnabled(undefined), true);
});

test('isEnabled: 仅显式 0/false/off/no 关闭', () => {
  for (const v of ['0', 'false', 'off', 'no', 'OFF', 'False']) {
    assert.strictEqual(cs.isEnabled({ KHY_CONFIDENCE_SPOT_CHECK: v }), false, `v=${v}`);
  }
  for (const v of ['1', 'true', 'on', 'yes', '']) {
    assert.strictEqual(cs.isEnabled({ KHY_CONFIDENCE_SPOT_CHECK: v }), true, `v=${v}`);
  }
});

// ── 零工具轮次的「已验证」自称(T-022 盲区)────────────────────────────────────

test('标注「已验证」且零工具 → 出提醒', () => {
  const r = cs.scanConfidenceClaims('该方案已验证,可以放心使用。', {}, ON);
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].kind, 'confidence-claim');
  assert.strictEqual(r[0].status, 'unbacked');
  assert.match(r[0].claim, /已验证/);
});

test('「查过了/我检查过/已确认」同属自称', () => {
  for (const text of ['我查过了,没有问题。', '我检查过了,逻辑正确。', '该配置已确认生效。']) {
    const r = cs.scanConfidenceClaims(text, {}, ON);
    assert.strictEqual(r.length, 1, text);
  }
});

test('英文自称 I have verified → 提醒;I have not verified → 不提醒(词形排除)', () => {
  const r = cs.scanConfidenceClaims('I have verified this behavior.', {}, ON);
  assert.strictEqual(r.length, 1);
  assert.deepStrictEqual(cs.scanConfidenceClaims('I have not verified this behavior.', {}, ON), []);
});

// ── 有工具实据 → 不提醒 ─────────────────────────────────────────────────────

test('本轮有成功工具(toolCallLog)→ 不提醒', () => {
  const r = cs.scanConfidenceClaims(
    '该方案已验证,可以放心使用。',
    { toolCallLog: [{ tool: 'test', params: {}, success: true }] },
    ON
  );
  assert.deepStrictEqual(r, []);
});

test('result.success 形状同样算成功;失败工具不算背书', () => {
  const ok = cs.scanConfidenceClaims(
    '该方案已验证。',
    { toolCallLog: [{ tool: 'x', result: { success: true } }] },
    ON
  );
  assert.deepStrictEqual(ok, []);
  const fail = cs.scanConfidenceClaims(
    '该方案已验证。',
    { toolCallLog: [{ tool: 'x', success: false }] },
    ON
  );
  assert.strictEqual(fail.length, 1);
});

test('hasSuccessfulTool 谓词优先于日志', () => {
  const yes = cs.scanConfidenceClaims('我查过了。', { hasSuccessfulTool: () => true }, ON);
  assert.deepStrictEqual(yes, []);
  const no = cs.scanConfidenceClaims('我查过了。', { hasSuccessfulTool: () => false }, ON);
  assert.strictEqual(no.length, 1);
  // 谓词抛异常 → 保守当作有实据,不提醒
  const boom = cs.scanConfidenceClaims('我查过了。', { hasSuccessfulTool: () => { throw new Error('boom'); } }, ON);
  assert.deepStrictEqual(boom, []);
});

// ── 否定 / 疑问 / 条件 / 真值域 → 不误提醒 ─────────────────────────────────

test('否定句「没有验证过」→ 不提醒(复用 claimReconciler 否定判定)', () => {
  assert.deepStrictEqual(cs.scanConfidenceClaims('我没有验证过这个结论,只是猜测。', {}, ON), []);
  assert.deepStrictEqual(cs.scanConfidenceClaims('该结论未验证过。', {}, ON), []);
});

test('待验证 / 未验证 / 将验证 无完成态词形 → 不提醒', () => {
  for (const text of ['该结论待验证。', '该结论未验证。', '稍后将验证此假设。']) {
    assert.deepStrictEqual(cs.scanConfidenceClaims(text, {}, ON), [], text);
  }
});

test('疑问句与条件语境不是自称 → 不提醒', () => {
  assert.deepStrictEqual(cs.scanConfidenceClaims('这个方案已验证了吗?', {}, ON), []);
  assert.deepStrictEqual(cs.scanConfidenceClaims('如果已验证,请告诉我结果。', {}, ON), []);
  assert.deepStrictEqual(cs.scanConfidenceClaims('是否已确认过这个数字?', {}, ON), []);
});

test('确定性真值域句子(isDeterministicTruthDomain)→ 不误提醒', () => {
  const r = cs.scanConfidenceClaims(
    '6*7 = 42,已验证无误。',
    { isDeterministicTruthDomain: () => true },
    ON
  );
  assert.deepStrictEqual(r, []);
});

test('同一句只提醒一次(去重);上限 MAX_FINDINGS 截断', () => {
  const dup = cs.scanConfidenceClaims('该方案已验证,可行。该方案已验证,可行。', {}, ON);
  assert.strictEqual(dup.length, 1);
  const many = cs.scanConfidenceClaims(
    Array.from({ length: 6 }, (_, i) => `第${i}项已确认无误。`).join(''),
    {},
    ON
  );
  assert.strictEqual(many.length, cs.MAX_FINDINGS);
});

// ── 门控关 → 全空 + note=null ───────────────────────────────────────────────

test('门控关:scan 返空、note 返 null(逐字节回退)', () => {
  assert.deepStrictEqual(cs.scanConfidenceClaims('该方案已验证。', {}, { env: OFF }), []);
  const findings = cs.scanConfidenceClaims('该方案已验证。', {}, ON);
  assert.strictEqual(cs.buildSpotCheckNote(findings, OFF), null);
});

// ── buildSpotCheckNote ──────────────────────────────────────────────────────

test('无 findings → null;有 findings → VERIFY_MARKER 同锚注记', () => {
  assert.strictEqual(cs.buildSpotCheckNote([], ON), null);
  assert.strictEqual(cs.buildSpotCheckNote(undefined, ON), null);
  const findings = cs.scanConfidenceClaims('该方案已验证,可以放心使用。', {}, ON);
  const note = cs.buildSpotCheckNote(findings, ON);
  assert.ok(note.startsWith('\n\n【khyos 确定性复核】'));
  assert.match(note, /已验证/);
  assert.match(note, /该方案已验证,可以放心使用/);
  assert.match(note, /无对应成功工具调用/);
});

// ── 畸形输入绝不抛 ──────────────────────────────────────────────────────────

test('畸形输入不抛、返回空', () => {
  assert.doesNotThrow(() => cs.scanConfidenceClaims());
  assert.doesNotThrow(() => cs.scanConfidenceClaims(null));
  assert.doesNotThrow(() => cs.scanConfidenceClaims(123));
  assert.doesNotThrow(() => cs.scanConfidenceClaims('已验证', 'not-an-object', ON));
  assert.doesNotThrow(() => cs.scanConfidenceClaims('已验证', { toolCallLog: 'bad' }, ON));
  assert.doesNotThrow(() => cs.scanConfidenceClaims('已验证', { isDeterministicTruthDomain: () => { throw new Error('boom'); } }, ON));
  assert.doesNotThrow(() => cs.buildSpotCheckNote());
  assert.doesNotThrow(() => cs.buildSpotCheckNote('bad', OFF));
});
