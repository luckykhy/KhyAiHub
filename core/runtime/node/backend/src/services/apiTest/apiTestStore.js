'use strict';

/**
 * apiTestStore.js — 独立 API 连通性测试记录存储。
 *
 * 为什么单开一份存储（而不是往会话目录里塞假会话）：
 *   · 会话目录 `sessions/` 是聊天真源，被 TUI / 网页端 / 分组 / 搜索索引共同读取。
 *     测试记录不是聊天，混进去会污染「最近会话」「项目分桶」「搜索」。
 *   · 测试记录由测试入口显式创建，有独立生命周期（保留策略 / 批量清理），
 *     与会话的归档语义不同。
 *   · 独立文件 = 清理只可能删测试记录，物理上不可能误删普通聊天。
 *
 * 落点：`<projectDataHome>/api-tests/records.json`（经 utils/dataHome 解析，
 * 绝不 cwd 相对 —— 见 CLAUDE.md B8）。
 *
 * 数据形态（version 1，向后兼容：未知字段原样保留，缺字段按默认值处理）：
 *   { version: 1, updatedAt: <ms>, records: [ApiTestRecord] }
 *
 * ApiTestRecord:
 *   id, kind:'api_test', createdAt, finishedAt, durationMs,
 *   provider, providerLabel, model, testType:'text'|'stream'|'tool',
 *   ok, httpStatus|null, latencyMs|null, verdict, error,
 *   important:boolean, archived:boolean
 *
 * 契约：
 *   · 写入一律原子（tmp+fsync+rename，utils/atomicWriteJson）。写失败**抛错**，
 *     调用方据此告诉用户「没写成」，绝不假装成功。
 *   · 读取 fail-soft：文件缺失 → 空表；文件损坏 → 空表 + corrupt 标记，
 *     下一次写入前先把坏文件改名备份（`.corrupt-<ts>.json`），不静默覆盖。
 *   · 清理只处理 kind==='api_test' 且 important!==true 的记录；普通聊天不在本文件里，
 *     因此自动清理在结构上不可能碰到聊天。
 *   · 清理跨进程互斥：`<dir>/.cleanup.lock`（wx 创建 + 过期/PID 失效回收）。
 *     拿不到锁 → 返回 { ok:true, skipped:true, reason }，不重复执行。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { getProjectDataDir } = require('../../utils/dataHome');
const atomicWriteJson = require('../../utils/atomicWriteJson');

const STORE_VERSION = 1;
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;
const MAX_ERROR_CHARS = 800;
const MAX_PREVIEW_CHARS = 500;

function _storeDir() {
  return getProjectDataDir('api-tests');
}

function _dataFile() {
  return path.join(_storeDir(), 'records.json');
}

function _lockFile() {
  return path.join(_storeDir(), '.cleanup.lock');
}

function _now() {
  return Date.now();
}

function _newId() {
  return `at_${_now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function _clip(value, max) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  return s.length > max ? s.slice(0, max) : s;
}

/**
 * 记录落盘前的密钥脱敏（R2 第二道防线）。
 * 测试运行器本身不产出 key，但上游错误体有时会回显 `sk-…` / `Bearer …` /
 * `x-api-key: …`。记录文件是可导出/可截图的，绝不能把这类字符串带进去。
 * 只做**模式替换**，不改其它文本；宁可多遮，不可漏遮。
 * @param {unknown} value
 * @returns {string}
 */
