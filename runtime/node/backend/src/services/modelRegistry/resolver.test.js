'use strict';

/**
 * modelRegistry/resolver.test.js — 优先级链与 snapshot 兜底。
 *
 * 重点钉三条会被悄悄破坏的语义：
 *   ① 优先级方向：env > 用户登记层 > DB > snapshot，**高优先级不被低优先级覆盖**；
 *   ② prefix 顺序：合并 DB 与 snapshot 后仍按 priority 升序，且同 priority 确定性；
 *   ③ snapshot 是快照不是真源：库打不开时它兜底，库好用时不覆盖库。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const reg = require('./index');
const resolver = require('./resolver');
const snapshot = require('./snapshot');

function setupDb(t) {
  reg._db._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-res-${t.name.replace(/\W/g, '')}-`));
  process.env.KHY_MODEL_REGISTRY_DB = path.join(dir, 'registry.db');
  assert.ok(reg.ensureReady());
}

function setupSnapshot(t, obj) {
  snapshot._resetForTest();
  // getAppHome() 带进程内缓存（dataHome.js:685-693）——不清缓存的话同一进程里
  // 第一个设 KHY_APP_HOME 的测试赢，后面全被忽略。用官方的 _resetStorageCaches。
  require('../../utils/dataHome')._resetStorageCaches();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-snap-${t.name.replace(/\W/g, '')}-`));
  const cfg = path.join(dir, 'config', 'models');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'registry.snapshot.json'), JSON.stringify(obj), 'utf8');
  process.env.KHY_APP_HOME = dir;
  return path.join(cfg, 'registry.snapshot.json');
}

test('优先级：env > 用户登记层 > DB > snapshot，高者不被覆盖', () => {
  setupSnapshot({ name: 'prio' }, {
    schemaVersion: 1,
    defaultBinding: { pool_default: { deepseek: 'snap-ds', qwen: 'snap-qwen', glm: 'snap-glm' } },
  });
  setupDb({ name: 'prio' });
  reg.repos.defaultBinding.upsertMany([
    { scope: 'pool_default', bindingKey: 'deepseek', modelId: 'db-ds' },
    { scope: 'pool_default', bindingKey: 'qwen', modelId: 'db-qwen' },
  ]);

  const got = resolver.resolveDefaultBindingMap('pool_default', {
    env: { GATEWAY_API_POOL_DEFAULT_MODEL_MAP: JSON.stringify({ deepseek: 'env-ds' }) },
    envMapKey: 'GATEWAY_API_POOL_DEFAULT_MODEL_MAP',
    userLayer: { qwen: 'user-qwen' },
  });

  assert.strictEqual(got.deepseek, 'env-ds', 'env 最高');
  assert.strictEqual(got.qwen, 'user-qwen', '用户登记层次之');
  assert.strictEqual(got.glm, 'snap-glm', 'DB 没有的键由 snapshot 兜底');
});

test('DB 覆盖 snapshot，但不反向', () => {
  setupSnapshot({ name: 'dbwins' }, {
    defaultBinding: { pool_default: { deepseek: 'snap-ds' } },
  });
  setupDb({ name: 'dbwins' });
  reg.repos.defaultBinding.upsert({ scope: 'pool_default', bindingKey: 'deepseek', modelId: 'db-ds' });
  assert.strictEqual(resolver.resolveDefaultBindingMap('pool_default').deepseek, 'db-ds');
});

test('库打不开 → snapshot 兜底；库好用 → snapshot 不覆盖库', () => {
  setupSnapshot({ name: 'fallback' }, {
    defaultBinding: { pool_default: { deepseek: 'snap-ds' } },
  });
  setupDb({ name: 'fallback' });
  assert.strictEqual(resolver.resolveDefaultBindingMap('pool_default').deepseek, 'snap-ds', '空库 → snapshot');
  reg.repos.defaultBinding.upsert({ scope: 'pool_default', bindingKey: 'deepseek', modelId: 'db-ds' });
  assert.strictEqual(resolver.resolveDefaultBindingMap('pool_default').deepseek, 'db-ds', '有库 → 库赢');

  // 库打不开（指向目录）
  reg._db._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-bad-'));
  process.env.KHY_MODEL_REGISTRY_DB = dir;
  assert.strictEqual(resolver.resolveDefaultBindingMap('pool_default').deepseek, 'snap-ds', '库打不开 → snapshot');
});

test('env 坏 JSON → 当没有 env 层，不炸也不污染', () => {
  setupSnapshot({ name: 'badenv' }, { defaultBinding: { pool_default: { deepseek: 'snap-ds' } } });
  setupDb({ name: 'badenv' });
  const got = resolver.resolveDefaultBindingMap('pool_default', {
    env: { K: '{ 不是 json' },
    envMapKey: 'K',
  });
  assert.strictEqual(got.deepseek, 'snap-ds');
});

test('contextWindow：DB 覆盖 snapshot exact；prefix 合并后按 priority 升序且确定', () => {
  setupSnapshot({ name: 'cw' }, {
    contextWindow: {
      exact: { 'gpt-4o-mini': 128000 },
      prefix: [
        { matchKey: 'claude', contextWindow: 200000, priority: 0 },
        { matchKey: 'claude-3', contextWindow: 200000, priority: 2 },
      ],
    },
  });
  setupDb({ name: 'cw' });
  reg.repos.contextWindow.upsertMany([
    { scope: 'exact', matchKey: 'gpt-4o-mini', contextWindow: 999 },
    { scope: 'prefix', matchKey: 'claude-sonnet-4', contextWindow: 200000, priority: 1 },
  ]);
  assert.strictEqual(resolver.resolveContextWindowExact()['gpt-4o-mini'], 999, 'DB 覆盖 snapshot');
  const p = resolver.resolveContextWindowPrefixes().map((r) => r.matchKey);
  assert.deepStrictEqual(p, ['claude', 'claude-sonnet-4', 'claude-3'], '合并后仍按 priority 升序');
  // 确定性：再解一次结果相同
  assert.deepStrictEqual(
    resolver.resolveContextWindowPrefixes().map((r) => r.matchKey),
    p
  );
});

test('capability：DB 覆盖 snapshot', () => {
  setupSnapshot({ name: 'cap' }, { capability: { request_analysis: { 'glm-5.3': { code: 0.1 } } } });
  setupDb({ name: 'cap' });
  reg.repos.capability.upsert({ scope: 'request_analysis', modelId: 'glm-5.3', code: 0.9 });
  assert.strictEqual(resolver.resolveCapabilityAnalysis()['glm-5.3'].code, 0.9);
});

test('snapshot 读不到 / 坏 JSON → 返空不抛', () => {
  snapshot._resetForTest();
  require('../../utils/dataHome')._resetStorageCaches();
  process.env.KHY_APP_HOME = path.join(os.tmpdir(), 'definitely-not-here-' + process.pid);
  assert.deepStrictEqual(snapshot.defaultBindingMap('pool_default'), {});
  assert.deepStrictEqual(snapshot.contextWindowExact(), {});
  assert.deepStrictEqual(snapshot.contextWindowPrefixes(), []);
  assert.deepStrictEqual(snapshot.capabilityAnalysis(), {});
  assert.strictEqual(snapshot.schemaVersion(), 0);
  // 坏 JSON 同样返空
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-badjson-'));
  const cfg = path.join(dir, 'config', 'models');
  fs.mkdirSync(cfg, { recursive: true });
  fs.writeFileSync(path.join(cfg, 'registry.snapshot.json'), '{ 这不是 json', 'utf8');
  require('../../utils/dataHome')._resetStorageCaches();
  process.env.KHY_APP_HOME = dir;
  assert.deepStrictEqual(snapshot.defaultBindingMap('pool_default'), {});
  assert.strictEqual(snapshot.schemaVersion(), 0);
});
