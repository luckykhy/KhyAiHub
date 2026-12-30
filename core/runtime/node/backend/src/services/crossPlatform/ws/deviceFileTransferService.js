'use strict';

/**
 * deviceFileTransferService.js — 设备出向链路上的双向文件/目录传输引擎。
 *
 * 方向中性契约：每个角色实例只声明 role（sender/receiver）与 direction
 * （phone2pc/pc2phone），入站帧的 direction 必须与实例一致，否则统一回
 * TRANSFER_FORBIDDEN。PC 侧同时持有 receiver(phone→pc) 与 sender(pc→phone)。
 *
 * 帧流（sender → receiver）：
 *   file:manifest（分页，逐页 file:manifest:ack）→ file:offer / file:accept
 *   → file:chunk（窗口 2）/ file:ack → file:complete → file:done
 * 超限统一 error MANIFEST_TOO_LARGE；offset 不符回 OFFSET_MISMATCH 并在
 * details.accepted_offset 给出可续传 offset；sha256 不符回 HASH_MISMATCH。
 *
 * 落盘按 deviceId 分区：
 *   <dataDir>/received/<deviceId>/<entry path>     接收落点（同名改名，原子 rename）
 *   <dataDir>/received/<deviceId>/.partial/*.part  接收中的临时文件（断点续传靠它）
 *   <dataDir>/outbox/<deviceId>/<manifest>/<path>  出站暂存（admin /transfer/push 写入）
 *   <dataDir>/checkpoint/<deviceId>/*.json         清单/传输/任务 checkpoint
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const {
  FRAME_TYPES, DIRECTIONS, ERROR_CODES, LIMITS, FILE_FRAME_ROLES,
} = require('@khy/core/contracts');
const featureRouter = require('./deviceLinkFeatureRouter');
const defaults = require('../../../constants/serviceDefaults');

const ROLE_SENDER = 'sender';
const ROLE_RECEIVER = 'receiver';
const CHUNK_WINDOW = 2;
const MSG_ID_MAX = 32;

const FILE_CHUNK_BYTES = Number(defaults.FILE_CHUNK) > 0 ? Number(defaults.FILE_CHUNK) : LIMITS.FILE_CHUNK_BYTES;
const FILE_MAX_CHUNK_BYTES = Number(defaults.FILE_MAX_CHUNK) > 0 ? Number(defaults.FILE_MAX_CHUNK) : LIMITS.FILE_MAX_CHUNK_BYTES;
const FILE_MAX_BYTES = Number(defaults.FILE_MAX_BYTES) > 0 ? Number(defaults.FILE_MAX_BYTES) : LIMITS.FILE_MAX_BYTES;
const FILE_QUOTA_BYTES = Number(defaults.FILE_QUOTA) > 0 ? Number(defaults.FILE_QUOTA) : LIMITS.FILE_QUOTA_BYTES;
const FILE_MAX_CONCURRENT = Number(defaults.FILE_MAX_CONCURRENT) > 0 ? Number(defaults.FILE_MAX_CONCURRENT) : LIMITS.FILE_MAX_CONCURRENT;
const FILE_IDLE_MS = Number(defaults.FILE_IDLE) > 0 ? Number(defaults.FILE_IDLE) : LIMITS.FILE_IDLE_MS;
const MANIFEST_MAX_ENTRIES = Number(defaults.MANIFEST_MAX_ENTRIES) > 0 ? Number(defaults.MANIFEST_MAX_ENTRIES) : LIMITS.MANIFEST_MAX_ENTRIES;
const MANIFEST_MAX_BYTES = Number(defaults.MANIFEST_MAX_BYTES) > 0 ? Number(defaults.MANIFEST_MAX_BYTES) : LIMITS.MANIFEST_MAX_BYTES;
const MANIFEST_MAX_TOTAL_ENTRIES = Number(defaults.MANIFEST_MAX_TOTAL_ENTRIES) > 0 ? Number(defaults.MANIFEST_MAX_TOTAL_ENTRIES) : LIMITS.MANIFEST_MAX_TOTAL_ENTRIES;
const DEFAULT_JOB_TTL_MS = 30 * 60 * 1000;
const IDEMPOTENCY_TTL_MS = (LIMITS.IDEMPOTENCY_TTL_MS || 600000);
const IDEMPOTENCY_CAPACITY = (LIMITS.IDEMPOTENCY_CAPACITY || 4096);
const HEARTBEAT_HASH_ACKS = 16;

function _nowMs() { return Date.now(); }

function _sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function _sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let pos = 0;
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n <= 0) break;
      hash.update(buf.subarray(0, n));
      pos += n;
    }
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }
  return hash.digest('hex');
}

function _newMsgId(prefix) {
  const tag = String(prefix || 'm').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'm';
  const body = `${tag}-${Date.now().toString(36)}-${crypto.randomBytes(5).toString('hex')}`;
  return body.length > MSG_ID_MAX ? body.slice(0, MSG_ID_MAX) : body;
}

function _isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** 单段文件系统名前缀：干净值原样保留，含特殊字符时截断并补哈希防碰撞。 */
function _safeSegment(value) {
  const raw = String(value === null || value === undefined ? '' : value);
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64);
  if (cleaned && cleaned === raw) return cleaned;
  return `${cleaned || '_'}_${_sha256Hex(raw).slice(0, 8)}`;
}

/**
 * 规范化并校验协议里的相对路径；拒绝绝对路径、盘符、..、NUL、控制字符、
 * 保留设备名与过长段。返回 {ok:true, path} 或 {ok:false, code, message}。
 */
function sanitizeRelativePath(input) {
  const bad = (message) => ({ ok: false, code: ERROR_CODES.VALIDATION_ERROR, message: `路径不安全（${message}）：请修正清单条目的相对路径后重试` });
  if (typeof input !== 'string') return bad('不是字符串');
  const raw = input;
  if (!raw.trim() || raw.length > 1024) return bad('为空或过长');
  if (raw.includes('\0')) return bad('含 NUL');
  const unified = raw.replace(/\\/g, '/');
  if (unified.startsWith('/')) return bad('不允许绝对路径');
  if (/^[A-Za-z]:/.test(unified)) return bad('不允许盘符路径');
  const parts = unified.split('/');
  const out = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') return bad('不允许 ..');
    if (part.length > 255) return bad('单段超过 255 字符');
    if (/[<>:"|?*\x00-\x1f]/.test(part)) return bad('含非法字符');
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(part)) return bad('含系统保留名');
    if (/^[.\s]+$/.test(part)) return bad('段名只含点或空白');
    out.push(part);
  }
  if (out.length === 0) return bad('没有有效路径段');
  const clean = out.join('/');
  if (clean.length > 1024) return bad('规范化后过长');
  return { ok: true, path: clean };
}

function _resolveInside(rootDir, relativePath) {
  const root = path.resolve(rootDir);
  const target = path.resolve(root, ...relativePath.split('/'));
  if (target !== root && !target.startsWith(root + path.sep)) {
    const err = new Error('路径越界：拒绝写出到接收目录之外');
    err.code = ERROR_CODES.VALIDATION_ERROR;
    throw err;
  }
  return target;
}

/** 同名改名：dup.txt → dup (1).txt，dup (2).txt …；目录同理加后缀。 */
function resolveUniquePath(targetPath, isDir = false) {
  if (!fs.existsSync(targetPath)) return targetPath;
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  if (isDir) {
    for (let i = 1; i < 100000; i++) {
      const candidate = path.join(dir, `${base} (${i})`);
      if (!fs.existsSync(candidate)) return candidate;
    }
    return path.join(dir, `${base} (${Date.now()})`);
  }
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let i = 1; i < 100000; i++) {
    const candidate = path.join(dir, `${stem} (${i})${ext}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`);
}

function _atomicWriteJson(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  fs.renameSync(tmp, file);
}

function _readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function _safeUnlink(file) {
  try { if (file) fs.unlinkSync(file); } catch { /* best effort */ }
}

function defaultTransferDataDir() {
  try {
    return require('../../../utils/dataHome').getProjectDataDir('bridge', 'file-transfer');
  } catch {
    return path.join(os.tmpdir(), 'khy-device-link-transfers');
  }
}

function _positiveInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function _normalizeOptions(raw) {
  const input = _isPlainObject(raw) ? raw : {};
  const role = String(input.role || '');
  if (role !== ROLE_SENDER && role !== ROLE_RECEIVER) {
    throw new Error('deviceFileTransferService 需要 role=sender|receiver');
  }
  const direction = String(input.direction || '');
  if (direction !== DIRECTIONS.PHONE_TO_PC && direction !== DIRECTIONS.PC_TO_PHONE) {
    throw new Error('deviceFileTransferService 需要 direction=phone2pc|pc2phone');
  }
  const maxChunk = _positiveInt(input.maxChunk, FILE_MAX_CHUNK_BYTES);
  const chunk = Math.min(_positiveInt(input.chunkSize, FILE_CHUNK_BYTES), maxChunk);
  const dataDir = input.dataDir ? path.resolve(String(input.dataDir)) : defaultTransferDataDir();
  return {
    role,
    direction,
    dataDir,
    chunkSize: chunk,
    maxChunk,
    maxFileBytes: _positiveInt(input.maxFileBytes, FILE_MAX_BYTES),
    quotaBytes: _positiveInt(input.quotaBytes, FILE_QUOTA_BYTES),
    maxConcurrent: _positiveInt(input.maxConcurrent, FILE_MAX_CONCURRENT),
    idleMs: _positiveInt(input.idleMs, FILE_IDLE_MS),
    maxManifestEntries: _positiveInt(input.maxManifestEntries, MANIFEST_MAX_ENTRIES),
    maxManifestBytes: _positiveInt(input.maxManifestBytes, MANIFEST_MAX_BYTES),
    maxManifestTotalEntries: _positiveInt(input.maxManifestTotalEntries, MANIFEST_MAX_TOTAL_ENTRIES),
    jobTtlMs: _positiveInt(input.jobTtlMs, DEFAULT_JOB_TTL_MS),
    autoTimers: input.autoTimers !== false,
    now: typeof input.now === 'function' ? input.now : _nowMs,
    sendFrame: typeof input.sendFrame === 'function' ? input.sendFrame : null,
    isDeviceAllowed: typeof input.isDeviceAllowed === 'function' ? input.isDeviceAllowed : () => true,
    onComplete: typeof input.onComplete === 'function' ? input.onComplete : null,
  };
}

function _manifestKey(deviceId, manifestId) {
  return `${String(deviceId)}\u0000${String(manifestId)}`;
}

function _transferKey(deviceId, manifestId, relPath) {
  return `${String(deviceId)}\u0000${String(manifestId)}\u0000${String(relPath)}`;
}

function _errorFrame(msg, code, message, details) {
  return featureRouter.errorFrame(msg, code, message, details);
}

function _safelySend(send, frame) {
  try {
    send(frame);
    return true;
  } catch {
    return false;
  }
}

/**
 * 校验一条 file:manifest 帧（单页）。返回规范化结果或统一错误对象。
 * limits: {maxManifestEntries, maxManifestBytes, maxManifestTotalEntries,
 *          maxFileBytes, quotaBytes}
 */
function validateManifestFrame(msg, limits) {
  const fail = (code, message, details) => ({ ok: false, code, message, details });
  if (!_isPlainObject(msg)) return fail(ERROR_CODES.VALIDATION_ERROR, '清单帧不是对象：请检查发送端协议版本');
  const manifestId = msg.manifest_id === null || msg.manifest_id === undefined ? '' : String(msg.manifest_id).trim();
  if (!manifestId || manifestId.length > 200) {
    return fail(ERROR_CODES.VALIDATION_ERROR, '清单 manifest_id 缺失或过长（≤200）：请重新发起传输');
  }
  const page = Number(msg.page);
  const pageCount = Number(msg.page_count);
  if (!Number.isInteger(page) || !Number.isInteger(pageCount) || page < 1 || pageCount < 1 || page > pageCount) {
    return fail(ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, '清单页号非法：page 必须为 1..page_count 的整数');
  }
  if (pageCount > limits.maxManifestTotalEntries) {
    return fail(ERROR_CODES.MANIFEST_TOO_LARGE, `清单页数 ${pageCount} 超过上限 ${limits.maxManifestTotalEntries}`);
  }
  const totalEntries = Number(msg.total_entries);
  if (!Number.isInteger(totalEntries) || totalEntries < 0) {
    return fail(ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, '清单 total_entries 缺失或非法');
  }
  if (totalEntries > limits.maxManifestTotalEntries) {
    return fail(
      ERROR_CODES.MANIFEST_TOO_LARGE,
      `清单总条目 ${totalEntries} 超过上限 ${limits.maxManifestTotalEntries}：请分批发送或压缩目录后重试`,
    );
  }
  const totalBytes = Number(msg.total_bytes);
  if (!Number.isInteger(totalBytes) || totalBytes < 0) {
    return fail(ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, '清单 total_bytes 缺失或非法');
  }
  if (totalBytes > limits.quotaBytes) {
    return fail(
      ERROR_CODES.MANIFEST_TOO_LARGE,
      `清单总大小 ${totalBytes} 字节超过配额 ${limits.quotaBytes}：请分批发送或清理接收目录后重试`,
    );
  }
  if (!Array.isArray(msg.entries)) {
    return fail(ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, '清单 entries 必须是数组');
  }
  if (msg.entries.length > limits.maxManifestEntries) {
    return fail(
      ERROR_CODES.MANIFEST_TOO_LARGE,
      `单页条目 ${msg.entries.length} 超过上限 ${limits.maxManifestEntries}：请分页发送（每页 ≤${limits.maxManifestEntries} 条）`,
    );
  }
  let serialized = 0;
  try {
    serialized = Buffer.byteLength(JSON.stringify(msg), 'utf8');
  } catch {
    return fail(ERROR_CODES.VALIDATION_ERROR, '清单帧无法序列化');
  }
  if (serialized > limits.maxManifestBytes) {
    return fail(
      ERROR_CODES.MANIFEST_TOO_LARGE,
      `单页清单序列化 ${serialized} 字节超过 ${limits.maxManifestBytes} 上限：请减少每页条目或缩短路径后重试`,
    );
  }
  const entries = [];
  const seen = new Set();
  let pageBytes = 0;
  for (const raw of msg.entries) {
    if (!_isPlainObject(raw)) {
      return fail(ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, '清单条目必须是对象');
    }
    const pathRes = sanitizeRelativePath(raw.path);
    if (!pathRes.ok) return fail(pathRes.code, pathRes.message, { path: raw.path });
    if (seen.has(pathRes.path)) {
      return fail(ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, `清单页内路径重复：${pathRes.path}`);
    }
    seen.add(pathRes.path);
    const isDir = raw.is_dir === true;
    const size = isDir ? 0 : Number(raw.size);
    if (!isDir && (!Number.isInteger(size) || size < 0)) {
      return fail(ERROR_CODES.VALIDATION_ERROR, `条目大小非法（需非负整数）：${pathRes.path}`);
    }
    if (size > limits.maxFileBytes) {
      return fail(
        ERROR_CODES.MANIFEST_TOO_LARGE,
        `单文件 ${pathRes.path} 大小 ${size} 字节超过上限 ${limits.maxFileBytes}：请分段或压缩后重试`,
      );
    }
    let sha256;
    if (raw.sha256 !== undefined && raw.sha256 !== null && raw.sha256 !== '') {
      sha256 = String(raw.sha256).toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(sha256)) {
        return fail(ERROR_CODES.VALIDATION_ERROR, `条目 sha256 格式非法（需 64 位 hex）：${pathRes.path}`);
      }
    }
    entries.push({ path: pathRes.path, size, is_dir: isDir, ...(sha256 ? { sha256 } : {}) });
    pageBytes += size;
  }
  if (pageBytes > totalBytes) {
    return fail(
      ERROR_CODES.FILE_MANIFEST_PAGE_INVALID,
      `清单页字节合计 ${pageBytes} 超过声明总大小 ${totalBytes}：请检查 total_bytes 或分页数据`,
    );
  }
  return {
    ok: true,
    manifestId,
    page,
    pageCount,
    totalEntries,
    totalBytes,
    entries,
    final: msg.final === true || page === pageCount,
  };
}

