'use strict';

/**
 * toolUseLoop.loopStep2Leaves.test.js — T-012 第二步抽出的两个 loop/ 模块直测:
 *   - loop/circuitBreaker.js  熔断块判定/文案(纯函数)
 *   - loop/chatGuardFlow.js   chat 意外异常编排(依赖注入,裁决对象)
 * 行为锚与 toolUseLoop.circuitBreakerNoTools.test.js / toolUseLoop.chatErrorGuard.test.js
 * (走真实 runToolUseLoop)互补;这里直接驱动叶子,覆盖接线处难以同时到达的组合。
 */

const { describe, test, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { _buildCircuitBreakerBailResult, _buildCircuitBreakerArmText } = require('../src/services/tool/loop/circuitBreaker');
const { _handleUnexpectedChatError, _buildUnexpectedChatErrorReturn } = require('../src/services/tool/loop/chatGuardFlow');

describe('loop/circuitBreaker — 熔断块纯函数', () => {
  test('arm 文案:逐字节等于旧内联 [SYSTEM] 终止指令', () => {
    const text = _buildCircuitBreakerArmText();
    assert.match(text, /\n\n\[SYSTEM: 循环保护已触发/);
    assert.match(text, /本轮禁止再调用任何工具/);
    assert.match(text, /不要复述计划、不要说“让我使用工具”之类的话。\]$/);
    assert.equal(
      text,
      '\n\n[SYSTEM: 循环保护已触发——你已多次调用工具但没有进展。' +
        '本轮禁止再调用任何工具。请只根据上方已经获取到的信息，直接用自然语言' +
        '给出最终答案；如果信息确实不足以完成，就如实、简洁地说明无法完成及原因。' +
        '不要复述计划、不要说“让我使用工具”之类的话。]'
    );
  });

  test('bail:lastResult 文本足够长 → 取净文本 + 黄字横幅,形状逐字段同旧', () => {
    const toolCallLog = [{ tool: 'glob' }, { tool: 'grep' }];
    const result = _buildCircuitBreakerBailResult({
      lastResult: { reply: 'Let me use the right tools to explore the structure more carefully', provider: 'mock' },
      toolCallLog,
      iteration: 7,
    });
    assert.ok(result.finalResponse.startsWith('Let me use the right tools to explore the structure more carefully'));
    assert.match(result.finalResponse, /已多次触发循环保护，停止重试。建议把问题拆小或换一种问法。/);
    assert.equal(result.toolCallLog, toolCallLog);
    assert.equal(result.iterations, 7);
    assert.equal(result.provider, 'mock');
    assert.equal(result.stopped, true);
    assert.equal(result.loopDetected, true);
  });

  test('bail:净文本不足 40 字符 → 固定致歉文案;坏输入不抛', () => {
    const short = _buildCircuitBreakerBailResult({ lastResult: { reply: '嗯。', provider: 'mock' }, toolCallLog: [], iteration: 3 });
    assert.ok(short.finalResponse.startsWith('抱歉，我反复尝试但没有取得进展，无法完成这个请求。'));
    const garbage = _buildCircuitBreakerBailResult({ lastResult: undefined, toolCallLog: undefined, iteration: 0 });
    assert.ok(garbage.finalResponse.startsWith('抱歉，我反复尝试但没有取得进展，无法完成这个请求。'));
    assert.equal(garbage.iterations, 0);
    assert.equal(garbage.stopped, true);
    assert.equal(garbage.loopDetected, true);
  });
});

describe('loop/chatGuardFlow — chat 意外异常编排', () => {
  let TMP_HOME;
  let _savedEnv = {};

  before(() => {
    TMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-step2-leaves-'));
    process.env.HOME = TMP_HOME;
    process.env.USERPROFILE = TMP_HOME;
  });
  after(() => {
    fs.rmSync(TMP_HOME, { recursive: true, force: true });
  });
  beforeEach(() => {
    _savedEnv.guard = process.env.KHY_TOOL_LOOP_CHAT_GUARD;
    delete process.env.KHY_TOOL_LOOP_CHAT_GUARD;
  });
  afterEach(() => {
    const restore = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
    restore('KHY_TOOL_LOOP_CHAT_GUARD', _savedEnv.guard);
  });

  const THROWING_TYPE_ERR = new TypeError("adapter bug: cannot read properties of undefined (reading 'choices')");
  const THROWING_PARSE_ERR = new SyntaxError("Unexpected token '}' in JSON at position 12");

  function baseDeps(overrides = {}) {
    return {
      chatErr: THROWING_TYPE_ERR,
      iteration: 2,
      chat: async () => { throw new Error('chat must not be called'); },
      currentMessage: 'msg-for-retry',
      callOpts: { _intentToolChoice: 'auto' },
      streamingExec: null,
      loopFsm: null,
      toolCallLog: [{ tool: 'glob' }],
      parseErrorRetried: false,
      ...overrides,
    };
  }

  test('门关(explicit falsy)→ rethrow 裁决,不触碰 chat', async () => {
    process.env.KHY_TOOL_LOOP_CHAT_GUARD = 'off';
    let chatCalled = false;
    const verdict = await _handleUnexpectedChatError(baseDeps({ chat: async () => { chatCalled = true; return {}; } }));
    assert.equal(verdict.action, 'rethrow');
    assert.equal(chatCalled, false);
  });

  test('门开(默认)+ 非可重试异常 → return 诚实形状(字段逐一同旧)', async () => {
    let chatCalled = false;
    const toolCallLog = [{ tool: 'glob' }];
    const verdict = await _handleUnexpectedChatError(
      baseDeps({ chat: async () => { chatCalled = true; return {}; }, toolCallLog, iteration: 4 })
    );
    assert.equal(chatCalled, false);
    assert.equal(verdict.action, 'return');
    assert.match(verdict.result.finalResponse, /意外异常/);
    assert.equal(verdict.result.provider, 'none');
    assert.equal(verdict.result.tokenUsage, null);
    assert.equal(verdict.result.errorType, 'unexpected_error');
    assert.equal(verdict.result.error_code, 'E01');
    assert.equal(verdict.result.resumable, true);
    assert.equal(verdict.result.unexpectedChatError, true);
    assert.equal(verdict.result.toolCallLog, toolCallLog);
    assert.equal(verdict.result.iterations, 4);
    assert.match(verdict.result.finalResponse, /choices/);
    assert.equal(verdict.parseErrorRetried, undefined);
  });

  test('可重试 parse error + 未重试过 → continue,重试轮带 _parseErrorRetry:true 与同参', async () => {
    const seenOpts = [];
    const verdict = await _handleUnexpectedChatError(
      baseDeps({
        chatErr: THROWING_PARSE_ERR,
        chat: async (message, opts) => {
          seenOpts.push({ message, opts });
          return { reply: 'recovered', stopReason: 'stop' };
        },
      })
    );
    assert.equal(verdict.action, 'continue');
    assert.equal(verdict.aiResult.reply, 'recovered');
    assert.equal(verdict.parseErrorRetried, true);
    assert.equal(verdict.touchedActivity, true);
    assert.equal(seenOpts.length, 1);
    assert.equal(seenOpts[0].message, 'msg-for-retry');
    assert.equal(seenOpts[0].opts._parseErrorRetry, true);
    assert.equal(seenOpts[0].opts._intentToolChoice, 'auto');
  });

  test('重试再败 → return,诚实字段取自 retryErr', async () => {
    const verdict = await _handleUnexpectedChatError(
      baseDeps({
        chatErr: THROWING_PARSE_ERR,
        chat: async () => {
          throw new TypeError('retry failed with a different adapter bug');
        },
      })
    );
    assert.equal(verdict.action, 'return');
    assert.equal(verdict.parseErrorRetried, true);
    assert.equal(verdict.result.errorType, 'unexpected_error');
    assert.equal(verdict.result.error_code, 'E01');
    assert.match(verdict.result.finalResponse, /retry failed with a different adapter bug/);
    assert.equal(verdict.result.unexpectedChatError, true);
  });

  test('可重试但已重试过(parseErrorRetried=true)→ 不再重试,直接诚实返回', async () => {
    let chatCalled = false;
    const verdict = await _handleUnexpectedChatError(
      baseDeps({ chatErr: THROWING_PARSE_ERR, parseErrorRetried: true, chat: async () => { chatCalled = true; return {}; } })
    );
    assert.equal(chatCalled, false);
    assert.equal(verdict.action, 'return');
    assert.equal(verdict.result.errorType, 'parse_error');
    assert.equal(verdict.result.unexpectedChatError, true);
    assert.equal(verdict.parseErrorRetried, undefined);
  });

  test('重试成功后流式 awaitAll 与 FSM fire 均被触发', async () => {
    let awaited = 0;
    let fired = [];
    const verdict = await _handleUnexpectedChatError(
      baseDeps({
        chatErr: THROWING_PARSE_ERR,
        chat: async () => ({ reply: 'ok' }),
        streamingExec: { awaitAll: async () => { awaited += 1; } },
        loopFsm: { fire: (event, payload) => fired.push({ event, payload }) },
      })
    );
    assert.equal(verdict.action, 'continue');
    assert.equal(awaited, 1);
    assert.equal(fired.length, 1);
    assert.equal(fired[0].event, 'ai_replied');
    assert.equal(fired[0].payload.iteration, 2);
    assert.equal(fired[0].payload.errorType, undefined);
  });

  test('awaitAll 抛出不影响 continue 裁决(non-critical)', async () => {
    const verdict = await _handleUnexpectedChatError(
      baseDeps({
        chatErr: THROWING_PARSE_ERR,
        chat: async () => ({ reply: 'ok' }),
        streamingExec: { awaitAll: async () => { throw new Error('stream blew up'); } },
      })
    );
    assert.equal(verdict.action, 'continue');
    assert.equal(verdict.aiResult.reply, 'ok');
  });

  test('_buildUnexpectedChatErrorReturn:形状逐字段同旧 return 字面量', () => {
    const toolCallLog = [];
    const shape = _buildUnexpectedChatErrorReturn(
      { finalResponse: 'F', errorType: 'T', errorCode: 'E01', continueHint: 'H' },
      { toolCallLog, iteration: 9 }
    );
    assert.deepEqual(shape, {
      finalResponse: 'F',
      toolCallLog,
      iterations: 9,
      provider: 'none',
      tokenUsage: null,
      errorType: 'T',
      error_code: 'E01',
      resumable: true,
      continueHint: 'H',
      unexpectedChatError: true,
    });
  });
});
