'use strict';

/**
 * CircuitBreaker 状态机回归测试。
 *
 * 这条测试守的是三件「绿得很像」的事:OPEN 期间请求必须零调用直接失败、
 * HALF_OPEN 的探测成功后必须真的回到 CLOSED、探测失败必须按规范退避而不是原地重试。
 * 用假时钟驱动 Date.now,避免测一个 30s 的默认超时。
 *
 * 跑法:node --test src/services/circuitBreaker.test.js
 */

const test = require('node:test');
const assert = require('node:assert');

const { CircuitBreaker, STATE, computeBackoffMs } = require('./circuitBreaker');

/** 假时钟:circuitBreaker 每次判定都现取 Date.now(),因此覆写全局即可。 */
function withClock(startMs, fn) {
  const realNow = Date.now;
  let now = startMs;
  Date.now = () => now;
  const clock = {
    advance(ms) {
      now += ms;
    },
  };
  return Promise.resolve()
    .then(() => fn(clock))
    .finally(() => {
      Date.now = realNow;
    });
}

test('OPEN 期间请求零调用直接失败,并报出剩余等待时间', () =>
  withClock(1_000_000, async (clock) => {
    const breaker = new CircuitBreaker('svc-open', { failureThreshold: 2, resetTimeoutMs: 1000 });
    let calls = 0;
    const fail = async () => {
      calls += 1;
      throw new Error('upstream 503');
    };

    await assert.rejects(breaker.execute(fail));
    await assert.rejects(breaker.execute(fail));
    assert.strictEqual(breaker.getStatus().state, STATE.OPEN);
    assert.strictEqual(calls, 2);

    // 熔断之后:包装函数一次都不许再被调用。
    await assert.rejects(
      breaker.execute(async () => {
        calls += 1;
        return 'should not run';
      }),
      (err) => {
        assert.strictEqual(err.name, 'CircuitBreakerOpenError');
        assert.ok(err.retryAfterMs > 0 && err.retryAfterMs <= 1000, `retryAfterMs=${err.retryAfterMs}`);
        return true;
      }
    );
    assert.strictEqual(calls, 2, 'OPEN 状态下仍有下游调用');

    clock.advance(400);
    assert.strictEqual(breaker.getStatus().remainingMs, 600);
  }));

test('冷却到期后单次探测成功即回到 CLOSED,后续请求恢复', () =>
  withClock(2_000_000, async (clock) => {
    // successThreshold: 1 是这里显式选择的稳定档位 —— 默认值 2 与
    // halfOpenMaxProbes: 1 的交互见 DISCOVERIES D-4-2。
    const breaker = new CircuitBreaker('svc-recover', {
      failureThreshold: 1,
      resetTimeoutMs: 500,
      halfOpenMaxProbes: 1,
      successThreshold: 1,
    });
    await assert.rejects(breaker.execute(async () => Promise.reject(new Error('boom'))));
    assert.strictEqual(breaker.getStatus().state, STATE.OPEN);

    clock.advance(500);
    let probeCalls = 0;
    const result = await breaker.execute(async () => {
      probeCalls += 1;
      return 'probe-ok';
    });
    assert.strictEqual(result, 'probe-ok');
    assert.strictEqual(probeCalls, 1);
    assert.strictEqual(breaker.getStatus().state, STATE.CLOSED);

    const after = await breaker.execute(async () => 'after');
    assert.strictEqual(after, 'after');
  }));

test('HALF_OPEN 探测失败:回到 OPEN 且退避翻倍,封顶 maxResetTimeoutMs', () =>
  withClock(3_000_000, async (clock) => {
    const breaker = new CircuitBreaker('svc-escalate', {
      failureThreshold: 1,
      resetTimeoutMs: 1000,
      maxResetTimeoutMs: 4000,
      backoffMultiplier: 2,
      successThreshold: 1,
    });
    await assert.rejects(breaker.execute(async () => Promise.reject(new Error('boom'))));

    const observed = [];
    for (let i = 0; i < 3; i++) {
      clock.advance(breaker.getStatus().resetTimeoutMs);
      await assert.rejects(breaker.execute(async () => Promise.reject(new Error('probe-fail'))));
      observed.push(breaker.getStatus().resetTimeoutMs);
    }
    assert.deepStrictEqual(observed, [2000, 4000, 4000], `退避序列=${observed.join(',')}`);
    assert.strictEqual(breaker.getStatus().state, STATE.OPEN);
  }));