/**
 * 把清单条目拆成分页清单（每页 ≤ maxManifestEntries 且序列化 ≤ maxManifestBytes，
 * 总条目 ≤ maxManifestTotalEntries，总字节 ≤ quotaBytes）。单条本身超页上限时
 * 返回 MANIFEST_TOO_LARGE。
 */
function buildManifestPages(entries, opts = {}) {
  const fail = (code, message, details) => ({ ok: false, code, message, details });
  if (!Array.isArray(entries)) return fail(ERROR_CODES.VALIDATION_ERROR, '清单 entries 必须是数组');
  const maxEntries = _positiveInt(opts.maxEntries, MANIFEST_MAX_ENTRIES);
  const maxBytes = _positiveInt(opts.maxBytes, MANIFEST_MAX_BYTES);
  const maxTotal = _positiveInt(opts.maxTotalEntries, MANIFEST_MAX_TOTAL_ENTRIES);
  const quota = _positiveInt(opts.quotaBytes, FILE_QUOTA_BYTES);
  const maxFileBytes = _positiveInt(opts.maxFileBytes, FILE_MAX_BYTES);
  const direction = opts.direction || DIRECTIONS.PC_TO_PHONE;
  const manifestId = String(opts.manifestId || opts.manifest_id || 'm').trim() || 'm';
  if (entries.length > maxTotal) {
    return fail(
      ERROR_CODES.MANIFEST_TOO_LARGE,
      `清单总条目 ${entries.length} 超过上限 ${maxTotal}：请分批发送或压缩目录后重试`,
    );
  }
  const normalized = [];
  const seen = new Set();
  let totalBytes = 0;
  for (const raw of entries) {
    if (!_isPlainObject(raw)) return fail(ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, '清单条目必须是对象');
    const pathRes = sanitizeRelativePath(raw.path);
    if (!pathRes.ok) return fail(pathRes.code, pathRes.message, { path: raw.path });
    if (seen.has(pathRes.path)) return fail(ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, `清单路径重复：${pathRes.path}`);
    seen.add(pathRes.path);
    const isDir = raw.is_dir === true;
    const size = isDir ? 0 : Number(raw.size);
    if (!isDir && (!Number.isInteger(size) || size < 0)) {
      return fail(ERROR_CODES.VALIDATION_ERROR, `条目大小非法：${pathRes.path}`);
    }
    if (size > maxFileBytes) {
      return fail(ERROR_CODES.MANIFEST_TOO_LARGE, `单文件 ${pathRes.path} 大小 ${size} 字节超过上限 ${maxFileBytes}：请分段或压缩后重试`);
    }
    totalBytes += size;
    if (totalBytes > quota) {
      return fail(ERROR_CODES.MANIFEST_TOO_LARGE, `清单总大小超过配额 ${quota} 字节：请分批发送或清理后再试`);
    }
    let sha256;
    if (raw.sha256 !== undefined && raw.sha256 !== null && raw.sha256 !== '') {
      sha256 = String(raw.sha256).toLowerCase();
      if (!/^[a-f0-9]{64}$/.test(sha256)) {
        return fail(ERROR_CODES.VALIDATION_ERROR, `条目 sha256 格式非法：${pathRes.path}`);
      }
    }
    normalized.push({ path: pathRes.path, size, is_dir: isDir, ...(sha256 ? { sha256 } : {}) });
  }
  const probe = (entriesPage) => ({
    type: FRAME_TYPES.FILE_MANIFEST,
    direction,
    manifest_id: manifestId,
    page: 1,
    page_count: 9999,
    total_entries: normalized.length,
    total_bytes: totalBytes,
    entries: entriesPage,
    final: false,
    msg_id: 'x'.repeat(MSG_ID_MAX),
  });
  const pagesEntries = [];
  let current = [];
  for (const entry of normalized) {
    const candidate = current.concat([entry]);
    const tooMany = candidate.length > maxEntries;
    const tooBig = Buffer.byteLength(JSON.stringify(probe(candidate)), 'utf8') > maxBytes;
    if (current.length === 0) {
      if (tooMany || tooBig) {
        return fail(
          tooMany ? ERROR_CODES.MANIFEST_TOO_LARGE : ERROR_CODES.MANIFEST_TOO_LARGE,
          tooMany
            ? `单条清单超过每页条目上限 ${maxEntries}`
            : `单条清单条目序列化后超过每页 ${maxBytes} 字节上限：请缩短路径或改名后重试`,
        );
      }
      current = candidate;
      continue;
    }
    if (tooMany || tooBig) {
      pagesEntries.push(current);
      current = [entry];
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) pagesEntries.push(current);
  if (pagesEntries.length === 0) pagesEntries.push([]);
  const pageCount = pagesEntries.length;
  const pages = [];
  for (let idx = 0; idx < pagesEntries.length; idx++) {
    const page = idx + 1;
    const frame = {
      type: FRAME_TYPES.FILE_MANIFEST,
      direction,
      manifest_id: manifestId,
      page,
      page_count: pageCount,
      total_entries: normalized.length,
      total_bytes: totalBytes,
      entries: pagesEntries[idx],
      final: page === pageCount,
    };
    const sizeBytes = Buffer.byteLength(JSON.stringify({ ...frame, msg_id: 'x'.repeat(MSG_ID_MAX) }), 'utf8');
    if (sizeBytes > maxBytes) {
      return fail(ERROR_CODES.MANIFEST_TOO_LARGE, `清单第 ${page} 页序列化 ${sizeBytes} 字节超过 ${maxBytes} 上限：请减少条目后重试`);
    }
    pages.push(frame);
  }
  return {
    ok: true,
    manifest_id: manifestId,
    direction,
    page_count: pageCount,
    total_entries: normalized.length,
    total_bytes: totalBytes,
    pages,
  };
}

/* ────────────────────────────── receiver ────────────────────────────── */

function createReceiverRole(rawOptions) {
  const options = _normalizeOptions({ ...rawOptions, role: ROLE_RECEIVER });
  const limits = {
    maxManifestEntries: options.maxManifestEntries,
    maxManifestBytes: options.maxManifestBytes,
    maxManifestTotalEntries: options.maxManifestTotalEntries,
    maxFileBytes: options.maxFileBytes,
    quotaBytes: options.quotaBytes,
  };
  const now = options.now;
  const receivedRoot = path.join(options.dataDir, 'received');
  const checkpointRoot = path.join(options.dataDir, 'checkpoint');

  const manifests = new Map(); // deviceId\0manifestId → rec
  const transfers = new Map(); // deviceId\0manifestId\0path → transfer
  const seen = new Map(); // deviceId\0msg_id → {expiresAt, frames}
  const deviceBytes = new Map(); // deviceId → bytes on disk (final files only)
  let timer = null;

  function _pruneSeen() {
    const t = now();
    for (const [key, entry] of seen) {
      if (entry.expiresAt <= t) seen.delete(key);
      else break;
    }
    while (seen.size > IDEMPOTENCY_CAPACITY) {
      const first = seen.keys().next().value;
      if (first === undefined) break;
      seen.delete(first);
    }
  }

  function _rememberFrame(deviceId, msg, frames) {
    if (!msg || !msg.msg_id || !Array.isArray(frames)) return;
    const key = `${String(deviceId)}\u0000${String(msg.msg_id)}`;
    seen.set(key, { expiresAt: now() + IDEMPOTENCY_TTL_MS, frames });
    _pruneSeen();
  }

  function _manifestCheckpointFile(deviceId, manifestId) {
    return path.join(checkpointRoot, _safeSegment(deviceId), `rx-manifest-${_safeSegment(manifestId)}.json`);
  }

  function _transferCheckpointFile(deviceId, transferId) {
    return path.join(checkpointRoot, _safeSegment(deviceId), `rx-transfer-${_safeSegment(transferId)}.json`);
  }

  function _saveManifest(rec) {
    const data = {
      kind: 'manifest',
      deviceId: rec.deviceId,
      manifestId: rec.manifestId,
      direction: rec.direction,
      pageCount: rec.pageCount,
      totalEntries: rec.totalEntries,
      totalBytes: rec.totalBytes,
      entries: rec.entries,
      pagesAcked: [...rec.pagesAcked.keys()].sort((a, b) => a - b),
      status: rec.status,
      createdAt: rec.createdAt,
      updatedAt: now(),
    };
    try { _atomicWriteJson(_manifestCheckpointFile(rec.deviceId, rec.manifestId), data); } catch { /* best effort */ }
  }

  function _loadManifestCheckpoint(deviceId, manifestId) {
    const data = _readJson(_manifestCheckpointFile(deviceId, manifestId));
    if (!_isPlainObject(data) || data.kind !== 'manifest') return null;
    if (String(data.deviceId) !== String(deviceId) || String(data.manifestId) !== String(manifestId)) return null;
    if (data.direction !== options.direction) return null;
    const entries = [];
    const entryMap = new Map();
    for (const raw of Array.isArray(data.entries) ? data.entries : []) {
      const res = sanitizeRelativePath(raw && raw.path);
      if (!res.ok || entryMap.has(res.path)) return null;
      const item = {
        path: res.path,
        size: Number(raw.size) || 0,
        is_dir: raw.is_dir === true,
        ...(raw.sha256 ? { sha256: String(raw.sha256).toLowerCase() } : {}),
      };
      entries.push(item);
      entryMap.set(item.path, item);
    }
    const pagesAcked = new Map();
    for (const p of Array.isArray(data.pagesAcked) ? data.pagesAcked : []) {
      if (Number.isInteger(Number(p))) pagesAcked.set(Number(p), true);
    }
    return {
      deviceId,
      manifestId,
      direction: data.direction,
      pageCount: Number(data.pageCount) || 1,
      totalEntries: Number(data.totalEntries) || 0,
      totalBytes: Number(data.totalBytes) || 0,
      entries,
      entryMap,
      pagesAcked,
      status: data.status === 'ready' ? 'ready' : 'collecting',
      createdAt: Number(data.createdAt) || now(),
      updatedAt: Number(data.updatedAt) || now(),
    };
  }

  function _getManifest(deviceId, manifestId) {
    const key = _manifestKey(deviceId, manifestId);
    let rec = manifests.get(key);
    if (rec) return rec;
    rec = _loadManifestCheckpoint(deviceId, manifestId);
    if (rec) {
      manifests.set(key, rec);
      return rec;
    }
    return null;
  }

  function _saveTransfer(t) {
    const data = {
      kind: 'transfer',
      transferId: t.transferId,
      deviceId: t.deviceId,
      manifestId: t.manifestId,
      direction: t.direction,
      path: t.path,
      size: t.size,
      sha256: t.sha256,
      chunkSize: t.chunkSize,
      offset: t.offset,
      status: t.status,
      saved_path: t.savedPath || null,
      error: t.error || null,
      updatedAt: now(),
    };
    try {
      const file = _transferCheckpointFile(t.deviceId, t.transferId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data), 'utf8');
    } catch { /* best effort: part size remains resume source */ }
  }

  function _loadTransferCheckpoint(deviceId, transferId) {
    const data = _readJson(_transferCheckpointFile(deviceId, transferId));
    if (!_isPlainObject(data) || data.kind !== 'transfer') return null;
    if (String(data.deviceId) !== String(deviceId) || String(data.transferId) !== String(transferId)) return null;
    return data;
  }

  function _deviceReceivedDir(deviceId) {
    return path.join(receivedRoot, _safeSegment(deviceId));
  }

  function _scanReceivedBytes(dir) {
    let total = 0;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '.partial') continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) total += _scanReceivedBytes(full);
        else if (entry.isFile()) {
          try { total += fs.statSync(full).size; } catch { /* raced */ }
        }
      }
    } catch { /* missing dir → 0 */ }
    return total;
  }

  function _usedBytes(deviceId) {
    if (!deviceBytes.has(deviceId)) deviceBytes.set(deviceId, _scanReceivedBytes(_deviceReceivedDir(deviceId)));
    return deviceBytes.get(deviceId);
  }

  function _activeTransfersForDevice(deviceId, excludeKey) {
    const list = [];
    for (const [key, t] of transfers) {
      if (key === excludeKey) continue;
      if (String(t.deviceId) === String(deviceId) && t.status === 'receiving') list.push(t);
    }
    return list;
  }

  function _partPathFor(deviceId, transferId) {
    return path.join(_deviceReceivedDir(deviceId), '.partial', `${_safeSegment(transferId)}.part`);
  }

  function _transferPath(deviceId, manifestId, relPath) {
    return path.join(_deviceReceivedDir(deviceId), ...relPath.split('/'));
  }

  function _closeTransferFd(t) {
    if (t && t.fd !== null && t.fd !== undefined) {
      try { fs.closeSync(t.fd); } catch { /* already closed */ }
      t.fd = null;
    }
  }

  function _recomputeReceiverProgress(t) {
    t.progress = t.size > 0 ? Math.min(1, t.offset / t.size) : (t.status === 'done' ? 1 : 0);
  }

  function _handleManifest(send, context, msg) {
    const validated = validateManifestFrame(msg, limits);
    if (!validated.ok) {
      send(_errorFrame(msg, validated.code, validated.message, validated.details));
      return;
    }
    const { deviceId } = context;
    const { manifestId, page, pageCount, totalEntries, totalBytes, entries } = validated;
    const key = _manifestKey(deviceId, manifestId);
    let rec = _getManifest(deviceId, manifestId);
    if (rec) {
      if (rec.pageCount !== pageCount || rec.totalEntries !== totalEntries || rec.totalBytes !== totalBytes) {
        send(_errorFrame(msg, ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, '清单分页元数据与已接收首页不一致：请从头重新发送清单'));
        return;
      }
    } else {
      rec = {
        deviceId,
        manifestId,
        direction: options.direction,
        pageCount,
        totalEntries,
        totalBytes,
        entries: [],
        entryMap: new Map(),
        pagesAcked: new Map(),
        status: 'collecting',
        createdAt: now(),
        updatedAt: now(),
      };
      manifests.set(key, rec);
    }
    const alreadyAcked = rec.pagesAcked.has(page);
    if (!alreadyAcked) {
      const expectedPage = rec.pagesAcked.size + 1;
      if (page !== expectedPage) {
        send(_errorFrame(
          msg,
          ERROR_CODES.FILE_MANIFEST_PAGE_INVALID,
          `清单页顺序错误：期望第 ${expectedPage}/${pageCount} 页，收到第 ${page} 页（需上一页 ack 后再发下一页）`,
          { expected_page: expectedPage, page, manifest_id: manifestId },
        ));
        return;
      }
      let candidateCount = rec.entries.length;
      let candidateBytes = 0;
      for (const e of rec.entries) candidateBytes += e.size;
      for (const entry of entries) {
        if (rec.entryMap.has(entry.path)) {
          send(_errorFrame(msg, ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, `清单跨页路径重复：${entry.path}`, { path: entry.path }));
          return;
        }
        candidateCount += 1;
        candidateBytes += entry.size;
      }
      if (page === pageCount) {
        if (candidateCount !== totalEntries || candidateBytes !== totalBytes) {
          send(_errorFrame(
            msg,
            ERROR_CODES.FILE_MANIFEST_PAGE_INVALID,
            `清单汇总不一致：分页合计 ${candidateCount} 条目 / ${candidateBytes} 字节，声明为 ${totalEntries} 条目 / ${totalBytes} 字节`,
            { actual_entries: candidateCount, actual_bytes: candidateBytes, total_entries: totalEntries, total_bytes: totalBytes },
          ));
          return;
        }
      } else if (candidateCount > totalEntries || candidateBytes > totalBytes) {
        send(_errorFrame(msg, ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, '清单分页内容已超过声明总量：请检查页码范围或 total 字段'));
        return;
      }
      for (const entry of entries) {
        rec.entries.push(entry);
        rec.entryMap.set(entry.path, entry);
      }
      rec.pagesAcked.set(page, true);
      rec.updatedAt = now();
      if (page === pageCount) {
        rec.status = 'ready';
        for (const entry of rec.entries) {
          if (!entry.is_dir) continue;
          try {
            const dir = _resolveInside(_deviceReceivedDir(deviceId), entry.path);
            fs.mkdirSync(resolveUniquePath(dir, true), { recursive: true });
          } catch { /* directory entry is best effort */ }
        }
      }
      _saveManifest(rec);
    }
    const complete = rec.status === 'ready' && page === pageCount;
    send({
      type: FRAME_TYPES.FILE_MANIFEST_ACK,
      direction: options.direction,
      manifest_id: manifestId,
      page,
      page_count: rec.pageCount,
      total_entries: rec.totalEntries,
      total_bytes: rec.totalBytes,
      accepted: true,
      complete,
      reply_to: msg.msg_id,
      msg_id: _newMsgId('mack'),
    });
  }

  function _handleOffer(send, context, msg) {
    const { deviceId } = context;
    const manifestId = msg.manifest_id === undefined || msg.manifest_id === null ? '' : String(msg.manifest_id).trim();
    const rec = _getManifest(deviceId, manifestId);
    if (!rec || rec.status !== 'ready') {
      send(_errorFrame(msg, ERROR_CODES.INVALID_STATE, '清单尚未接收完整（需逐页 manifest:ack 后收到最后一页）：请先发送完整清单再发起文件传输'));
      return;
    }
    const pathRes = sanitizeRelativePath(msg.path);
    if (!pathRes.ok) {
      send(_errorFrame(msg, pathRes.code, pathRes.message, { path: msg.path }));
      return;
    }
    const relPath = pathRes.path;
    const entry = rec.entryMap.get(relPath);
    if (!entry || entry.is_dir) {
      send(_errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, `清单中没有可接收的文件条目：${relPath}`));
      return;
    }
    const size = Number(msg.size);
    if (!Number.isInteger(size) || size < 0 || size > options.maxFileBytes) {
      send(_errorFrame(msg, ERROR_CODES.MANIFEST_TOO_LARGE, `文件大小 ${msg.size} 超过单文件上限 ${options.maxFileBytes}：请分段或压缩后重试`));
      return;
    }
    if (entry.size !== size) {
      send(_errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, `offer 大小 ${size} 与清单条目 ${entry.size} 不一致：请重新发送清单`));
      return;
    }
    const sha256 = String(msg.sha256 || entry.sha256 || '').toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      send(_errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, 'offer 缺少合法的 sha256（需 64 位 hex）：请发送端重新计算校验和后再试'));
      return;
    }
    if (entry.sha256 && entry.sha256 !== sha256) {
      send(_errorFrame(msg, ERROR_CODES.HASH_MISMATCH, 'offer 的 sha256 与清单登记不一致：请重新发送清单与文件'));
      return;
    }
    const chunkSizeRaw = msg.chunk_size === undefined || msg.chunk_size === null ? options.chunkSize : Number(msg.chunk_size);
    if (!Number.isInteger(chunkSizeRaw) || chunkSizeRaw <= 0 || chunkSizeRaw > options.maxChunk) {
      send(_errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, `chunk_size ${msg.chunk_size} 非法（需 1..${options.maxChunk}）：请调整分片大小后重试`));
      return;
    }
    const chunkSize = chunkSizeRaw;
    const key = _transferKey(deviceId, manifestId, relPath);
    const transferId = `${_safeSegment(manifestId).slice(0, 36)}-${_sha256Hex(relPath).slice(0, 16)}`;
    const checkpoint = _loadTransferCheckpoint(deviceId, transferId);
    let existing = transfers.get(key) || null;
    if (!existing && checkpoint && checkpoint.status === 'done' && checkpoint.path === relPath
      && checkpoint.size === size && checkpoint.sha256 === sha256 && checkpoint.saved_path) {
      const savedTarget = _resolveInside(_deviceReceivedDir(deviceId), checkpoint.saved_path.replace(/^\/+/, ''));
      if (fs.existsSync(savedTarget)) {
        send({
          type: FRAME_TYPES.FILE_DONE,
          direction: options.direction,
          manifest_id: manifestId,
          path: relPath,
          size,
          sha256,
          saved_path: checkpoint.saved_path,
          reply_to: msg.msg_id,
          msg_id: _newMsgId('done'),
        });
        return;
      }
    }
    if (!existing) {
      const active = _activeTransfersForDevice(deviceId, key);
      if (active.length >= options.maxConcurrent) {
        send({
          type: FRAME_TYPES.FILE_REJECT,
          direction: options.direction,
          manifest_id: manifestId,
          path: relPath,
          code: ERROR_CODES.TRANSFER_FORBIDDEN,
          reason: 'max_concurrent',
          message: `并发传输已达上限（${options.maxConcurrent} 个）：请等待其它文件传完或取消后重试`,
          reply_to: msg.msg_id,
          msg_id: _newMsgId('rej'),
        });
        return;
      }
      const reserved = active.reduce((sum, t) => sum + t.size, 0);
      if (_usedBytes(deviceId) + reserved + size > options.quotaBytes) {
        send({
          type: FRAME_TYPES.FILE_REJECT,
          direction: options.direction,
          manifest_id: manifestId,
          path: relPath,
          code: ERROR_CODES.MANIFEST_TOO_LARGE,
          reason: 'quota_exceeded',
          message: `接收配额不足（已用 ${_usedBytes(deviceId)} + 预留 ${reserved} + 本次 ${size} > 配额 ${options.quotaBytes}）：请清理接收目录后重试`,
          reply_to: msg.msg_id,
          msg_id: _newMsgId('rej'),
        });
        return;
      }
    }
    const partPath = _partPathFor(deviceId, transferId);
    fs.mkdirSync(path.dirname(partPath), { recursive: true });
    let offset = 0;
    try {
      const stat = fs.statSync(partPath);
      const cpOk = !checkpoint || (checkpoint.sha256 === sha256 && checkpoint.size === size && checkpoint.path === relPath);
      if (stat.size > size || !cpOk) {
        _safeUnlink(partPath);
        offset = 0;
      } else {
        offset = stat.size;
      }
    } catch {
      offset = 0;
    }
    if (existing) _closeTransferFd(existing);
    const fd = fs.openSync(partPath, offset > 0 ? 'r+' : 'w+');
    const transfer = {
      transferId,
      deviceId,
      manifestId,
      direction: options.direction,
      path: relPath,
      size,
      sha256,
      chunkSize,
      offset,
      status: 'receiving',
      partPath,
      finalTemplate: _transferPath(deviceId, manifestId, relPath),
      finalPath: null,
      savedPath: null,
      fd,
      progress: size > 0 ? offset / size : 0,
      error: null,
      createdAt: existing ? existing.createdAt : now(),
      updatedAt: now(),
      lastActivity: now(),
      context,
      lastMsg: msg,
    };
    transfers.set(key, transfer);
    transfer._key = key;
    _saveTransfer(transfer);
    send({
      type: FRAME_TYPES.FILE_ACCEPT,
      direction: options.direction,
      manifest_id: manifestId,
      path: relPath,
      offset,
      size,
      sha256,
      chunk_size: chunkSize,
      reply_to: msg.msg_id,
      msg_id: _newMsgId('acc'),
    });
  }

  function _handleChunk(send, context, msg) {
    const { deviceId } = context;
    const pathRes = sanitizeRelativePath(msg.path);
    if (!pathRes.ok) {
      send(_errorFrame(msg, pathRes.code, pathRes.message, { path: msg.path }));
      return;
    }
    const key = _transferKey(deviceId, msg.manifest_id, pathRes.path);
    const transfer = transfers.get(key);
    if (!transfer || transfer.status !== 'receiving') {
      send(_errorFrame(msg, ERROR_CODES.INVALID_STATE, `文件 ${pathRes.path} 当前不在接收状态（未 offer/accept 或已结束）：请重新发起 offer`));
      return;
    }
    const b64 = msg.data_b64;
    if (typeof b64 !== 'string' || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
      send(_errorFrame(msg, ERROR_CODES.ENCODING_MISMATCH, '分片 data_b64 不是合法 base64：请发送端检查编码'));
      return;
    }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length === 0 || buf.length > options.maxChunk || buf.length > transfer.chunkSize) {
      send(_errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, `分片长度 ${buf.length} 非法（需 1..${Math.min(options.maxChunk, transfer.chunkSize)}）：请检查 chunk_size`));
      return;
    }
    const offset = Number(msg.offset);
    if (!Number.isInteger(offset) || offset < 0) {
      send(_errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, '分片 offset 缺失或非法：请发送端重新发送分片'));
      return;
    }
    if (offset !== transfer.offset) {
      send(_errorFrame(
        msg,
        ERROR_CODES.OFFSET_MISMATCH,
        `分片 offset ${offset} 与接收进度 ${transfer.offset} 不一致：请从 accepted_offset 续传`,
        {
          expected_offset: transfer.offset,
          accepted_offset: transfer.offset,
          offset,
          size: transfer.size,
          manifest_id: transfer.manifestId,
          path: transfer.path,
        },
      ));
      return;
    }
    if (offset + buf.length > transfer.size) {
      send(_errorFrame(
        msg,
        ERROR_CODES.OFFSET_MISMATCH,
        `分片越过声明大小（offset ${offset} + ${buf.length} > ${transfer.size}）：请检查文件大小与 offset`,
        { expected_offset: transfer.offset, accepted_offset: transfer.offset, offset, size: transfer.size, manifest_id: transfer.manifestId, path: transfer.path },
      ));
      return;
    }
    try {
      fs.writeSync(transfer.fd, buf, 0, buf.length, offset);
    } catch (err) {
      send(_errorFrame(msg, ERROR_CODES.INTERNAL, `写入接收分片失败：${(err && err.message) || '磁盘异常'}，请检查接收目录权限与磁盘空间`));
      return;
    }
    transfer.offset = offset + buf.length;
    transfer.updatedAt = now();
    transfer.lastActivity = now();
    transfer.lastMsg = msg;
    _recomputeReceiverProgress(transfer);
    _saveTransfer(transfer);
    send({
      type: FRAME_TYPES.FILE_ACK,
      direction: options.direction,
      manifest_id: transfer.manifestId,
      path: transfer.path,
      offset: transfer.offset,
      received: transfer.offset,
      size: transfer.size,
      reply_to: msg.msg_id,
      msg_id: _newMsgId('ack'),
    });
  }

  function _notifyObserver(info) {
    if (!options.onComplete) return;
    try { options.onComplete(info); } catch { /* observer must not break transfer */ }
  }

  function _handleComplete(send, context, msg) {
    const { deviceId } = context;
    const pathRes = sanitizeRelativePath(msg.path);
    if (!pathRes.ok) {
      send(_errorFrame(msg, pathRes.code, pathRes.message, { path: msg.path }));
      return;
    }
    const key = _transferKey(deviceId, msg.manifest_id, pathRes.path);
    const transfer = transfers.get(key);
    if (!transfer || (transfer.status !== 'receiving' && transfer.status !== 'completing')) {
      send(_errorFrame(msg, ERROR_CODES.INVALID_STATE, `文件 ${pathRes.path} 当前不可完成（未接收或已结束）：请重新 offer 后续传`));
      return;
    }
    const declaredSize = msg.size === undefined || msg.size === null ? transfer.size : Number(msg.size);
    if (declaredSize !== transfer.size) {
      send(_errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, `complete 大小 ${declaredSize} 与 offer 大小 ${transfer.size} 不一致`));
      return;
    }
    if (transfer.offset !== transfer.size) {
      send(_errorFrame(
        msg,
        ERROR_CODES.OFFSET_MISMATCH,
        `完成前仍有分片未确认：已接收 ${transfer.offset}/${transfer.size} 字节，请从 accepted_offset 续传`,
        {
          expected_offset: transfer.offset,
          accepted_offset: transfer.offset,
          offset: transfer.offset,
          size: transfer.size,
          manifest_id: transfer.manifestId,
          path: transfer.path,
        },
      ));
      return;
    }
    const declaredSha = String(msg.sha256 || transfer.sha256).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(declaredSha)) {
      send(_errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, 'complete 缺少合法的 sha256（需 64 位 hex）'));
      return;
    }
    _closeTransferFd(transfer);
    transfer.status = 'completing';
    transfer.lastActivity = now();
    let actual;
    try {
      actual = _sha256File(transfer.partPath);
    } catch (err) {
      transfer.status = 'receiving';
      transfer.fd = null;
      send(_errorFrame(msg, ERROR_CODES.INTERNAL, `校验和读取失败：${(err && err.message) || '文件不可读'}，请重新发起 offer 续传`));
      return;
    }
    const expected = transfer.sha256 || declaredSha;
    if (actual !== expected || declaredSha !== expected) {
      _safeUnlink(transfer.partPath);
      transfer.status = 'failed';
      transfer.error = {
        code: ERROR_CODES.HASH_MISMATCH,
        message: `sha256 校验失败：期望 ${expected}，实际 ${actual}。已丢弃临时文件，请重新发送该文件`,
        expected,
        actual,
      };
      transfer.updatedAt = now();
      _saveTransfer(transfer);
      send(_errorFrame(
        msg,
        ERROR_CODES.HASH_MISMATCH,
        transfer.error.message,
        { manifest_id: transfer.manifestId, path: transfer.path, expected, actual },
      ));
      _notifyObserver({
        kind: 'manifest',
        ok: false,
        deviceId,
        direction: options.direction,
        manifestId: transfer.manifestId,
        path: transfer.path,
        size: transfer.size,
        error: transfer.error,
      });
      return;
    }
    let finalPath;
    let savedPath;
    try {
      const receivedDir = _deviceReceivedDir(deviceId);
      const target = _resolveInside(receivedDir, transfer.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      finalPath = resolveUniquePath(target, false);
      fs.renameSync(transfer.partPath, finalPath);
      savedPath = path.relative(receivedDir, finalPath).split(path.sep).join('/');
    } catch (err) {
      transfer.status = 'receiving';
      transfer.fd = null;
      send(_errorFrame(msg, ERROR_CODES.INTERNAL, `落盘失败：${(err && err.message) || 'rename 失败'}，请检查接收目录权限与磁盘空间`));
      return;
    }
    transfer.status = 'done';
    transfer.offset = transfer.size;
    transfer.finalPath = finalPath;
    transfer.savedPath = savedPath;
    transfer.updatedAt = now();
    transfer.lastActivity = now();
    transfer.error = null;
    _recomputeReceiverProgress(transfer);
    deviceBytes.set(deviceId, _usedBytes(deviceId) + transfer.size);
    _saveTransfer(transfer);
    send({
      type: FRAME_TYPES.FILE_DONE,
      direction: options.direction,
      manifest_id: transfer.manifestId,
      path: transfer.path,
      size: transfer.size,
      sha256: actual,
      saved_path: savedPath,
      reply_to: msg.msg_id,
      msg_id: _newMsgId('done'),
    });
    // 清单下所有文件都完成时给观察者一次汇总通知（避免目录传输逐文件刷通知）。
    const rec = _getManifest(deviceId, transfer.manifestId);
    const files = rec ? rec.entries.filter((e) => !e.is_dir) : [];
    const allDone = files.length > 0 && files.every((e) => {
      const t = transfers.get(_transferKey(deviceId, transfer.manifestId, e.path));
      return t && t.status === 'done';
    });
    if (allDone) {
      _notifyObserver({
        kind: 'manifest',
        ok: true,
        deviceId,
        direction: options.direction,
        manifestId: transfer.manifestId,
        path: transfer.path,
        size: transfer.size,
        savedPath,
        files: files.length,
        bytes: files.reduce((sum, e) => sum + e.size, 0),
      });
    }
  }

  function _handleCancel(send, context, msg) {
    const { deviceId } = context;
    const manifestId = msg.manifest_id === undefined || msg.manifest_id === null ? '' : String(msg.manifest_id);
    if (!manifestId) return;
    const relRes = msg.path === undefined || msg.path === null ? null : sanitizeRelativePath(msg.path);
    for (const [key, t] of transfers) {
      if (String(t.deviceId) !== String(deviceId) || t.manifestId !== manifestId) continue;
      if (relRes && relRes.ok && t.path !== relRes.path) continue;
      if (t.status !== 'receiving' && t.status !== 'completing') continue;
      _closeTransferFd(t);
      _safeUnlink(t.partPath);
      t.status = 'cancelled';
      t.error = { code: 'CANCELLED', message: msg.reason || '发送端取消了传输' };
      t.updatedAt = now();
      _saveTransfer(t);
      if (key) transfers.set(key, t);
    }
  }

  function handleFrame(context, msg) {
    if (!context || !context.deviceId || typeof context.send !== 'function') {
      return { ok: false, code: ERROR_CODES.VALIDATION_ERROR, message: '缺少设备上下文' };
    }
    if (!_isPlainObject(msg) || typeof msg.type !== 'string') {
      return { ok: false, code: ERROR_CODES.INVALID_JSON, message: '帧格式非法' };
    }
    const { deviceId } = context;
    const reply = (frame) => _safelySend(context.send, frame);
    if (msg.deviceId !== undefined && msg.deviceId !== null && String(msg.deviceId) !== String(deviceId)) {
      reply(_errorFrame(msg, ERROR_CODES.TRANSFER_FORBIDDEN, '帧里的 deviceId 与当前连接身份不一致：请使用已鉴权的设备连接'));
      return { ok: false, code: ERROR_CODES.TRANSFER_FORBIDDEN };
    }
    if (!options.isDeviceAllowed(deviceId)) {
      reply(_errorFrame(msg, ERROR_CODES.TRANSFER_FORBIDDEN, '该设备当前不允许传输文件：请在电脑端启用设备链路文件传输并确认设备已登记'));
      return { ok: false, code: ERROR_CODES.TRANSFER_FORBIDDEN };
    }
    if (msg.type === FRAME_TYPES.ERROR) return { ok: true, ignored: true };
    if (msg.type === FRAME_TYPES.FILE_MANIFEST
      || msg.type === FRAME_TYPES.FILE_OFFER
      || msg.type === FRAME_TYPES.FILE_CHUNK
      || msg.type === FRAME_TYPES.FILE_COMPLETE
      || msg.type === FRAME_TYPES.FILE_CANCEL) {
      if (msg.direction !== options.direction) {
        reply(_errorFrame(
          msg,
          ERROR_CODES.TRANSFER_FORBIDDEN,
          `传输方向不匹配：当前接收通道期望 ${options.direction}，收到 ${msg.direction || '(缺失)'}`,
        ));
        return { ok: false, code: ERROR_CODES.TRANSFER_FORBIDDEN };
      }
    } else if (FILE_FRAME_ROLES[msg.type] === ROLE_RECEIVER) {
      reply(_errorFrame(msg, ERROR_CODES.TRANSFER_FORBIDDEN, `角色不匹配：${msg.type} 是接收方帧，不应发给接收方`));
      return { ok: false, code: ERROR_CODES.TRANSFER_FORBIDDEN };
    } else {
      return { ok: true, ignored: true };
    }

    const seenKey = msg.msg_id ? `${String(deviceId)}\u0000${String(msg.msg_id)}` : null;
    if (seenKey) {
      _pruneSeen();
      const hit = seen.get(seenKey);
      if (hit && hit.expiresAt > now()) {
        for (const frame of hit.frames) reply(frame);
        return { ok: true, duplicate: true };
      }
    }
    const sentFrames = [];
    const send = (frame) => {
      sentFrames.push(frame);
      reply(frame);
    };
    try {
      switch (msg.type) {
        case FRAME_TYPES.FILE_MANIFEST:
          _handleManifest(send, context, msg);
          break;
        case FRAME_TYPES.FILE_OFFER:
          _handleOffer(send, context, msg);
          break;
        case FRAME_TYPES.FILE_CHUNK:
          _handleChunk(send, context, msg);
          break;
        case FRAME_TYPES.FILE_COMPLETE:
          _handleComplete(send, context, msg);
          break;
        case FRAME_TYPES.FILE_CANCEL:
          _handleCancel(send, context, msg);
          break;
        default:
          break;
      }
    } catch (err) {
      const code = (err && err.code) || ERROR_CODES.INTERNAL;
      send(_errorFrame(msg, code, (err && err.message) || '文件接收处理失败'));
    }
    if (seenKey) _rememberFrame(deviceId, msg, sentFrames);
    return { ok: true };
  }

  function sweepIdle() {
    const t = now();
    let timedOut = 0;
    for (const transfer of transfers.values()) {
      if (transfer.status !== 'receiving' && transfer.status !== 'completing') continue;
      if (t - transfer.lastActivity <= options.idleMs) continue;
      _closeTransferFd(transfer);
      transfer.status = 'timeout';
      transfer.error = {
        code: ERROR_CODES.TRANSFER_TIMEOUT,
        message: `传输空闲超过 ${Math.round(options.idleMs / 1000)}s 已中止：可用同一 manifest/path 重新 offer，已写入分片保留在 checkpoint 可续传`,
      };
      transfer.updatedAt = t;
      _saveTransfer(transfer);
      if (transfer.context && typeof transfer.context.send === 'function') {
        _safelySend(transfer.context.send, _errorFrame(
          transfer.lastMsg,
          ERROR_CODES.TRANSFER_TIMEOUT,
          transfer.error.message,
          { manifest_id: transfer.manifestId, path: transfer.path, accepted_offset: transfer.offset, offset: transfer.offset, size: transfer.size },
        ));
      }
      timedOut += 1;
    }
    return timedOut;
  }

  function cleanupExpired() {
    const t = now();
    let removed = 0;
    for (const [key, rec] of manifests) {
      if (rec.status === 'ready' && t - rec.updatedAt > options.jobTtlMs) {
        manifests.delete(key);
        removed += 1;
      }
    }
    for (const [key, transfer] of transfers) {
      if (['done', 'failed', 'cancelled', 'timeout'].includes(transfer.status) && t - transfer.updatedAt > options.jobTtlMs) {
        transfers.delete(key);
        removed += 1;
      }
    }
    return removed;
  }

  function listSummaries() {
    const out = [];
    for (const t of transfers.values()) {
      out.push({
        transferId: t.transferId,
        transfer_id: t.transferId,
        deviceId: t.deviceId,
        direction: options.direction,
        manifestId: t.manifestId,
        path: t.path,
        state: t.status,
        status: t.status,
        bytes: t.size,
        offset: t.offset,
        progress: t.size > 0 ? Math.round(Math.min(1, t.offset / t.size) * 10000) / 10000 : (t.status === 'done' ? 1 : 0),
        saved_path: t.savedPath || null,
        error: t.error || null,
        updatedAt: t.updatedAt,
      });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out.slice(0, 50);
  }

  function getTransfer(transferId) {
    const id = String(transferId || '');
    if (!id) return null;
    let found = null;
    for (const t of transfers.values()) {
      if (t.transferId === id) { found = t; break; }
      if (t.manifestId === id) found = found || t;
    }
    if (!found) return null;
    return {
      transferId: found.transferId,
      transfer_id: found.transferId,
      deviceId: found.deviceId,
      direction: options.direction,
      manifestId: found.manifestId,
      path: found.path,
      state: found.status,
      status: found.status,
      bytes: found.size,
      offset: found.offset,
      progress: found.size > 0 ? Math.min(1, found.offset / found.size) : (found.status === 'done' ? 1 : 0),
      saved_path: found.savedPath || null,
      error: found.error || null,
      updatedAt: found.updatedAt,
    };
  }

  function startTimer() {
    if (!options.autoTimers || timer) return;
    const every = Math.max(25, Math.min(1000, Math.floor(options.idleMs / 4) || 250));
    timer = setInterval(() => {
      try { sweepIdle(); } catch { /* timer must never throw */ }
    }, every);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function close() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    for (const t of transfers.values()) _closeTransferFd(t);
    // checkpoint / .part 保留（断链续传依赖）；只清定时器与句柄。
  }

  startTimer();
  return {
    role: ROLE_RECEIVER,
    direction: options.direction,
    options,
    limits,
    receivedRoot,
    checkpointRoot,
    handleFrame,
    sweepIdle,
    cleanupExpired,
    listSummaries,
    getTransfer,
    close,
    getManifest: _getManifest,
    getDeviceReceivedDir: _deviceReceivedDir,
  };
}

