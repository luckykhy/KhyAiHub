'use strict';

/**
 * modelRegistry/migrate.test.js — 建表幂等 + 版本判定 + ensureColumn 只加不改。
 *
 * 全部跑在临时库上（KHY_MODEL_REGISTRY_DB 指向 tmpdir），**绝不碰真库**——
 * 真库在 T0-authoritative/state/ 下，是 Phase 0 刚登记进热备资产清单的真源。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const schema = require('./schema');
const db = require('./db');
const migrate = require('./migrate');

function freshDb(t) {
  db._resetForTest();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-mr-${t.name.replace(/\W/g, '')}-`));
  process.env.KHY_MODEL_REGISTRY_DB = path.join(dir, 'registry.db');
  return process.env.KHY_MODEL_REGISTRY_DB;
}

test('建表：8 张表全部建成，schema_ver 落值', () => {
  const file = freshDb({ name: 'create' });
  const handle = db.getDb();
  assert.ok(handle, '临时库应打得开');
  const r = migrate.ensureSchema(handle);
  assert.strictEqual(r.ok, true, r.error || '');
  assert.strictEqual(r.created, true, '首次建表应记 created');
  assert.strictEqual(r.version, schema.SCHEMA_VERSION);
  const tables = handle
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'model_%'")
    .all()
    .map((x) => x.name)
    .sort();
  assert.deepStrictEqual(tables, schema.TABLES.slice().sort());
  assert.strictEqual(migrate.readSchemaVersion(handle), schema.SCHEMA_VERSION);
  assert.ok(fs.existsSync(file));
});

test('幂等：重复 ensureSchema 不炸、版本不变、行数快照刷新', () => {
  freshDb({ name: 'idem' });
  const handle = db.getDb();
  assert.ok(migrate.ensureSchema(handle).ok);
  const v1 = migrate.readSchemaVersion(handle);
  const r2 = migrate.ensureSchema(handle);
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(r2.created, false, '第二次不该算 created');
  assert.strictEqual(migrate.readSchemaVersion(handle), v1);
  const snap = JSON.parse(handle.prepare('SELECT value FROM model_registry_meta WHERE key=?').get('row_snapshot').value);
  assert.ok('model_catalog' in snap, '行数快照必须覆盖各表');
});

test('WAL 模式生效', () => {
  freshDb({ name: 'wal' });
  const handle = db.getDb();
  migrate.ensureSchema(handle);
  const mode = handle.pragma('journal_mode');
  const val = Array.isArray(mode) ? mode[0] && mode[0].journal_mode : mode;
  assert.strictEqual(String(val).toLowerCase(), 'wal');
});

test('ensureColumn：加列成功，重复加返回 false，坏标识符拒绝', () => {
  freshDb({ name: 'col' });
  const handle = db.getDb();
  migrate.ensureSchema(handle);
  assert.strictEqual(migrate.ensureColumn(handle, 'model_catalog', 'extra_note', 'TEXT'), true);
  const cols = handle.prepare('PRAGMA table_info(model_catalog)').all().map((c) => c.name);
  assert.ok(cols.includes('extra_note'));
  assert.strictEqual(migrate.ensureColumn(handle, 'model_catalog', 'extra_note', 'TEXT'), false, '列已存在不该重复加');
  // 标识符白名单：SQLite 不支持标识符参数绑定，不校验就是注入缝
  assert.strictEqual(migrate.ensureColumn(handle, 'model_catalog; DROP TABLE model_catalog', 'x', 'TEXT'), false);
  assert.strictEqual(migrate.ensureColumn(handle, 'model_catalog', 'x y', 'TEXT'), false);
});

test('升级：v1 形状的库（无 int_value）经 ensureSchema 补列且不丢行', () => {
  // 忠实模拟 v1：把 model_capability 的 DDL 退回到加 int_value 之前的形状，
  // 灌一行数据，再跑 ensureSchema —— 必须补上列、保留行、版本升到当前。
  freshDb({ name: 'upgrade' });
  const handle = db.getDb();
  const v1Ddl = schema.DDL.map((s) =>
    /model_capability/.test(s) ? s.replace(/\n\s*int_value INTEGER,/, '') : s
  );
  assert.ok(!/int_value/.test(v1Ddl.find((s) => /model_capability/.test(s))), '夹具必须真是 v1 形状');
  for (const stmt of v1Ddl) {
    handle.exec(stmt);
  }
  handle
    .prepare(
      `INSERT INTO model_capability (scope, model_id, label, enabled, source, updated_at)
       VALUES ('vision_exact', 'some-model', NULL, 1, 'builtin_seed', 1)`
    )
    .run();

  const r = migrate.ensureSchema(handle);
  assert.strictEqual(r.ok, true, r.error || '');
  const cols = handle.prepare('PRAGMA table_info(model_capability)').all().map((c) => c.name);
  assert.ok(cols.includes('int_value'), 'v1 库必须被补上 int_value 列');
  assert.strictEqual(migrate.readSchemaVersion(handle), schema.SCHEMA_VERSION);
  // 升级不许丢数据
  assert.strictEqual(
    handle.prepare('SELECT COUNT(*) n FROM model_capability').get().n,
    1,
    '补列不能把已有行弄丢'
  );
  // 补列本身幂等：再跑一次不炸
  assert.strictEqual(migrate.ensureSchema(handle).ok, true);
});

test('无 handle → ensureSchema 返 false 不抛', () => {
  const r = migrate.ensureSchema(null);
  assert.strictEqual(r.ok, false);
  assert.ok(r.error);
});

test('关库后 getDb 重开（韧性），显式复位后仍可用', () => {
  const file = freshDb({ name: 'reopen' });
  const h1 = db.getDb();
  assert.ok(migrate.ensureSchema(h1).ok, '先建表');
  db.shutdown();
  // 注意：shutdown() 之后**不**手动复位而直接 getDb()，会按设计重开——
  // 「关了再读能重开」是韧性，不是缺陷（真正「不可用」的形态是驱动没了/文件打不开，
  // 见 repos.test.js 的「库打不开」用例）。重开的是**同一个文件**，表还在。
  const reopened = db.getDb();
  assert.ok(reopened, '关后应能重开');
  assert.ok(fs.existsSync(file));
  assert.strictEqual(reopened.prepare('SELECT COUNT(*) n FROM model_catalog').get().n, 0);
  // 重开后 ensureSchema 仍幂等（不会因为表已存在而炸）
  assert.strictEqual(migrate.ensureSchema(reopened).ok, true);
  db._resetForTest();
  assert.ok(db.getDb(), '显式复位后应能重开');
});
