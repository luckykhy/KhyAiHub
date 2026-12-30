'use strict';

/**
 * 请求级模型身份的接线守卫（静态剖析，node:test）。
 *
 * 背景：2026-12-05 桌面端实测——输入框选 `step-3.7-flash`，上下文信息面板却显示
 * `opencode/mimo-v2.6-flash-free`。根因不是选择器，是 `aiChatCore.chat()` 里把
 * `_getModelInfo()`（网关进程级「上一次实际应答」的快照）当成了「本轮要用的模型」。
 * 同族后果不止显示：系统提示词、引导块、模型 tier 都会按上一轮的模型组装。
 *
 * 修法是把请求级判据收口到纯叶子 `requestModelIdentity.resolveRequestModelInfo`。
 * 本用例锁住两条不可退化的接线：
 *   1. 上下文信息（onContextMetadata）的 model 必须来自 requestModelInfo；
 *   2. 系统提示词（makeSystemPrompt）必须收到 requestModelInfo，而不是活动适配器快照。
 * 允许 `_getModelInfo()` 继续出现在「刚才实际跑了什么」的遥测/预热路径，所以这里
 * 只断言上述两个入口，不做全文件禁用。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const CORE = path.resolve(__dirname, '../../../../../../terminal/src/cli/aiChatCore.js');
const SRC = fs.readFileSync(CORE, 'utf8');

test('context metadata takes the request-scoped model identity', () => {
  assert.ok(
    SRC.includes("require('./requestModelIdentity')"),
    'aiChatCore must resolve the request-scoped model identity leaf'
  );
  assert.ok(
    SRC.includes('model: requestModelInfo.model'),
    'onContextMetadata must display requestModelInfo.model'
  );
  assert.ok(
    !SRC.includes('model: _getModelInfo().model'),
    'onContextMetadata must not fall back to the process-level active adapter snapshot'
  );
});

test('system prompt is composed for the request model, not the last active one', () => {
  assert.ok(
    SRC.includes('makeSystemPrompt(getSecurityDir(), requestModelInfo'),
    'makeSystemPrompt must receive requestModelInfo'
  );
  assert.ok(
    !SRC.includes('makeSystemPrompt(getSecurityDir(), _getModelInfo()'),
    'makeSystemPrompt must not receive the stale active-adapter snapshot'
  );
});

test('model-tier / guide decisions use the request-scoped model', () => {
  // 同族：用上一轮模型判 T3 会选错规划模板；用上一轮模型挑引导块会注入错模型建议。
  assert.ok(SRC.includes('String(requestModelInfo.model'));
  assert.ok(!SRC.includes('String(_getModelInfo().model'));
  assert.ok(SRC.includes('modelId: requestModelInfo.model'));
  assert.ok(!SRC.includes('modelId: _getModelInfo().model'));
});
