'use strict';

/**
 * modelRegistry/repos/defaultBinding.js — model_default_binding 的读写。
 *
 * 这一张表取代两份逐条重复的镜像表（apiAdapter.js:60 与 aiGateway.js:1316），
 * 所以它同时是「改一处处处漏」这个实证的终点。读侧只回答「这个 scope+key 绑到哪个模型」，
 * 不回答「该不该用它」——优先级链（env > customProviderRegistry > DB > snapshot）
 * 在 facade 里组装，不在这里。
 */

const _db = () => require('../db').getDb();

function upsert(binding) {
  const db = _db();
  if (!db || !binding || !binding.scope || !binding.bindingKey || !binding.modelId) {
    return false;
  }
  try {
    db.prepare(
      `INSERT INTO model_default_binding (scope, binding_key, model_id, enabled, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, binding_key) DO UPDATE SET
         model_id = excluded.model_id,
         enabled = excluded.enabled,
         source = excluded.source,
         updated_at = excluded.updated_at`
    ).run(
      String(binding.scope),
      String(binding.bindingKey),
      String(binding.modelId),
      binding.enabled === false ? 0 : 1,
      String(binding.source || 'builtin_seed'),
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

/** 取一个绑定；不存在/被禁用 → null。 */
function get(scope, bindingKey) {
  const db = _db();
  if (!db || !scope || !bindingKey) return null;
  try {
    const r = db
      .prepare(
        'SELECT * FROM model_default_binding WHERE scope = ? AND binding_key = ?'
      )
      .get(String(scope), String(bindingKey));
    if (!r || !r.enabled) return null;
    return {
      scope: String(r.scope),
      bindingKey: String(r.binding_key),
      modelId: String(r.model_id),
      enabled: !!r.enabled,
      source: String(r.source || 'builtin_seed'),
      updatedAt: Number(r.updated_at) || 0,
    };
  } catch {
    return null;
  }
}

/** 整个 scope 的映射（bindingKey → modelId）。 */
function map(scope) {
  const db = _db();
  const out = {};
  if (!db || !scope) return out;
  try {
    const rows =
      db.prepare('SELECT * FROM model_default_binding WHERE scope = ?').all(String(scope)) || [];
    for (const r of rows) {
      if (!r.enabled) continue;
      out[String(r.binding_key)] = String(r.model_id);
    }
  } catch {
    /* 读不出来的 scope 返回空映射，由调用方走下一优先级 */
  }
  return out;
}

function clear(scope) {
  const db = _db();
  if (!db || !scope) return false;
  try {
    db.prepare('DELETE FROM model_default_binding WHERE scope = ?').run(String(scope));
    return true;
  } catch {
    return false;
  }
}

module.exports = { upsert, upsertMany, get, map, clear };