/* ────────────────────────────── sender ────────────────────────────── */

function createSenderRole(rawOptions) {
  const options = _normalizeOptions({ ...rawOptions, role: ROLE_SENDER });
  const limits = {
    maxManifestEntries: options.maxManifestEntries,
    maxManifestBytes: options.maxManifestBytes,
    maxManifestTotalEntries: options.maxManifestTotalEntries,
    maxFileBytes: options.maxFileBytes,
    quotaBytes: options.quotaBytes,
  };
  const now = options.now;
  const outboxRoot = path.join(options.dataDir, 'outbox');
  const checkpointRoot = path.join(options.dataDir, 'checkpoint');

  const jobs = new Map(); // jobId → job
  const jobsByManifest = new Map(); // deviceId\0manifestId → job
  const contexts = new Map(); // deviceId → context (from inbound frames)
  const seenInbound = new Map(); // deviceId\0msg_id → expiresAt
  let timer = null;

  function _jobCheckpointFile(deviceId, jobId) {
    return path.join(checkpointRoot, _safeSegment(deviceId), `tx-job-${_safeSegment(jobId)}.json`);
  }

  function _jobSummary(job) {
    const items = job.items.map((item) => ({
      path: item.path,
      size: item.size,
      is_dir: item.is_dir === true,
      state: item.state,
      status: item.state,
      offset: item.offset || 0,
      progress: item.size > 0 ? Math.round(Math.min(1, (item.offset || 0) / item.size) * 10000) / 10000 : (item.state === 'done' ? 1 : 0),
      sha256: item.sha256 || null,
      saved_path: item.savedPath || null,
      transferId: item.transferId,
      error: item.error || null,
    }));
    const progress = job.totalBytes > 0
      ? Math.round(Math.min(1, job.offset / job.totalBytes) * 10000) / 10000
      : (['complete'].includes(job.state) ? 1 : 0);
    return {
      jobId: job.jobId,
      job_id: job.jobId,
      transferId: job.jobId,
      transfer_id: job.jobId,
      manifestId: job.manifestId,
      manifest_id: job.manifestId,
      deviceId: job.deviceId,
      direction: job.direction,
      state: job.state,
      status: job.state,
      entries: job.totalEntries,
      total_entries: job.totalEntries,
      total_bytes: job.totalBytes,
      bytes: job.totalBytes,
      offset: job.offset,
      progress,
      progress_percent: Math.round(progress * 100),
      page_count: job.pageCount,
      pages_acked: job.pagesAcked,
      pages_queued: job.pagesQueued,
      pages_sent: job.pagesSent,
      error: job.error || null,
      items,
      created_at: job.createdAt,
      updated_at: job.updatedAt,
      updatedAt: job.updatedAt,
    };
  }

  function _persistJob(job) {
    const data = {
      kind: 'job',
      jobId: job.jobId,
      manifestId: job.manifestId,
      deviceId: job.deviceId,
      direction: job.direction,
      state: job.state,
      pageCount: job.pageCount,
      totalEntries: job.totalEntries,
      totalBytes: job.totalBytes,
      pagesAcked: job.pagesAcked,
      pagesQueued: job.pagesQueued,
      pagesSent: job.pagesSent,
      offset: job.offset,
      error: job.error || null,
      items: job.items.map((item) => ({
        path: item.path,
        size: item.size,
        is_dir: item.is_dir === true,
        state: item.state,
        offset: item.offset || 0,
        sha256: item.sha256 || null,
        savedPath: item.savedPath || null,
        error: item.error || null,
      })),
      updatedAt: job.updatedAt,
    };
    try { _atomicWriteJson(_jobCheckpointFile(job.deviceId, job.jobId), data); } catch { /* best effort */ }
  }

  function _deliver(deviceId, frame, context) {
    const ctx = context || contexts.get(String(deviceId)) || null;
    if (ctx && String(ctx.deviceId) === String(deviceId) && typeof ctx.send === 'function') {
      try { return ctx.send(frame) !== false; } catch { return false; }
    }
    if (options.sendFrame) {
      try { return options.sendFrame(String(deviceId), frame) !== false; } catch { return false; }
    }
    return false;
  }

  function _newItem(job, entry, source = {}) {
    const transferId = `${_safeSegment(job.jobId).slice(0, 36)}-${_sha256Hex(entry.path).slice(0, 12)}`;
    return {
      path: entry.path,
      size: entry.size,
      is_dir: entry.is_dir === true,
      sha256: entry.sha256 || null,
      state: entry.is_dir === true ? 'done' : (source.state || 'pending'),
      offset: 0,
      acked: 0,
      sentOffset: 0,
      inFlight: [],
      chunkSize: Math.min(options.chunkSize, options.maxChunk),
      sourcePath: source.localPath || null,
      buffer: source.buffer || null,
      fd: null,
      offerMsgId: null,
      completeMsgId: null,
      savedPath: null,
      error: null,
      transferId,
      createdAt: now(),
      updatedAt: now(),
      lastActivity: now(),
    };
  }

  function _newJob(spec) {
    return {
      jobId: spec.jobId,
      manifestId: spec.manifestId,
      deviceId: spec.deviceId,
      direction: options.direction,
      state: 'manifest',
      pageCount: spec.pageCount,
      totalEntries: spec.totalEntries,
      totalBytes: spec.totalBytes,
      pagesAcked: 0,
      pagesQueued: 0,
      pagesSent: 0,
      awaitingPage: null,
      awaitingMsgId: null,
      awaitingPayload: null,
      pageQueue: new Map(),
      items: [],
      itemsByPath: new Map(),
      offset: 0,
      progress: 0,
      error: null,
      autoOffer: spec.autoOffer === true,
      manifestReady: false,
      createdAt: now(),
      updatedAt: now(),
    };
  }

  function _recomputeJobProgress(job) {
    let offset = 0;
    let allTerminal = job.items.length > 0;
    for (const item of job.items) {
      if (item.state === 'done') offset += item.size;
      else offset += item.acked || 0;
      if (!['done', 'failed', 'cancelled'].includes(item.state)) allTerminal = false;
    }
    job.offset = offset;
    if (job.totalBytes > 0) job.progress = Math.round(Math.min(1, offset / job.totalBytes) * 10000) / 10000;
    else job.progress = allTerminal && job.state === 'complete' ? 1 : 0;
  }

  function _refreshJobState(job) {
    if (job.state === 'complete' || job.state === 'partial' || job.state === 'cancelled') return;
    if (!job.manifestReady) return;
    if (job.state === 'manifest' && job.error && job.error.phase === 'manifest') return;
    if (job.error && job.error.phase === 'manifest') return;
    const items = job.items;
    const active = items.some((i) => ['offered', 'receiving', 'completing'].includes(i.state));
    if (active) {
      job.state = 'transferring';
      return;
    }
    if (items.length === 0) {
      job.state = 'complete';
      job.progress = 1;
      return;
    }
    const terminal = items.every((i) => ['done', 'failed', 'cancelled'].includes(i.state));
    if (terminal) {
      const failed = items.filter((i) => i.state === 'failed').length;
      const done = items.filter((i) => i.state === 'done').length;
      if (failed === 0) {
        job.state = 'complete';
        job.error = null;
      } else if (done > 0) {
        job.state = 'partial';
        if (!job.error || job.error.phase === 'item-tmp') {
          job.error = { code: 'PARTIAL_FAILED', message: `部分条目失败：${failed}/${items.length} 个条目未成功，请重试失败项` };
        }
      } else {
        job.state = 'failed';
        if (!job.error) job.error = { code: 'TRANSFER_FAILED', message: `全部 ${items.length} 个条目传输失败，请检查手机连接与存储后重试` };
      }
      return;
    }
    if (items.some((i) => ['uploaded', 'done', 'failed', 'cancelled'].includes(i.state))) {
      job.state = 'transferring';
      return;
    }
    if (job.manifestReady && items.every((i) => i.state === 'pending')) {
      job.state = 'ready';
    }
  }

  function _notifyObserver(info) {
    if (!options.onComplete) return;
    try { options.onComplete(info); } catch { /* observer must not break transfer */ }
  }

  function _failJob(job, code, message, phase, details) {
    job.state = phase === 'manifest' ? 'failed' : job.state;
    job.error = { code, message, ...(details ? { details } : {}), ...(phase === 'manifest' ? { phase: 'manifest' } : {}) };
    job.updatedAt = now();
    _persistJob(job);
  }

  function _failItem(job, item, code, message, details) {
    if (item.fd !== null && item.fd !== undefined) {
      try { fs.closeSync(item.fd); } catch { /* already closed */ }
      item.fd = null;
    }
    item.state = 'failed';
    item.error = { code, message, ...(details ? { details } : {}) };
    item.inFlight = [];
    item.updatedAt = now();
    item.lastActivity = now();
    job.updatedAt = now();
    if (!job.error) job.error = { code, message };
    _recomputeJobProgress(job);
    _refreshJobState(job);
    _persistJob(job);
    _notifyObserver({
      kind: 'item',
      ok: false,
      deviceId: job.deviceId,
      direction: options.direction,
      manifestId: job.manifestId,
      jobId: job.jobId,
      path: item.path,
      size: item.size,
      error: item.error,
    });
  }

  function _advanceManifest(job, context) {
    if (job.state === 'failed' || job.state === 'complete' || job.state === 'partial' || job.state === 'cancelled') {
      return { ok: false, code: job.error && job.error.code };
    }
    if (job.awaitingPage) return { ok: true, waiting: true };
    const nextPage = job.pagesSent + 1;
    if (nextPage > job.pageCount) {
      if (job.pagesAcked >= job.pageCount && !job.manifestReady) {
        job.manifestReady = true;
        job.state = 'ready';
        job.updatedAt = now();
        _persistJob(job);
        if (job.autoOffer) _startNextItem(job, context);
        return { ok: true, ready: true };
      }
      return { ok: true, waitingForPages: true };
    }
    const payload = job.pageQueue.get(nextPage);
    if (!payload) return { ok: true, waitingForPage: nextPage };
    if (!payload.msg_id) payload.msg_id = _newMsgId('manifest');
    const frame = {
      type: FRAME_TYPES.FILE_MANIFEST,
      direction: job.direction,
      manifest_id: job.manifestId,
      page: nextPage,
      page_count: job.pageCount,
      total_entries: job.totalEntries,
      total_bytes: job.totalBytes,
      entries: payload.entries,
      final: nextPage === job.pageCount,
      msg_id: payload.msg_id,
    };
    if (!_deliver(job.deviceId, frame, context)) {
      _failJob(job, ERROR_CODES.DEVICE_NOT_CONNECTED, '目标设备不在线：请确认手机已连接出向链路后重试', 'manifest');
      return { ok: false, offline: true, code: ERROR_CODES.DEVICE_NOT_CONNECTED };
    }
    payload.sent = true;
    job.pagesSent = nextPage;
    job.awaitingPage = nextPage;
    job.awaitingMsgId = frame.msg_id;
    job.awaitingPayload = payload;
    job.updatedAt = now();
    _persistJob(job);
    return { ok: true, sent: true, page: nextPage };
  }

  function _findJob(deviceId, manifestId) {
    return jobsByManifest.get(_manifestKey(deviceId, manifestId)) || null;
  }

  function _findJobByMessage(msg, deviceId) {
    const replyTo = msg && msg.reply_to ? String(msg.reply_to) : '';
    if (replyTo) {
      for (const job of jobs.values()) {
        if (deviceId && String(job.deviceId) !== String(deviceId)) continue;
        if (job.awaitingMsgId && job.awaitingMsgId === replyTo) return { job, item: null, kind: 'manifest' };
        for (const item of job.items) {
          if (item.offerMsgId === replyTo) return { job, item, kind: 'offer' };
          if (item.completeMsgId === replyTo) return { job, item, kind: 'complete' };
          if (item.inFlight.some((f) => f.msg_id === replyTo)) return { job, item, kind: 'chunk' };
        }
      }
    }
    const details = msg && _isPlainObject(msg.details) ? msg.details : {};
    if (details.manifest_id !== undefined) {
      const job = deviceId ? _findJob(deviceId, String(details.manifest_id)) : null;
      if (job) {
        const item = details.path ? job.itemsByPath.get(String(details.path)) || null : null;
        return { job, item, kind: item ? 'item' : 'manifest' };
      }
    }
    return null;
  }

  function _sendComplete(job, item) {
    const frame = {
      type: FRAME_TYPES.FILE_COMPLETE,
      direction: job.direction,
      manifest_id: job.manifestId,
      path: item.path,
      size: item.size,
      sha256: item.sha256,
      msg_id: _newMsgId('complete'),
    };
    if (!_deliver(job.deviceId, frame, null)) {
      _failItem(job, item, ERROR_CODES.DEVICE_NOT_CONNECTED, '目标设备连接已断开：请等待手机重连后重试（已接收字节保留在 checkpoint，可续传）');
      return false;
    }
    item.state = 'completing';
    item.completeMsgId = frame.msg_id;
    item.lastActivity = now();
    item.updatedAt = now();
    job.updatedAt = now();
    _recomputeJobProgress(job);
    _refreshJobState(job);
    _persistJob(job);
    return true;
  }

  function _pumpChunks(job, item, context) {
    if (item.state !== 'receiving') return;
    while (item.inFlight.length < CHUNK_WINDOW && item.sentOffset < item.size) {
      const remaining = item.size - item.sentOffset;
      const len = Math.min(item.chunkSize || options.chunkSize, remaining);
      let buf;
      try {
        if (item.buffer) {
          buf = item.buffer.subarray(item.sentOffset, item.sentOffset + len);
        } else {
          if (item.fd === null || item.fd === undefined) item.fd = fs.openSync(item.sourcePath, 'r');
          buf = Buffer.allocUnsafe(len);
          const read = fs.readSync(item.fd, buf, 0, len, item.sentOffset);
          if (read !== len) {
            _failItem(job, item, ERROR_CODES.VALIDATION_ERROR, `读取源文件在 offset ${item.sentOffset} 处提前结束（期望 ${len} 字节）：文件可能已被修改，请重试`);
            return;
          }
        }
      } catch (err) {
        _failItem(job, item, ERROR_CODES.VALIDATION_ERROR, `读取源文件失败：${(err && err.message) || '不可读'}，请检查文件权限后重试`);
        return;
      }
      const offset = item.sentOffset;
      const frame = {
        type: FRAME_TYPES.FILE_CHUNK,
        direction: job.direction,
        manifest_id: job.manifestId,
        path: item.path,
        offset,
        data_b64: buf.toString('base64'),
        msg_id: _newMsgId('chunk'),
      };
      if (!_deliver(job.deviceId, frame, context)) {
        _failItem(job, item, ERROR_CODES.DEVICE_NOT_CONNECTED, '目标设备连接已断开：请等待手机重连后重试（已确认分片保留在 checkpoint，可续传）');
        return;
      }
      item.inFlight.push({ offset, length: len, msg_id: frame.msg_id });
      item.sentOffset += len;
      item.lastActivity = now();
    }
    if (item.size === 0 && item.inFlight.length === 0 && item.state === 'receiving') {
      _sendComplete(job, item);
    }
  }

  function _offerItem(job, item, context) {
    if (item.is_dir) {
      item.state = 'done';
      return true;
    }
    let size = item.size;
    let sha256 = item.sha256;
    try {
      if (!sha256) {
        if (item.buffer) sha256 = crypto.createHash('sha256').update(item.buffer).digest('hex');
        else {
          const stat = fs.statSync(item.sourcePath);
          size = stat.size;
          sha256 = _sha256File(item.sourcePath);
        }
      }
    } catch (err) {
      _failItem(job, item, ERROR_CODES.VALIDATION_ERROR, `读取源文件失败：${(err && err.message) || '不可读'}，请检查文件路径后重试`);
      return false;
    }
    sha256 = String(sha256).toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      _failItem(job, item, ERROR_CODES.VALIDATION_ERROR, '源文件缺少合法的 sha256，无法发起传输');
      return false;
    }
    if (size > options.maxFileBytes) {
      _failItem(job, item, ERROR_CODES.MANIFEST_TOO_LARGE, `文件大小 ${size} 超过单文件上限 ${options.maxFileBytes}：请分段或压缩后重试`);
      return false;
    }
    const chunkSize = Math.min(options.chunkSize, options.maxChunk);
    const frame = {
      type: FRAME_TYPES.FILE_OFFER,
      direction: job.direction,
      manifest_id: job.manifestId,
      path: item.path,
      size,
      sha256,
      chunk_size: chunkSize,
      msg_id: _newMsgId('offer'),
    };
    if (!_deliver(job.deviceId, frame, context)) {
      _failItem(job, item, ERROR_CODES.DEVICE_NOT_CONNECTED, '目标设备不在线：请确认手机已连接出向链路后重试');
      return false;
    }
    item.size = size;
    item.sha256 = sha256;
    item.chunkSize = chunkSize;
    item.state = 'offered';
    item.offerMsgId = frame.msg_id;
    item.offset = 0;
    item.acked = 0;
    item.sentOffset = 0;
    item.inFlight = [];
    item.error = null;
    item.lastActivity = now();
    item.updatedAt = now();
    job.state = 'transferring';
    job.updatedAt = now();
    _recomputeJobProgress(job);
    _persistJob(job);
    return true;
  }

  function _startNextItem(job, context) {
    if (!job.manifestReady) return false;
    const busy = job.items.some((i) => ['offered', 'receiving', 'completing'].includes(i.state));
    if (busy) return false;
    const next = job.items.find((i) => i.state === 'uploaded');
    if (!next) {
      _refreshJobState(job);
      return false;
    }
    const offered = _offerItem(job, next, context);
    if (!offered) _startNextItem(job, context);
    return offered;
  }

  function _handleManifestAck(msg, context) {
    const { deviceId } = context;
    const manifestId = msg.manifest_id === undefined || msg.manifest_id === null ? '' : String(msg.manifest_id).trim();
    const job = _findJob(deviceId, manifestId);
    if (!job) {
      _safelySend(context.send, _errorFrame(msg, ERROR_CODES.NOT_FOUND, `找不到对应的出站清单任务（manifest_id=${manifestId}）：可能已过期或不属于当前设备`));
      return;
    }
    if (job.state === 'failed' && job.error && job.error.phase === 'manifest') return;
    const page = Number(msg.page);
    if (!Number.isInteger(page) || page < 1 || page > job.pageCount) {
      _safelySend(context.send, _errorFrame(msg, ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, 'manifest:ack 页号非法'));
      return;
    }
    const payload = job.pageQueue.get(page);
    if (!payload) {
      _safelySend(context.send, _errorFrame(msg, ERROR_CODES.INVALID_STATE, `提前确认尚未提交的清单页：第 ${page}/${job.pageCount} 页`));
      return;
    }
    if (payload.acked) return;
    if (job.awaitingPage !== page) {
      _safelySend(context.send, _errorFrame(
        msg,
        ERROR_CODES.FILE_MANIFEST_PAGE_INVALID,
        `清单确认顺序错误：期望第 ${job.awaitingPage || job.pagesSent + 1} 页，收到第 ${page} 页`,
        { expected_page: job.awaitingPage || job.pagesSent + 1, page },
      ));
      return;
    }
    if (msg.accepted === false) {
      _failJob(job, ERROR_CODES.INVALID_STATE, '接收方未接受该清单页：请检查手机端文件传输权限与存储空间后重试', 'manifest');
      return;
    }
    payload.acked = true;
    job.pagesAcked += 1;
    job.awaitingPage = null;
    job.awaitingMsgId = null;
    job.awaitingPayload = null;
    job.updatedAt = now();
    _advanceManifest(job, context);
  }

  function _handleAccept(msg, context) {
    const job = _findJob(context.deviceId, msg.manifest_id);
    const pathRes = sanitizeRelativePath(msg.path);
    if (!pathRes.ok) {
      _safelySend(context.send, _errorFrame(msg, pathRes.code, pathRes.message));
      return;
    }
    const item = job ? job.itemsByPath.get(pathRes.path) : null;
    if (!job || !item) {
      _safelySend(context.send, _errorFrame(msg, ERROR_CODES.NOT_FOUND, `accept 指向不存在的条目：${pathRes.path}`));
      return;
    }
    if (item.state !== 'offered') {
      if (item.state === 'receiving' || item.state === 'completing' || item.state === 'done') return;
      _safelySend(context.send, _errorFrame(msg, ERROR_CODES.INVALID_STATE, `条目 ${pathRes.path} 当前不在 offer 状态（${item.state}）`));
      return;
    }
    const offset = Number(msg.offset);
    if (!Number.isInteger(offset) || offset < 0 || offset > item.size) {
      _failItem(job, item, ERROR_CODES.OFFSET_MISMATCH, `accept offset ${msg.offset} 非法（文件大小 ${item.size}）：请重试`);
      return;
    }
    if (!item.buffer) {
      try {
        const stat = fs.statSync(item.sourcePath);
        if (stat.size !== item.size) {
          _failItem(job, item, ERROR_CODES.VALIDATION_ERROR, `源文件大小已变化（${stat.size} !== ${item.size}）：请重新发起传输`);
          return;
        }
        item.fd = fs.openSync(item.sourcePath, 'r');
      } catch (err) {
        _failItem(job, item, ERROR_CODES.VALIDATION_ERROR, `打开源文件失败：${(err && err.message) || '不可读'}，请检查文件权限后重试`);
        return;
      }
    }
    item.state = 'receiving';
    item.offset = offset;
    item.acked = offset;
    item.sentOffset = offset;
    item.inFlight = [];
    item.lastActivity = now();
    item.updatedAt = now();
    job.state = 'transferring';
    job.updatedAt = now();
    _recomputeJobProgress(job);
    _persistJob(job);
    _pumpChunks(job, item, context);
  }

  function _handleAck(msg, context) {
    const job = _findJob(context.deviceId, msg.manifest_id);
    const pathRes = sanitizeRelativePath(msg.path);
    if (!pathRes.ok) return;
    const item = job ? job.itemsByPath.get(pathRes.path) : null;
    if (!job || !item) return;
    if (item.state !== 'receiving') return;
    const offset = Number(msg.offset);
    if (!Number.isInteger(offset) || offset < 0 || offset > item.size) {
      _safelySend(context.send, _errorFrame(msg, ERROR_CODES.VALIDATION_ERROR, `file:ack offset ${msg.offset} 非法（文件大小 ${item.size}）`));
      return;
    }
    if (offset <= item.acked) return;
    if (offset > item.sentOffset) {
      _safelySend(context.send, _errorFrame(msg, ERROR_CODES.INVALID_STATE, `file:ack offset ${offset} 超过已发送字节 ${item.sentOffset}：请核对接收端进度`));
      return;
    }
    item.acked = offset;
    item.offset = offset;
    item.inFlight = item.inFlight.filter((f) => f.offset + f.length > offset);
    item.lastActivity = now();
    item.updatedAt = now();
    job.updatedAt = now();
    _recomputeJobProgress(job);
    if (item.acked >= item.size) {
      _sendComplete(job, item);
      return;
    }
    _pumpChunks(job, item, context);
    item._acksSincePersist = (item._acksSincePersist || 0) + 1;
    if (item._acksSincePersist >= HEARTBEAT_HASH_ACKS) {
      item._acksSincePersist = 0;
      _persistJob(job);
    }
  }

  function _handleReject(msg, context) {
    const job = _findJob(context.deviceId, msg.manifest_id);
    const pathRes = sanitizeRelativePath(msg.path);
    const item = job && pathRes.ok ? job.itemsByPath.get(pathRes.path) : null;
    if (!job || !item) return;
    const code = String(msg.code || ERROR_CODES.TRANSFER_FORBIDDEN).toUpperCase();
    const reason = msg.reason ? `（${msg.reason}）` : '';
    _failItem(
      job,
      item,
      code,
      `${msg.message || '接收方拒绝了文件传输'}${reason}：请检查手机端存储空间、并发上限或权限后重试`,
      { manifest_id: msg.manifest_id, path: item.path, reason: msg.reason || null },
    );
    if (job.autoOffer) _startNextItem(job, context);
  }

  function _handleDone(msg, context) {
    const job = _findJob(context.deviceId, msg.manifest_id);
    const pathRes = sanitizeRelativePath(msg.path);
    const item = job && pathRes.ok ? job.itemsByPath.get(pathRes.path) : null;
    if (!job || !item) {
      _safelySend(context.send, _errorFrame(msg, ERROR_CODES.NOT_FOUND, `file:done 指向不存在的条目：${msg.path}`));
      return;
    }
    if (item.state === 'done') return;
    if (item.fd !== null && item.fd !== undefined) {
      try { fs.closeSync(item.fd); } catch { /* already closed */ }
      item.fd = null;
    }
    item.state = 'done';
    item.offset = item.size;
    item.acked = item.size;
    item.sentOffset = item.size;
    item.inFlight = [];
    item.savedPath = msg.saved_path || msg.path || item.path;
    item.error = null;
    item.lastActivity = now();
    item.updatedAt = now();
    job.updatedAt = now();
    _recomputeJobProgress(job);
    _refreshJobState(job);
    _persistJob(job);
    _notifyObserver({
      kind: 'item',
      ok: true,
      deviceId: job.deviceId,
      direction: options.direction,
      manifestId: job.manifestId,
      jobId: job.jobId,
      path: item.path,
      size: item.size,
      sha256: item.sha256,
      savedPath: item.savedPath,
    });
    if (job.autoOffer) _startNextItem(job, context);
    if (['complete', 'partial', 'failed'].includes(job.state)) {
      _notifyObserver({
        kind: 'job',
        ok: job.state === 'complete',
        deviceId: job.deviceId,
        direction: options.direction,
        manifestId: job.manifestId,
        jobId: job.jobId,
        state: job.state,
        entries: job.items.length,
        bytes: job.totalBytes,
        error: job.error || null,
      });
    }
  }

  function _handleErrorFrame(msg, context) {
    const found = _findJobByMessage(msg, context.deviceId);
    if (!found) return false;
    const { job, item, kind } = found;
    const code = String(msg.code || ERROR_CODES.INTERNAL).toUpperCase();
    const message = msg.message || '传输请求失败';
    if (kind === 'manifest' || !item) {
      _failJob(job, code, `${message}：请检查清单大小/分页后重新上传`, 'manifest', msg.details || null);
      return true;
    }
    if (code === ERROR_CODES.OFFSET_MISMATCH && item.state === 'receiving') {
      const details = _isPlainObject(msg.details) ? msg.details : {};
      let accepted = Number(details.accepted_offset !== undefined ? details.accepted_offset : details.expected_offset);
      if (!Number.isFinite(accepted) || accepted < 0 || accepted > item.size) accepted = item.acked;
      item.acked = accepted;
      item.offset = accepted;
      item.sentOffset = accepted;
      item.inFlight = [];
      item.lastActivity = now();
      item.updatedAt = now();
      job.updatedAt = now();
      _recomputeJobProgress(job);
      _persistJob(job);
      _pumpChunks(job, item, context);
      return true;
    }
    if (code === ERROR_CODES.HASH_MISMATCH) {
      _failItem(job, item, code, `${message}：请重新发送该文件`, msg.details || null);
    } else {
      _failItem(job, item, code, message, { ...(msg.details || {}) });
    }
    if (job.autoOffer) _startNextItem(job, context);
    if (['complete', 'partial', 'failed'].includes(job.state)) {
      _notifyObserver({
        kind: 'job',
        ok: job.state === 'complete',
        deviceId: job.deviceId,
        direction: options.direction,
        manifestId: job.manifestId,
        jobId: job.jobId,
        state: job.state,
        entries: job.items.length,
        bytes: job.totalBytes,
        error: job.error || null,
      });
    }
    return true;
  }

  function _markInboundSeen(context, msg) {
    if (!msg || !msg.msg_id) return false;
    const key = `${String(context.deviceId)}\u0000${String(msg.msg_id)}`;
    const t = now();
    for (const [k, expiresAt] of seenInbound) {
      if (expiresAt <= t) seenInbound.delete(k);
      else break;
    }
    const hit = seenInbound.get(key);
    if (hit && hit > t) return true;
    seenInbound.set(key, t + IDEMPOTENCY_TTL_MS);
    while (seenInbound.size > IDEMPOTENCY_CAPACITY) {
      const first = seenInbound.keys().next().value;
      if (first === undefined) break;
      seenInbound.delete(first);
    }
    return false;
  }

  function handleFrame(context, msg) {
    if (!context || !context.deviceId || typeof context.send !== 'function') {
      return { ok: false, code: ERROR_CODES.VALIDATION_ERROR, message: '缺少设备上下文' };
    }
    if (!_isPlainObject(msg) || typeof msg.type !== 'string') {
      return { ok: false, code: ERROR_CODES.INVALID_JSON, message: '帧格式非法' };
    }
    const send = (frame) => _safelySend(context.send, frame);
    const { deviceId } = context;
    contexts.set(String(deviceId), context);
    if (msg.deviceId !== undefined && msg.deviceId !== null && String(msg.deviceId) !== String(deviceId)) {
      send(_errorFrame(msg, ERROR_CODES.TRANSFER_FORBIDDEN, '帧里的 deviceId 与当前连接身份不一致：请使用已鉴权的设备连接'));
      return { ok: false, code: ERROR_CODES.TRANSFER_FORBIDDEN };
    }
    if (!options.isDeviceAllowed(deviceId)) {
      send(_errorFrame(msg, ERROR_CODES.TRANSFER_FORBIDDEN, '该设备当前不允许传输文件：请在电脑端启用设备链路文件传输并确认设备已登记'));
      return { ok: false, code: ERROR_CODES.TRANSFER_FORBIDDEN };
    }
    if (msg.type === FRAME_TYPES.ERROR) {
      if (_markInboundSeen(context, msg)) return { ok: true, duplicate: true };
      const handled = _handleErrorFrame(msg, context);
      return { ok: handled, handled };
    }
    if (msg.type === FRAME_TYPES.FILE_MANIFEST_ACK
      || msg.type === FRAME_TYPES.FILE_ACCEPT
      || msg.type === FRAME_TYPES.FILE_REJECT
      || msg.type === FRAME_TYPES.FILE_ACK
      || msg.type === FRAME_TYPES.FILE_DONE
      || msg.type === FRAME_TYPES.FILE_CANCEL) {
      if (msg.direction !== options.direction) {
        send(_errorFrame(
          msg,
          ERROR_CODES.TRANSFER_FORBIDDEN,
          `传输方向不匹配：当前发送通道期望 ${options.direction}，收到 ${msg.direction || '(缺失)'}`,
        ));
        return { ok: false, code: ERROR_CODES.TRANSFER_FORBIDDEN };
      }
    } else if (FILE_FRAME_ROLES[msg.type] === ROLE_SENDER) {
      send(_errorFrame(msg, ERROR_CODES.TRANSFER_FORBIDDEN, `角色不匹配：${msg.type} 是发送方帧，不应发回发送方`));
      return { ok: false, code: ERROR_CODES.TRANSFER_FORBIDDEN };
    } else {
      return { ok: true, ignored: true };
    }
    if (_markInboundSeen(context, msg)) return { ok: true, duplicate: true };
    try {
      switch (msg.type) {
        case FRAME_TYPES.FILE_MANIFEST_ACK:
          _handleManifestAck(msg, context);
          break;
        case FRAME_TYPES.FILE_ACCEPT:
          _handleAccept(msg, context);
          break;
        case FRAME_TYPES.FILE_REJECT:
          _handleReject(msg, context);
          break;
        case FRAME_TYPES.FILE_ACK:
          _handleAck(msg, context);
          break;
        case FRAME_TYPES.FILE_DONE:
          _handleDone(msg, context);
          break;
        case FRAME_TYPES.FILE_CANCEL: {
          const job = _findJob(deviceId, msg.manifest_id);
          const pathRes = msg.path ? sanitizeRelativePath(msg.path) : null;
          const item = job && pathRes && pathRes.ok ? job.itemsByPath.get(pathRes.path) : null;
          if (job && item) _failItem(job, item, 'CANCELLED', msg.reason || '接收方取消了传输：请重试');
          break;
        }
        default:
          break;
      }
    } catch (err) {
      send(_errorFrame(msg, (err && err.code) || ERROR_CODES.INTERNAL, (err && err.message) || '文件发送处理失败'));
    }
    return { ok: true };
  }

  function sendFiles(deviceId, files, opts = {}) {
    const dev = String(deviceId || '').trim();
    if (!dev) return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: 'deviceId 必填：请指定目标设备' };
    if (!options.isDeviceAllowed(dev)) {
      return {
        ok: false,
        statusCode: 403,
        code: ERROR_CODES.TRANSFER_FORBIDDEN,
        message: '该设备当前不允许传输文件：请在电脑端启用设备链路文件传输并确认设备已登记',
      };
    }
    const manifestId = String(opts.manifestId || opts.manifest_id || opts.jobId || `m-${crypto.randomBytes(6).toString('hex')}`).trim();
    const jobId = String(opts.jobId || opts.job_id || manifestId).trim();
    const list = Array.isArray(files) ? files : [];
    const manifestEntries = [];
    const sources = new Map();
    for (const raw of list) {
      if (!_isPlainObject(raw)) return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: '文件条目必须是对象' };
      const pathRes = sanitizeRelativePath(raw.path);
      if (!pathRes.ok) return { ok: false, statusCode: 400, code: pathRes.code, message: pathRes.message };
      if (raw.is_dir === true) {
        manifestEntries.push({ path: pathRes.path, size: 0, is_dir: true });
        continue;
      }
      let size = raw.size;
      let sha256 = raw.sha256 ? String(raw.sha256).toLowerCase() : null;
      if (raw.buffer !== undefined && raw.buffer !== null) {
        const buf = Buffer.isBuffer(raw.buffer) ? raw.buffer : Buffer.from(raw.buffer);
        size = buf.length;
        if (!sha256) sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        sources.set(pathRes.path, { buffer: buf, sha256 });
      } else if (raw.localPath) {
        try {
          const stat = fs.statSync(raw.localPath);
          if (!stat.isFile()) return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: `源路径不是文件：${raw.localPath}` };
          size = stat.size;
        } catch (err) {
          return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: `源文件不可读：${raw.localPath}（${(err && err.message) || '不存在'}）` };
        }
        if (sha256 && !/^[a-f0-9]{64}$/.test(sha256)) return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: 'sha256 格式非法' };
        sources.set(pathRes.path, { localPath: raw.localPath, sha256 });
      } else {
        return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: `条目 ${pathRes.path} 缺少源文件或 buffer` };
      }
      manifestEntries.push({ path: pathRes.path, size: Number(size), is_dir: false });
    }
    const built = buildManifestPages(manifestEntries, {
      manifestId,
      direction: options.direction,
      maxEntries: options.maxManifestEntries,
      maxBytes: options.maxManifestBytes,
      maxTotalEntries: options.maxManifestTotalEntries,
      quotaBytes: options.quotaBytes,
      maxFileBytes: options.maxFileBytes,
    });
    if (!built.ok) return { ok: false, statusCode: 400, code: built.code, message: built.message };
    cleanupExpired();
    if (jobs.has(jobId)) return { ok: false, statusCode: 409, code: ERROR_CODES.IDEMPOTENCY_CONFLICT, message: `jobId ${jobId} 已存在：请换一个 jobId 重试` };
    const job = _newJob({
      jobId,
      manifestId,
      deviceId: dev,
      pageCount: built.page_count,
      totalEntries: built.total_entries,
      totalBytes: built.total_bytes,
      autoOffer: opts.autoOffer !== false,
    });
    for (const pageFrame of built.pages) {
      job.pageQueue.set(pageFrame.page, {
        entries: pageFrame.entries,
        msg_id: null,
        sent: false,
        acked: false,
      });
    }
    job.pagesQueued = job.pageQueue.size;
    for (const entry of manifestEntries) {
      const src = sources.get(entry.path) || {};
      const item = _newItem(job, entry, {
        state: entry.is_dir ? 'done' : 'uploaded',
        localPath: src.localPath || null,
        buffer: src.buffer || null,
      });
      if (src.sha256) item.sha256 = src.sha256;
      job.items.push(item);
      job.itemsByPath.set(entry.path, item);
    }
    jobs.set(jobId, job);
    jobsByManifest.set(_manifestKey(dev, manifestId), job);
    const adv = _advanceManifest(job, null);
    if (!adv.ok) {
      jobs.delete(jobId);
      if (jobsByManifest.get(_manifestKey(dev, manifestId)) === job) jobsByManifest.delete(_manifestKey(dev, manifestId));
      return { ok: false, statusCode: 404, code: adv.code || ERROR_CODES.DEVICE_NOT_CONNECTED, message: '目标设备不在线：请确认手机已连接出向链路后重试' };
    }
    return { ok: true, statusCode: 200, jobId, manifestId, page_count: built.page_count, entries: built.total_entries, bytes: built.total_bytes };
  }

  function sendFile(deviceId, file, opts = {}) {
    const raw = _isPlainObject(file) ? { ...file } : {};
    if (!raw.path) {
      if (raw.localPath) raw.path = path.basename(String(raw.localPath));
      else raw.path = 'file.bin';
    }
    return sendFiles(deviceId, [raw], opts);
  }

  function submitAdminManifestPage(input = {}) {
    cleanupExpired();
    const payload = _isPlainObject(input) ? input : {};
    const deviceId = String(payload.deviceId || '').trim();
    if (!deviceId) {
      return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: 'deviceId 必填：请在请求中指定目标设备' };
    }
    if (!options.isDeviceAllowed(deviceId)) {
      return {
        ok: false,
        statusCode: 403,
        code: ERROR_CODES.TRANSFER_FORBIDDEN,
        message: '该设备当前不允许传输文件：请在电脑端启用设备链路文件传输并确认设备已登记',
      };
    }
    const direction = String(payload.direction || options.direction);
    if (direction !== options.direction) {
      return {
        ok: false,
        statusCode: 400,
        code: ERROR_CODES.TRANSFER_FORBIDDEN,
        message: `清单方向 ${direction} 与当前发送通道 ${options.direction} 不一致：PC→手机推送必须使用 pc2phone`,
      };
    }
    const manifestId = String(payload.manifestId || payload.manifest_id || payload.jobId || payload.job_id || '').trim();
    if (!manifestId) {
      return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: 'manifest_id/jobId 必填：请为本次传输生成任务号' };
    }
    const jobId = String(payload.jobId || payload.job_id || manifestId).trim();
    const rawEntries = Array.isArray(payload.entries) ? payload.entries : null;
    if (!rawEntries) {
      return { ok: false, statusCode: 400, code: ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, message: 'entries 必须是数组：请按页提交清单' };
    }
    const page = payload.page === undefined || payload.page === null ? 1 : Number(payload.page);
    const pageCount = payload.page_count === undefined || payload.page_count === null
      ? 1
      : Number(payload.page_count);
    const totalEntries = payload.total_entries !== undefined && payload.total_entries !== null
      ? Number(payload.total_entries)
      : rawEntries.length;
    const totalBytes = payload.total_bytes !== undefined && payload.total_bytes !== null
      ? Number(payload.total_bytes)
      : rawEntries.reduce((sum, e) => sum + (Number(e && e.size) || 0), 0);
    const probeFrame = {
      type: FRAME_TYPES.FILE_MANIFEST,
      direction,
      manifest_id: manifestId,
      page,
      page_count: pageCount,
      total_entries: totalEntries,
      total_bytes: totalBytes,
      entries: rawEntries,
      final: payload.final === true || page === pageCount,
      msg_id: 'x'.repeat(MSG_ID_MAX),
    };
    const validated = validateManifestFrame(probeFrame, limits);
    if (!validated.ok) {
      return { ok: false, statusCode: 400, code: validated.code, message: validated.message, details: validated.details };
    }
    const existing = jobs.get(jobId) || null;
    if (existing) {
      if (existing.deviceId !== deviceId || existing.manifestId !== manifestId || existing.direction !== direction) {
        return { ok: false, statusCode: 400, code: ERROR_CODES.IDEMPOTENCY_CONFLICT, message: 'jobId 与既有任务的设备/清单不一致：请换一个 jobId 重试' };
      }
      if (existing.pageCount !== validated.pageCount || existing.totalEntries !== validated.totalEntries || existing.totalBytes !== validated.totalBytes) {
        return { ok: false, statusCode: 400, code: ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, message: '清单分页元数据与已提交页不一致：请保持 page_count/total_entries/total_bytes 一致' };
      }
      if (['complete', 'partial', 'failed', 'cancelled'].includes(existing.state)) {
        return { ok: false, statusCode: 409, code: ERROR_CODES.INVALID_STATE, message: '传输任务已结束：请用新的 jobId 重新上传清单' };
      }
      if (existing.pageQueue.has(validated.page)) {
        return {
          ok: true,
          statusCode: 202,
          jobId: existing.jobId,
          manifestId: existing.manifestId,
          page: validated.page,
          pageCount: existing.pageCount,
          state: existing.state,
          forwarded: existing.awaitingPage === validated.page,
          duplicate: true,
        };
      }
    }
    const job = existing || _newJob({
      jobId,
      manifestId,
      deviceId,
      pageCount: validated.pageCount,
      totalEntries: validated.totalEntries,
      totalBytes: validated.totalBytes,
      autoOffer: false,
    });
    for (const entry of validated.entries) {
      if (job.itemsByPath.has(entry.path)) {
        return { ok: false, statusCode: 400, code: ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, message: `清单跨页路径重复：${entry.path}` };
      }
    }
    if (!existing) {
      jobs.set(jobId, job);
      jobsByManifest.set(_manifestKey(deviceId, manifestId), job);
    }
    job.pageQueue.set(validated.page, {
      entries: validated.entries,
      msg_id: null,
      sent: false,
      acked: false,
    });
    job.pagesQueued = job.pageQueue.size;
    for (const entry of validated.entries) {
      const item = _newItem(job, entry, { state: entry.is_dir ? 'done' : 'pending' });
      job.items.push(item);
      job.itemsByPath.set(entry.path, item);
    }
    job.updatedAt = now();
    if (job.pagesQueued === job.pageCount) {
      const sumCount = job.items.length;
      const sumBytes = job.items.reduce((sum, item) => sum + item.size, 0);
      if (sumCount !== job.totalEntries || sumBytes !== job.totalBytes) {
        _failJob(
          job,
          ERROR_CODES.FILE_MANIFEST_PAGE_INVALID,
          `清单汇总不一致：分页合计 ${sumCount} 条目 / ${sumBytes} 字节，声明 ${job.totalEntries} 条目 / ${job.totalBytes} 字节`,
          'manifest',
        );
        return { ok: false, statusCode: 400, code: ERROR_CODES.FILE_MANIFEST_PAGE_INVALID, message: job.error.message };
      }
    }
    const adv = _advanceManifest(job, null);
    if (!adv.ok && adv.offline) {
      if (job.pagesSent === 0) {
        jobs.delete(jobId);
        if (jobsByManifest.get(_manifestKey(deviceId, manifestId)) === job) jobsByManifest.delete(_manifestKey(deviceId, manifestId));
        return { ok: false, statusCode: 404, code: ERROR_CODES.DEVICE_NOT_CONNECTED, message: '目标设备不在线：请确认手机已连接出向链路后重试' };
      }
      return { ok: false, statusCode: 404, code: ERROR_CODES.DEVICE_NOT_CONNECTED, message: job.error ? job.error.message : '目标设备不在线' };
    }
    _refreshJobState(job);
    return {
      ok: true,
      statusCode: 202,
      jobId: job.jobId,
      manifestId: job.manifestId,
      page: validated.page,
      pageCount: job.pageCount,
      state: job.state,
      forwarded: Boolean(adv.sent && adv.page === validated.page),
      duplicate: false,
    };
  }

  function _adminOutboxPath(job, relPath) {
    const outboxDir = path.join(outboxRoot, _safeSegment(job.deviceId), _safeSegment(job.manifestId));
    const finalPath = _resolveInside(outboxDir, relPath);
    return { outboxDir, finalPath };
  }

  function prepareEntryUpload(jobId, relPath, declaredSize) {
    cleanupExpired();
    const id = String(jobId || '').trim();
    const job = jobs.get(id);
    if (!job) {
      return { ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND, message: `传输任务 ${id || '(空)'} 不存在或已过期：请重新上传清单` };
    }
    if (job.state === 'manifest') {
      return {
        ok: false,
        statusCode: 409,
        code: ERROR_CODES.INVALID_STATE,
        message: '清单尚未全部确认（等待手机逐页 manifest:ack）：请等待 job ready 后再上传文件',
      };
    }
    if (['complete', 'partial', 'failed', 'cancelled'].includes(job.state)) {
      return { ok: false, statusCode: 409, code: ERROR_CODES.INVALID_STATE, message: `传输任务已结束（${job.state}）：请重新上传清单` };
    }
    let item = null;
    const rawPath = relPath === undefined || relPath === null ? '' : String(relPath);
    if (!rawPath) {
      const candidates = job.items.filter((entry) => !entry.is_dir);
      if (candidates.length === 1) item = candidates[0];
      else {
        return {
          ok: false,
          statusCode: 400,
          code: ERROR_CODES.VALIDATION_ERROR,
          message: `path 必填：该任务包含 ${candidates.length} 个文件条目，请指定要上传的条目路径`,
        };
      }
    } else {
      const pathRes = sanitizeRelativePath(rawPath);
      if (!pathRes.ok) return { ok: false, statusCode: 400, code: pathRes.code, message: pathRes.message };
      item = job.itemsByPath.get(pathRes.path) || null;
      if (!item || item.is_dir) {
        return { ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND, message: `清单中没有该文件条目：${pathRes.path}` };
      }
    }
    if (['uploaded', 'offered', 'receiving', 'completing', 'done'].includes(item.state)) {
      return {
        ok: false,
        statusCode: 409,
        code: ERROR_CODES.INVALID_STATE,
        message: `条目 ${item.path} 已上传或正在传输（${item.state}）：请轮询 job 状态，勿重复上传`,
      };
    }
    if (declaredSize !== undefined && declaredSize !== null) {
      const declared = Number(declaredSize);
      if (!Number.isInteger(declared) || declared < 0) {
        return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: 'Content-Length 非法：必须是匹配文件大小的非负整数' };
      }
      if (declared > options.maxFileBytes) {
        return {
          ok: false,
          statusCode: 413,
          code: 'transfer_too_large',
          message: `文件 ${declared} 字节超过单文件上限 ${options.maxFileBytes}：请压缩或分卷后重试`,
        };
      }
      if (declared !== item.size) {
        return {
          ok: false,
          statusCode: 400,
          code: 'content_length_mismatch',
          message: `Content-Length ${declared} 与清单条目 ${item.path} 大小 ${item.size} 不一致：请确认上传的是同一文件`,
        };
      }
    }
    const { outboxDir, finalPath } = _adminOutboxPath(job, item.path);
    try {
      fs.mkdirSync(path.dirname(finalPath), { recursive: true });
    } catch (err) {
      return {
        ok: false,
        statusCode: 500,
        code: ERROR_CODES.INTERNAL,
        message: `创建 outbox 目录失败：${(err && err.message) || '磁盘异常'}，请检查数据目录权限`,
      };
    }
    return {
      ok: true,
      jobId: job.jobId,
      manifestId: job.manifestId,
      deviceId: job.deviceId,
      path: item.path,
      size: item.size,
      finalPath,
      outboxDir,
      tempPath: `${finalPath}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`,
      state: item.state,
    };
  }

  function commitEntryUpload(jobId, relPath, info = {}) {
    const job = jobs.get(String(jobId || '').trim());
    if (!job) return { ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND, message: '传输任务不存在或已过期：请重新上传清单' };
    const rawPath = relPath === undefined || relPath === null ? '' : String(relPath);
    let item = null;
    if (!rawPath) {
      const candidates = job.items.filter((entry) => !entry.is_dir);
      if (candidates.length === 1) item = candidates[0];
    } else {
      const pathRes = sanitizeRelativePath(rawPath);
      item = pathRes.ok ? job.itemsByPath.get(pathRes.path) || null : null;
    }
    if (!item) return { ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND, message: `上传条目不在清单中：${rawPath || '(空)'}` };
    const bytes = Number(info.bytes);
    if (!Number.isInteger(bytes) || bytes !== item.size) {
      return {
        ok: false,
        statusCode: 400,
        code: 'content_length_mismatch',
        message: `实际接收 ${info.bytes} 字节与清单条目 ${item.path} 大小 ${item.size} 不一致：请重新上传该文件`,
      };
    }
    const tempPath = info.tempPath ? path.resolve(String(info.tempPath)) : '';
    const { finalPath } = _adminOutboxPath(job, item.path);
    if (!tempPath || tempPath !== path.resolve(finalPath) && !tempPath.startsWith(path.resolve(finalPath) + '.')) {
      return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: '上传临时文件路径不在 outbox 目标位置内：拒绝提交' };
    }
    if (!fs.existsSync(tempPath)) {
      return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: '上传临时文件不存在或已清理：请重新上传该文件' };
    }
    let sha256 = info.sha256 ? String(info.sha256).toLowerCase() : '';
    if (!/^[a-f0-9]{64}$/.test(sha256)) {
      try { sha256 = _sha256File(tempPath); } catch (err) {
        _safeUnlink(tempPath);
        return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: `读取上传文件失败：${(err && err.message) || '不可读'}` };
      }
    }
    try {
      fs.renameSync(tempPath, finalPath);
    } catch (err) {
      _safeUnlink(tempPath);
      return { ok: false, statusCode: 500, code: ERROR_CODES.INTERNAL, message: `写入 outbox 失败：${(err && err.message) || 'rename 失败'}，请检查磁盘空间` };
    }
    item.sourcePath = finalPath;
    item.sha256 = sha256;
    item.size = bytes;
    item.state = 'uploaded';
    item.error = null;
    item.offset = 0;
    item.acked = 0;
    item.sentOffset = 0;
    item.inFlight = [];
    item.lastActivity = now();
    item.updatedAt = now();
    job.updatedAt = now();
    const offered = _offerItem(job, item, null);
    if (!offered) {
      _refreshJobState(job);
      _persistJob(job);
      const error = item.error || { code: ERROR_CODES.DEVICE_NOT_CONNECTED, message: '目标设备不在线：请确认手机已连接出向链路后重试' };
      return {
        ok: false,
        statusCode: 404,
        code: error.code || ERROR_CODES.DEVICE_NOT_CONNECTED,
        message: error.message,
      };
    }
    job.state = 'transferring';
    _recomputeJobProgress(job);
    _persistJob(job);
    return {
      ok: true,
      statusCode: 200,
      jobId: job.jobId,
      manifestId: job.manifestId,
      path: item.path,
      size: bytes,
      received: bytes,
      sha256,
      state: job.state,
      entry: {
        path: item.path,
        state: item.state,
        offset: item.offset,
      },
    };
  }

  function getJob(jobId) {
    const job = jobs.get(String(jobId || '').trim());
    return job ? _jobSummary(job) : null;
  }

  function getTransfer(transferId) {
    const id = String(transferId || '');
    if (!id) return null;
    let job = jobs.get(id) || null;
    if (!job) {
      for (const candidate of jobs.values()) {
        if (candidate.manifestId === id) { job = candidate; break; }
        if (candidate.items.some((item) => item.transferId === id)) { job = candidate; break; }
      }
    }
    return job ? _jobSummary(job) : null;
  }

  function listSummaries() {
    const out = [];
    for (const job of jobs.values()) {
      const summary = _jobSummary(job);
      out.push({
        transferId: summary.jobId,
        transfer_id: summary.jobId,
        jobId: summary.jobId,
        deviceId: summary.deviceId,
        direction: summary.direction,
        manifestId: summary.manifestId,
        state: summary.state,
        status: summary.state,
        entries: summary.entries,
        bytes: summary.total_bytes,
        offset: summary.offset,
        progress: summary.progress,
        error: summary.error,
        updatedAt: summary.updatedAt,
      });
    }
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    return out.slice(0, 50);
  }

  function cleanupExpired() {
    const t = now();
    let removed = 0;
    for (const [jobId, job] of jobs) {
      if (t - job.updatedAt <= options.jobTtlMs) continue;
      for (const item of job.items) {
        if (item.fd !== null && item.fd !== undefined) {
          try { fs.closeSync(item.fd); } catch { /* closed */ }
          item.fd = null;
        }
      }
      jobs.delete(jobId);
      if (jobsByManifest.get(_manifestKey(job.deviceId, job.manifestId)) === job) {
        jobsByManifest.delete(_manifestKey(job.deviceId, job.manifestId));
      }
      try {
        fs.rmSync(path.join(outboxRoot, _safeSegment(job.deviceId), _safeSegment(job.manifestId)), { recursive: true, force: true });
      } catch { /* best effort */ }
      removed += 1;
    }
    return removed;
  }

  function sweepIdle() {
    const t = now();
    let timedOut = 0;
    for (const job of jobs.values()) {
      for (const item of job.items) {
        if (!['offered', 'receiving', 'completing'].includes(item.state)) continue;
        if (t - item.lastActivity <= options.idleMs) continue;
        _failItem(
          job,
          item,
          ERROR_CODES.TRANSFER_TIMEOUT,
          `传输空闲超过 ${Math.round(options.idleMs / 1000)}s 已中止：保留 checkpoint/outbox，可重新发起续传`,
        );
        timedOut += 1;
        if (job.autoOffer) _startNextItem(job, null);
      }
      _refreshJobState(job);
      if (['complete', 'partial', 'failed'].includes(job.state)) {
        _notifyObserver({
          kind: 'job',
          ok: job.state === 'complete',
          deviceId: job.deviceId,
          direction: options.direction,
          manifestId: job.manifestId,
          jobId: job.jobId,
          state: job.state,
          entries: job.items.length,
          bytes: job.totalBytes,
          error: job.error || null,
        });
      }
    }
    return timedOut;
  }

  function startTimer() {
    if (!options.autoTimers || timer) return;
    const every = Math.max(25, Math.min(1000, Math.floor(options.idleMs / 4) || 250));
    timer = setInterval(() => {
      try {
        sweepIdle();
        cleanupExpired();
      } catch { /* timer must never throw */ }
    }, every);
    if (typeof timer.unref === 'function') timer.unref();
  }

  function close() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    for (const job of jobs.values()) {
      for (const item of job.items) {
        if (item.fd !== null && item.fd !== undefined) {
          try { fs.closeSync(item.fd); } catch { /* closed */ }
          item.fd = null;
        }
      }
      try { _persistJob(job); } catch { /* best effort */ }
    }
    // outbox / checkpoint 保留；只清定时器与文件句柄。
  }

  startTimer();
  return {
    role: ROLE_SENDER,
    direction: options.direction,
    options,
    limits,
    outboxRoot,
    checkpointRoot,
    handleFrame,
    sendFiles,
    sendFile,
    submitManifestPage: submitAdminManifestPage,
    prepareEntryUpload,
    commitEntryUpload,
    getJob,
    getTransfer,
    listSummaries,
    cleanupExpired,
    sweepIdle,
    close,
  };
}

