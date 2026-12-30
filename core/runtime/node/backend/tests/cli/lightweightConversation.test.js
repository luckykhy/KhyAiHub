'use strict';

/**
 * lightweightConversation.test.js — 「只回复/只输出」短指令的轻量档判定。
 *
 * 背景：这类请求此前落进完整提示词+工具链，冷启 30–60s；纳入轻量档后
 * 不注入工具、不跑记忆召回/闭环 nudge，实测冷启 ~9s。
 * 同时必须防误杀：含文件/代码/改写意图的「只回复…」仍是任务，不能算轻量。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  _isLightweightConversationInput: isLight,
} = require('../../../../../../terminal/src/cli/aiRequestParsers');

test('明确的只回复/只输出短指令 → 轻量', () => {
  assert.equal(isLight('只回复两个字母：OK'), true);
  assert.equal(isLight('请只回复：收到'), true);
  assert.equal(isLight('仅输出数字 42'), true);
  assert.equal(isLight('reply with OK'), true);
});

test('问候/笑话/自述仍是轻量', () => {
  assert.equal(isLight('你好'), true);
  assert.equal(isLight('讲个笑话'), true);
  assert.equal(isLight('你是谁？'), true);
});

test('含文件/代码/改写意图的「只回复…」→ 不是轻量（不能跳过工具）', () => {
  assert.equal(isLight('只回复：把 README 改成中文'), false);
  assert.equal(isLight('只回复这个文件的路径'), false);
  assert.equal(isLight('只输出修改后的代码'), false);
  assert.equal(isLight('只回复：保存到桌面'), false);
});

test('长文本/多行/代码 → 不是轻量', () => {
  assert.equal(isLight('x'.repeat(141)), false);
  assert.equal(isLight('第一行\n第二行'), false);
  assert.equal(isLight('看这个 src/index.js 有什么问题'), false);
});
