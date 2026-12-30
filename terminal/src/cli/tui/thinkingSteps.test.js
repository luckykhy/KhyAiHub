'use strict';

const test = require('node:test');
const assert = require('node:assert');

const {
  buildThinkingSteps,
  buildThinkCardLines,
  splitThinkingText,
  summarizeStep,
  formatDuration,
  isSimilarText,
  dedupeSimilarSteps,
  dedupeThinkingText,
  normalizeStepText,
  totalDurationOf,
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

test('ThinkCard collapses to a single summary row and expands all steps', () => {
  const steps = buildThinkingSteps({ text: 'A\n\nB\n\nC\n\nD', totalDurationMs: 3200 });
  const collapsed = buildThinkCardLines({ steps, totalMs: 3200, cols: 80 });
  assert.ok(collapsed[0].includes('╭ 思考 · 4 步'));
  assert.ok(collapsed[0].includes('4 字'));
  assert.ok(collapsed[0].includes('3.2s'));
  assert.ok(collapsed[0].includes('已完成'));
  assert.ok(collapsed[0].includes('[Tab/点击 展开]'));
  // 折叠态只有摘要行 + 底边框，不显示任何步骤明细
  assert.equal(collapsed.length, 2);
  assert.equal(collapsed[collapsed.length - 1], '╰');
  const expanded = buildThinkCardLines({ steps, totalMs: 3200, cols: 80, expanded: true });
  for (const s of ['1. A', '2. B', '3. C', '4. D']) {
    assert.ok(expanded.some((l) => l.includes(s)));
  }
  for (const ln of expanded) assert.ok(cjkWidth(ln) <= 80);
});

test('ThinkCard active shows spinner and step count; details only when expanded', () => {
  const steps = buildThinkingSteps({ entries: [{ type: 'thinking', text: '当前步骤' }] });
  const active = buildThinkCardLines({ steps, status: 'thinking', cols: 80 });
  assert.ok(active[0].includes('思考中 ◐'));
  assert.ok(active[0].includes('1 步'));
  assert.ok(!active.some((l) => l.includes('1. 当前步骤')));
  const expandedActive = buildThinkCardLines({ steps, status: 'thinking', cols: 80, expanded: true });
  assert.ok(expandedActive.some((l) => l.includes('1. 当前步骤')));
  const none = buildThinkCardLines({ noThinking: true, cols: 80 });
  assert.ok(none.join('\n').includes('该模型不输出思考链'));
  assert.equal(formatDuration(400), '0.4s');
});

test('similar thinking steps merge into one and keep wall-clock duration intact', () => {
  assert.equal(normalizeStepText('  The user is asking, about ELEMENTS! '), 'theuserisaskingaboutelements');
  assert.equal(isSimilarText('The user is asking about elements that...', 'the user is asking about elements'), true);
  assert.equal(isSimilarText('读取配置文件', '写入配置文件'), false);

  const merged = dedupeSimilarSteps([
    { text: 'The user is asking about elements', durationMs: 1000 },
    { text: 'The user is asking about elements!', durationMs: 800 },
    { text: 'Now inspecting src/a.js', durationMs: 1200 },
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].mergedCount, 2);
  // 无时间戳不累加：取较长单步，避免重复段把同一段耗时算两遍
  assert.equal(merged[0].durationMs, 1000);
  assert.equal(merged[1].durationMs, 1200);

  // 有时间戳：首次开始 → 最新结束，重复/重叠段只算一次
  const spanned = dedupeSimilarSteps([
    { text: 'The user is asking about elements', startedAt: 10000, completedAt: 11000, durationMs: 1000 },
    { text: 'The user is asking about elements!', startedAt: 11000, completedAt: 11600, durationMs: 600 },
    { text: 'The user is asking, about elements?', startedAt: 11200, completedAt: 11500, durationMs: 300 },
    { text: 'Now inspecting src/a.js', startedAt: 11600, completedAt: 12800, durationMs: 1200 },
  ]);
  assert.equal(spanned.length, 2);
  assert.equal(spanned[0].startedAt, 10000);
  assert.equal(spanned[0].endedAt, 11600);
  assert.equal(spanned[0].durationMs, 1600);
  assert.equal(spanned[0].mergedCount, 3);
  assert.equal(spanned[1].durationMs, 1200);

  const steps = buildThinkingSteps({
    text: 'The user is asking about elements\n\nThe user is asking about elements!\n\nInspect the repo state',
    totalDurationMs: 3200,
  });
  assert.equal(steps.length, 2);
  assert.equal(steps.map((s) => s.index).join(','), '1,2');
  assert.equal(totalDurationOf(steps), 3200);

  const blocks = dedupeThinkingText('A block\n\nA block!\n\nB block');
  assert.equal(blocks.length, 2);
});

test('repeated "The user is asking" variants fold into one step and one summary row', () => {
  const text = [
    'The user is asking about elements that matter here',
    'The user is asking about elements that matter here!',
    'The user is asking, about elements that matter here.',
  ].join('\n\n');
  const steps = buildThinkingSteps({ text, totalDurationMs: 2400 });
  assert.equal(steps.length, 1);
  assert.equal(steps[0].index, 1);
  assert.equal(steps[0].mergedCount, 3);
  assert.equal(totalDurationOf(steps), 2400);
  const rows = buildThinkCardLines({ steps, totalMs: 2400, cols: 80 });
  assert.equal(rows.length, 2);
  assert.ok(rows[0].includes('思考 · 1 步'));
  assert.ok(rows[0].includes('2.4s'));
  assert.ok(rows[0].includes('[Tab/点击 展开]'));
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
