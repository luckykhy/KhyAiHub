'use strict';

/**
 * _gatewayFirstByteTimeout.test.js — 首包超时 + 「已输出不重试」两条策略的单测
 * （node:test，共置）。
 *
 * 覆盖:
 *  - 首包超时门控关 → createFirstByteTimeout 返 null（不挂臂，逐字节回退今日行为）。
 *  - 首包超时默认 on、默认 300s、任务规模三档、clamp、env 覆盖、非法值回落。
 *  - 看门狗**不被活动重置**（这是它与 idle 看门狗的分界）：只有 markFirstByte 能解除。
 *  - markFirstByte 之后到点不 reject（首包已到的请求继续跑）。
 *  - reject 的 Error 带 errorType='first_byte_timeout'（沿用既有错误分类）。
 *  - stop() 幂等、不抛。
 *  - 「已输出不重试」默认 off（一刀切红线）；开后只在 sawVisibleOutput 时跳过。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const fb = require('./_gatewayFirstByteTimeout');

/**
 * 确定性时钟（只驱动 startedAt / firstByteAt 记账）。
 * ⚠ 它**不**驱动真实 setTimeout —— 看门狗的到点用的是真实时间，所以需要"到点"的
 * 用例一律用短的 timeoutMs + 真实 await，别用 advance() 去假装时间过去。
 */
function makeClock(start = 1000) {
  const state = { now: start };
  return {
    state,
    now: () => state.now,
    advance(ms) {
      state.now += ms;
    },
  };
}

test('both gateway attempt branches pass task scale into the first-byte watchdog', () => {
  const source = fs.readFileSync(path.join(__dirname, 'aiGatewayGenerateMethod.js'), 'utf8');
  const calls = source.match(/createFirstByteTimeout\(\{[\s\S]*?\}\);/g) || [];
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call, /taskScale:\s*\{\s*isLargeTask,\s*isSmallTask\s*\}/);
  }
  const guardedCalls = source.match(/if \(firstByte && isFirstByteProgressChunk\(chunk\)\) \{/g) || [];
  assert.equal(guardedCalls.length, 2, '两条 attempt 分支都不得让 notice/heartbeat 解除首包超时');
});

test('isFirstByteProgressChunk 只把真实适配器内容视为首包', () => {
  assert.equal(fb.isFirstByteProgressChunk(null), false);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'notice', text: '协议清洗提示' }), false);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'heartbeat' }), false);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'status', text: '已连接' }), false);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'text', text: '' }), false);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'thinking' }), false);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'tool_use' }), false);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'text', text: '你好' }), true);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'thinking', text: '推理中' }), true);
  assert.equal(fb.isFirstByteProgressChunk({ type: 'tool_use', name: 'Read' }), true);
  assert.equal(fb.isFirstByteProgressChunk({ content: '正文' }), true);
});

test('isFirstByteTimeoutError 识别无 HTTP status 的首包超时', () => {
  assert.equal(fb.isFirstByteTimeoutError(null), false);
  assert.equal(fb.isFirstByteTimeoutError(new Error('timeout')), false);
  assert.equal(
    fb.isFirstByteTimeoutError({ errorType: 'first_byte_timeout', statusCode: 0 }),
    true
  );
  assert.equal(fb.isFirstByteTimeoutError({ firstByteTimeoutMs: 30000 }), true);
});

test('门控关 → createFirstByteTimeout 返 null（不挂臂，逐字节回退）', () => {
  for (const v of ['0', 'false', 'off', 'no']) {
    assert.equal(
      fb.createFirstByteTimeout({ env: { KHY_GATEWAY_FIRST_BYTE_TIMEOUT: v } }),
      null,
      v
    );
  }
});

test('门控默认 on：createFirstByteTimeout 返判定器', () => {
  const d = fb.createFirstByteTimeout({ env: {} });
  assert.ok(d && typeof d.timeoutPromise.then === 'function');
  assert.equal(typeof d.markFirstByte, 'function');
  assert.equal(typeof d.stop, 'function');
  assert.equal(d.timeoutMs, 300000, '默认 300s（对标 mcode 首个响应 300s）');
  // startedAt 走真实时钟（注入时钟的用例在下面那条）
  assert.equal(typeof d.startedAt(), 'number');
  assert.ok(d.startedAt() > 1e12, '未注入时钟时应是真实 Unix ms');
  d.stop();
});