/* ────────────────────────────── hub ────────────────────────────── */

/**
 * PC 侧双向传输句柄：receiver(phone2pc) + sender(pc2phone) 共用同一 dataDir
 * 与 sendFrame/isDeviceAllowed/onComplete，给 deviceLinkWss 与 admin 路由使用。
 */
function createDeviceLinkTransferPair(options = {}) {
  const receiver = createReceiverRole({
    ...options,
    role: ROLE_RECEIVER,
    direction: DIRECTIONS.PHONE_TO_PC,
  });
  const sender = createSenderRole({
    ...options,
    role: ROLE_SENDER,
    direction: DIRECTIONS.PC_TO_PHONE,
  });

  function handleFrame(context, msg) {
    if (!context || typeof context.send !== 'function' || !msg || typeof msg.type !== 'string') return false;
    if (msg.type === FRAME_TYPES.ERROR) {
      const res = sender.handleFrame(context, msg);
      return Boolean(res && res.handled !== false && !res.ignored);
    }
    if (msg.type === FRAME_TYPES.FILE_MANIFEST
      || msg.type === FRAME_TYPES.FILE_OFFER
      || msg.type === FRAME_TYPES.FILE_CHUNK
      || msg.type === FRAME_TYPES.FILE_COMPLETE) {
      receiver.handleFrame(context, msg);
      return true;
    }
    if (msg.type === FRAME_TYPES.FILE_CANCEL) {
      // 发送方帧：手机发来的 cancel 归 receiver；PC 发送方不应收到 cancel。
      if (msg.direction === receiver.direction) receiver.handleFrame(context, msg);
      else sender.handleFrame(context, msg);
      return true;
    }
    if (msg.type === FRAME_TYPES.FILE_MANIFEST_ACK
      || msg.type === FRAME_TYPES.FILE_ACCEPT
      || msg.type === FRAME_TYPES.FILE_REJECT
      || msg.type === FRAME_TYPES.FILE_ACK
      || msg.type === FRAME_TYPES.FILE_DONE) {
      sender.handleFrame(context, msg);
      return true;
    }
    return false;
  }

  function listSummaries() {
    const rx = receiver.listSummaries();
    const tx = sender.listSummaries();
    return [...tx, ...rx].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 50);
  }

  function getTransfer(id) {
    return sender.getTransfer(id) || receiver.getTransfer(id) || null;
  }

  function cleanupExpired() {
    const a = sender.cleanupExpired();
    const b = receiver.cleanupExpired();
    return a + b;
  }

  function sweepIdle() {
    return sender.sweepIdle() + receiver.sweepIdle();
  }

  function close() {
    sender.close();
    receiver.close();
  }

  return {
    receiver,
    sender,
    direction: { receiver: receiver.direction, sender: sender.direction },
    maxFileBytes: sender.limits.maxFileBytes,
    maxChunkBytes: sender.limits.maxChunk,
    handleFrame,
    submitManifestPage: (input) => sender.submitManifestPage(input),
    prepareEntryUpload: (jobId, path, declared) => sender.prepareEntryUpload(jobId, path, declared),
    commitEntryUpload: (jobId, path, info) => sender.commitEntryUpload(jobId, path, info),
    getJob: (jobId) => sender.getJob(jobId),
    getTransfer,
    listSummaries,
    cleanupExpired,
    sweepIdle,
    close,
  };
}

/** 兼容别名：单一角色工厂。 */
function createDeviceFileTransferService(options = {}) {
  const role = String(options.role || '');
  if (role === ROLE_RECEIVER) return createReceiverRole(options);
  if (role === ROLE_SENDER) return createSenderRole(options);
  throw new Error('createDeviceFileTransferService 需要 role=sender|receiver');
}

module.exports = {
  ROLE_SENDER,
  ROLE_RECEIVER,
  CHUNK_WINDOW,
  createDeviceFileTransferService,
  createSenderRole,
  createReceiverRole,
  createDeviceLinkTransferPair,
  buildManifestPages,
  validateManifestFrame,
  sanitizeRelativePath,
  resolveUniquePath,
  defaultTransferDataDir,
};
