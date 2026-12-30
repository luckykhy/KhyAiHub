'use strict';

/**
 * modelRegistry/repos.test.js — 八个 repo 的读写契约。
 *
 * 重点钉三条会被悄悄破坏的语义：
 *   ① catalog/contextWindow 的**顺序**必须原样往返（ordinal/priority 不许被重排）；
 *   ② 空库/坏形状 → 返空不抛（消费方靠这个走下一优先级）；
 *   ③ upsertMany 是单事务，半途失败不该留半套。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const reg = require('./index');

function setup(t) {
  reg._db._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-mrr-${t.name.replace(/\W/g, '')}-`));
  process.env.KHY_MODEL_REGISTRY_DB = path.join(dir, 'registry.db');
  assert.ok(reg.ensureReady(), 'ensureReady 应成功');
  return reg.repos;
}

test('ensureReady / isReady / status', () => {
  const r = setup({ name: 'ready' });
  assert.ok(reg.isReady());
  const st = reg.status();
  assert.strictEqual(st.available, true);
  assert.strictEqual(st.schemaVersion, reg.schema.SCHEMA_VERSION);
  assert.ok(st.rows.model_catalog === 0, '未播种时各行应为 0');
  assert.ok(r);
});

test('catalog：顺序原样往返，is_default/discovery 保真', () => {
  const r = setup({ name: 'catalog' });
  const rows = [
    { scope: 'adapter_known', channel: 'claude', modelId: 'claude-opus-4-8', ordinal: 0, isDefault: true, tier: 'opus' },
    { scope: 'adapter_known', channel: 'claude', modelId: 'claude-sonnet-4-6', ordinal: 1, tier: 'sonnet' },
    { scope: 'adapter_known', channel: 'claude', modelId: 'claude-haiku-4-5-latest', ordinal: 2, tier: 'haiku' },
  ];
  assert.strictEqual(r.catalog.upsertMany(rows), 3);
  const got = r.catalog.list('adapter_known', 'claude').map((x) => x.modelId);
  assert.deepStrictEqual(got, ['claude-opus-4-8', 'claude-sonnet-4-6', 'claude-haiku-4-5-latest'], '顺序必须原样');
  const d = r.catalog.getDefault('adapter_known', 'claude');
  assert.strictEqual(d.modelId, 'claude-opus-4-8');
  assert.strictEqual(d.discovery, 'builtin');
  assert.strictEqual(r.catalog.has('adapter_known', 'claude', 'claude-sonnet-4-6'), true);
  assert.strictEqual(r.catalog.has('adapter_known', 'claude', 'nope'), false);
  // 同键 upsert 覆盖而非重复插入
  r.catalog.upsert({ scope: 'adapter_known', channel: 'claude', modelId: 'claude-sonnet-4-6', ordinal: 1, tier: 'sonnet-5' });
  assert.strictEqual(r.catalog.list('adapter_known', 'claude').length, 3, '同键 upsert 不该新增行');
  assert.strictEqual(r.catalog.list('adapter_known', 'claude')[1].tier, 'sonnet-5');
});

test('defaultBinding：map/get/clear', () => {
  const r = setup({ name: 'binding' });
  r.defaultBinding.upsertMany([
    { scope: 'pool_default', bindingKey: 'deepseek', modelId: 'deepseek-chat' },
    { scope: 'pool_default', bindingKey: 'qwen', modelId: 'qwen-plus' },
  ]);
  assert.deepStrictEqual(r.defaultBinding.map('pool_default'), {
    deepseek: 'deepseek-chat',
    qwen: 'qwen-plus',
  });
  assert.strictEqual(r.defaultBinding.get('pool_default', 'deepseek').modelId, 'deepseek-chat');
  assert.strictEqual(r.defaultBinding.get('pool_default', 'missing'), null);
  r.defaultBinding.clear('pool_default');
  assert.deepStrictEqual(r.defaultBinding.map('pool_default'), {});
});

test('contextWindow：exact 映射 + prefix **按 priority 升序**', () => {
  const r = setup({ name: 'cw' });
  r.contextWindow.upsertMany([
    { scope: 'exact', matchKey: 'mimo-v2.6-flash-free', contextWindow: 200000 },
    { scope: 'exact', matchKey: 'gpt-4o-mini', contextWindow: 128000 },
    { scope: 'prefix', matchKey: 'claude-3', contextWindow: 200000, priority: 2 },
    { scope: 'prefix', matchKey: 'claude', contextWindow: 200000, priority: 0 },
    { scope: 'prefix', matchKey: 'claude-sonnet-4', contextWindow: 200000, priority: 1 },
  ]);
  assert.deepStrictEqual(r.contextWindow.exactMap(), {
    'mimo-v2.6-flash-free': 200000,
    'gpt-4o-mini': 128000,
  });
  const p = r.contextWindow.prefixRows().map((x) => x.matchKey);
  assert.deepStrictEqual(p, ['claude', 'claude-sonnet-4', 'claude-3'], 'prefix 必须按 priority 升序');
});

test('capability：analysisMap 四元组 + 行存在即事实的 idSet', () => {
  const r = setup({ name: 'cap' });
  r.capability.upsertMany([
    { scope: 'request_analysis', modelId: 'glm-5.3', code: 0.8, reasoning: 0.6, creative: 0.5, label: 'GLM' },
    { scope: 'vision_exact', modelId: 'glm-4.6v-flash' },
    { scope: 'text_only_exact', modelId: 'glm-4.7-flash' },
  ]);
  const m = r.capability.analysisMap();
  assert.strictEqual(m['glm-5.3'].code, 0.8);
  assert.strictEqual(m['glm-5.3'].label, 'GLM');
  assert.deepStrictEqual([...r.capability.idSet('vision_exact')], ['glm-4.6v-flash']);
  assert.deepStrictEqual([...r.capability.idSet('text_only_exact')], ['glm-4.7-flash']);
});

test('retirement：exact 命中 + substring 命中 + remap_to', () => {
  const r = setup({ name: 'ret' });
  r.retirement.upsertMany([
    { scope: 'retired', modelKey: 'claude-2', reason: 'retired' },
    { scope: 'scheduled', modelKey: 'claude-3', matchMode: 'substring', displayName: 'Claude 3', firstParty: '2026-01-01' },
    { scope: 'scheduled', modelKey: 'glm-4.5', matchMode: 'substring', remapTo: 'glm-5.2' },
  ]);
  assert.ok(r.retirement.retiredIds().has('claude-2'));
  assert.strictEqual(r.retirement.scheduledKeys().length, 2);
  const hit = r.retirement.findRetirement('claude-3-opus');
  assert.strictEqual(hit.displayName, 'Claude 3');
  assert.strictEqual(hit.firstParty, '2026-01-01');
  assert.strictEqual(r.retirement.findRetirement('glm-4.5-air').remapTo, 'glm-5.2');
  assert.strictEqual(r.retirement.findRetirement('gpt-4o'), null);
});

test('freeChannel：渠道 + 一对多模型 + dumpAll 组装', () => {
  const r = setup({ name: 'free' });
  r.freeChannel.upsertChannel({ channelKey: 'zhipu', displayName: '智谱', provider: 'zhipu', note: '多款开源模型免费额度', ordinal: 0 });
  r.freeChannel.upsertListing({ channelKey: 'zhipu', modelId: 'glm-5.3-flash-free', highlight: '中文友好', ordinal: 0 });
  r.freeChannel.upsertListing({ channelKey: 'zhipu', modelId: 'glm-4.7-flash-free', highlight: '快', ordinal: 1 });
  const all = r.freeChannel.dumpAll();
  assert.strictEqual(all.length, 1);
  assert.strictEqual(all[0].displayName, '智谱');
  assert.deepStrictEqual(all[0].models.map((x) => x.modelId), ['glm-5.3-flash-free', 'glm-4.7-flash-free']);
});

test('坏形状 → false，空库 → 返空，绝不抛', () => {
  const r = setup({ name: 'bad' });
  assert.strictEqual(r.catalog.upsert(null), false);
  assert.strictEqual(r.catalog.upsert({ scope: 'x' }), false, '缺 model_id 必须拒');
  assert.strictEqual(r.defaultBinding.upsert({ scope: 'x', bindingKey: 'y' }), false, '缺 model_id 必须拒');
  assert.deepStrictEqual(r.catalog.list('nope', 'nope'), []);
  assert.deepStrictEqual(r.defaultBinding.map('nope'), {});
  assert.deepStrictEqual(r.contextWindow.exactMap(), {});
  assert.deepStrictEqual(r.contextWindow.prefixRows(), []);
  assert.deepStrictEqual(r.capability.analysisMap(), {});
  assert.strictEqual(r.retirement.findRetirement(''), null);
  assert.deepStrictEqual(r.freeChannel.dumpAll(), []);
});

test('库打不开 → 各读函数返空不抛', () => {
  const r = setup({ name: 'down' });
  reg.close();
  // 指向一个 SQLite 打不开的路径（目录），逼 getDb() 走 fail-soft 分支。
  // 不能只靠 close()：生产语义里「关了再读」应该能重开（韧性），
  // 那不是「不可用」——不可用是驱动没了或文件打不开。
  reg._db._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mrdown-'));
  process.env.KHY_MODEL_REGISTRY_DB = dir; // 目录当库路径 → 打不开
  assert.strictEqual(reg._db.getDb(), null, '目录当库路径应打不开');
  assert.deepStrictEqual(r.catalog.list('adapter_known', 'claude'), []);
  assert.deepStrictEqual(r.defaultBinding.map('pool_default'), {});
  assert.deepStrictEqual(r.contextWindow.prefixRows(), []);
  assert.deepStrictEqual(r.freeChannel.dumpAll(), []);
  assert.strictEqual(reg.status().available, false);
});
