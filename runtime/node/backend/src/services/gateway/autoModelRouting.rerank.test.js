'use strict';

/**
 * autoModelRouting.rerank.test.js — 失败后重排与软排序在 IO 壳上的接线:
 *   ① opts.exclude 把本请求已失败的 (adapter, model) 踢出候选;
 *   ② 成功延迟进 ID 壳后,rank 头名会按延迟改变(软排序真的接通了);
 *   ③ 软排序门关时输出不再带 soft 列(回退面);
 *   ④ observeRerank 样本真的落盘(否则重排不可归因)。
 *
 * 每个用例 freshShell():候选池是模块级单例,只并集不清空。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SHELL = require.resolve('./autoModelRouting');
function freshShell() {
  delete require.cache[SHELL];
  return require(SHELL);
}

const ENV = { KHY_AUTO_MODEL_HEALTH_AWARE: '1' };

function fakeGw(adapters, opts = {}) {
  const list = {};
  for (const key of adapters) {
    list[key] = (opts.models && opts.models[key]) || [`${key}-model`];
  }
  return {
    _adapters: adapters.map((key, i) => ({ key, enabled: true, available: true, priority: i })),
    listModels: async (key) => list[key].map((m) => ({ model: m })),
    getModelContextWindow: (m) => (opts.windows && opts.windows[m]) || 0,
    _getRecentFastFail: (key) => (opts.cooldown && opts.cooldown[key]) || null,
  };
}

test('exclude:本轮失败的组合出池,skipped 点名 failed_this_turn', async () => {
  const amr = freshShell();
  const gw = fakeGw(['a', 'b'], { models: { a: ['a1'], b: ['b1'] } });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', { exclude: ['a|a1'] }, ENV);
  assert.ok(r && r.winner, '应有赢家');
  assert.strictEqual(r.winner.adapter, 'b');
  assert.ok(
    r.skipped.some((s) => s.reason === 'failed_this_turn' && s.adapter === 'a'),
    `skipped 必须点名 failed_this_turn:${JSON.stringify(r.skipped)}`
  );
});

test('软排序接通:延迟更低者成为头名,并带 soft 列', async () => {
  const amr = freshShell();
  const gw = fakeGw(['a', 'b'], { models: { a: ['a1'], b: ['b1'] } });
  await amr.refreshPool(gw, ENV);
  amr.recordOutcome({ adapter: 'a', model: 'a1', outcome: 'success', latencyMs: 9000 }, ENV);
  amr.recordOutcome({ adapter: 'b', model: 'b1', outcome: 'success', latencyMs: 500 }, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.strictEqual(r.winner.adapter, 'b', `应选快的:${JSON.stringify(r.ranked)}`);
  assert.strictEqual(typeof r.ranked[0].soft, 'number');
  assert.deepStrictEqual(r.soft && r.soft.enabled, true);
});

test('软排序门关:不传 softScore,输出无 soft 列(逐字节回退)', async () => {
  const amr = freshShell();
  const gw = fakeGw(['a', 'b'], { models: { a: ['a1'], b: ['b1'] } });
  await amr.refreshPool(gw, ENV);
  amr.recordOutcome({ adapter: 'a', model: 'a1', outcome: 'success', latencyMs: 9000 }, ENV);
  amr.recordOutcome({ adapter: 'b', model: 'b1', outcome: 'success', latencyMs: 500 }, ENV);
  const env = { ...ENV, KHY_AUTO_MODEL_SOFT_SCORE: '0' };
  const r = amr.rank(gw, 'conversation', {}, env);
  assert.ok(!('soft' in r.ranked[0]), `门关时不该有 soft 列:${JSON.stringify(r.ranked[0])}`);
  assert.strictEqual(r.soft.enabled, false);
  assert.strictEqual(r.winner.adapter, 'a', '门关 → 回到输入顺序');
});

test('observeRerank 落盘:失败组合与下一候选可归因', () => {
  const amr = freshShell();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-rerank-'));
  const file = path.join(dir, 'auto-route.jsonl');
  const env = { ...ENV, KHY_AUTO_MODEL_OBSERVE_FILE: file };
  amr.observeRerank(
    {
      turnId: '1:s:1',
      at: 1700000000000,
      failed: ['a|a1'],
      next: { adapter: 'b', model: 'b1' },
      reason: 'ranked_order',
    },
    env
  );
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(lines.length, 1);
  assert.strictEqual(lines[0].ev, 'rerank');
  assert.deepStrictEqual(lines[0].failed, ['a|a1']);
  assert.deepStrictEqual(lines[0].next, { adapter: 'b', model: 'b1' });
  assert.strictEqual(lines[0].reason, 'ranked_order');
});

test('重排门控:默认开,显式 0 关', () => {
  const amr = freshShell();
  assert.strictEqual(amr.isRerankEnabled(ENV), true);
  assert.strictEqual(amr.isRerankEnabled({ ...ENV, KHY_AUTO_MODEL_RERANK: '0' }), false);
});

test('model_not_found 冷却按模型放行:坏模型出池,同渠道另一个模型仍可选', async () => {
  const amr = freshShell();
  const gw = fakeGw(['a'], {
    models: { a: ['bad', 'good'] },
    cooldown: {
      a: { errorType: 'model_not_found', model: 'bad', at: Date.now(), cooldownMs: 30000 },
    },
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(r && r.winner, '同渠道的另一个模型不该被整条通道冷却连坐');
  assert.strictEqual(r.winner.model, 'good');
  assert.ok(
    r.skipped.some((s) => s.adapter === 'a' && s.model === 'bad' && s.reason === 'channel_cooldown'),
    `坏模型仍应被冷却挡住:${JSON.stringify(r.skipped)}`
  );
});