test('**没有 touch() API** —— 这条看门狗结构上不可能被活动重置', () => {
  // 它与 createAdapterIdleTimeout 的分界就在这一行：idle 看门狗有 touch()，
  // 每个 chunk 都会重置它；本叶子刻意不提供，所以「状态输出把计时器永久重置」
  // 那个病在这里不可能复现。
  const d = fb.createFirstByteTimeout({ env: {} });
  assert.equal(typeof d.touch, 'undefined', '不得提供 touch()——没有它才不会被活动重置');
  assert.equal(typeof d.reset, 'undefined');
  d.stop();
});

test('resolveFirstByteTimeoutMs：默认 300s、任务规模三档、clamp、env 覆盖', () => {
  assert.equal(fb.resolveFirstByteTimeoutMs({ env: {} }), 300000);
  assert.equal(fb.resolveFirstByteTimeoutMs({ taskScale: { isSmallTask: true }, env: {} }), 30000);
  assert.equal(fb.resolveFirstByteTimeoutMs({ taskScale: { isLargeTask: true }, env: {} }), 600000);
  // 调用方显式优先
  assert.equal(fb.resolveFirstByteTimeoutMs({ optionsTimeoutMs: 45000, env: {} }), 45000);
  // clamp 两端
  assert.equal(fb.resolveFirstByteTimeoutMs({ optionsTimeoutMs: 10, env: {} }), 5000);
  assert.equal(fb.resolveFirstByteTimeoutMs({ optionsTimeoutMs: 99999999, env: {} }), 1800000);
  // env 覆盖
  assert.equal(
    fb.resolveFirstByteTimeoutMs({ env: { KHY_GATEWAY_FIRST_BYTE_TIMEOUT_MS: '90000' } }),
    90000
  );
  // 非法调用方值 → 落到下一优先级，不抛
  assert.equal(fb.resolveFirstByteTimeoutMs({ optionsTimeoutMs: 'abc', env: {} }), 300000);
});

/**
 * 「会真的到点」的用例一律用真实等待。6000 是刻意选的：`FIRST_BYTE_TIMEOUT_MIN`
 * 是 5000，低于它会被钳回 5000（那是个该有的安全属性，不为测试放宽），
 * 所以短超时必须 >= 5001。代价是这三个用例各花约 6 秒真实时间 —— 用假定时器
 * 换速度意味着不再测真实 setTimeout，不划算。
 */
const FIRE_MS = 6000;

test('到点 reject，Error 带 errorType=first_byte_timeout（真实短超时）', async () => {
  const aborted = [];
  const d = fb.createFirstByteTimeout({
    adapterKey: 'claude',
    timeoutMs: FIRE_MS,
    env: {},
    attemptAbort: { abort: (r) => aborted.push(r) },
  });
  // 这一条同时钉住「调用方的 timeoutMs 真的被用上」：漏了透传就会落到 300s 默认，
  // 本用例永远等不到 reject（挂死而非断言失败，正是第一版的形态）。
  assert.equal(d.timeoutMs, FIRE_MS, '调用方 timeoutMs 必须被采用');
  const out = await d.timeoutPromise.then(
    () => ({ ok: true }),
    (err) => ({ ok: false, err })
  );
  assert.equal(out.ok, false, '到点必须 reject');
  assert.equal(out.err.errorType, 'first_byte_timeout', '必须带 errorType 供既有分类使用');
  assert.equal(out.err.adapterKey, 'claude');
  assert.equal(out.err.firstByteTimeoutMs, FIRE_MS);
  assert.match(out.err.message, /first-byte timeout/);
  assert.equal(aborted.length, 1, '到点必须 abort 在途请求');
});

