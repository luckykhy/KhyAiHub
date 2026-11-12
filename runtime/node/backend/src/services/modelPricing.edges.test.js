'use strict';

/**
 * modelPricing 的补充边界测试。
 *
 * 已有 src/services/modelPricing.test.js 守的是「五态不得互相伪装」这条主线;
 * 这里补的是它与调用方之间的数值契约:负数不夹取、非有限 token 归零、
 * 汇率可注入、精确条目优先于家族正则、坏声明继续往下找而不是静默变免费。
 *
 * 跑法:node --test src/services/modelPricing.edges.test.js
 */

const test = require('node:test');
const assert = require('node:assert');

const mp = require('./modelPricing');

const PRICED_1USD_PER_M = {
  models: {
    fixed: { price: { input: 1, output: 2, cachedRead: 0.5, reasoning: 3 }, source: 'test' },
    sub: { state: 'flat', price: { input: 1, output: 1 }, source: 'subscription' },
    local: { state: 'free', price: { input: 9, output: 9 }, source: 'local' },
  },
  families: [],
};

test('精确模型条目优先于家族正则', () => {
  const table = {
    models: { 'gpt-x': { price: { input: 1, output: 2 } } },
    families: [{ id: 'gpt-all', match: 'gpt', price: { input: 9, output: 9 } }],
  };
  const r = mp.resolvePrice('gpt-x', { table });
  assert.strictEqual(r.via, 'model');
  assert.strictEqual(r.price.input, 1);
  assert.strictEqual(r.familyId, 'gpt-x');
});

test('家族声明坏价时继续往下找,而不是把坏价当免费', () => {
  const table = {
    models: {},
    families: [
      { id: 'broken', match: 'mini', price: { input: -1, output: 1 } },
      { id: 'good', match: 'mini', price: { input: 3, output: 4 } },
    ],
  };
  const r = mp.resolvePrice('some-mini', { table });
  assert.strictEqual(r.via, 'family');
  assert.strictEqual(r.familyId, 'good');
  assert.strictEqual(r.price.input, 3);
});

test('flat 即便声明了 price 也不可计价;free 即便声明了价也按 0 计', () => {
  const sub = mp.resolvePrice('sub', { table: PRICED_1USD_PER_M });
  assert.strictEqual(sub.state, 'flat');
  assert.strictEqual(sub.price, null);
  assert.strictEqual(mp.estimateCostDetailed(1e6, 1e6, 'sub', { table: PRICED_1USD_PER_M }).costUSD, null);

  const local = mp.resolvePrice('local', { table: PRICED_1USD_PER_M });
  assert.strictEqual(local.state, 'free');
  assert.deepStrictEqual(local.price, { input: 0, output: 0, cachedRead: 0, reasoning: 0 });
  assert.strictEqual(mp.estimateCostDetailed(1e6, 0, 'local', { table: PRICED_1USD_PER_M }).costUSD, 0);
});

test('cachedRead / reasoning 缺省为 null,声明了就逐字保留', () => {
  const full = mp.resolvePrice('fixed', { table: PRICED_1USD_PER_M });
  assert.strictEqual(full.price.cachedRead, 0.5);
  assert.strictEqual(full.price.reasoning, 3);

  const bare = mp.resolvePrice('gpt-4o-mini');
  assert.strictEqual(bare.state, 'priced');
  const table = { models: { m: { price: { input: 1, output: 1 } } }, families: [] };
  const noExtras = mp.resolvePrice('m', { table });
  assert.strictEqual(noExtras.price.cachedRead, null);
  assert.strictEqual(noExtras.price.reasoning, null);
});

test('负数 token 如实线性计算(叶子不夹取,由取数路径负责)', () => {
  const r = mp.estimateCostDetailed(-1000, -1000, 'fixed', { table: PRICED_1USD_PER_M });
  assert.strictEqual(r.state, 'priced');
  assert.ok(Math.abs(r.costUSD + 0.003) < 1e-12, `costUSD=${r.costUSD}`);
});

test('非有限 / 非数字 token 一律按 0 计,不返回 NaN', () => {
  for (const junk of [NaN, Infinity, -Infinity, undefined, null, '1000', {}]) {
    const r = mp.estimateCostDetailed(junk, junk, 'fixed', { table: PRICED_1USD_PER_M });
    assert.strictEqual(r.state, 'priced');
    assert.strictEqual(r.costUSD, 0, `token=${String(junk)} 未归零`);
    assert.ok(Number.isFinite(r.costCNY));
  }
});

test('汇率可注入,默认兜底来自 tokenPricing', () => {
  const opts = { table: PRICED_1USD_PER_M, usdToCny: 7.1234 };
  const r = mp.estimateCostDetailed(1e6, 0, 'fixed', opts);
  assert.ok(Math.abs(r.costUSD - 1) < 1e-12);
  assert.ok(Math.abs(r.costCNY - 7.1234) < 1e-9, `costCNY=${r.costCNY}`);
});

test('provider 粗价按精确键、大小写不敏感,且记为 assumed', () => {
  const r = mp.resolvePrice('myprov', {
    table: { models: {}, families: [] },
    providerTable: { MyProv: { input: 5, output: 6 } },
  });
  assert.strictEqual(r.state, 'assumed');
  assert.strictEqual(r.via, 'provider-exact');
  assert.strictEqual(r.price.input, 5);
  assert.strictEqual(mp.isCostUsable(r.state), false);
});

test('priceCoverage 逐态计数,混入一个未知就不许 allUsable', () => {
  const cover = mp.priceCoverage(['fixed', 'local', 'sub', 'nope'], { table: PRICED_1USD_PER_M });
  assert.strictEqual(cover.total, 4);
  assert.strictEqual(cover.usable, 2);
  assert.deepStrictEqual(cover.byState, { priced: 1, free: 1, assumed: 0, flat: 1, unknown: 1 });
  assert.strictEqual(cover.allUsable, false);
});

test('空模型 id / 非字符串入参收敛到 unknown', () => {
  for (const junk of ['', '   ', null, undefined, 42, {}, []]) {
    const r = mp.resolvePrice(junk, { table: PRICED_1USD_PER_M });
    assert.strictEqual(r.state, 'unknown', `入参 ${String(junk)} 未收敛`);
    assert.strictEqual(r.price, null);
  }
});
