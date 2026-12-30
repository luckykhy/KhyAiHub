'use strict';

/**
 * organizerStore.js — 智能整理的本地状态文件（撤销日志 / 指纹缓存 / 上次扫描）。
 *
 * 全部落在项目数据家 `<projectDataHome>/organizer/`：
 *   · undo-journal.json      最近 20 次批量整理的撤销补丁（原子写）；
 *   · fingerprint-cache.json sessionId+updatedAt → 内容指纹（避免重复计算）；
 *   · last-scan.json         上次自动/手动扫描的时间与统计（仅建议，不含会话内容）。
 *
 * 这些文件**不含消息正文**（指纹是 SHA-256 / SimHash，不可逆），也不参与任何网络
 * 传输。读失败一律 fail-soft 返回空结构，绝不阻断聊天或扫描。
 */

const fs = require('fs');
const path = require('path');
const { getProjectDataDir } = require('../../utils/dataHome');
const atomicWriteJson = require('../../utils/atomicWriteJson');

const JOURNAL_LIMIT = 20;
const CACHE_LIMIT = 5000;

function dir() {
  return getProjectDataDir('organizer');
}

function filePath(name) {
  return path.join(dir(), name);
}

function readJson(file, fallback) {
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  return atomicWriteJson(file, value, { mode: 0o600 });
}

// ── 撤销日志 ────────────────────────────────────────────────────────────────

/**
 * @returns {{version: number, entries: Array<object>}}
 */
function readJournal() {
  const data = readJson(filePath('undo-journal.json'), { version: 1, entries: [] });
  const entries = Array.isArray(data.entries) ? data.entries.filter((e) => e && e.id) : [];
  return { version: 1, entries };
}

function writeJournal(data) {
  const entries = (Array.isArray(data && data.entries) ? data.entries : []).slice(0, JOURNAL_LIMIT);
  return writeJson(filePath('undo-journal.json'), { version: 1, entries });
}

/**
 * 追加一条整理记录（含逐会话撤销补丁）。
 * @param {{op: string, sessionIds: string[], undoPatches: Array<{sessionId: string, patch: object, expect?: object}>}} input
 * @returns {{ok: boolean, entry?: object, error?: string}}
 */
function appendJournalEntry(input) {
  const op = String((input && input.op) || '');
  const sessionIds = Array.isArray(input && input.sessionIds) ? input.sessionIds.map(String) : [];
  const undoPatches = Array.isArray(input && input.undoPatches) ? input.undoPatches : [];
  if (!op || sessionIds.length === 0) {
    return { ok: false, error: '整理记录为空：没有可撤销的操作' };
  }
  const entry = {
    id: `org-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    at: Date.now(),
    op,
    sessionIds,
    undoPatches,
    undone: false,
  };
  const data = readJournal();
  data.entries.unshift(entry);
  const ok = writeJournal(data);
  if (!ok) {
    return { ok: false, error: '撤销日志写入失败：本次整理仍已生效，但无法自动撤销' };
  }
  return { ok: true, entry };
}

/**
 * 最近一条尚未撤销的记录。
 * @returns {object|null}
 */
function latestJournalEntry() {
  const data = readJournal();
  return data.entries.find((e) => !e.undone) || null;
}

/**
 * 按 id 取记录（缺省取最近未撤销的一条）。
 * @param {string} [id]
 * @returns {object|null}
 */
function findJournalEntry(id) {
  const data = readJournal();
  if (!id) return data.entries.find((e) => !e.undone) || null;
  return data.entries.find((e) => e.id === String(id)) || null;
}

/**
 * 标记某条记录已撤销（保留在历史里，方便审计）。
 * @param {string} id
 * @returns {boolean}
 */
function markJournalUndone(id) {
  const data = readJournal();
  const hit = data.entries.find((e) => e.id === String(id));
  if (!hit) return false;
  hit.undone = true;
  hit.undoneAt = Date.now();
  return writeJournal(data);
}

// ── 指纹缓存 ────────────────────────────────────────────────────────────────

/**
 * 读取 `{ [sessionId]: {updatedAt, features, fingerprint} }`。
 * @returns {Record<string, object>}
 */
function readFingerprintCache() {
  const data = readJson(filePath('fingerprint-cache.json'), { version: 1, entries: {} });
  const entries = data.entries && typeof data.entries === 'object' ? data.entries : {};
  return entries;
}

/**
 * 写回缓存，按 updatedAt 保留最近 CACHE_LIMIT 条。
 * @param {Record<string, object>} entries
 * @returns {boolean}
 */
function writeFingerprintCache(entries) {
  const keys = Object.keys(entries || {});
  if (keys.length > CACHE_LIMIT) {
    keys
      .sort((a, b) => (Number(entries[b] && entries[b].updatedAt) || 0) - (Number(entries[a] && entries[a].updatedAt) || 0))
      .slice(CACHE_LIMIT)
      .forEach((k) => delete entries[k]);
  }
  return writeJson(filePath('fingerprint-cache.json'), { version: 1, updatedAt: Date.now(), entries });
}

// ── 上次扫描 ────────────────────────────────────────────────────────────────

/** @returns {{at: number, summary: object, scope?: string, auto?: boolean}|null} */
function readLastScan() {
  const data = readJson(filePath('last-scan.json'), null);
  return data && Number(data.at) > 0 ? data : null;
}

function writeLastScan(value) {
  return writeJson(filePath('last-scan.json'), {
    at: Number(value && value.at) || Date.now(),
    summary: (value && value.summary) || {},
    scope: String((value && value.scope) || 'all'),
    auto: (value && value.auto) === true,
  });
}

module.exports = {
  dir,
  filePath,
  JOURNAL_LIMIT,
  CACHE_LIMIT,
  readJournal,
  writeJournal,
  appendJournalEntry,
  latestJournalEntry,
  findJournalEntry,
  markJournalUndone,
  readFingerprintCache,
  writeFingerprintCache,
  readLastScan,
  writeLastScan,
};
