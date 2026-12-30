'use strict';

/**
 * modelRegistry/repos/capability.js — model_capability 的读写。
 *
 * 三个 scope 的列语义不同（COLUMN_CONTRACTS 声明、schema.test.js 断言）：
 *   request_analysis —— code/reasoning/creative/label 四列都有意义
 *                        （承接 cli/ai.js:96 MODEL_CAPABILITIES）；
 *   vision_exact      —— 行存在即事实，四列必须 NULL；
 *   text_only_exact   —— 同上。
 * context 字段**不落库**：它由 model_context_window 回填，落这里就是第二份窗口真源。
 */

const _db = () => require('../db').getDb();

function upsert(row) {
  const db = _db();
  if (!db || !row || !row.scope || !row.modelId) return false;
  try {
    db.prepare(
      `INSERT INTO model_capability (scope, model_id, code, reasoning, creative, label, enabled, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, model_id) DO UPDATE SET
         code = excluded.code,
         reasoning = excluded.reasoning,
         creative = excluded.creative,
         label = excluded.label,
         enabled = excluded.enabled,
         source = excluded.source,
         updated_at = excluded.updated_at`
    ).run(
      String(row.scope),
      String(row.modelId),
      row.code == null ? null : Number(row.code),
      row.reasoning == null ? null : Number(row.reasoning),
      row.creative == null ? null : Number(row.creative),
      row.label == null ? null : String(row.label),
      row.enabled === false ? 0 : 1,
      String(row.source || 'builtin_seed'),
      Date.now()
    );
    return true;
  } catch {
    return false;
  }
}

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
      /* noop */
    }
    return n;
  }
}

/** request_analysis 全表（modelId → 四元组）。 */
function analysisMap() {
  const db = _db();
  const out = {};
  if (!db) return out;
  try {
    const rows =
      db.prepare("SELECT * FROM model_capability WHERE scope = 'request_analysis'").all() || [];
    for (const r of rows) {
      if (!r.enabled) continue;
      out[String(r.model_id)] = {
        code: r.code == null ? null : Number(r.code),
        reasoning: r.reasoning == null ? null : Number(r.reasoning),
        creative: r.creative == null ? null : Number(r.creative),
        label: r.label == null ? null : String(r.label),
      };
    }
  } catch {
    /* noop */
  }
  return out;
}

/** 「行存在即事实」型 scope 的 id 集合。 */
function idSet(scope) {
  const db = _db();
  const out = new Set();
  if (!db || !scope) return out;
  try {
    const rows =
      db.prepare('SELECT model_id, enabled FROM model_capability WHERE scope = ?').all(String(scope)) || [];
    for (const r of rows) {
      if (r.enabled) out.add(String(r.model_id));
    }
  } catch {
    /* noop */
  }
  return out;
}

function clear() {
  const db = _db();
  if (!db) return false;
  try {
    db.prepare('DELETE FROM model_capability').run();
    return true;
  } catch {
    return false;
  }
}

module.exports = { upsert, upsertMany, analysisMap, idSet, clear };
