'use strict';

/**
 * wireSwapPlan — 400 点名内容形状时换线重试的决策(纯叶子)。
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const {
  planWireSwap,
  isEnabled,
  ENV_NAME,
  WIRES,
} = require('../../src/services/gateway/adapters/wireSwapPlan');

const SWAP_ENV = { [ENV_NAME]: '1' };

describe('wireSwapPlan · 触发判据', () => {
  test('真实报文（今天撞到的 400）触发换线', () => {
    const plan = planWireSwap({
      errorText: '{"error":{"message":"Invalid input","type":"invalid_request_error","param":"messages.152.content"}}',
      currentWire: WIRES.OPENAI,
      env: SWAP_ENV,
    });
    assert.ok(plan, '应给出换线计划');
    assert.notEqual(plan.wire, WIRES.OPENAI);
    assert.ok(plan.reason.includes('换'));
  });

  test('普通业务 400（不点名内容形状）不换线', () => {
    assert.equal(
      planWireSwap({
        errorText: 'invalid_request_error: max_tokens must be positive',
        currentWire: WIRES.OPENAI,
        env: SWAP_ENV,
      }),
      null
    );
  });

  test('没有错误类信号时即使出现 messages. 也不换线', () => {
    assert.equal(
      planWireSwap({
        errorText: 'note: messages.3 was long',
        currentWire: WIRES.OPENAI,
        env: SWAP_ENV,
      }),
      null
    );
  });

  test('gemini 不参与换线（结构差异过大）', () => {
    assert.equal(
      planWireSwap({
        errorText: 'invalid input messages.2.content',
        currentWire: WIRES.GEMINI,
        env: SWAP_ENV,
      }),
      null
    );
    assert.equal(
      planWireSwap({
        errorText: 'invalid input messages.2.content',
        currentWire: WIRES.OPENAI,
        allowed: [WIRES.GEMINI],
        env: SWAP_ENV,
      }),
      null
    );
  });

  test('已尝试过的线不会被再次选中（防循环）', () => {
    const plan = planWireSwap({
      errorText: 'invalid input messages.1.content',
      currentWire: WIRES.OPENAI,
      attempted: [WIRES.OPENAI, WIRES.ANTHROPIC, WIRES.RESPONSES],
      env: SWAP_ENV,
    });
    assert.equal(plan, null);
  });

  test('attempted 只排除已试过的线（单次由调用方开关保证）', () => {
    const first = planWireSwap({
      errorText: 'invalid input messages.1.content',
      currentWire: WIRES.OPENAI,
      env: SWAP_ENV,
    });
    assert.ok(first);
    const second = planWireSwap({
      errorText: 'invalid input messages.1.content',
      currentWire: first.wire,
      attempted: [WIRES.OPENAI, first.wire],
      allowed: [WIRES.OPENAI, first.wire],
      env: SWAP_ENV,
    });
    assert.equal(second, null, '允许集合都试过 → 不再换');
  });

  test('门关恒不换线', () => {
    assert.equal(isEnabled({ [ENV_NAME]: '0' }), false);
    assert.equal(
      planWireSwap({
        errorText: 'invalid input messages.1.content',
        currentWire: WIRES.OPENAI,
        env: { [ENV_NAME]: 'off' },
      }),
      null
    );
  });

  test('异常输入不抛', () => {
    assert.doesNotThrow(() => planWireSwap());
    assert.equal(planWireSwap({}), null);
    assert.equal(planWireSwap({ errorText: 'invalid messages.1.content' }), null);
  });
});
