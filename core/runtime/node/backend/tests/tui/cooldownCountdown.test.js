'use strict';

// cooldownCountdown.test.js — 冷却倒计时 tick 的纯替换契约。
// 失败卡片的秒数在 timeline 的 text 段（Transcript 优先读 timeline），
// 安全守卫限流消息只有 content —— 两类消息都要能刷新，且无内容时引用不变。

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  applyCooldownCountdown,
  findCooldownRemaining,
} = require('../../../../../../terminal/src/cli/tui/hooks/useQueryBridge');

function cardMessage() {
  return {
    role: 'assistant',
    content: '┌─ 本次请求未能完成\n│   ⚠ 该通道此前失败\n│   冷却时间剩余: 87 秒\n└──────',
    timeline: [
      { type: 'text', text: '┌─ 本次请求未能完成\n│   ⚠ 该通道此前失败\n│   冷却时间剩余: 87 秒\n└──────' },
    ],
  };
}

test('刷新失败卡片：content 与 timeline 的秒数同步递减', () => {
  const msgs = [cardMessage()];
  const next = applyCooldownCountdown(msgs, 0, 42);
  assert.match(next[0].content, /冷却时间剩余: 42 秒/);
  assert.match(next[0].timeline[0].text, /冷却时间剩余: 42 秒/);
  assert.doesNotMatch(next[0].timeline[0].text, /87 秒/);
});

test('刷新安全守卫消息：只有 content 也生效', () => {
  const msgs = [{ role: 'assistant', content: '操作过于频繁，冷却时间剩余: 10 秒' }];
  const next = applyCooldownCountdown(msgs, 0, 3);
  assert.match(next[0].content, /冷却时间剩余: 3 秒/);
});

test('timeline 里非 text 段（工具/思考）不受影响', () => {
  const m = cardMessage();
  m.timeline.push({ type: 'tool', name: 'Bash' });
  m.timeline.push({ type: 'thinking', text: '冷却时间剩余: 87 秒' });
  const next = applyCooldownCountdown([m], 0, 5);
  assert.equal(next[0].timeline[1].type, 'tool');
  assert.match(next[0].timeline[2].text, /87 秒/, 'thinking 段不动');
});

test('无可替换内容时返回原数组引用（React 跳过重渲）', () => {
  const msgs = [{ role: 'assistant', content: '普通回答', timeline: [{ type: 'text', text: '无秒数' }] }];
  assert.strictEqual(applyCooldownCountdown(msgs, 0, 5), msgs);
});

test('越界索引返回原数组，绝不抛', () => {
  const msgs = [cardMessage()];
  assert.strictEqual(applyCooldownCountdown(msgs, 5, 3), msgs);
  assert.strictEqual(applyCooldownCountdown(msgs, -1, 3), msgs);
  assert.strictEqual(applyCooldownCountdown(null, 0, 3), null);
});

// 启动检测：失败卡片走流式提交（timeline 有 text 段，content 可能是空/旧值），
// 旧实现只在 fallback 分支检测，这条路永远起不了表 —— 这三条是回归锁。
test('流式提交的卡片：从 timeline 认出秒数', () => {
  assert.equal(findCooldownRemaining(cardMessage()), 87);
});

test('限流消息：只有 content 也认出秒数', () => {
  assert.equal(findCooldownRemaining({ content: '操作过于频繁，冷却时间剩余: 10 秒' }), 10);
});

test('tick 改过的卡片仍能认出秒数（锚点靠身份不靠数字）', () => {
  const ticked = applyCooldownCountdown([cardMessage()], 0, 86)[0];
  assert.equal(findCooldownRemaining(ticked), 86);
});

test('无冷却文本返回 null，首字段优先不被 thinking 段干扰', () => {
  assert.equal(findCooldownRemaining({ content: '普通回答' }), null);
  assert.equal(findCooldownRemaining({ content: '冷却时间剩余: 12 秒', timeline: [{ type: 'thinking', text: '冷却时间剩余: 99 秒' }] }), 12);
});
