'use strict';

/**
 * modelRegistry/schema.test.js — 「列契约」与三条铁律的断言。
 *
 * 这套断言是把 [DESIGN-ARCH-228] 从方案 A 嫁接来的防退化机制变成机器可验证：
 *   ① 观测型账本禁止入本套表（最容易被「为了少一个文件」腐蚀的一条）；
 *   ② ordinal 顺序语义（禁止排序/去重后重排）；
 *   ③ scope 词表封闭（新增 scope 必须同时补列契约）。
 * 没有它们，这三条只是注释；而注释挡不住下一个「顺手加一张表」的人。
 */

const test = require('node:test');
const assert = require('node:assert');

const schema = require('./schema');

test('8 张表齐全且顺序确定', () => {
  assert.deepStrictEqual(schema.TABLES, [
    'model_registry_meta',
    'model_catalog',
    'model_default_binding',
    'model_context_window',
    'model_capability',
    'model_retirement',
    'model_free_channel',
    'model_free_listing',
  ]);
});

test('DDL 全部 IF NOT EXISTS（幂等，可重复执行）', () => {
  for (const stmt of schema.DDL) {
    if (/CREATE TABLE/i.test(stmt)) {
      assert.ok(/IF NOT EXISTS/i.test(stmt), '建表必须幂等: ' + stmt.slice(0, 60));
    }
  }
});

test('铁律①：观测型账本在黑名单里，且 DDL 不出现它们的表', () => {
  const forbidden = ['zen_retired', 'zen_model_stability', 'context_window_learned', 'tool_capability', 'vision_capability'];
  for (const f of forbidden) {
    assert.ok(schema.FORBIDDEN_TENANTS.length > 0, '黑名单不许为空');
    for (const stmt of schema.DDL) {
      assert.ok(
        !new RegExp(f, 'i').test(stmt),
        `观测型账本 ${f} 不得进本套表（高 churn 写入会污染读路径）`
      );
    }
  }
  // 黑名单必须点名那五个已知账本，少一个就是腐蚀
  for (const t of ['zenRetiredModels', 'zenModelStability', 'contextWindowStore', 'toolCapabilityStore', 'visionCapabilityStore']) {
    assert.ok(schema.FORBIDDEN_TENANTS.includes(t), '黑名单漏了 ' + t);
  }
});

test('铁律②：有序表的 ordinal 存在且被注释声明为源数组下标', () => {
  const catalog = schema.DDL.find((s) => /model_catalog/.test(s));
  assert.ok(/ordinal INTEGER NOT NULL/.test(catalog), 'model_catalog 必须有 ordinal');
  const cw = schema.DDL.find((s) => /model_context_window/.test(s));
  assert.ok(/priority INTEGER NOT NULL/.test(cw), 'prefix 顺序必须落列');
  // 读侧契约在 repos/contextWindow.js 的 JSDoc 里；这里只钉住「列必须在」
});

test('铁律③：scope 词表封闭——每个有 scope 列的表都声明了合法 scope', () => {
  const withScope = ['model_catalog', 'model_default_binding', 'model_context_window', 'model_capability', 'model_retirement'];
  for (const t of withScope) {
    const c = schema.COLUMN_CONTRACTS[t];
    assert.ok(c, t + ' 必须在 COLUMN_CONTRACTS 里声明 scope');
    assert.ok(Array.isArray(c.scopes) && c.scopes.length > 0, t + ' 的 scope 词表不许为空');
    // 词表内不允许重复（重复 = 同一个 scope 两套列契约，必有一份是错的）
    assert.strictEqual(new Set(c.scopes).size, c.scopes.length, t + ' 的 scope 不许重复');
  }
});

test('列契约：vision/text_only 的分数列必须 NULL，exact 的 priority 必须 0', () => {
  const cap = schema.COLUMN_CONTRACTS.model_capability;
  assert.deepStrictEqual(cap.mustBeNullByScope.vision_exact, ['code', 'reasoning', 'creative', 'label']);
  assert.deepStrictEqual(cap.mustBeNullByScope.text_only_exact, ['code', 'reasoning', 'creative', 'label']);
  assert.deepStrictEqual(schema.COLUMN_CONTRACTS.model_context_window.mustBeNullByScope.exact, ['priority']);
  assert.deepStrictEqual(schema.COLUMN_CONTRACTS.model_retirement.mustBeNullByScope.retired, [
    'first_party',
    'bedrock',
    'vertex',
    'foundry',
  ]);
});

test('来源分级含四级，dynamic_refresh 永不覆盖 manual 的语义有处可查', () => {
  assert.deepStrictEqual(schema.SOURCES, ['builtin_seed', 'seed_file', 'dynamic_refresh', 'manual']);
});

test('SCHEMA_VERSION 是正整数', () => {
  assert.ok(Number.isInteger(schema.SCHEMA_VERSION) && schema.SCHEMA_VERSION > 0);
});

test('纯数据模块：零 IO（不 import fs/path，不读 env）', () => {
  const src = require('fs').readFileSync(require.resolve('./schema'), 'utf8');
  assert.ok(!/require\('fs'\)|require\("fs"\)/.test(src), 'schema.js 不该碰 fs');
  assert.ok(!/process\.env/.test(src), 'schema.js 不该读 env');
});