function _redactSecrets(value) {
  const s = typeof value === 'string' ? value : value == null ? '' : String(value);
  return s
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***')
    .replace(/((?:x-api-key|api[_-]?key|authorization)["'\s:=]+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***');
}

function _isValidRecord(r) {
  return !!r && typeof r === 'object' && typeof r.id === 'string' && r.id.length > 0
    && r.kind === 'api_test' && Number.isFinite(Number(r.createdAt));
}

/** 清理审计信息：只保留可展示的非敏感字段。 */
function _sanitizeLastCleanup(value) {
  if (!value || typeof value !== 'object') return null;
  const at = Number(value.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  return {
    at: Math.floor(at),
    deleted: Math.max(0, Math.floor(Number(value.deleted) || 0)),
    olderThanMs: Math.max(0, Math.floor(Number(value.olderThanMs) || 0)),
  };
}

/**
 * 白名单化一条记录：只保留已知字段，且**绝不**保留任何密钥字段。
 * 测试运行器本身不产出 key，这里再做一次防御性剥离 —— 记录文件是可导出的。
 */
function _sanitizeRecord(input) {
  const src = input && typeof input === 'object' ? input : {};
  const createdAt = Number(src.createdAt) || _now();
  return {
    id: typeof src.id === 'string' && src.id ? src.id : _newId(),
    kind: 'api_test',
    createdAt,
    finishedAt: Number(src.finishedAt) || createdAt,
    durationMs: Math.max(0, Number(src.durationMs) || 0),
    provider: _clip(src.provider, 120),
    providerLabel: _clip(src.providerLabel, 160),
    model: _clip(src.model, 200),
    testType: src.testType === 'stream' || src.testType === 'tool' ? src.testType : 'text',
    ok: src.ok === true,
    httpStatus:
      Number.isFinite(Number(src.httpStatus)) && Number(src.httpStatus) > 0
        ? Math.floor(Number(src.httpStatus))
        : null,
    latencyMs:
      Number.isFinite(Number(src.latencyMs)) && Number(src.latencyMs) >= 0
        ? Math.floor(Number(src.latencyMs))
        : null,
    verdict: _clip(src.verdict, 80),
    error: _clip(_redactSecrets(src.error), MAX_ERROR_CHARS),
    detail: _clip(_redactSecrets(src.detail), MAX_PREVIEW_CHARS),
    important: src.important === true,
    archived: src.archived === true,
  };
}

/**
 * 读取整份记录表。
 * @returns {{records: object[], corrupt: boolean, missing: boolean, lastCleanup: object|null}}
 */
function _readAll() {
  const file = _dataFile();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    return { records: [], corrupt: false, missing: true, lastCleanup: null };
  }
  try {
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && Array.isArray(parsed.records)
        ? parsed.records
        : [];
    return {
      records: list.filter(_isValidRecord).map(_sanitizeRecord),
      corrupt: false,
      missing: false,
      lastCleanup: _sanitizeLastCleanup(parsed && parsed.lastCleanup),
    };
  } catch {
    return { records: [], corrupt: true, missing: false, lastCleanup: null };
  }
}

/**
 * 原子写整份记录表。失败抛错（调用方必须把失败讲给用户）。
 * @param {object[]} records
 * @param {{corrupt?: boolean, lastCleanup?: object|null}} [opts]
 */
function _writeAll(records, opts = {}) {
  const file = _dataFile();
  if (opts.corrupt) {
    // 坏文件先备份再写：宁可多留一份 .corrupt，也不静默覆盖用户数据。
    try {
      fs.renameSync(file, `${file}.corrupt-${_now()}.json`);
    } catch {
      /* 备份失败不阻断写入：原子写仍保证「要么旧的坏文件、要么新的好文件」 */
    }
  }
  const ok = atomicWriteJson(file, {
    version: STORE_VERSION,
    updatedAt: _now(),
    lastCleanup: _sanitizeLastCleanup(opts.lastCleanup),
    records,
  });
  if (!ok) {
    throw new Error('写入 API 测试记录失败：磁盘不可写或空间不足');
  }
}

/**
 * 新增一条测试记录。
 * @param {object} input
 * @returns {object} 已落盘的记录
 */
function addRecord(input) {
  const rec = _sanitizeRecord(input);
  const state = _readAll();
  const records = [rec, ...state.records];
  _writeAll(records, { corrupt: state.corrupt, lastCleanup: state.lastCleanup });
  return rec;
}

/**
 * 列出记录（新→旧）。过滤在内存里做：单文件存储，量级是「测试次数」。
 * @param {object} [filter]
 * @param {'ok'|'failed'} [filter.status]
 * @param {string} [filter.provider]
 * @param {string} [filter.model]
 * @param {'all'|'archived'|'active'} [filter.archived]
 * @param {string} [filter.search]
 * @param {number} [filter.since] 只保留 createdAt >= since
 * @param {number} [filter.limit]
 * @returns {object[]}
 */
function listRecords(filter = {}) {
  const state = _readAll();
  let out = state.records.slice();
  const status = filter.status;
  if (status === 'ok') out = out.filter((r) => r.ok === true);
  else if (status === 'failed') out = out.filter((r) => r.ok !== true);
  if (filter.provider) out = out.filter((r) => r.provider === filter.provider);
  if (filter.model) out = out.filter((r) => r.model === filter.model);
  if (filter.archived === 'archived') out = out.filter((r) => r.archived === true);
  else if (filter.archived === 'active') out = out.filter((r) => r.archived !== true);
  const since = Number(filter.since);
  if (Number.isFinite(since) && since > 0) out = out.filter((r) => r.createdAt >= since);
  const q = String(filter.search || '').trim().toLowerCase();
  if (q) {
    out = out.filter((r) =>
      [r.provider, r.providerLabel, r.model, r.error, r.verdict, r.testType]
        .some((v) => String(v || '').toLowerCase().includes(q))
    );
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  const limit = Number(filter.limit);
  if (Number.isFinite(limit) && limit > 0) out = out.slice(0, Math.floor(limit));
  return out;
}

/**
 * 按 id 删除（手动删除；**允许**删重要记录 —— 用户显式选了它）。
 * @param {string[]} ids
 * @returns {{deleted:number, missing:number}}
 */
function deleteRecords(ids) {
  const wanted = new Set((Array.isArray(ids) ? ids : []).map(String).filter(Boolean));
  if (wanted.size === 0) return { deleted: 0, missing: 0 };
  const state = _readAll();
  const keep = [];
  let deleted = 0;
  for (const r of state.records) {
    if (wanted.has(r.id)) deleted += 1;
    else keep.push(r);
  }
  if (deleted === 0) return { deleted: 0, missing: wanted.size };
  _writeAll(keep, { corrupt: state.corrupt });
  return { deleted, missing: Math.max(0, wanted.size - deleted) };
}

/**
 * 标记/取消「重要」（重要记录排除自动清理）。
 * @param {string} id
 * @param {boolean} important
 * @returns {boolean} 是否命中并写入
 */
function setImportant(id, important) {
  const state = _readAll();
  let hit = false;
  const records = state.records.map((r) => {
    if (r.id !== id) return r;
    hit = true;
    return { ...r, important: important === true };
  });
  if (!hit) return false;
  _writeAll(records, { corrupt: state.corrupt, lastCleanup: state.lastCleanup });
  return true;
}

/**
 * 归档/取消归档（归档只是分组视图，不等于删除）。
 * @param {string} id
 * @param {boolean} archived
 * @returns {boolean} 是否命中并写入
 */
function setArchived(id, archived) {
  const state = _readAll();
  let hit = false;
  const records = state.records.map((r) => {
    if (r.id !== id) return r;
    hit = true;
    return { ...r, archived: archived === true };
  });
  if (!hit) return false;
  _writeAll(records, { corrupt: state.corrupt, lastCleanup: state.lastCleanup });
  return true;
}

/**
 * 清理候选：只含 kind==='api_test' 且 important!==true 且 createdAt < cutoff。
 * @param {{olderThanMs?: number, now?: number}} [opts]
 * @returns {{count:number, ids:string[], oldest:number|null, newest:number|null}}
 */
function previewCleanup(opts = {}) {
  const now = Number(opts.now) || _now();
  const olderThanMs = Number(opts.olderThanMs) > 0 ? Number(opts.olderThanMs) : DEFAULT_RETENTION_MS;
  const cutoff = now - olderThanMs;
  const state = _readAll();
  const candidates = state.records.filter(
    (r) => r.kind === 'api_test' && r.important !== true && r.createdAt < cutoff
  );
  const times = candidates.map((r) => r.createdAt);
  return {
    count: candidates.length,
    ids: candidates.map((r) => r.id),
    oldest: times.length ? Math.min(...times) : null,
    newest: times.length ? Math.max(...times) : null,
  };
}

/**
 * 尝试拿清理锁。
 * 返回三种结果（调用方必须区分，不能把「拿不到锁」一律当成功）：
 *   { ok:true }                         拿到
 *   { ok:false, blocked:true, reason }  别的进程正在清理（跳过是正确行为）
 *   { ok:false, error:true, reason }    锁本身建不出来（清理失败，原始记录保留）
 * @returns {{ok:boolean, blocked?:boolean, error?:boolean, reason?:string}}
 */
function _acquireLock() {
  const file = _lockFile();
  const body = JSON.stringify({ pid: process.pid, at: _now() });
  try {
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, body, 'utf-8');
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') {
      return {
        ok: false,
        error: true,
        reason: `无法创建清理锁：${(err && err.message) || err}`,
      };
    }
  }
  // 已有锁：判断是否过期 / 持有进程已死。
  let stale = false;
  try {
    const raw = fs.readFileSync(file, 'utf-8');
    const info = JSON.parse(raw);
    const at = Number(info && info.at) || 0;
    const pid = Number(info && info.pid) || 0;
    if (!at || _now() - at > LOCK_STALE_MS) stale = true;
    else if (pid > 0) {
      try {
        process.kill(pid, 0);
      } catch (e) {
        if (e && e.code === 'ESRCH') stale = true;
      }
    }
  } catch {
    stale = true; // 锁文件不可读 → 视为残留
  }
  if (!stale) {
    return { ok: false, blocked: true, reason: '另一个进程正在清理测试记录' };
  }
  try {
    fs.unlinkSync(file);
  } catch {
    /* 别人刚删掉 */
  }
  try {
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeFileSync(fd, body, 'utf-8');
    } finally {
      fs.closeSync(fd);
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: true,
      reason: `无法接管过期清理锁：${(err && err.message) || err}`,
    };
  }
}

function _releaseLock() {
  try {
    fs.unlinkSync(_lockFile());
  } catch {
    /* 幂等 */
  }
}

/**
 * 执行清理（事务保护：先算 keep，再一次原子写；写失败原文件不变）。
 * 只删 kind==='api_test' 且 important!==true 的记录。
 *
 * @param {{olderThanMs?: number, now?: number}} [opts]
 * @returns {{ok:boolean, deleted:number, skipped?:boolean, reason?:string}}
 */
function cleanup(opts = {}) {
  const lock = _acquireLock();
  if (!lock.ok) {
    // 锁建不出来 = 清理没执行（失败）；锁被占用 = 别处正在执行（跳过）。
    // 两者绝不能都报成「成功」：前者必须让用户知道记录没被清理。
    if (lock.error) {
      return { ok: false, deleted: 0, reason: lock.reason || '清理锁不可用' };
    }
    return { ok: true, deleted: 0, skipped: true, reason: lock.reason || '清理已在别处执行' };
  }
  try {
    const now = Number(opts.now) || _now();
    const olderThanMs = Number(opts.olderThanMs) > 0 ? Number(opts.olderThanMs) : DEFAULT_RETENTION_MS;
    const cutoff = now - olderThanMs;
    const state = _readAll();
    const keep = [];
    let deleted = 0;
    for (const r of state.records) {
      const candidate = r.kind === 'api_test' && r.important !== true && r.createdAt < cutoff;
      if (candidate) deleted += 1;
      else keep.push(r);
    }
    if (deleted === 0) {
      // 没有候选：不写盘（避免无意义地刷新 updatedAt / 触发外部监听）。
      return { ok: true, deleted: 0 };
    }
    // 清理审计：记录「何时、按什么保留期、清掉几条」，供页面展示最近一次清理。
    const lastCleanup = { at: now, deleted, olderThanMs };
    _writeAll(keep, { corrupt: state.corrupt, lastCleanup });
    return { ok: true, deleted, lastCleanup };
  } catch (err) {
    return { ok: false, deleted: 0, reason: (err && err.message) || String(err) };
  } finally {
    _releaseLock();
  }
}

/**
 * 汇总（侧栏徽标 / 页面统计）。
 * @returns {{total:number, ok:number, failed:number, archived:number, important:number, lastAt:number}}
 */
function summary() {
  const state = _readAll();
  let ok = 0;
  let archived = 0;
  let important = 0;
  let lastAt = 0;
  for (const r of state.records) {
    if (r.ok === true) ok += 1;
    if (r.archived === true) archived += 1;
    if (r.important === true) important += 1;
    if (r.createdAt > lastAt) lastAt = r.createdAt;
  }
  return {
    total: state.records.length,
    ok,
    failed: state.records.length - ok,
    archived,
    important,
    lastAt,
    lastCleanup: state.lastCleanup,
  };
}

/** 存储文件路径（诊断/测试用）。 */
function storeFilePath() {
  return _dataFile();
}

module.exports = {
  addRecord,
  listRecords,
  deleteRecords,
  setImportant,
  setArchived,
  previewCleanup,
  cleanup,
  summary,
  storeFilePath,
  // 供测试与调用方复用的常量
  STORE_VERSION,
  DEFAULT_RETENTION_MS,
  _sanitizeRecord,
  _isValidRecord,
  _redactSecrets,
};
