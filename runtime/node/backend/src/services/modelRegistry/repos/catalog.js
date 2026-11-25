'use strict';

/**
 * modelRegistry/repos/catalog.js — model_catalog 的读写（有序清单）。
 *
 * 顺序是**数据的一部分**，不是排序副产品：`ordinal` 必须等于源数组下标，
 * 读侧按 ordinal 升序返回，禁止在 SQL 里 ORDER BY 别的键、也禁止读出去再 sort
 * （那会把「首个 startsWith 命中即返回」这类顺序语义抹掉）。
 */

const _db = () => require('../db').getDb();

/** 插入或更新一条目录行。ordinal 由调用方给（= 源数组下标）。 */
function upsert(row) {
  const db = _db();
  if (!db || !row || !row.scope || !row.modelId) return false;
  try {
    db.prepare(
      `INSERT INTO model_catalog
         (scope, channel, model_id, ordinal, is_default, discovery, legacy, tier,
          enabled, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, channel, model_id) DO UPDATE SET
         ordinal = excluded.ordinal,
         is_default = excluded.is_default,
         discovery = excluded.discovery,
         legacy = excluded.legacy,
         tier = excluded.tier,
         enabled = excluded.enabled,
         source = excluded.source,
         updated_at = excluded.updated_at`
    ).run(
      String(row.scope),
      String(row.channel || ''),
      String(row.modelId),
      Number(row.ordinal) || 0,
      row.isDefault ? 1 : 0,
      String(row.discovery || 'builtin'),
      row.legacy ? 1 : 0,
      String(row.tier || ''),
      row.enabled === false ? 0 : 1,
      String(row.source || 'builtin_seed'),
      Date.now()
    );
    return true;
  } catch {
    return false;
  }
}

/** 批量（单事务，省 WAL）。任一一条形状不合法 → 整批不写（宁可没有也不要半套）。 */
function upsertMany(rows) {
  const db = _db();
  if (!db || !Array.isArray(rows) || rows.length === 0) return 0;
  let n = 0;
  try {
    db.exec('BEGIN');
    for (const r of rows) {
      if (upsert(r)) n++;
    }
    db.exec('COMMIT');
    return n;
  } catch {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* 已经在错的状态 */
    }
    return n;
  }
}

/** 按 scope（+channel）取有序清单。 */
function list(scope, channel) {
  const db = _db();
  if (!db || !scope) return [];
  try {
    const sql =
      channel == null
        ? 'SELECT * FROM model_catalog WHERE scope = ? ORDER BY ordinal ASC'
        : 'SELECT * FROM model_catalog WHERE scope = ? AND channel = ? ORDER BY ordinal ASC';
    const args = channel == null ? [String(scope)] : [String(scope), String(channel)];
    return (db.prepare(sql).all(...args) || []).map(_mapRow);
  } catch {
    return [];
  }
}

/** 该 scope/channel 下当前生效的那一条（is_default=1 且 enabled）。 */
function getDefault(scope, channel) {
  const rows = list(scope, channel).filter((r) => r.isDefault && r.enabled);
  return rows.length ? rows[0] : null;
}

/** 某模型是否在册（启用中）。 */
function has(scope, channel, modelId) {
  return list(scope, channel).some(
    (r) => r.modelId === String(modelId) && r.enabled
  );
}

/** 删整个 scope（或 scope+channel）。播种前清场用。 */
function clear(scope, channel) {
  const db = _db();
  if (!db || !scope) return false;
  try {
    if (channel == null) {
      db.prepare('DELETE FROM model_catalog WHERE scope = ?').run(String(scope));
    } else {
      db.prepare('DELETE FROM model_catalog WHERE scope = ? AND channel = ?').run(
        String(scope),
        String(channel)
      );
    }
    return true;
  } catch {
    return false;
  }
}

function _mapRow(r) {
  return {
    id: Number(r.id) || 0,
    scope: String(r.scope),
    channel: String(r.channel || ''),
    modelId: String(r.model_id),
    ordinal: Number(r.ordinal) || 0,
    isDefault: !!r.is_default,
    discovery: String(r.discovery || 'builtin'),
    legacy: !!r.legacy,
    tier: String(r.tier || ''),
    enabled: !!r.enabled,
    source: String(r.source || 'builtin_seed'),
    updatedAt: Number(r.updated_at) || 0,
  };
}

module.exports = { upsert, upsertMany, list, getDefault, has, clear };
