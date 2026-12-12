'use strict';
/**
 * repeatedPromptRounds.failedTurn.test.js — 上一轮没发成(失败卡)时,原样重发不是「第 2 轮」。
 *
 * 用户实测复现(桌面端 2026-12-05):首问被网关冷却跳过(失败卡),用户原样重发。失败轮的
 * 用户消息留在历史里,重复请求计数把它数成第 2 轮并注入「重复请求识别…请说明这是第二轮、
 * 给出新进展」,弱模型照办,把盘算写进了正文。
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const rounds = require('../../src/services/repeatedPromptRounds');

const ASK = '最近26级有什么校招吗';
const ENV = {};
const ENVELOPE_CARD =
  '⚠ 本次请求未能完成 —— 被钉选的通道不存在或未启用\n[CHANNEL_ABSENT_PINNED]\n通道: api [unavailable] — …\n路由: 钉选 strict(GATEWAY_PREFERRED_ADAPTER=api),本轮不回退';

describe('priorUserTextsFrom — a turn that ended in a failure card is not a round', () => {
  test('incident: ask → failure card → same ask again counts as round 1', () => {
    const history = [
      { role: 'user', content: '你好，请用一句话介绍你自己' },
      { role: 'assistant', content: '你好！我是 Khy。' },
      { role: 'user', content: ASK },
      { role: 'assistant', content: ENVELOPE_CARD },
    ];
    assert.deepEqual(rounds.priorUserTextsFrom(history, ENV), ['你好，请用一句话介绍你自己']);
    assert.equal(rounds.countRound(ASK, rounds.priorUserTextsFrom(history, ENV), ENV), 1);
    assert.equal(rounds.buildRoundHint(rounds.countRound(ASK, rounds.priorUserTextsFrom(history, ENV), ENV), ENV), null);
  });

  test('a turn that got a real answer still counts', () => {
    const history = [
      { role: 'user', content: ASK },
      { role: 'assistant', content: '现在是 2026 年 12 月，秋招主战场已经过了。' },
    ];
    assert.equal(rounds.countRound(ASK, rounds.priorUserTextsFrom(history, ENV), ENV), 2);
  });

  test('recognizes the three failure-card shapes', () => {
    const shapes = [
      ENVELOPE_CARD,
      '┌─ 本次请求未能完成 —— 目标通道在冷却期内 ───── [COOLDOWN_SKIPPED_PINNED]\n│ ✗ api',
      '⚠ 本次请求未能完成，AI 服务没有返回回答。\n\n失败信息: 请求超时',
      [{ type: 'text', text: ENVELOPE_CARD }],
    ];
    for (const content of shapes) {
      assert.equal(rounds.isFailureReply({ role: 'assistant', content }), true, JSON.stringify(content).slice(0, 40));
      const history = [{ role: 'user', content: ASK }, { role: 'assistant', content }];
      assert.deepEqual(rounds.priorUserTextsFrom(history, ENV), [], JSON.stringify(content).slice(0, 40));
    }
  });

  test('does not mistake an ordinary reply for a failure card', () => {
    for (const content of [
      '今年秋招确实不好进。⚠ 本次请求未能完成 is not how I start',
      '⚠️ 提醒：26 届秋招已结束，下面是补录渠道。',
      { role: 'user', content: ENVELOPE_CARD },
    ]) {
      assert.equal(rounds.isFailureReply(typeof content === 'string' ? { role: 'assistant', content } : content), false);
    }
  });

  test('a turn that did real work before its failure card still counts (there is progress to continue from)', () => {
    const history = [
      { role: 'user', content: ASK },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: 'ok' }] },
      { role: 'assistant', content: ENVELOPE_CARD },
    ];
    assert.deepEqual(rounds.priorUserTextsFrom(history, ENV), [ASK]);
  });

  test('a user turn with no reply after it (in-flight / truncated history) is kept', () => {
    const history = [{ role: 'user', content: ASK }];
    assert.deepEqual(rounds.priorUserTextsFrom(history, ENV), [ASK]);
  });

  test('gate off → failed turns count again (byte-revert to today)', () => {
    const history = [{ role: 'user', content: ASK }, { role: 'assistant', content: ENVELOPE_CARD }];
    const off = { KHY_PROMPT_ROUND_SKIP_FAILED: 'off' };
    assert.deepEqual(rounds.priorUserTextsFrom(history, off), [ASK]);
    assert.equal(rounds.countRound(ASK, rounds.priorUserTextsFrom(history, off), off), 2);
  });

  test('never throws on garbage input', () => {
    assert.deepEqual(rounds.priorUserTextsFrom(null, ENV), []);
    // A user row without content keeps today's shape (JSON.stringify of an empty content).
    assert.deepEqual(rounds.priorUserTextsFrom([null, 3, { role: 'user' }, { role: 'assistant' }], ENV), [
      JSON.stringify(''),
    ]);
    assert.equal(rounds.isFailureReply(null), false);
    assert.equal(rounds.isFailureReply({ role: 'assistant', content: { text: 5 } }), false);
  });
});
