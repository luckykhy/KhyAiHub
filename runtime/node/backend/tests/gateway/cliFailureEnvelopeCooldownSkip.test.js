'use strict';
/**
 * cliFailureEnvelopeCooldownSkip.test.js — 冷却跳过不再被说成「通道不存在」;
 * 钉选来自模型选择器时不再劝人去改 .env。
 *
 * 用户实测复现(桌面端 2026-12-05 09:59):钉选的健康池被别的池留下的 unavailable 冷却
 * virtualSkip,失败卡却是「被钉选的通道不存在或未启用」+「把 GATEWAY_PREFERRED_ADAPTER
 * 清空」—— 通道明明存在,.env 里也根本没有这个变量(钉选来自桌面模型选择器)。
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  buildCliFailureEnvelope,
  renderCliFailureEnvelope,
  _isCachedSkip,
} = require('../../src/services/gateway/cliFailureEnvelope');

const CACHED_UNAVAILABLE = {
  adapterKey: 'api',
  success: false,
  statusCode: 0,
  error:
    'recent unavailable failure cached: 请求方案不存在或不可访问，请检查方案名称。 (request_scheme_not_found) ' +
    '(request id: 20261205015918727533638d02b6317J6lSHi5C) (cooldown 28s)',
  errorType: 'unavailable',
  virtualSkip: true,
};
const pinned = (attempts, extra = {}) => ({
  success: false,
  errorType: attempts[0].errorType,
  preferredAdapter: 'api',
  attempts,
  ...extra,
});
const build = (result, extra) => buildCliFailureEnvelope({ result, env: {}, ...(extra || {}) });

describe('cliFailureEnvelope — a cooldown skip is reported as a cooldown', () => {
  test('_isCachedSkip tells a cached skip from a real "not installed" skip', () => {
    // _isCachedSkip takes a cause (the envelope's shape: detail / errorType / virtualSkip).
    assert.equal(_isCachedSkip({ detail: CACHED_UNAVAILABLE.error, errorType: 'unavailable', virtualSkip: true }), true);
    assert.equal(
      _isCachedSkip({ errorType: 'unavailable', detail: 'trae disabled by configuration', virtualSkip: true }),
      false,
      'a not-installed virtual skip is still a channel-absent fact',
    );
    assert.equal(_isCachedSkip({ errorType: 'unavailable', detail: CACHED_UNAVAILABLE.error, virtualSkip: false }), false);
    assert.equal(_isCachedSkip(null), false);
  });

  test('incident: pinned request skipped by another pool\'s cooldown → COOLDOWN_SKIPPED_PINNED, not CHANNEL_ABSENT_PINNED', () => {
    const env = build(pinned([CACHED_UNAVAILABLE]), { pinSource: 'caller' });
    assert.equal(env.code, 'COOLDOWN_SKIPPED_PINNED');
    assert.match(env.title, /冷却期内/);
    assert.doesNotMatch(env.title, /不存在或未启用/);
    assert.deepEqual(env.routing, {
      mode: 'pinned-strict',
      preferred: 'api',
      fallbackSuppressed: true,
      pinned: true,
      attempted: true,
      pinSource: 'caller',
    });
    const text = renderCliFailureEnvelope(env);
    assert.match(text, /通道: api \[unavailable\] — 冷却中（约剩 28s），本轮未向上游发出请求；最近一次失败: 请求方案不存在或不可访问/);
    assert.match(text, /路由: 模型选择器钉选 api（严格，本轮不回退）/);
    assert.match(text, /冷却约剩 28s，结束后原样重发即可/);
    assert.doesNotMatch(text, /GATEWAY_PREFERRED_ADAPTER/, 'the pin never lived in .env');
    assert.doesNotMatch(text, /不存在或未启用/);
  });

  test('pin from env keeps today\'s unpin wording for the same cooldown skip', () => {
    const env = build(pinned([CACHED_UNAVAILABLE]), { pinSource: 'env' });
    assert.equal(env.code, 'COOLDOWN_SKIPPED_PINNED');
    const text = renderCliFailureEnvelope(env);
    assert.match(text, /路由: 钉选 strict\(GATEWAY_PREFERRED_ADAPTER=api\),本轮不回退/);
    assert.ok(env.hint.some((h) => /GATEWAY_PREFERRED_ADAPTER/.test(h)), 'env pin → env advice');
  });

  test('auto routing with only a cached unavailable skip → COOLDOWN_SKIPPED, no routing line', () => {
    const env = build(pinned([CACHED_UNAVAILABLE], { preferredAdapter: 'auto' }));
    assert.equal(env.code, 'COOLDOWN_SKIPPED');
    assert.equal(env.routing.pinSource, '', 'an unknown pin source is not guessed');
    const text = renderCliFailureEnvelope(env);
    assert.doesNotMatch(text, /路由:/);
    assert.match(text, /冷却中（约剩 28s）/);
  });

  test('a cooldown skip whose seconds were truncated still renders', () => {
    const env = build(pinned([{ ...CACHED_UNAVAILABLE, error: 'recent unavailable failure cached: something broke' }]));
    assert.equal(env.code, 'COOLDOWN_SKIPPED_PINNED');
    const text = renderCliFailureEnvelope(env);
    assert.match(text, /冷却中，本轮未向上游发出请求；最近一次失败: something broke/);
    assert.match(text, /等冷却结束后原样重发即可/);
  });
});

describe('cliFailureEnvelope — codes that describe real facts are unchanged', () => {
  test('pinned + channel really disabled by configuration stays CHANNEL_ABSENT_PINNED', () => {
    const env = build(
      pinned([
        { adapterKey: 'trae', success: false, statusCode: 0, error: 'trae disabled by configuration', errorType: 'unavailable', virtualSkip: true },
      ], { preferredAdapter: 'trae' }),
      { pinSource: 'env' },
    );
    assert.equal(env.code, 'CHANNEL_ABSENT_PINNED');
    const text = renderCliFailureEnvelope(env);
    assert.match(text, /路由: 钉选 strict\(GATEWAY_PREFERRED_ADAPTER=trae\),本轮不回退/);
    assert.match(text, /该通道在本机不存在或未启用,且 strict 抑制了回退/);
  });

  test('cached skips of other types keep their own code (the seconds stay visible in the cause line)', () => {
    const env = build(
      pinned([{ ...CACHED_UNAVAILABLE, error: 'recent network failure cached: Free usage limit reached (cooldown 9s)', errorType: 'network' }]),
      { pinSource: 'caller' },
    );
    assert.equal(env.code, 'NETWORK_ERROR');
    assert.match(renderCliFailureEnvelope(env), /路由: 模型选择器钉选 api（严格，本轮不回退）/);
  });
});

describe('cliFailureEnvelope — pin source wording', () => {
  test('model-picker pin: unpin hints point at /model instead of GATEWAY_PREFERRED_*', () => {
    const disabled = build(
      pinned([{ adapterKey: 'trae', success: false, statusCode: 0, error: 'trae disabled by configuration', errorType: 'unavailable' }], { preferredAdapter: 'trae' }),
      { pinSource: 'caller' },
    );
    assert.equal(disabled.code, 'CHANNEL_ABSENT_PINNED');
    assert.ok(disabled.hint.some((h) => /\/model/.test(h)));
    assert.ok(!disabled.hint.some((h) => /GATEWAY_PREFERRED/.test(h)));

    const auth = build(
      pinned([{ adapterKey: 'api', success: false, statusCode: 401, error: 'Invalid API key', errorType: 'auth' }]),
      { pinSource: 'caller' },
    );
    assert.equal(auth.code, 'AUTH_FAILED_PINNED');
    assert.ok(auth.hint.some((h) => /ai config/.test(h)), 'the key hint stays');
    assert.ok(!auth.hint.some((h) => /GATEWAY_PREFERRED/.test(h)));
    assert.match(renderCliFailureEnvelope(auth), /路由: 模型选择器钉选 api（严格，本轮不回退）/);
  });

  test('env or unknown pin source keeps today\'s wording byte-for-byte', () => {
    for (const pinSource of ['env', undefined]) {
      const env = build(
        pinned([{ adapterKey: 'api', success: false, statusCode: 401, error: 'Invalid API key', errorType: 'auth' }]),
        { pinSource },
      );
      assert.equal(env.code, 'AUTH_FAILED_PINNED', String(pinSource));
      assert.ok(env.hint.some((h) => /GATEWAY_PREFERRED_ADAPTER/.test(h)), String(pinSource));
      assert.match(renderCliFailureEnvelope(env), /路由: 钉选 strict\(GATEWAY_PREFERRED_ADAPTER=api\),本轮不回退/);
      assert.equal(env.routing.pinSource, pinSource === 'env' ? 'env' : '');
    }
  });

  test('zero attempts carry the pin source without claiming a pin', () => {
    const env = build({ success: false, errorType: 'unknown', preferredAdapter: 'api', attempts: [] }, { pinSource: 'caller' });
    assert.equal(env.routing.mode, 'unresolved');
    assert.equal(env.routing.pinSource, 'caller');
  });
});
