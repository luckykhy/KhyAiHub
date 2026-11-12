'use strict';

/**
 * 网关故障切换契约测试:把生产里真实使用的原语(retryWithBackoff / isRetryableError /
 * classifyError / CircuitBreaker)按网关的组合方式拼起来跑,而不是各自孤立地测。
 *
 * 覆盖:正常一次成功、429(尊重 Retry-After)、5xx 重试、超时/网络码的归类、
 * 不可重试错误不重试、换到下一个 provider、熔断 OPEN 期间零调用、半开探测恢复、
 * 轮次上界收敛。
 *
 * 跑法:node --test src/services/gateway/failover.contract.test.js
 */

const test = require('node:test');
const assert = require('node:assert');

const {
  retryWithBackoff,
  isRetryableError,
  classifyError,
  parseRetryAfter,
  FailoverReason,
  MAX_RETRY_ROUNDS,
} = require('../retryWithBackoff');
const { CircuitBreaker, STATE } = require('../circuitBreaker');

const FAST = { minDelayMs: 0, maxDelayMs: 0, jitter: 0 };

function withClock(startMs, fn) {
  const realNow = Date.now;
  let now = startMs;
  Date.now = () => now;
  return Promise.resolve()
    .then(() => fn({ advance: (ms) => (now += ms) }))
    .finally(() => {
      Date.now = realNow;
    });
}

test('正常路径:provider 一次成功就不重试', async () => {
  const seen = [];
  const result = await retryWithBackoff(
    async (attempt) => {
      seen.push(attempt);
      return 'answer';
    },
    { attempts: 3, ...FAST, onRetry: () => assert.fail('不应重试') }
  );
  assert.strictEqual(result, 'answer');
  assert.deepStrictEqual(seen, [1]);
});

test('5xx:按 it 重试并在第二次成功,退避序列可观测', async () => {
  const retries = [];
  let calls = 0;
  const result = await retryWithBackoff(
    async () => {
      calls += 1;
      if (calls < 3) {
        const err = new Error('upstream unavailable');
        err.status = 503;
        throw err;
      }
      return 'recovered';
    },
    {
      attempts: 4,
      minDelayMs: 1,
      maxDelayMs: 2,
      jitter: 0,
      shouldRetry: isRetryableError,
      onRetry: (info) => retries.push({ attempt: info.attempt, delayMs: info.delayMs }),
    }
  );
  assert.strictEqual(result, 'recovered');
  assert.strictEqual(calls, 3);
  assert.deepStrictEqual(retries, [
    { attempt: 1, delayMs: 1 },
    { attempt: 2, delayMs: 2 },
  ]);
});

test('429:识别为 rate_limit,并尊重 Retry-After 的服务端等待', async () => {
  const rateLimited = Object.assign(new Error('Too Many Requests'), {
    status: 429,
    headers: { 'retry-after': '0.05' },
  });
  assert.strictEqual(parseRetryAfter(rateLimited), 50);

  const c = classifyError(rateLimited);
  assert.strictEqual(c.reason, FailoverReason.RATE_LIMIT);
  assert.strictEqual(c.retryable, true);
  assert.strictEqual(c.retryAfter, 50);
  assert.strictEqual(isRetryableError(rateLimited), true);

  let calls = 0;
  const delays = [];
  const result = await retryWithBackoff(
    async () => {
      calls += 1;
      if (calls === 1) throw rateLimited;
      return 'ok-after-429';
    },
    {
      attempts: 2,
      minDelayMs: 0,
      maxDelayMs: 60000,
      jitter: 0,
      retryAfterMs: parseRetryAfter,
      onRetry: (info) => delays.push(info.delayMs),
    }
  );
  assert.strictEqual(result, 'ok-after-429');
  assert.deepStrictEqual(delays, [50], `未按 Retry-After 等待:${delays}`);
});

