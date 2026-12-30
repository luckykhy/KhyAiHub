'use strict';

// sessionStateBroadcast.test.cjs — 活动超时/会话状态机的跨端接线契约。
//
// 钉住的是一条「缺一处就静默无效」的链路（本仓有同型历史事故）：
//   (a) host：状态机叶存在，host 侧按 KHY_DESKTOP_ACTIVITY_TIMEOUT 门控，
//       发 ai.sessionState，并在 chunk/tool 回调里喂 activity；
//   (b) main：点号→冒号映射存在，ai.sessionState 进中继条件，且 hold/resume/renew
//       真的接到 AiRequestLifecycle；
//   (c) preload：onAiSessionState 监听 ai:sessionState 且可退订；
//   (d) lifecycle：hold/renew/resume 与 absoluteMs 存在（行为由
//       aiRequestLifecycle.test.mjs 覆盖）。
//
// 风格照 turnPhaseBroadcast.test.cjs：纯源码级断言（本仓无 jsdom，也不为此新增依赖）。
// runner 纪律：node:test；绝不用裸 describe/test/expect。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const projectRoot = join(__dirname, '..');
const hostPath = join(projectRoot, 'src', 'host', 'index.ts');
const fsmPath = join(projectRoot, 'src', 'host', 'sessionStateMachine.ts');
const mainPath = join(projectRoot, 'src', 'main', 'index.ts');
const preloadPath = join(projectRoot, 'src', 'preload', 'index.ts');
const lifecyclePath = join(projectRoot, 'src', 'main', 'aiRequestLifecycle.ts');

function read(p) {
  return readFileSync(p, 'utf-8').replace(/^﻿/, '');
}

// 去掉注释再断言：设计沿革说明里会出现同样的词，对注释断言会误报。
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^[ \t]*\/\/.*$/gm, '');
}

test('状态机叶存在且导出了测试所需的全部转移', () => {
  const src = stripComments(read(fsmPath));
  assert.match(src, /export function createSessionStateMachine/);
  for (const method of ['begin', 'activity', 'actionRequired', 'actionResolved', 'result', 'turnEnd', 'dispose']) {
    assert.match(src, new RegExp(`${method}:`), `sessionStateMachine 缺 ${method}`);
  }
  assert.match(src, /requires_action/);
  assert.match(src, /run_end_ceiling/);
});

test('host：门控存在，发 ai.sessionState，并在流/工具回调里喂 activity', () => {
  const src = stripComments(read(hostPath));
  assert.match(src, /KHY_DESKTOP_ACTIVITY_TIMEOUT/);
  assert.match(src, /ACTIVITY_TIMEOUT_ENABLED/);
  assert.match(src, /createSessionStateMachine\(/);
  assert.match(src, /type: 'ai\.sessionState'/);
  assert.match(src, /const noteActivity = /);
  // 至少四处回调接上活动信号：onChunk / onStatus / onToolCall / onToolResult
  const hits = (src.match(/noteActivity\(\)/g) || []).length;
  assert.ok(hits >= 5, `noteActivity 调用点过少（${hits}），活动超时会被误杀`);
  assert.match(src, /noteActionRequired\(/);
  assert.match(src, /noteActionResolved\(/);
  assert.match(src, /sessionFsm\?\.turnEnd\(\)/);
});

test('main：映射/中继/生命周期三处同步', () => {
  const src = stripComments(read(mainPath));
  assert.match(src, /'ai\.sessionState':\s*'ai:sessionState'/, '点号→冒号映射缺失');
  assert.match(src, /m\.type === 'ai\.sessionState'/, '中继条件缺 ai.sessionState');
  assert.match(src, /aiRequests\.hold\(m\.id\)/);
  assert.match(src, /aiRequests\.resume\(m\.id\)/);
  assert.match(src, /aiRequests\.renew\(m\.id\)/);
  assert.match(src, /absoluteMs: AI_REQUEST_ABSOLUTE_MS/);
  assert.match(src, /KHY_DESKTOP_ACTIVITY_TIMEOUT/);
});

test('preload：onAiSessionState 监听 ai:sessionState 且可退订', () => {
  const src = stripComments(read(preloadPath));
  assert.match(src, /onAiSessionState:/);
  assert.match(src, /ipcRenderer\.on\('ai:sessionState', listener\)/);
  assert.match(src, /removeListener\('ai:sessionState', listener\)/, '必须可退订，否则热重载后重复订阅');
});

test('lifecycle：hold/renew/resume 与 absoluteMs 都在', () => {
  const src = stripComments(read(lifecyclePath));
  assert.match(src, /hold\(id: string\)/);
  assert.match(src, /renew\(id: string\)/);
  assert.match(src, /resume\(id: string\)/);
  assert.match(src, /absoluteMs/);
  assert.match(src, /absoluteTimer/);
});
