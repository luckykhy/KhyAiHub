'use strict';

/**
 * modelRegistry/repos/meta.js — model_registry_meta 的读写（纯 IO，无业务判断）。
 *
 * 消费方永远看不到表名/列名/SQL——它们只 require services/modelRegistry 这个 facade。
 * 本文件是「数据存取」那一侧的全部内容；「该返回什么」的判断在 facade 与各消费方。
 */

function _now() {
  return Date.now();
}

/** 读一个元值；不存在 → null。 */
function getMeta(key) {
  const db = require('../db').getDb();
  if (!db) return null;
  try {
    const row = db.prepare('SELECT value FROM model_registry_meta WHERE key = ?').get(String(key));
    return row ? String(row.value) : null;
  } catch {
    return null;
  }
}

/** 写一个元值。 */
function setMeta(key, value) {
  const db = require('../db').getDb();
  if (!db) return false;
  try {
    db.prepare(
      `INSERT INTO model_registry_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).run(String(key), String(value), _now());
    return true;
  } catch {
    return false;
  }
}

/** 行数快照（JSON 串）；解析失败 → null。 */
function getRowSnapshot() {
  const raw = getMeta('row_snapshot');
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** 全量元表（诊断用，`khy models status` 一类）。 */
function dumpMeta() {
  const db = require('../db').getDb();
  if (!db) return {};
  try {
    const rows = db.prepare('SELECT key, value, updated_at FROM model_registry_meta').all() || [];
    const out = {};
    for (const r of rows) {
      out[String(r.key)] = { value: String(r.value), updatedAt: Number(r.updated_at) || 0 };
    }
    return out;
  } catch {
    return {};
  }
}

module.exports = { getMeta, setMeta, getRowSnapshot, dumpMeta };
