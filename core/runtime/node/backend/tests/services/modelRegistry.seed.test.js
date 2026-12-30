'use strict';

/**
 * modelRegistry.seed.test.js — 「seed == legacy」的逐条证明。
 *
 * 这是整个迁移的可信度地基：导入器不转抄、从 legacy 模块读时刻取值，
 * 但「不转抄」只是意图，本套件把它变成**可断言的命题**——
 * 每个源的每条数据，DB 行必须与 legacy 常量逐字相同。
 *
 * 同时锁死三件容易被悄悄破坏的事：
 *   ① reshape 的方向（legacy 嵌套 → DB 平列）没搬错；
 *   ② `context` 字段被刻意丢弃（单一真源，不许落第二份窗口数据）；
 *   ③ prefix 的 priority == 源数组下标（顺序即优先级）。
 *
 * 全部跑在临时库上，**绝不碰真库**。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// tests/services/ → 上两级才是 core/runtime/node/backend
const BACKEND = path.join(__dirname, '..', '..');
const reg = require(path.join(BACKEND, 'src', 'services', 'modelRegistry'));
// tests/services/ → 上五级才是仓库根（core/scripts/ 在仓库根下）
const { readAll } = require('../../../../../scripts/model-registry/seed-sources');

function freshDb(t) {
  reg._db._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-seed-${t.name.replace(/\W/g, '')}-`));
  process.env.KHY_MODEL_REGISTRY_DB = path.join(dir, 'registry.db');
  assert.ok(reg.ensureReady());
}

function seed() {
  const s = readAll();
  reg.repos.defaultBinding.upsertMany(s.defaultBindings);
  reg.repos.defaultBinding.upsertMany(s.connectivityProbe);
  reg.repos.defaultBinding.upsertMany(s.protocolDefaults);
  reg.repos.catalog.upsertMany(s.zenCatalog);
  reg.repos.contextWindow.upsertMany(s.contextWindowExact);
  reg.repos.contextWindow.upsertMany(s.contextWindowPrefixes);
  reg.repos.capability.upsertMany(s.capabilityAnalysis);
  reg.repos.retirement.upsertMany(s.retired);
  reg.repos.retirement.upsertMany(s.scheduled);
  for (const c of s.freeChannels) reg.repos.freeChannel.upsertChannel(c);
  for (const l of s.freeListings) reg.repos.freeChannel.upsertListing(l);
  return s;
}

test('无源被跳过（不静默少播种）', () => {
  freshDb({ name: 'noskip' });
  const s = readAll();
  assert.deepStrictEqual(s.skipped, [], '每个源都必须读得到: ' + s.skipped.join('; '));
});

test('池默认模型：DB 与 legacy 静态表逐条相同', () => {
  freshDb({ name: 'pool' });
  const s = seed();
  const legacy = require(path.join(BACKEND, 'src/services/gateway/adapters/apiAdapter'))
    .DEFAULT_POOL_DEFAULT_MODEL_MAP;
  const db = reg.repos.defaultBinding.map('pool_default');
  // legacy 的每一条都必须在 DB 里且同值
  for (const [k, v] of Object.entries(legacy)) {
    assert.strictEqual(db[k], v, `pool_default[${k}] 应为 ${v}，实际 ${db[k]}`);
  }
  // 且 DB 不多不少（种进去的就是静态表那一条，不含 env 合并结果）
  assert.strictEqual(Object.keys(db).length, Object.keys(legacy).length);
  assert.strictEqual(s.defaultBindings.length, Object.keys(legacy).length);
});

test('静态表 ≠ 合并表：env 不会被种进 DB', () => {
  freshDb({ name: 'env' });
  seed();
  // getPoolDefaultModelMap() 是 env 合并后的结果，条数 ≥ 静态表；
  // DB 必须等于静态表那一侧，否则 DB 就冒充了最高优先级层。
  const merged = require(path.join(BACKEND, 'src/services/gateway/adapters/apiAdapter'))
    .getPoolDefaultModelMap();
  const legacy = require(path.join(BACKEND, 'src/services/gateway/adapters/apiAdapter'))
    .DEFAULT_POOL_DEFAULT_MODEL_MAP;
  const db = reg.repos.defaultBinding.map('pool_default');
  assert.strictEqual(Object.keys(db).length, Object.keys(legacy).length, 'DB 应等于静态表');
  assert.ok(
    Object.keys(merged).length >= Object.keys(legacy).length,
    '合并表应至少与静态表一样大（本用例不依赖 env 具体内容）'
  );
});

test('连通性探测模型：DB 与 _TEST_MODEL 逐条相同', () => {
  freshDb({ name: 'probe' });
  seed();
  const legacy = require(path.join(BACKEND, 'src/services/gateway/providerConnectivitySpec'))._TEST_MODEL;
  assert.deepStrictEqual(reg.repos.defaultBinding.map('connectivity_probe'), { ...legacy });
});

test('协议默认模型：DB 与 PROTOCOL_DEFAULT_MODELS 逐条相同', () => {
  freshDb({ name: 'proto' });
  seed();
  const legacy = require(path.join(BACKEND, 'src/services/domain/config/ccSwitch/constants'))
    .PROTOCOL_DEFAULT_MODELS;
  assert.deepStrictEqual(reg.repos.defaultBinding.map('protocol_default'), { ...legacy });
});

test('Zen 目录：9 条 + is_default 指向 defaultModel + 顺序原样', () => {
  freshDb({ name: 'zen' });
  seed();
  const zen = require(path.join(BACKEND, 'src/services/customProviderRegistrar')).BUILTIN_ZEN;
  const rows = reg.repos.catalog.list('zen_free', 'opencode-zen');
  assert.strictEqual(rows.length, zen.models.length);
  assert.deepStrictEqual(
    rows.map((r) => r.modelId),
    [...zen.models],
    '顺序必须原样（ordinal = 源数组下标）'
  );
  const def = rows.filter((r) => r.isDefault);
  assert.strictEqual(def.length, 1, '只能有一条默认');
  assert.strictEqual(def[0].modelId, zen.defaultModel);
  assert.strictEqual(rows.every((r) => r.tier === 'free'), true);
});

test('上下文窗口 exact：DB 与 MODEL_CONTEXT_WINDOWS 逐条相同（键小写）', () => {
  freshDb({ name: 'cwex' });
  seed();
  const legacy = require(path.join(BACKEND, 'src/constants/modelContextWindows'))
    .MODEL_CONTEXT_WINDOWS;
  const db = reg.repos.contextWindow.exactMap();
  for (const [k, v] of Object.entries(legacy)) {
    assert.strictEqual(db[k.toLowerCase()], Number(v), `exact[${k}] 应为 ${v}`);
  }
  assert.strictEqual(Object.keys(db).length, Object.keys(legacy).length);
});

test('上下文窗口 prefix：priority == 源数组下标，顺序原样', () => {
  freshDb({ name: 'cwpre' });
  seed();
  const legacy = require(path.join(BACKEND, 'src/constants/modelContextWindows'))
    .MODEL_CONTEXT_PREFIXES;
  const rows = reg.repos.contextWindow.prefixRows();
  assert.strictEqual(rows.length, legacy.length);
  legacy.forEach((pair, i) => {
    assert.strictEqual(rows[i].matchKey, String(pair[0]), `第 ${i} 个 prefix 应为 ${pair[0]}`);
    assert.strictEqual(rows[i].contextWindow, Number(pair[1]));
    assert.strictEqual(rows[i].priority, i, 'priority 必须等于源数组下标');
  });
});

test('能力表：四元组逐条相同，context 字段被刻意丢弃', () => {
  freshDb({ name: 'cap' });
  seed();
  const legacy = require(path.join(BACKEND, 'src/cli/ai')).MODEL_CAPABILITIES;
  const db = reg.repos.capability.analysisMap();
  assert.strictEqual(Object.keys(db).length, Object.keys(legacy).length);
  for (const [id, v] of Object.entries(legacy)) {
    assert.strictEqual(db[id].code, v.code == null ? null : Number(v.code), `${id}.code`);
    assert.strictEqual(db[id].reasoning, v.reasoning == null ? null : Number(v.reasoning), `${id}.reasoning`);
    assert.strictEqual(db[id].creative, v.creative == null ? null : Number(v.creative), `${id}.creative`);
    assert.strictEqual(db[id].label, v.label == null ? null : String(v.label), `${id}.label`);
    // 单一真源：窗口数据只在 model_context_window，不许在这儿落第二份
    assert.ok(!('context' in db[id]), `${id} 不该有 context 字段（应由 context_window 回填）`);
  }
});

test('退役：exact 集合逐条相同；scheduled 从嵌套 dates 正确拍平', () => {
  freshDb({ name: 'ret' });
  seed();
  const fw = require(path.join(BACKEND, 'src/services/futureProofing'));
  assert.deepStrictEqual([...reg.repos.retirement.retiredIds()].sort(), [...fw.RETIRED_MODEL_IDS].sort());

  const db = reg.repos.retirement.scheduledKeys();
  assert.strictEqual(db.length, Object.keys(fw.MODEL_RETIREMENT).length);
  for (const [key, v] of Object.entries(fw.MODEL_RETIREMENT)) {
    const row = db.find((r) => r.modelKey === key);
    assert.ok(row, `scheduled 缺 ${key}`);
    assert.strictEqual(row.matchMode, 'substring', '原表键是 id 子串，必须记 substring');
    assert.strictEqual(row.displayName, String(v.name || ''), `${key} 的 name→displayName`);
    assert.strictEqual(row.firstParty, v.dates.firstParty == null ? null : String(v.dates.firstParty));
    assert.strictEqual(row.bedrock, v.dates.bedrock == null ? null : String(v.dates.bedrock));
    assert.strictEqual(row.vertex, v.dates.vertex == null ? null : String(v.dates.vertex));
    assert.strictEqual(row.foundry, v.dates.foundry == null ? null : String(v.dates.foundry));
  }
});

test('免费渠道：一对多拆两表，console 不丢', () => {
  freshDb({ name: 'free' });
  seed();
  const legacy = require(path.join(BACKEND, 'src/services/freeModelChannels')).FREE_MODEL_CHANNELS;
  const dump = reg.repos.freeChannel.dumpAll();
  assert.strictEqual(dump.length, legacy.length);
  legacy.forEach((c, i) => {
    assert.strictEqual(dump[i].channelKey, String(c.key));
    assert.strictEqual(dump[i].displayName, String(c.name || ''));
    assert.strictEqual(dump[i].provider, String(c.poolKey || ''));
    assert.strictEqual(dump[i].note, String(c.note || ''));
    assert.strictEqual(dump[i].configureHint, String(c.configureHint || ''));
    assert.strictEqual(dump[i].consoleUrl, String(c.console || ''), 'console 必须落库，不丢');
    assert.deepStrictEqual(
      dump[i].models.map((m) => m.modelId),
      (c.freeModels || []).map(String),
      '模型顺序原样'
    );
  });
});

test('幂等：播种两次，行数快照不变', () => {
  freshDb({ name: 'idem' });
  seed();
  const a = reg.status().rows;
  seed();
  const b = reg.status().rows;
  assert.deepStrictEqual(b, a, '重跑不得改变行数');
});
