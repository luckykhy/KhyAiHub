/**
 * 反馈进化的规则推导契约。
 *
 * 锁的是三件容易在重构里悄悄变形的事：
 *   1. 阈值 —— 不足 minCount 的原因不得变成规则（一次吐槽不该改写全局提示词）。
 *   2. 稳定性 —— 同一份计数必须推出同一份规则（顺序可复算，否则提示词会无谓抖动，
 *      击穿 provider 的 prompt cache）。
 *   3. 空集 —— 没有够格的反馈时返回空串，调用方据此逐字节保持原提示词。
 *
 * 纯函数，不碰 DB / 文件，因此可以直接喂计数跑。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const ev = require('./feedbackEvolution');

test('deriveRules 丢弃未达阈值与无规则模板的原因码', () => {
  const rules = ev.deriveRules({ off_topic: 5, too_verbose: 3, wrong_fact: 1, other: 99 });
  assert.deepEqual(
    rules.map((r) => r.code),
    ['off_topic', 'too_verbose']
  );
  // other 有 label 但没有可注入的规则文本 —— 计数再高也不该产出空规则。
  assert.ok(!rules.some((r) => r.code === 'other'));
});

test('deriveRules 同计数按码名排序，保证同一份计数推出同一份规则', () => {
  const a = ev.deriveRules({ too_verbose: 4, off_topic: 4 }).map((r) => r.code);
  const b = ev.deriveRules({ off_topic: 4, too_verbose: 4 }).map((r) => r.code);
  assert.deepEqual(a, b);
  assert.deepEqual(a, ['off_topic', 'too_verbose']);
});

test('deriveRules 遵守 maxRules 上限', () => {
  const counts = { off_topic: 9, wrong_fact: 8, too_verbose: 7, broken_code: 6, refused: 5, too_slow: 4 };
  assert.equal(ev.deriveRules(counts, { maxRules: 2 }).length, 2);
});

test('buildLearnedBlock 空规则返回空串（提示词逐字节不变的前提）', () => {
  assert.equal(ev.buildLearnedBlock([]), '');
  assert.equal(ev.buildLearnedBlock(null), '');
  assert.equal(ev.buildLearnedBlock([{ code: 'other', label: '其他', count: 9, text: '' }]), '');
});

test('buildLearnedBlock 带上次数与原因标签，便于模型判断可信度', () => {
  const block = ev.buildLearnedBlock([
    { code: 'off_topic', label: '答非所问', count: 5, text: '先正面回答。' },
  ]);
  assert.match(block, /回答偏好/);
  assert.match(block, /先正面回答。/);
  assert.match(block, /5 次/);
  assert.match(block, /答非所问/);
  // 必须声明「当次指令优先」——否则自动注入会盖过用户当场的明确要求。
  assert.match(block, /当次/);
});

test('原因码表与前端文案表保持同集合（改一边必须改另一边）', () => {
  const fs = require('fs');
  const path = require('path');
  const file = path.resolve(
    __dirname,
    '../../../../delivery/channel/web/ai-frontend/src/api/messageFeedback.js'
  );
  if (!fs.existsSync(file)) {
    // 前端目录被裁掉的发行包：跳过而不是失败。
    return;
  }
  const src = fs.readFileSync(file, 'utf8');
  const codes = [...src.matchAll(/code:\s*'([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual(codes.sort(), [...ev.REASON_CODE_LIST].sort());
});
