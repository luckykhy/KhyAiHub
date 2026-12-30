'use strict';

/**
 * modelRegistry/repos/contextWindow.js — model_context_window 的读写。
 *
 * **顺序在这里是语义，不是装饰。** 原 constants/modelContextWindows.js 的
 * MODEL_CONTEXT_PREFIXES 是「顺序即优先级、首个 startsWith 命中即返回」，
 * 该不变量由 tests/constants/modelContextWindows.test.js 钉死。
 * 所以本 repo 的 prefix 行必须按 priority 升序返回，且调用方**不得**再 sort——
 * 在这里排一次序就等于把上游的顺序语义降级成「随便哪个命中」。
 *
 * exact 行的 priority 恒 0（精确匹配不比顺序），由 COLUMN_CONTRACTS 声明、
 * schema.test.js 断言。
 */

const _db = () => require('../db').getDb();

function upsert(row) {
  const db = _db();
  if (!db || !row || !row.scope || !row.matchKey || !Number(row.contextWindow)) {
    return false;
  }
  try {
    db.prepare(
      `INSERT INTO model_context_window (scope, match_key, context_window, priority, enabled, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, match_key) DO UPDATE SET
         context_window = excluded.context_window,
         priority = excluded.priority,
         enabled = excluded.enabled,
         source = excluded.source,
         updated_at = excluded.updated_at`
    ).run(
      String(row.scope),
      String(row.matchKey),
      Number(row.contextWindow),
      Number(row.priority) || 0,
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

/** exact 行：小写 id → 窗口。 */
function exactMap() {
  const db = _db();
  const out = {};
  if (!db) return out;
  try {
    const rows =
      db.prepare("SELECT * FROM model_context_window WHERE scope = 'exact'").all() || [];
    for (const r of rows) {
      if (!r.enabled) continue;
      out[String(r.match_key)] = Number(r.context_window);
    }
  } catch {
    /* noop */
  }
  return out;
}

/** prefix 行：**按 priority 升序**。调用方不得再排序。 */
function prefixRows() {
  const db = _db();
  if (!db) return [];
  try {
    return (
      db
        .prepare("SELECT * FROM model_context_window WHERE scope = 'prefix' ORDER BY priority ASC")
        .all() || []
    ).map((r) => ({
      matchKey: String(r.match_key),
      contextWindow: Number(r.context_window),
      priority: Number(r.priority) || 0,
      enabled: !!r.enabled,
    }));
  } catch {
    return [];
  }
}

function clear() {
  const db = _db();
  if (!db) return false;
  try {
    db.prepare('DELETE FROM model_context_window').run();
    return true;
  } catch {
    return false;
  }
}

module.exports = { upsert, upsertMany, exactMap, prefixRows, clear };
