'use strict';

/**
 * pin split 的行为测试（node:test）：
 *   - adjustSplitForPins 的最大回退比例（0 / 默认 50% / 1）；
 *   - 工作集与错误消息的 pin；
 *   - KHY_COMPACT_PIN_SPLIT 门控接线：开才改变 splitIndex，关逐字节回退。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const cc = require('../../src/services/contextCompressor');

const ENV_KEYS = [
  'KHY_COMPACT_PIN_SPLIT',
  'KHY_CONTEXT_CAPSULE',
  'KHY_COMPACT_ARCHIVE',
  'KHY_COMPACT_QUALITY_GATE',
  'KHY_CONTEXT_MICROCOMPACT',
];
const SAVED = {};
for (const k of ENV_KEYS) {
  SAVED[k] = process.env[k];
}
process.on('exit', () => {
  for (const k of ENV_KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
});

function setGates(gates) {
  for (const k of ENV_KEYS) {
    if (gates[k] === undefined) delete process.env[k];
    else process.env[k] = gates[k];
  }
  cc.resetAntiJitter();
}

function convo(errorAt) {
  const msgs = Array.from({ length: 30 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `message ${i} `.repeat(6),
  }));
  msgs[errorAt] = { role: 'tool', content: `Error: boom at ${errorAt}\nexit code 1` };
  return msgs;
}

// ── 纯函数：最大回退比例 ──────────────────────────────────────────────

test('默认上限 50%：更早的 pin 不会把分割点拉过一半', () => {
  assert.equal(cc.adjustSplitForPins(convo(1), 20, []), 20, 'floor=10，pin 在 1 不参与');
});

test('上限内的 pin 生效', () => {
  assert.equal(cc.adjustSplitForPins(convo(15), 20, []), 15);
});

test('ratio=1 恢复旧行为（可回溯到最早 pin）', () => {
  assert.equal(cc.adjustSplitForPins(convo(1), 20, [], { maxRollbackRatio: 1 }), 1);
});

test('ratio=0 完全不回退', () => {
  assert.equal(cc.adjustSplitForPins(convo(15), 20, [], { maxRollbackRatio: 0 }), 20);
});

test('坏 ratio 回落到默认值，不抛', () => {
  assert.equal(cc.adjustSplitForPins(convo(15), 20, [], { maxRollbackRatio: NaN }), 15);
  assert.equal(cc.adjustSplitForPins(convo(15), 20, [], { maxRollbackRatio: -3 }), 20);
});

test('工作集路径命中也 pin', () => {
  const msgs = convo(-1);
  msgs[12] = { role: 'assistant', content: 'editing src/services/foo.js now' };
  assert.equal(cc.adjustSplitForPins(msgs, 20, ['src/services/foo.js']), 12);
});

// ── 门控接线 ────────────────────────────────────────────────────────────

async function run(messages) {
  return cc.compress(messages, {
    estimateTokensFn: (t) => Math.ceil(String(t || '').length / 4),
    callModelFn: async () => ({ reply: '摘要：保留目标、约束与未决项。'.repeat(3) }),
    contextWindowTokens: 400,
    force: true,
    sessionId: 'test-pin-split',
  });
}

test('门控开：错误消息把 splitIndex 前移；门控关：与不开一致', async () => {
  const base = {
    KHY_CONTEXT_CAPSULE: '0',
    KHY_COMPACT_ARCHIVE: '0',
    KHY_COMPACT_QUALITY_GATE: '0',
    KHY_CONTEXT_MICROCOMPACT: '0',
  };
  setGates({ ...base, KHY_COMPACT_PIN_SPLIT: '0' });
  const off = await run(convo(15));
  setGates({ ...base, KHY_COMPACT_PIN_SPLIT: '1' });
  const on = await run(convo(15));

  assert.equal(off.summaryGenerated, true);
  assert.equal(on.summaryGenerated, true);
  assert.ok(on.splitIndex <= off.splitIndex, `开时不应更晚：${on.splitIndex} vs ${off.splitIndex}`);
  assert.ok(on.splitIndex < off.splitIndex, `错误消息应被保护：${on.splitIndex} vs ${off.splitIndex}`);
});
