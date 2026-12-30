'use strict';

/**
 * autoModelSelect.contextFit.test.js — 「上下文够用」过滤（opts.requiredContextTokens）。
 *
 * 用户裁决 2026-12-07：Auto 选型先排除装不下当前会话的模型，再按既有质量排序。
 * 三条不许破坏的性质：
 *   ① 窗口未知（contextWindow=0）按「仪器不知道」保留，不据此淘汰；
 *   ② 一个都装不下时保留全池，绝不把池滤空（否则 auto 无赢家、退回默认模型）；
 *   ③ 不传 requiredContextTokens 时位次与字段集与改动前逐字节一致。
 */

const test = require('node:test');
const assert = require('node:assert');

const sel = require('./autoModelSelect');

const POOL = [
  { model: 'tiny-32k', adapter: 'a', tier: 'T1', status: 'active', contextWindow: 32000 },
  { model: 'mid-128k', adapter: 'b', tier: 'T1', status: 'active', contextWindow: 128000 },
  { model: 'big-1m', adapter: 'c', tier: 'T1', status: 'active', contextWindow: 1000000 },
  { model: 'unknown-win', adapter: 'd', tier: 'T1', status: 'active' },
];

test('装不下的候选出池；够用的与未知窗口留下', () => {
  const ranked = sel.rankAutoModels('conversation', POOL, { requiredContextTokens: 200000 });
  const models = ranked.map((r) => r.model);
  assert.ok(!models.includes('tiny-32k'), '32k 装不下 200k 需求，必须出池');
  assert.ok(!models.includes('mid-128k'), '128k 装不下 200k 需求，必须出池');
  assert.ok(models.includes('big-1m'), '1M 够用，必须留下');
  assert.ok(models.includes('unknown-win'), '未知窗口按「仪器不知道」保留');
});

test('未知窗口不因过滤被淘汰（不把仪器无知当结论）', () => {
  const onlyUnknown = [{ model: 'u', adapter: 'x', tier: 'T2', status: 'active' }];
  const ranked = sel.rankAutoModels('conversation', onlyUnknown, { requiredContextTokens: 999999 });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['u']);
});

test('一个都装不下时保留全池，不制造「无可用模型」', () => {
  const small = [{ model: 's1', adapter: 'a', tier: 'T2', contextWindow: 8192 }];
  const ranked = sel.rankAutoModels('conversation', small, { requiredContextTokens: 500000 });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['s1'], '滤空必须回退全池');
});

test('不传 requiredContextTokens 时位次/字段集与改动前一致', () => {
  const legacy = sel.rankAutoModels('code', POOL);
  assert.deepStrictEqual(
    legacy.map((r) => r.model),
    ['tiny-32k', 'mid-128k', 'big-1m', 'unknown-win'],
    '同 tier 下应按原始下标稳定排序'
  );
  for (const r of legacy) {
    assert.deepStrictEqual(Object.keys(r).sort(), ['adapter', 'model', 'status', 'tier']);
  }
});

test('过滤与 band 组合：band 先出池，过滤不越界回捞', () => {
  const ranked = sel.rankAutoModels('code', POOL, {
    band: { floorIdx: 1, ceilingIdx: 1 },
    requiredContextTokens: 200000,
  });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['big-1m', 'unknown-win']);
});

test('非法/负数/0 需求 = 不启用过滤，且绝不抛', () => {
  const base = sel.rankAutoModels('code', POOL).map((r) => r.model);
  for (const bad of [0, -1, NaN, 'abc', null, undefined]) {
    assert.deepStrictEqual(
      sel.rankAutoModels('code', POOL, { requiredContextTokens: bad }).map((r) => r.model),
      base
    );
  }
});
