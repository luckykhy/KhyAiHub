'use strict';

// uiSessionBindingConsistency.test.cjs — 2026-12-11 人报障「左边发了消息，左边侧栏
// 没有同步工作状态和会话显示」。
//
// 现场（截图）：主区是一张空白新任务页，会话头却显示 #dadd93e7；侧栏里被点亮
// 「生成中」的是 19 小时前那条旧会话，新会话在列表里根本没有出现。
//
// 根因是「当前会话 id」与「屏幕上的消息」脱了钩：
//   1. AppLayout 拉完会话列表后默认选中最新一条（setCurrentSession(mapped[0].id)），
//      但并没有把它的消息载入消息区 —— 启动页仍是空白；
//   2. Composer 发送时无条件信任 currentSessionId，于是这句新话被当成对旧会话的
//      续写（host 追加进那条链），侧栏自然只把旧行点亮。
//
// Contract（纯源码扫描，无 DOM / 无 TS loader，与邻居 uiSidebarStreamingBadge 同款）：
//   1. 会话列表加载不再把某条会话的 id 绑成当前会话（只更新列表）；
//   2. Composer 的续写判定必须以「消息区有内容且属于该会话」为前提；
//   3. 空消息区时把 currentSessionId 归零（否则回帧认领会因为 id 不相等而放弃）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const appLayoutSrc = fs.readFileSync(
  path.join(ROOT, 'src', 'renderer', 'components', 'layout', 'AppLayout.tsx'),
  'utf-8',
);
const composerSrc = fs.readFileSync(
  path.join(ROOT, 'src', 'renderer', 'components', 'composer', 'Composer.tsx'),
  'utf-8',
);

test('会话列表加载只更新列表，不替用户选中一条会话', () => {
  assert.doesNotMatch(
    appLayoutSrc,
    /dispatch\(setCurrentSession\(mapped\[0\]\.id\)\)/,
    '默认选中会把旧会话 id 绑到空白启动页上，续写就会写进旧会话',
  );
  assert.match(appLayoutSrc, /setTasks\(mapped\)/, '列表本身仍必须更新');
});

test('Composer 续写前先确认这批消息属于当前会话', () => {
  const guard = composerSrc.match(
    /const conversationOnScreen = beforeSend\.messages\.length > 0[\s\S]{0,200}?beforeSend\.messagesSessionId === hintedSessionId/,
  );
  assert.ok(guard, '续写判定必须同时看 messages.length 与 messagesSessionId');
  assert.match(
    composerSrc,
    /const activeSessionId = conversationOnScreen \? hintedSessionId : ''/,
    '判不过就是新任务，不能拿旧 id 续写',
  );
});

test('空消息区会把 currentSessionId 归零，回帧才能认领新 id', () => {
  assert.match(
    composerSrc,
    /if \(hintedSessionId && !activeSessionId\) dispatch\(setCurrentSession\(''\)\)/,
    '不归零的话回帧的 id 与 activeSessionId 不相等，认领分支直接跳过',
  );
});
