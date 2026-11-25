'use strict';

/**
 * modelRegistry/repos/retirement.js — model_retirement 的读写。
 *
 * 两个 scope、两种匹配语义：
 *   retired   —— match_mode='exact'，id 全等命中（futureProofing.RETIRED_MODEL_IDS）；
 *   scheduled —— match_mode='substring'，键是 id 子串（原 MODEL_RETIREMENT 就是
 *                 lower.includes(key)），四供应商档日期有意义。
 *
 * reason='observed' 的运行时撞错补录**不进本表**——那是 zenRetiredModels 的 JSON 账本，
 * 高 churn。这条边界由 FORBIDDEN_TENANTS + schema.test.js 断言守住，不靠调用方自觉。
 */

const _db = () => require('../db').getDb();

function upsert(row) {
  const db = _db();
  if (!db || !row || !row.scope || !row.modelKey) return false;
  try {
    db.prepare(
      `INSERT INTO model_retirement
         (scope, model_key, match_mode, reason, display_name, remap_to,
          first_party, bedrock, vertex, foundry, enabled, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, model_key) DO UPDATE SET
         match_mode = excluded.match_mode,
         reason = excluded.reason,
         display_name = excluded.display_name,
         remap_to = excluded.remap_to,
         first_party = excluded.first_party,
         bedrock = excluded.bedrock,
         vertex = excluded.vertex,
         foundry = excluded.foundry,
         enabled = excluded.enabled,
         source = excluded.source,
         updated_at = excluded.updated_at`
    ).run(
      String(row.scope),
      String(row.modelKey),
      String(row.matchMode || 'exact'),
      String(row.reason || ''),
      String(row.displayName || ''),
      String(row.remapTo || ''),
      row.firstParty == null ? null : String(row.firstParty),
      row.bedrock == null ? null : String(row.bedrock),
      row.vertex == null ? null : String(row.vertex),
      row.foundry == null ? null : String(row.foundry),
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

/** exact 型退役 id 集合（futureProofing 的 currency 检查用）。 */
function retiredIds() {
  return _idSet('retired');
}

/** substring 型退役键列表（按 model_key 排序以保证确定性）。进出口都是 DB 形状（扁平）。 */
function scheduledKeys() {
  const db = _db();
  const out = [];
  if (!db) return out;
  try {
    const rows =
      db.prepare("SELECT * FROM model_retirement WHERE scope = 'scheduled'").all() || [];
    for (const r of rows) {
      if (!r.enabled) continue;
      out.push({
        modelKey: String(r.model_key),
        matchMode: String(r.match_mode || 'substring'),
        reason: String(r.reason || ''),
        displayName: String(r.display_name || ''),
        remapTo: String(r.remap_to || ''),
        // 四供应商档日期：扁平，不 reshape 成 dates 对象——进出口同形是 IO 层的纪律，
        // 领域形状由 facade/消费方组装。
        firstParty: r.first_party == null ? null : String(r.first_party),
        bedrock: r.bedrock == null ? null : String(r.bedrock),
        vertex: r.vertex == null ? null : String(r.vertex),
        foundry: r.foundry == null ? null : String(r.foundry),
      });
    }
  } catch {
    /* noop */
  }
  out.sort((a, b) => (a.modelKey < b.modelKey ? -1 : a.modelKey > b.modelKey ? 1 : 0));
  return out;
}

/** 某模型的退役宣告（exact 优先，再 substring）；没有 → null。 */
function findRetirement(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (!id) return null;
  const exact = _get('retired', id);
  if (exact) return exact;
  for (const k of scheduledKeys()) {
    if (k.matchMode === 'substring' && id.includes(k.modelKey.toLowerCase())) {
      return k;
    }
  }
  return null;
}

function _idSet(scope) {
  const db = _db();
  const out = new Set();
  if (!db) return out;
  try {
    const rows =
      db.prepare('SELECT model_key, enabled FROM model_retirement WHERE scope = ?').all(String(scope)) || [];
    for (const r of rows) {
      if (r.enabled) out.add(String(r.model_key));
    }
  } catch {
    /* noop */
  }
  return out;
}

function _get(scope, key) {
  const db = _db();
  if (!db) return null;
  try {
    const r = db
      .prepare('SELECT * FROM model_retirement WHERE scope = ? AND model_key = ?')
      .get(String(scope), String(key));
    if (!r || !r.enabled) return null;
    return {
      modelKey: String(r.model_key),
      matchMode: String(r.match_mode || 'exact'),
      reason: String(r.reason || ''),
      displayName: String(r.display_name || ''),
      remapTo: String(r.remap_to || ''),
    };
  } catch {
    return null;
  }
}

function clear() {
  const db = _db();
  if (!db) return false;
  try {
    db.prepare('DELETE FROM model_retirement').run();
    return true;
  } catch {
    return false;
  }
}

module.exports = { upsert, upsertMany, retiredIds, scheduledKeys, findRetirement, clear };
