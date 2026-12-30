'use strict';

// uiSidebarStreamingBadge.test.cjs — 2026-12-10 人报障「发送后侧栏状态没有显示」。
//
// 根因：续写老会话时 buildInFlightTask 刻意不补置顶行（那一行本来就在列表里，
// sessionListLoad.ts 的注释写明），而已有行只有「激活 / 非激活」两档状态点 ——
// 流式生成期间侧栏没有任何运行中标记。修复：AppLayout 把 isStreaming +
// currentSessionId 派生成 streamingTaskId 传给 WorkspaceSidebar，命中的行亮
// 脉动点 + 「生成中」徽标（与置顶 inFlight 行同一视觉语言）。
//
// Contract (pure source scan, no DOM, no TS loader)：
//   1. WorkspaceSidebar 声明并解构 streamingTaskId（默认空串 = 没有在生成）；
//   2. 行内脉动点与「生成中」徽标都以 streamingTaskId === task.id 为闸，
//      不能误挂到别的条件上；
//   3. AppLayout 确实传了 streamingTaskId={streamingTaskId}，且派生处以
//      isStreaming 为闸（不能常亮）；
//   4. 置顶 inFlight 行的「进行中」徽标仍在 —— 两条路径并存，互不替代。
//
// runner discipline：node:test in tests/（同 uiSidebarShortcutHintstest.cjs 等邻居）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const sidebarSrc = fs.readFileSync(
  path.join(ROOT, 'src', 'renderer', 'components', 'layout', 'WorkspaceSidebar.tsx'),
  'utf-8',
);
const appLayoutSrc = fs.readFileSync(
  path.join(ROOT, 'src', 'renderer', 'components', 'layout', 'AppLayout.tsx'),
  'utf-8',
);

test('WorkspaceSidebar declares and destructures streamingTaskId with empty default', () => {
  assert.match(sidebarSrc, /streamingTaskId\?: string/, 'props 接口必须声明 streamingTaskId');
  assert.match(sidebarSrc, /streamingTaskId = ''/, '解构默认必须是空串（无生成态）');
});

test('row pulse dot and 生成中 badge are both gated on streamingTaskId === task.id', () => {
  const dotGate = (sidebarSrc.match(/streamingTaskId === task\.id \? \(/g) || []).length;
  assert.equal(dotGate, 1, '状态点三元的闸必须是 streamingTaskId === task.id，恰好一处');
  const badgeGate = (sidebarSrc.match(/streamingTaskId === task\.id && \(/g) || []).length;
  assert.equal(badgeGate, 1, '「生成中」徽标的闸必须是 streamingTaskId === task.id，恰好一处');
  assert.match(sidebarSrc, /bg-brand animate-pulse/, '脉动点视觉必须与置顶 inFlight 行同款');
});

test('AppLayout passes streamingTaskId and derives it gated on isStreaming', () => {
  assert.match(
    appLayoutSrc,
    /streamingTaskId=\{streamingTaskId\}/,
    'WorkspaceSidebar 调用点必须传入 streamingTaskId',
  );
  assert.match(
    appLayoutSrc,
    /const streamingTaskId = isStreaming && currentSessionId \? currentSessionId : ''/,
    '派生必须以 isStreaming 为闸，否则侧栏常亮',
  );
});

test('inFlight top row badge 生成中 coexists with existing 进行中 badge', () => {
  assert.match(sidebarSrc, /进行中/, '置顶 inFlight 行的「进行中」徽标不能被移除');
});
