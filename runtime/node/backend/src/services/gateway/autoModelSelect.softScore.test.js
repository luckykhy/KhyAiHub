'use strict';

/**
 * autoModelSelect.softScore.test.js — 软排序键(延迟/并发/失败衰减)的边界锁。
 *
 * 这些用例只证明「主键全等时软分决定先后」与「不传参时输出逐字节不变」;
 * 它们不证明软分在真实流量上更优 —— 那是 S3 遥测(route-replay)的事。
 */

const test = require('node:test');
const assert = require('node:assert');
const { rankAutoModels } = require('./autoModelSelect');

function cand(model, adapter, extra = {}) {
  return {
    model,
    adapter,
    tier: 'T2',
    source: 'remote',
    status: 'active',
    capability: 'text',
    ...extra,
  };
}

test('不传 softScore:位次与输入一致,输出仍是四键(默认路径不变)', () => {
  const pool = [cand('slow', 'a', { latencyEmaMs: 9000 }), cand('fast', 'b', { latencyEmaMs: 1000 })];
  const ranked = rankAutoModels('conversation', pool);
  assert.deepStrictEqual(ranked.map((r) => r.model), ['slow', 'fast']);
  assert.deepStrictEqual(Object.keys(ranked[0]), ['model', 'adapter', 'tier', 'status']);
});

test('延迟快的同档候选排前', () => {
  const pool = [cand('slow', 'a', { latencyEmaMs: 9000 }), cand('fast', 'b', { latencyEmaMs: 1000 })];
  const ranked = rankAutoModels('conversation', pool, { softScore: true });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['fast', 'slow']);
  assert.strictEqual(typeof ranked[0].soft, 'number');
});

test('延迟全未知 → 中性,位次回落到输入顺序', () => {
  const pool = [cand('first', 'a'), cand('second', 'b')];
  const ranked = rankAutoModels('conversation', pool, { softScore: true });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['first', 'second']);
});

test('延迟相同 → 在途少的排前', () => {
  const pool = [
    cand('busy', 'a', { latencyEmaMs: 1000, inflight: 3 }),
    cand('idle', 'b', { latencyEmaMs: 1000, inflight: 0 }),
  ];
  const ranked = rankAutoModels('conversation', pool, { softScore: true });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['idle', 'busy']);
});

test('延迟/在途相同 → 刚失败过的排后(衰减惩罚)', () => {
  const pool = [
    cand('recovering', 'a', { latencyEmaMs: 1000, healthPenalty: 0.8 }),
    cand('clean', 'b', { latencyEmaMs: 1000, healthPenalty: 0 }),
  ];
  const ranked = rankAutoModels('conversation', pool, { softScore: true });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['clean', 'recovering']);
});

test('档位距离优先于软分:更贴合的慢模型仍排前', () => {
  const pool = [
    cand('too-strong', 'a', { tier: 'T0', latencyEmaMs: 1000 }),
    cand('fits', 'b', { tier: 'T2', latencyEmaMs: 9000 }),
  ];
  const ranked = rankAutoModels('conversation', pool, { softScore: true });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['fits', 'too-strong']);
});

test('权重可调:延迟权重置 0 后不再按延迟重排', () => {
  const pool = [cand('slow', 'a', { latencyEmaMs: 9000 }), cand('fast', 'b', { latencyEmaMs: 1000 })];
  const ranked = rankAutoModels('conversation', pool, {
    softScore: { latency: 0, load: 0, health: 0 },
  });
  assert.deepStrictEqual(ranked.map((r) => r.model), ['slow', 'fast']);
});
