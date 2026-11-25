'use strict';

/**
 * modelRegistry/repos/freeChannel.js — 免费渠道目录两张表的读写。
 *
 * model_free_channel 是渠道级（display_name / note / configure_hint 等中文产品文案），
 * model_free_listing 是渠道与模型的一对多（highlight + ordinal）。
 * 中文文案落库的理由只有一个：它会随上游变。它不是逻辑，所以本文件也只有 CRUD，
 * 没有任何「该显示哪个渠道」的判断——那在 facade 与 freeModelChannels 消费方。
 */

const _db = () => require('../db').getDb();

// ── 渠道级 ────────────────────────────────────────────────────────────────

function upsertChannel(row) {
  const db = _db();
  if (!db || !row || !row.channelKey) return false;
  try {
    db.prepare(
      `INSERT INTO model_free_channel
         (channel_key, display_name, provider, note, configure_hint, console_url, ordinal, enabled, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel_key) DO UPDATE SET
         display_name = excluded.display_name,
         provider = excluded.provider,
         note = excluded.note,
         configure_hint = excluded.configure_hint,
         console_url = excluded.console_url,
         ordinal = excluded.ordinal,
         enabled = excluded.enabled,
         source = excluded.source,
         updated_at = excluded.updated_at`
    ).run(
      String(row.channelKey),
      String(row.displayName || ''),
      String(row.provider || ''),
      String(row.note || ''),
      String(row.configureHint || ''),
      String(row.consoleUrl || ''),
      Number(row.ordinal) || 0,
      row.enabled === false ? 0 : 1,
      String(row.source || 'builtin_seed'),
      Date.now()
    );
    return true;
  } catch {
    return false;
  }
}

function listChannels() {
  const db = _db();
  if (!db) return [];
  try {
    return (
      db.prepare('SELECT * FROM model_free_channel ORDER BY ordinal ASC').all() || []
    ).map(_mapChannel);
  } catch {
    return [];
  }
}

// ── 渠道 × 模型 ───────────────────────────────────────────────────────────

function upsertListing(row) {
  const db = _db();
  if (!db || !row || !row.channelKey || !row.modelId) return false;
  try {
    db.prepare(
      `INSERT INTO model_free_listing (channel_key, model_id, highlight, ordinal, enabled, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(channel_key, model_id) DO UPDATE SET
         highlight = excluded.highlight,
         ordinal = excluded.ordinal,
         enabled = excluded.enabled,
         source = excluded.source,
         updated_at = excluded.updated_at`
    ).run(
      String(row.channelKey),
      String(row.modelId),
      String(row.highlight || ''),
      Number(row.ordinal) || 0,
      row.enabled === false ? 0 : 1,
      String(row.source || 'builtin_seed'),
      Date.now()
    );
    return true;
  } catch {
    return false;
  }
}

function listListings(channelKey) {
  const db = _db();
  if (!db) return [];
  try {
    const sql =
      channelKey == null
        ? 'SELECT * FROM model_free_listing ORDER BY channel_key ASC, ordinal ASC'
        : 'SELECT * FROM model_free_listing WHERE channel_key = ? ORDER BY ordinal ASC';
    const args = channelKey == null ? [] : [String(channelKey)];
    return (db.prepare(sql).all(...args) || []).map(_mapListing);
  } catch {
    return [];
  }
}

/** 整棵免费目录（渠道 + 其下模型），供 freeModelChannels 消费方一次取走。 */
function dumpAll() {
  const channels = listChannels();
  const listings = listListings(null);
  const byChannel = new Map();
  for (const l of listings) {
    if (!byChannel.has(l.channelKey)) byChannel.set(l.channelKey, []);
    byChannel.get(l.channelKey).push(l);
  }
  return channels.map((c) => ({
    ...c,
    models: byChannel.get(c.channelKey) || [],
  }));
}

function clear() {
  const db = _db();
  if (!db) return false;
  try {
    db.prepare('DELETE FROM model_free_channel').run();
    db.prepare('DELETE FROM model_free_listing').run();
    return true;
  } catch {
    return false;
  }
}

function _mapChannel(r) {
  return {
    channelKey: String(r.channel_key),
    displayName: String(r.display_name || ''),
    provider: String(r.provider || ''),
    note: String(r.note || ''),
    configureHint: String(r.configure_hint || ''),
    consoleUrl: String(r.console_url || ''),
    ordinal: Number(r.ordinal) || 0,
    enabled: !!r.enabled,
    source: String(r.source || 'builtin_seed'),
    updatedAt: Number(r.updated_at) || 0,
  };
}

function _mapListing(r) {
  return {
    channelKey: String(r.channel_key),
    modelId: String(r.model_id),
    highlight: String(r.highlight || ''),
    ordinal: Number(r.ordinal) || 0,
    enabled: !!r.enabled,
    source: String(r.source || 'builtin_seed'),
    updatedAt: Number(r.updated_at) || 0,
  };
}

module.exports = {
  upsertChannel,
  listChannels,
  upsertListing,
  listListings,
  dumpAll,
  clear,
};