test('markFirstByte 之后看门狗永久解除（跨过整个超时窗口也不 reject）', async () => {
  const d = fb.createFirstByteTimeout({ adapterKey: 'claude', timeoutMs: FIRE_MS, env: {} });
  d.markFirstByte();
  assert.equal(d.sawOutput(), true);
  await new Promise((r) => setTimeout(r, FIRE_MS + 200)); // 真跨过超时窗口
  let rejected = false;
  d.timeoutPromise.catch(() => {
    rejected = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rejected, false, '首包已到 → 不得再因首包超时 reject');
});

test('markFirstByte 幂等：多次调用只记第一个时刻（注入时钟）', () => {
  const clock = makeClock();
  const d = fb.createFirstByteTimeout({
    adapterKey: 'x',
    timeoutMs: FIRE_MS,
    env: {},
    nowFn: clock.now,
  });
  assert.equal(d.startedAt(), 1000, 'startedAt 走注入时钟');
  d.markFirstByte();
  clock.advance(500);
  d.markFirstByte();
  assert.equal(d.firstByteAt(), 1000, '只记第一个首包时刻');
  d.stop();
});

test('stop() 幂等且不抛；stop 后跨过超时窗口也不再 reject', async () => {
  const d = fb.createFirstByteTimeout({ adapterKey: 'x', timeoutMs: FIRE_MS, env: {} });
  assert.equal(d.timeoutMs, FIRE_MS);
  d.stop();
  d.stop(); // 幂等
  assert.doesNotThrow(() => d.stop());
  await new Promise((r) => setTimeout(r, FIRE_MS + 200));
  let rejected = false;
  d.timeoutPromise.catch(() => {
    rejected = true;
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(rejected, false);
});

test('构造失败 → 返 null（fail-soft，不拖垮网关）', () => {
  // nowFn 抛异常 → 走 catch → null
  assert.equal(
    fb.createFirstByteTimeout({
      env: {},
      nowFn: () => {
        throw new Error('boom');
      },
    }),
    null
  );
});

// ── 「已输出不重试」───────────────────────────────────────────────────────────

test('「已输出不重试」默认 off（一刀切红线）', () => {
  assert.equal(fb.isNoRetryAfterOutputEnabled({}), false);
  assert.equal(fb.isNoRetryAfterOutputEnabled({ KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT: '' }), false);
  assert.equal(
    fb.isNoRetryAfterOutputEnabled({ KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT: '0' }),
    false
  );
  assert.equal(
    fb.isNoRetryAfterOutputEnabled({ KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT: 'false' }),
    false
  );
  for (const v of ['1', 'true', 'on', 'yes']) {
    assert.equal(
      fb.isNoRetryAfterOutputEnabled({ KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT: v }),
      true,
      v
    );
  }
});

test('门关 → shouldFailWithoutRetry 恒 skipRetry:false（逐字节回退今日重试口径）', () => {
  const r = fb.shouldFailWithoutRetry({ sawVisibleOutput: true, errorType: 'network', env: {} });
  assert.equal(r.skipRetry, false);
  assert.equal(r.reason, null);
});

test('门开 + 已吐可见内容 → skipRetry:true 且原因可读', () => {
  const env = { KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT: '1' };
  const r = fb.shouldFailWithoutRetry({ sawVisibleOutput: true, errorType: 'network', env });
  assert.equal(r.skipRetry, true);
  assert.ok(r.reason.includes('已向用户输出可见内容'), r.reason);
  assert.ok(r.reason.includes('KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT'), r.reason);
  assert.ok(r.reason.includes('network'), r.reason);
});

test('门开 + 还没吐任何内容 → 仍可重试', () => {
  const env = { KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT: '1' };
  const r = fb.shouldFailWithoutRetry({ sawVisibleOutput: false, errorType: 'network', env });
  assert.equal(r.skipRetry, false);
});

test('shouldFailWithoutRetry 坏入参不抛', () => {
  assert.doesNotThrow(() => fb.shouldFailWithoutRetry(null));
  assert.doesNotThrow(() => fb.shouldFailWithoutRetry({}));
  assert.doesNotThrow(() => fb.shouldFailWithoutRetry({ sawVisibleOutput: 'yes', env: {} }));
  assert.equal(fb.shouldFailWithoutRetry(null).skipRetry, false);
});