test('超时与网络错误归类正确且可重试', () => {
  const timeout = Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' });
  assert.strictEqual(classifyError(timeout).reason, FailoverReason.TIMEOUT);
  assert.strictEqual(isRetryableError(timeout), true);

  const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
  assert.strictEqual(classifyError(refused).reason, FailoverReason.NETWORK);
  assert.strictEqual(isRetryableError(refused), true);

  // codeless 的 undici 瞬时失败只能靠消息文本识别。
  const hangUp = new Error('socket hang up');
  assert.strictEqual(classifyError(hangUp).reason, FailoverReason.NETWORK);
  assert.strictEqual(isRetryableError(hangUp), true);
});

test('不可重试错误:只调用一次即抛出,不进入退避', async () => {
  const auth = Object.assign(new Error('Unauthorized'), { status: 401 });
  assert.strictEqual(isRetryableError(auth), false);
  assert.strictEqual(classifyError(auth).reason, FailoverReason.AUTH);

  let calls = 0;
  await assert.rejects(
    retryWithBackoff(
      async () => {
        calls += 1;
        throw auth;
      },
      { attempts: 5, ...FAST, shouldRetry: isRetryableError }
    ),
    /Unauthorized/
  );
  assert.strictEqual(calls, 1);
});

test('故障切换:第一个 provider 5xx 后请求落到下一个 provider', async () => {
  const providers = ['primary', 'backup', 'spare'];
  const calls = { primary: 0, backup: 0, spare: 0 };
  const result = await retryWithBackoff(
    async (attempt) => {
      const name = providers[attempt - 1];
      calls[name] += 1;
      if (name === 'primary') {
        const err = new Error('primary down');
        err.status = 502;
        throw err;
      }
      return `served-by-${name}`;
    },
    { attempts: 3, minDelayMs: 1, maxDelayMs: 1, jitter: 0, shouldRetry: isRetryableError }
  );
  assert.strictEqual(result, 'served-by-backup');
  assert.deepStrictEqual(calls, { primary: 1, backup: 1, spare: 0 });
});

test('熔断 OPEN 期间零下游调用;冷却后半开探测成功即恢复', () =>
  withClock(10_000_000, async (clock) => {
    const breaker = new CircuitBreaker('gateway-provider', {
      failureThreshold: 2,
      resetTimeoutMs: 1000,
      successThreshold: 1,
    });
    let downstream = 0;

    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        breaker.execute(async () => {
          downstream += 1;
          const err = new Error('provider 500');
          err.status = 500;
          throw err;
        })
      );
    }
    assert.strictEqual(breaker.getStatus().state, STATE.OPEN);
    assert.strictEqual(downstream, 2);

    await assert.rejects(
      breaker.execute(async () => {
        downstream += 1;
        return 'must-not-run';
      }),
      (err) => err.name === 'CircuitBreakerOpenError'
    );
    assert.strictEqual(downstream, 2, 'OPEN 期间仍打到了下游');

    clock.advance(1000);
    const recovered = await breaker.execute(async () => {
      downstream += 1;
      return 'probe-ok';
    });
    assert.strictEqual(recovered, 'probe-ok');
    assert.strictEqual(breaker.getStatus().state, STATE.CLOSED);
    assert.strictEqual(downstream, 3);
  }));

test('轮次上界:调用方要 999 轮也只转 MAX_RETRY_ROUNDS 轮', async () => {
  let calls = 0;
  let reported = null;
  await assert.rejects(
    retryWithBackoff(
      async () => {
        calls += 1;
        const err = new Error('always 500');
        err.status = 500;
        throw err;
      },
      {
        attempts: 999,
        ...FAST,
        onRetry: (info) => {
          reported = info.maxAttempts;
        },
      }
    ),
    /always 500/
  );
  assert.strictEqual(reported, MAX_RETRY_ROUNDS);
  assert.strictEqual(calls, MAX_RETRY_ROUNDS);
});

test('abort 信号:开跑前已取消则不调用下游', async () => {
  const ac = new AbortController();
  ac.abort();
  let calls = 0;
  await assert.rejects(
    retryWithBackoff(
      async () => {
        calls += 1;
        return 'x';
      },
      { ...FAST, signal: ac.signal, label: 'probe' }
    ),
    /Retry aborted \(probe\)/
  );
  assert.strictEqual(calls, 0);
});
