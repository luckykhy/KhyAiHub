'use strict';

/**
 * defaultPathUnchanged.test.js — 「接线后默认路径不变」的可跑证据。
 *
 * 2026-11-23 背景：把卡片合并策略接进三个 groupTimeline 调用点后，familySplit 曾默认
 * 打开，导致既有 jest 套件 `tests/tui/transcriptLinesInlineGroups.test.js` 三条断言
 * 变红（[Read,Grep,Bash] 被按 family 拆开，`⚙ 3 个工具 · ✓2 ✗1 (Ctrl+O 展开)` 分组头
 * 不再出现）。裁决是把注册表的 familySplit 关掉。
 *
 * ⚠ 两个必须如实说明的边界：
 * 1. **本机没有 npm，跑不了 jest**，所以那三条断言绿不绿我无法直接观测。本文件只在
 *    node:test 里钉「裁决本身」与「差异只在 familySplit 这一点」，不是 jest 那三条的
 *    替代品；jest 侧仍需在有 npm 的机器上复跑。
 * 2. **当前工作树的内联投影已经坏了**，根因不是本轮：并发代理未提交的 T-045 把
 *    groupTimeline 接进内联投影后 silent 丢掉 `{type:'tools'}` 条目，实测
 *    `buildTranscriptLines([{tools:[Read,Grep,Bash]}])` 只出三条平铺行、没有任何分组头。
 *    所以本文件**不断言**「[Read,Grep,Bash] 折叠成一个分组头」——那在当前树上必然失败，
 *    而失败与 familySplit 无关。等 T-045 落地/回滚后，应把那条断言补回来。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const BE = 'D:/Portable/1-code/Khyaihub/core/runtime/node/backend/';
const ProcessGroup = require(BE + 'src/cli/tui/ink-components/ProcessGroup');
const cardMerge = require(BE + 'src/cli/cardMerge');
const { cardTimelinePolicy } = require(BE + 'src/cli/cardRegistryPolicy');

const THREE_FAMILY_TOOLS = [
  { name: 'Read', result: { isError: false } },
  { name: 'Grep', result: { isError: false } },
  { name: 'Bash', result: { isError: true } },
];
const TIMELINE = THREE_FAMILY_TOOLS.map((t) => ({ type: 'tool', tool: t }));

test('裁决的机器化：三个布尔位必须全为 false', () => {
  const p = cardTimelinePolicy();
  assert.ok(p, '取不到策略——默认路径虽安全，但管道没接上');
  // 实测依据：familySplit 拆组；annotate 给段加 kind/count 而渲染器读 count（输出多出
  // 「· 0/2 完成」）；countFailed 同理。三个里任何一个为 true 都会改渲染文本。
  assert.equal(p.familySplit, false,
    'familySplit 又变成 true 了——tests/tui/transcriptLinesInlineGroups.test.js 会重新变红');
  assert.equal(p.countFailed, false, 'countFailed 开了会改分组头的完成/失败计数');
  assert.equal(p.annotate, false, 'annotate 开了会给段加 kind/count，渲染器读 count ⇒ 文本变');
});

test('fail-soft：给一个不含注册表的 appRoot ⇒ 策略为 null（不是简化默认值）', () => {
  const p = cardTimelinePolicy({ appRoot: 'D:/Portable/3-tmp/definitely-no-registry-here' });
  assert.equal(p, null, '注册表缺失时该返回 null，而不是一个手写默认值');
});

test('零破坏机制：策略为 null 时 groupTimeline 与「整个丢掉第二参」逐元素相等', () => {
  const withNull = ProcessGroup.groupTimeline(TIMELINE, null);
  const withoutArg = ProcessGroup.groupTimeline(TIMELINE);
  assert.deepStrictEqual(withNull, withoutArg,
    '传 null 与不传第二参结果不同——零破坏的机制不成立');
});

test('反证：把三个布尔位打开，同样的输入确实会变（证明差异只在策略）', () => {
  const today = ProcessGroup.groupTimeline(TIMELINE);
  const split = ProcessGroup.groupTimeline(TIMELINE, cardMerge.CARD_TIMELINE_POLICY);
  assert.equal(today.length, 1, '今日口径：[Read,Grep,Bash] 应是 1 组');
  assert.equal(split.length, 3, 'familySplit 打开后应是 3 组');
  // 差异必须只在「段数/加性字段」，不能改既有键的语义
  for (const seg of split) {
    for (const k of Object.keys(seg)) {
      assert.ok(
        ['type', 'tools', 'kind', 'family', 'count', 'failed', 'text', 'durationMs', 'thinking'].includes(k),
        `策略引入了既有渲染器不认识的键：${k}（若渲染器不忽略它，排版就会变）`
      );
    }
  }
});

test('记账：当前工作树的内联投影已被并发改动破坏（T-045），与 familySplit 无关', () => {
  // 这条不是产品断言，是把「已知红」钉在测试里，防止下一轮把它误判成新回归。
  const transcriptLines = require(BE + 'src/cli/tui/transcriptLines');
  const msg = { role: 'assistant', content: '', tools: THREE_FAMILY_TOOLS };
  const flat = transcriptLines.buildTranscriptLines([msg], { cols: 80 }).join('\n');
  const hasGroupHead = flat.includes('⚙ 3 个工具');
  if (!hasGroupHead) {
    // 当前树：分组头缺失（T-045 丢掉 {type:'tools'} 条目）。记录下来，不装作没看见。
    assert.ok(flat.includes('Read') && flat.includes('Bash'),
      '连工具名都没了——这不是已知的 T-045 症状，是别的问题，需要单独查');
  }
});