test('滑动窗口外的旧失败不再计入阈值', () =>
  withClock(4_000_000, async (clock) => {
    const breaker = new CircuitBreaker('svc-window', {
      failureThreshold: 2,
      slidingWindowMs: 1000,
    });
    await assert.rejects(breaker.execute(async () => Promise.reject(new Error('old'))));
    clock.advance(1500);
    await assert.rejects(breaker.execute(async () => Promise.reject(new Error('new'))));
    assert.strictEqual(breaker.getStatus().state, STATE.CLOSED);
    assert.strictEqual(breaker.getStatus().failures, 1);
  }));

test('状态迁移通知观察者,reset() 清空失败并回到 CLOSED', () =>
  withClock(5_000_000, async () => {
    const transitions = [];
    const breaker = new CircuitBreaker('svc-observe', {
      failureThreshold: 1,
      resetTimeoutMs: 1000,
      onStateChange: (name, from, to) => transitions.push(`${name}:${from}->${to}`),
    });
    await assert.rejects(breaker.execute(async () => Promise.reject(new Error('boom'))));
    assert.deepStrictEqual(transitions, ['svc-observe:closed->open']);

    breaker.reset();
    assert.strictEqual(breaker.getStatus().state, STATE.CLOSED);
    assert.strictEqual(breaker.getStatus().failures, 0);
    assert.deepStrictEqual(transitions, ['svc-observe:closed->open', 'svc-observe:open->closed']);
  }));

test('默认参数下 HALF_OPEN 连续成功可达 CLOSED（D-4-2 回归）', () =>
  withClock(6_000_000, async (clock) => {
    // 只改失败阈值与冷却，保留默认 halfOpenMaxProbes=1 / successThreshold=2。
    const breaker = new CircuitBreaker('svc-default-recover', {
      failureThreshold: 1,
      resetTimeoutMs: 500,
    });
    await assert.rejects(breaker.execute(async () => Promise.reject(new Error('boom'))));
    assert.strictEqual(breaker.getStatus().state, STATE.OPEN);

    clock.advance(500);
    // 第一次探测成功:1 < 2,应停在 HALF_OPEN。
    assert.strictEqual(await breaker.execute(async () => 'probe-1'), 'probe-1');
    assert.strictEqual(breaker.getStatus().state, STATE.HALF_OPEN);

    // 关键回归:单探测槽位不得把后续探测永久锁死,第二次成功应到达 CLOSED。
    assert.strictEqual(await breaker.execute(async () => 'probe-2'), 'probe-2');
    assert.strictEqual(breaker.getStatus().state, STATE.CLOSED);
  }));

test('HALF_OPEN 探测失败后计数归零,下次冷却到期仍可重新探测', () =>
  withClock(7_000_000, async (clock) => {
    const breaker = new CircuitBreaker('svc-probe-reset', {
      failureThreshold: 1,
      resetTimeoutMs: 500,
      successThreshold: 2,
    });
    await assert.rejects(breaker.execute(async () => Promise.reject(new Error('boom'))));

    clock.advance(500);
    await assert.rejects(breaker.execute(async () => Promise.reject(new Error('probe-fail'))));
    assert.strictEqual(breaker.getStatus().state, STATE.OPEN);

    clock.advance(breaker.getStatus().resetTimeoutMs);
    assert.strictEqual(await breaker.execute(async () => 'probe-ok'), 'probe-ok');
    assert.strictEqual(breaker.getStatus().state, STATE.HALF_OPEN);
  }));

test('computeBackoffMs:指数、封顶、步数上界与非有限 maxMs', () => {
  assert.strictEqual(computeBackoffMs({ baseMs: 1000, attempt: 3, multiplier: 2 }), 8000);
  assert.strictEqual(computeBackoffMs({ baseMs: 1000, attempt: 3, maxMs: 5000 }), 5000);
  assert.strictEqual(computeBackoffMs({ baseMs: 1000, attempt: 0 }), 1000);
  assert.strictEqual(computeBackoffMs({ baseMs: 1000, attempt: -5 }), 1000);

  // 无上界时指数也不得溢出:maxSteps 先把指数夹住。
  const huge = computeBackoffMs({ baseMs: 1, attempt: 1e9, maxSteps: 10 });
  assert.strictEqual(huge, 1024);

  const noCap = computeBackoffMs({ baseMs: 2, attempt: 3, maxMs: Infinity });
  assert.strictEqual(noCap, 16);
});
