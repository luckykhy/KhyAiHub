'use strict';
/**
 * unavailableCooldownScope.test.js — `unavailable` 冷却「按池」放行的纯叶子契约。
 *
 * 用户实测复现(桌面端 2026-12-05 09:59):另一条请求在池 `stepfun-step-plan` 上撞 404
 * request_scheme_not_found,状态码兜底把它归成 unavailable,冷却写到整条 api 通道键。
 * 紧接着钉选 `api:stepfun-step-plan-2:step-3.7-flash` 的请求进池循环就被这条冷却
 * virtualSkip(零次上游请求),失败卡还把它说成「被钉选的通道不存在或未启用」。
 *
 * 本套件锁死:
 *   - 别的池写下的 unavailable 冷却不拦当前池(放行真实尝试);
 *   - 同池仍尊重冷却;归不出池段的裸名不拿来比较;
 *   - 非 unavailable / 熔断已开 / 缺记录 / 门关 → false(逐字节回退今日按通道冷却);
 *   - 绝不抛。
 */
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const {
  isEnabled,
  extractPoolSegment,
  shouldBypassUnavailableCooldown,
  describeUnavailableCooldownScope,
} = require('../../../src/services/gateway/unavailableCooldownScope');

const CACHED = { errorType: 'unavailable', model: 'api:stepfun-step-plan:step-5-preview', error: '404' };
const decide = (overrides) =>
  shouldBypassUnavailableCooldown({ cached: CACHED, currentModel: 'api:stepfun-step-plan-2:step-3.7-flash', env: {}, ...overrides });

describe('unavailableCooldownScope', () => {
  test('gate is on by default and closed by CANON off-words', () => {
    assert.equal(isEnabled({}), true);
    assert.equal(isEnabled({ KHY_UNAVAILABLE_COOLDOWN_PER_POOL: '1' }), true);
    for (const v of ['0', 'false', 'off', 'no', 'OFF', 'No']) {
      assert.equal(isEnabled({ KHY_UNAVAILABLE_COOLDOWN_PER_POOL: v }), false, v);
    }
  });

  test('a cooldown written by another pool does not block the pinned pool', () => {
    assert.equal(decide(), true);
    assert.equal(decide({ currentModel: '  API:StepFun-Step-Plan-2:Step-3.7-Flash ' }), true, 'pool comparison ignores case and edges');
  });

  test('the same pool still honors the cooldown, whatever the model', () => {
    assert.equal(decide({ currentModel: 'api:stepfun-step-plan:step-5-preview' }), false);
    assert.equal(decide({ currentModel: 'api:stepfun-step-plan:another-model' }), false);
  });

  test('a pool-less model string on either side is not compared', () => {
    assert.equal(decide({ currentModel: 'step-3.7-flash' }), false, 'bare current model');
    assert.equal(decide({ cached: { errorType: 'unavailable', model: 'step-5-preview' } }), false, 'bare cached model');
    assert.equal(decide({ cached: { errorType: 'unavailable' } }), false, 'record without model');
    assert.equal(decide({ currentModel: '' }), false, 'empty current model');
  });

  test('other error types and an open circuit never bypass', () => {
    for (const t of ['model_not_found', 'server_error', 'network', 'auth', 'unknown', '']) {
      assert.equal(decide({ cached: { ...CACHED, errorType: t } }), false, t);
    }
    assert.equal(decide({ cached: { ...CACHED, circuitOpen: true } }), false, 'circuit open');
  });

  test('gate off → never bypass even across pools', () => {
    assert.equal(decide({ env: { KHY_UNAVAILABLE_COOLDOWN_PER_POOL: 'off' } }), false);
  });

  test('extractPoolSegment reads the pool out of routing ids only', () => {
    assert.equal(extractPoolSegment('api:glm:glm-4.6'), 'glm');
    assert.equal(extractPoolSegment('glm:glm-4.6'), 'glm');
    assert.equal(extractPoolSegment('glm-4.6'), '');
    assert.equal(extractPoolSegment(null), '');
  });

  test('never throws on garbage input', () => {
    assert.equal(shouldBypassUnavailableCooldown(), false);
    assert.equal(shouldBypassUnavailableCooldown(null), false);
    assert.equal(shouldBypassUnavailableCooldown({ cached: 123, currentModel: {} }), false);
    assert.equal(shouldBypassUnavailableCooldown({ cached: { errorType: 'unavailable', model: [] }, currentModel: [] }), false);
  });

  test('describe self-report exposes the gate', () => {
    const d = describeUnavailableCooldownScope();
    assert.deepEqual(d.gates, ['KHY_UNAVAILABLE_COOLDOWN_PER_POOL']);
    assert.equal(d.defaultOn, true);
    assert.equal(typeof d.summary === 'string' && d.summary.length > 0, true);
  });
});
