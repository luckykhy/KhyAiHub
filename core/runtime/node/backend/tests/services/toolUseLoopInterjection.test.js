'use strict';

/**
 * Mid-turn interjection: a steer that arrives while the model is streaming is
 * consumed promptly by preempting only the active model call and re-issuing in
 * place with the correction injected. A steer arriving between iterations or
 * after the final response is also drained before delivery.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const toolUseLoop = require('../../src/services/toolUseLoop');

const NON_ACTION_PROMPT = '你是什么模型';

describe('toolUseLoop — mid-turn interjection prompt consumption', () => {
  let _savedGate;
  let _savedDelay;
  before(() => {
    _savedGate = process.env.KHY_TASK_CAPABILITY_GATE;
    process.env.KHY_TASK_CAPABILITY_GATE = 'false';
    _savedDelay = process.env.KHY_TOOL_LOOP_RECOVERY_DELAY_MS;
    process.env.KHY_TOOL_LOOP_RECOVERY_DELAY_MS = '1';
  });
  after(() => {
    if (_savedGate === undefined) delete process.env.KHY_TASK_CAPABILITY_GATE;
    else process.env.KHY_TASK_CAPABILITY_GATE = _savedGate;
    if (_savedDelay === undefined) delete process.env.KHY_TOOL_LOOP_RECOVERY_DELAY_MS;
    else process.env.KHY_TOOL_LOOP_RECOVERY_DELAY_MS = _savedDelay;
  });

  test('streaming interjection preempts the in-flight model call and re-issues in place', async () => {
    let calls = 0;
    let preemptCalls = 0;
    const seenMessages = [];
    const queue = [];
    const chat = async (message, opts) => {
      calls += 1;
      seenMessages.push(String(message));
      if (calls === 1) {
        if (typeof opts.onChunk === 'function') opts.onChunk({ type: 'text', text: '先按原方案开始。' });
        queue.push('改用表格回答，不要写代码');
        if (typeof opts.onChunk === 'function') opts.onChunk({ type: 'text', text: '继续生成。' });
        return { errorType: 'cancelled', cancelled: true, provider: 'mock' };
      }
      return { reply: '已按你的插话改用表格列出，完成。', stopReason: 'stop', provider: 'mock' };
    };
    const result = await toolUseLoop.runToolUseLoop(NON_ACTION_PROMPT, {
      chat,
      maxIterations: 8,
      maxTransientRecoveries: 0,
      getSteerMessages: () => queue.splice(0),
      peekSteerMessages: () => queue.slice(),
      preemptModelCall: () => {
        preemptCalls += 1;
        return true;
      },
    });
    assert.equal(preemptCalls, 1, 'chunk wrapper should preempt once for the queued interjection');
    assert.equal(calls, 2, 'after preemption the loop reissues once in place');
    assert.match(seenMessages[1], /\[用户方向修正/);
    assert.match(seenMessages[1], /改用表格回答/);
    assert.match(result.finalResponse, /表格/);
  });

  test('stream preemption retries on the next chunk when the first preempt has no active request yet', async () => {
    let calls = 0;
    let preemptCalls = 0;
    const seenMessages = [];
    const queue = [];
    const chat = async (message, opts) => {
      calls += 1;
      seenMessages.push(String(message));
      if (calls === 1) {
        opts.onChunk({ type: 'text', text: '开始。' });
        queue.push('先给结论');
        opts.onChunk({ type: 'text', text: '继续。' }); // preempt returns false: no active request registered yet
        opts.onChunk({ type: 'text', text: '再继续。' }); // retry now succeeds
        return { errorType: 'cancelled', cancelled: true, provider: 'mock' };
      }
      return { reply: '已先给结论再展开，完成。', stopReason: 'stop', provider: 'mock' };
    };
    const result = await toolUseLoop.runToolUseLoop(NON_ACTION_PROMPT, {
      chat,
      maxIterations: 8,
      maxTransientRecoveries: 0,
      getSteerMessages: () => queue.splice(0),
      peekSteerMessages: () => queue.slice(),
      preemptModelCall: () => {
        preemptCalls += 1;
        return preemptCalls >= 2;
      },
    });
    assert.equal(preemptCalls, 2, 'failed preempt should be retried on the next chunk');
    assert.equal(calls, 2);
    assert.match(seenMessages[1], /先给结论/);
    assert.match(result.finalResponse, /结论/);
  });

  test('steer arriving after the final response is drained before finalization', async () => {
    let calls = 0;
    const seenMessages = [];
    let pending = [];
    const chat = async (message) => {
      calls += 1;
      seenMessages.push(String(message));
      if (calls === 1) {
        pending = ['把日期补上'];
        return { reply: '初稿已经写好，完成。', stopReason: 'stop', provider: 'mock' };
      }
      return { reply: '已按插话补上日期，完成。', stopReason: 'stop', provider: 'mock' };
    };
    const result = await toolUseLoop.runToolUseLoop(NON_ACTION_PROMPT, {
      chat,
      maxIterations: 8,
      maxTransientRecoveries: 0,
      getSteerMessages: () => {
        const out = pending;
        pending = [];
        return out;
      },
      peekSteerMessages: () => pending.slice(),
    });
    assert.equal(calls, 2, 'late interjection should trigger one more loop round');
    assert.match(seenMessages[1], /把日期补上/);
    assert.match(result.finalResponse, /补上日期/);
  });
});
