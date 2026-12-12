'use strict';

/**
 * autoModelRouting.contextCooldown.test.js — rank() 的两条 S3 新过滤：
 *
 *   ① 通道级快失败冷却（gateway._getRecentFastFail 同步内存镜像）里的候选出池；
 *   ② 候选上下文窗口富集 + requiredContextTokens 透传到纯叶子做「够用」过滤。
 *
 * 单独文件的原因与 autoModelRouting.capability.test.js 相同：候选池 `_pool` 是模块级
 * 状态（只并集不清空），同进程里前面的用例会把残留候选带进来。这里每个用例用
 * freshShell() 删 require 缓存取一份全新模块 —— 与 tests/services/gateway/
 * autoModelRouting.test.js 的 freshShell 同一手法，比「换个文件」更细。
 */

const test = require('node:test');
const assert = require('node:assert');

const SHELL = require.resolve('./autoModelRouting');

function freshShell() {
  delete require.cache[SHELL];
  return require(SHELL);
}

const ENV = {
  KHY_AUTO_MODEL_HEALTH_AWARE: '1',
};

function fakeGw(adapters, opts = {}) {
  const list = {};
  for (const key of adapters) {
    list[key] = opts.models && opts.models[key] ? opts.models[key] : [`${key}-model`];
  }
  return {
    _adapters: adapters.map((key, i) => ({ key, enabled: true, available: true, priority: i })),
    listModels: async (key) => list[key].map((m) => ({ model: m })),
    getModelContextWindow: (m) => (opts.windows && opts.windows[m]) || 0,
    _getRecentFastFail: (key) => (opts.cooldown && opts.cooldown[key]) || null,
  };
}

test('通道级冷却：_getRecentFastFail 命中的候选出池，且 skipped 点名原因', async () => {
  const amr = freshShell();
  const gw = fakeGw(['hot', 'cold'], {
    cooldown: { cold: { errorType: 'rate_limit', remainingMs: 5000 } },
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(r, 'rank 应返回结果');
  assert.ok(r.ranked.length > 0);
  assert.ok(!r.ranked.some((x) => x.adapter === 'cold'), '冷却通道不该出现在 ranked');
  assert.ok(
    r.skipped.some((s) => s.adapter === 'cold' && s.reason === 'channel_cooldown'),
    `skipped 必须点名 channel_cooldown：${JSON.stringify(r.skipped)}`
  );
});

test('全池都在冷却 → winner=null（调用方回落旧路径的 half-open 探活）', async () => {
  const amr = freshShell();
  const gw = fakeGw(['c1', 'c2'], {
    cooldown: {
      c1: { errorType: 'server_error', remainingMs: 1000 },
      c2: { errorType: 'server_error', remainingMs: 1000 },
    },
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.equal(r.winner, null);
  assert.equal(r.ranked.length, 0);
  assert.ok(r.skipped.filter((s) => s.reason === 'channel_cooldown').length >= 2);
});

test('窗口富集 + requiredContextTokens：装不下的候选出池，够用的留下', async () => {
  const amr = freshShell();
  const gw = fakeGw(['small', 'big'], {
    models: { small: ['s-model'], big: ['b-model'] },
    windows: { 's-model': 32000, 'b-model': 1000000 },
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', { requiredContextTokens: 200000 }, ENV);
  assert.ok(r.winner, '应有赢家');
  assert.equal(r.winner.model, 'b-model', `应选装得下的模型：${JSON.stringify(r.winner)}`);
  assert.ok(!r.ranked.some((x) => x.model === 's-model'), '32k 不该留在 ranked');
});

test('窗口未知时用静态表兜底，不把未知当 0 淘汰', async () => {
  const amr = freshShell();
  // fake GW 不提供窗口；claude-opus-5-5 在 modelContextWindows 真源里是 1M。
  const gw = fakeGw(['claude'], { models: { claude: ['claude-opus-5-5'] } });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', { requiredContextTokens: 200000 }, ENV);
  assert.ok(r.winner, '静态表已知 1M，装得下 200k');
  assert.equal(r.winner.model, 'claude-opus-5-5');
});

test('不传 requiredContextTokens 时不按窗口淘汰（默认路径不变）', async () => {
  const amr = freshShell();
  const gw = fakeGw(['a'], { models: { a: ['a-small'] }, windows: { 'a-small': 8192 } });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.ok(r.ranked.some((x) => x.model === 'a-small'), '未传需求时 8k 候选仍可被选');
});

test('同一基名的 ::direct/::bridge 在 ::auto 存在时出池（claude 三入口去重）', async () => {
  const amr = freshShell();
  const gw = fakeGw(['claude'], {
    models: { claude: ['claude-opus-5-5::auto', 'claude-opus-5-5::direct', 'claude-opus-5-5::bridge'] },
  });
  await amr.refreshPool(gw, ENV);
  const r = amr.rank(gw, 'conversation', {}, ENV);
  assert.deepStrictEqual(
    r.ranked.map((x) => x.model),
    ['claude-opus-5-5::auto'],
    `::auto 已覆盖 direct/bridge，另两个不该进池：${JSON.stringify(r.ranked)}`
  );
});
