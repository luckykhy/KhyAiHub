'use strict';

/**
 * requestModelIdentity — 纯叶子测试。
 *
 * 锁住的契约（同族缺陷的根因）：
 *   - 本轮 preferredModel 优先于网关「上一次实际应答」的活动适配器快照；
 *   - `preferredAdapter === 'auto'` 是哨兵不是通道名，不能当成本轮通道；
 *   - 都为空时回落快照，保持未钉选时的旧行为；
 *   - 任何垃圾输入都不抛。
 */

const test = require('node:test');
const assert = require('node:assert');

const { resolveRequestModelInfo } = require('../../../../../../terminal/src/cli/requestModelIdentity');

test('request-scoped model wins over the stale active-adapter snapshot', () => {
  // 2026-12-05 桌面端实测：选择器 step-3.7-flash，网关上一次实际应答是
  // opencode/mimo-v2.6-flash-free —— 面板必须显示本轮选择。
  const out = resolveRequestModelInfo({
    requestPreferredModel: 'step-3.7-flash',
    requestPreferredAdapter: 'api',
    fallback: { model: 'opencode/mimo-v2.6-flash-free', adapter: 'API 云端服务' },
  });
  assert.deepStrictEqual(out, {
    model: 'step-3.7-flash',
    adapter: 'api',
    provider: '',
  });
});

test("'auto' is a routing sentinel, never a model or adapter identity", () => {
  const out = resolveRequestModelInfo({
    requestPreferredModel: '',
    requestPreferredAdapter: 'auto',
    fallback: { model: 'mimo-v2.6-flash-free', adapter: 'API 云端服务' },
  });
  assert.strictEqual(out.model, 'mimo-v2.6-flash-free');
  assert.strictEqual(out.adapter, 'API 云端服务');
  assert.ok(!out.adapter.includes('auto'));
});

test('no pin at all falls back to the snapshot (legacy behavior)', () => {
  const out = resolveRequestModelInfo({
    fallback: { model: 'gpt-4o-mini', adapter: 'api', provider: 'openai' },
  });
  assert.deepStrictEqual(out, { model: 'gpt-4o-mini', adapter: 'api', provider: 'openai' });
});

test('trims whitespace and never throws on garbage input', () => {
  assert.deepStrictEqual(resolveRequestModelInfo(), { model: '', adapter: '', provider: '' });
  assert.deepStrictEqual(resolveRequestModelInfo(null), { model: '', adapter: '', provider: '' });
  assert.deepStrictEqual(resolveRequestModelInfo('x'), { model: '', adapter: '', provider: '' });
  assert.strictEqual(
    resolveRequestModelInfo({ requestPreferredModel: '  step-3.7-flash  ' }).model,
    'step-3.7-flash'
  );
  assert.strictEqual(
    resolveRequestModelInfo({ requestPreferredAdapter: '  AUTO ' }).adapter,
    ''
  );
});
