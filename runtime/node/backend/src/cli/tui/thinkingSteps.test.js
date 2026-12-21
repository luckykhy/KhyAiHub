'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  buildThinkingSteps,
  buildThinkCardLines,
  splitThinkingText,
  summarizeStep,
  formatDuration,
} = require('./thinkingSteps');
const { cjkWidth } = require('./wrapCjk');

test('buildThinkingSteps splits paragraphs and distributes duration', () => {
  const steps = buildThinkingSteps({
    entries: [
      {
        type: 'thinking',
        text: '读取用户意图：打招呼\n\n判断无需调用工具\n\n组织回复（中文、简短）',
        durationMs: 3200,
      },
    ],
  });
  assert.deepStrictEqual(
    steps.map((s) => s.summary),
    ['读取用户意图：打招呼', '判断无需调用工具', '组织回复（中文、简短）']
  );
  const total = steps.reduce((sum, s) => sum + s.durationMs, 0);
  assert.equal(total, 3200);
  assert.ok(steps.every((s) => s.durationMs > 0));
});

test('summarizeStep never exceeds requested columns', () => {
  const out = summarizeStep('这是一段很长的思考内容，用来验证摘要截断在四十个显示列以内不会溢出边界', 40);
  assert.ok(cjkWidth(out) <= 40);
  assert.ok(out.endsWith('…'));
});

test('splitThinkingText handles numbered lines and empty input', () => {
  assert.deepStrictEqual(splitThinkingText('1. 先看文件\n2. 再改代码'), ['1. 先看文件', '2. 再改代码']);
  assert.deepStrictEqual(splitThinkingText(''), []);
});

test('ThinkCard rows collapse to 2 steps and expand all', () => {
  const steps = buildThinkingSteps({ text: 'A\n\nB\n\nC\n\nD', totalDurationMs: 3200 });
  const collapsed = buildThinkCardLines({ steps, totalMs: 3200, cols: 80 });
  assert.ok(collapsed[0].includes('╭ 思考 · 4 步 · 3.2s · 已完成'));
  assert.ok(collapsed[0].includes('[Tab 展开] [o 只显摘要]'));
  assert.ok(collapsed.some((l) => l.includes('1. A')));
  assert.ok(collapsed.some((l) => l.includes('2. B')));
  assert.ok(!collapsed.some((l) => l.includes('3. C')));
  assert.ok(collapsed.some((l) => l.includes('还有 2 步（Tab 展开）')));
  assert.equal(collapsed[collapsed.length - 1], '╰');
  const expanded = buildThinkCardLines({ steps, totalMs: 3200, cols: 80, expanded: true });
  for (const s of ['1. A', '2. B', '3. C', '4. D']) {
    assert.ok(expanded.some((l) => l.includes(s)));
  }
  for (const ln of expanded) assert.ok(cjkWidth(ln) <= 80);
});

test('ThinkCard active shows spinner and current step; no-thinking model says so', () => {
  const steps = buildThinkingSteps({ entries: [{ type: 'thinking', text: '当前步骤' }] });
  const active = buildThinkCardLines({ steps, status: 'thinking', cols: 80 });
  assert.ok(active[0].includes('思考中 ◐'));
  assert.ok(active[0].includes('1. 当前步骤'));
  const none = buildThinkCardLines({ noThinking: true, cols: 80 });
  assert.ok(none.join('\n').includes('该模型不输出思考链'));
  assert.equal(formatDuration(400), '0.4s');
});

test('ThinkCard shows reasoning_tokens-only state and merged process line', () => {
  const tokensOnly = buildThinkCardLines({ reasoningTokens: 25, cols: 80 });
  assert.ok(tokensOnly.join('\n').includes('思考 25 tokens（内容未返回）'));
  const steps = buildThinkingSteps({ entries: [{ type: 'thinking', text: '步骤一' }] });
  const withProcess = buildThinkCardLines({
    steps,
    totalMs: 3200,
    processSteps: 5,
    processDurationMs: 3200,
    cols: 80,
  });
  assert.ok(withProcess.join('\n').includes('过程 5 步 · 3.2s'));
  const noThinkingWithProcess = buildThinkCardLines({
    noThinking: true,
    processSteps: 5,
    processDurationMs: 3200,
    cols: 80,
  });
  assert.ok(noThinkingWithProcess.join('\n').includes('过程 5 步 · 3.2s'));
});
