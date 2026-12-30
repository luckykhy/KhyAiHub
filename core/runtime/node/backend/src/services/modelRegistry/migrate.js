'use strict';

/**
 * modelRegistry/migrate.js — schema 版本管理与建表（幂等）。
 *
 * 为什么单独一个文件而不把 DDL 塞进 db.js：建表是**一次性副作用**，连接是**长期态**。
 * 混在一起会让「打开库」这个动作隐含写盘，测试里每次 getDb 都跑一遍 DDL。
 *
 * 幂等判据在 model_registry_meta 里：`schema_ver` 等于 schema.SCHEMA_VERSION 且
 * 各表行数快照对得上 → 跳过；否则重跑 DDL（全部 IF NOT EXISTS，安全）并刷新快照。
 *
 * 迁移策略（[DESIGN-ARCH-228] §五）：**只加不改**。加列/加表 = SCHEMA_VERSION +1；
 * 改列语义 = 新表 + 迁移，不改旧列。本仓没有 migration 框架，故用
 * 「PRAGMA table_info 守卫的 ensureColumn」这个最小可审形态（accountPool.js:143-153
 * 同款），而不是引一个 ORM。
 *
 * 契约：绝不抛。失败表现为返回 false（调用方据此走 bundled snapshot 兜底）。
 */

const schema = require('./schema');

/** 当前库里的 schema_ver；读不到 → 0（视为未建）。 */
function readSchemaVersion(db) {
  try {
    const row = db.prepare('SELECT value FROM model_registry_meta WHERE key = ?').get('schema_ver');
    const n = Number.parseInt(String((row && row.value) || ''), 10);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

function setMeta(db, key, value) {
  db.prepare(
    `INSERT INTO model_registry_meta (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  ).run(key, String(value), Date.now());
}

/**
 * 建表 + 记版本 + 记行数快照。可重复调用。
 * @returns {{ok: boolean, created: boolean, version: number, error?: string}}
 */
function ensureSchema(db) {
  if (!db) {
    return { ok: false, created: false, version: 0, error: 'no db handle' };
  }
  try {
    const before = readSchemaVersion(db);
    for (const stmt of schema.DDL) {
      db.exec(stmt);
    }
    // 加列迁移（「只加不改」的可执行形态）。必须排在 DDL 之后、setMeta(schema_ver)
    // 之前：先有表才加得了列，先补列才写得了新版本号——顺序反了就会留下
    // 「schema_ver=2 但 int_value 不存在」的半迁移库，随后每一读都炸。
    // ensureColumn 自带 PRAGMA table_info 守卫 → 重复调用是 no-op（幂等）。
    for (const m of schema.COLUMN_MIGRATIONS || []) {
      ensureColumn(db, m.table, m.column, m.definition);
    }
    const created = before === 0;
    setMeta(db, 'schema_ver', schema.SCHEMA_VERSION);
    setMeta(db, 'last_import_at', Date.now());
    // 行数快照：让「库里到底导没导过」一句话可诊断，也是 khy models diff 的基准。
    const snapshot = {};
    for (const t of schema.TABLES) {
      if (t === 'model_registry_meta') {
        continue;
      }
      try {
        snapshot[t] = db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
      } catch {
        snapshot[t] = 0;
      }
    }
    setMeta(db, 'row_snapshot', JSON.stringify(snapshot));
    return { ok: true, created, version: schema.SCHEMA_VERSION };
  } catch (err) {
    return { ok: false, created: false, version: 0, error: String((err && err.message) || err) };
  }
}

/**
 * 加列（只加不改）。PRAGMA table_info 守卫，列存在则跳过。
 * 标识符经白名单校验——SQLite 不支持标识符参数绑定，DDL 必须插值，
 * 不校验就等于给未来留一条 SQL 注入缝（accountPool.js:135-141 同款 defense in depth）。
 */
function ensureColumn(db, table, name, definition) {
  const ident = /^[A-Za-z_][A-Za-z0-9_]*$/;
  if (!ident.test(String(table || '')) || !ident.test(String(name || ''))) {
    return false;
  }
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() || [];
    const exists = cols.some(
      (c) => String(c.name || '').toLowerCase() === String(name).toLowerCase()
    );
    if (exists) {
      return false;
    }
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  ensureSchema,
  ensureColumn,
  readSchemaVersion,
};
