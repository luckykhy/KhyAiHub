'use strict';

/**
 * `request_scheme_not_found`（请求方案不存在/不可访问）必须归入 model_not_found。
 *
 * 现场（2026-12-05 桌面端）：上游对 `step-3.7-flash` 回 404
 * `请求方案不存在或不可访问，请检查方案名称。 (request_scheme_not_found)`。
 * 旧分类落进「HTTP 404 → unavailable」兜底，后果有三：
 *   1. 整条 api 通道被写成 60s 冷却（同轮重试撞死）；
 *   2. 文案说「通道未注册、未启用或未安装」，把用户引去查安装；
 *   3. 该 key 其实只是访问不到这个方案/模型，换模型或换池即可。
 * 本测试锁定分类与通用 404 的边界：只有带方案语义的 404 才升级为 model_not_found。
 */

const test = require('node:test');
const assert = require('node:assert');

const { classifyAdapterError } = require('../../src/services/gateway/adapters/_errorClassifiers');

const SCHEME_MSG =
  '请求方案不存在或不可访问，请检查方案名称。 (request_scheme_not_found) (request id: 20261205073124458853262d02b6317JKphk7GQ)';

test('scheme-level 404 is classified as model_not_found (deterministic, model-scoped)', () => {
  assert.strictEqual(classifyAdapterError(SCHEME_MSG, { statusCode: 404 }), 'model_not_found');
  assert.strictEqual(
    classifyAdapterError('request_scheme_not_found: no such scheme', { statusCode: 404 }),
    'model_not_found'
  );
  // 只有文本、没有状态码也成立（适配器可能不透传 statusCode）。
  assert.strictEqual(classifyAdapterError(SCHEME_MSG), 'model_not_found');
});

test('generic 404 without scheme semantics keeps the unavailable fallback', () => {
  assert.strictEqual(classifyAdapterError('resource not found', { statusCode: 404 }), 'unavailable');
  assert.strictEqual(classifyAdapterError('endpoint not found', { statusCode: 404 }), 'unavailable');
});

test('scheme text does not hijack a real model-not-found message', () => {
  // 已经命中 model_not_found 词族的消息仍然是 model_not_found（顺序无关）。
  assert.strictEqual(
    classifyAdapterError('model gpt-4o does not exist', { statusCode: 404 }),
    'model_not_found'
  );
  assert.strictEqual(
    classifyAdapterError('no such model: step-9', { statusCode: 404 }),
    'model_not_found'
  );
});

test('failure envelope reports MODEL_NOT_FOUND, not the "channel not installed" wording', () => {
  const { buildCliFailureEnvelope } = require('../../src/services/gateway/cliFailureEnvelope');
  const attempt = {
    adapterKey: 'api',
    statusCode: 404,
    errorType: 'model_not_found',
    error: SCHEME_MSG,
  };
  const env = buildCliFailureEnvelope({
    result: {
      success: false,
      errorType: 'model_not_found',
      preferredAdapter: 'api',
      attempts: [attempt],
    },
    env: { KHY_CLI_FAILURE_ENVELOPE: '1' },
  });
  assert.ok(env && env.enabled && env.ok === false);
  assert.strictEqual(env.code, 'MODEL_NOT_FOUND');
  assert.notStrictEqual(env.code, 'CHANNEL_UNAVAILABLE');
});
