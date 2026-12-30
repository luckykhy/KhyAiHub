'use strict';

/**
 * sessionPersistence.js — Save/restore conversation sessions to disk
 *
 * Dual-track persistence: append-only JSONL transcript (uuid-linked
 * message chain) plus JSON snapshot checkpoint. Uses atomic writes
 * (tmp+fsync+rename) for crash safety.
 *
 * @module services/sessionPersistence
 */

// ── Imports ──

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { getProjectDataDir } = require('../utils/dataHome');
const atomicWriteJson = require('../utils/atomicWriteJson');
const { atomicWriteText } = require('../utils/atomicWriteJson');

// ── Constants ──

const UNKNOWN_BUCKET = '_unknown';

function _sessionsDir() {
  return getProjectDataDir('sessions');
}

function _safeId(sessionId) {
  return String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '');
}

/**
 * Encode an absolute cwd into a filesystem-safe project bucket name.
 * Mirrors Claude Code's projects/<encoded-path> convention, e.g.
 *   /home/kodehu03/Khy-OS -> -home-kodehu03-Khy-OS
 * Empty / missing cwd resolves to the shared "_unknown" bucket.
 *
 * @param {string} [cwd]
 * @returns {string} bucket directory name
 */
function _encodeProject(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) {
    return UNKNOWN_BUCKET;
  }
  const encoded = raw.replace(/[^a-zA-Z0-9]/g, '-').replace(/-+/g, '-');
  return encoded || UNKNOWN_BUCKET;
}

/**
 * Resolve (and create) the per-project bucket directory for a cwd.
 * @param {string} [cwd]
 * @returns {string} absolute bucket directory path
 */
function _bucketDirFromCwd(cwd) {
  const bucket = _encodeProject(cwd);
  const dir = path.join(_sessionsDir(), bucket);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* exists */
  }
  return dir;
}

/**
 * Write a small marker file recording the real cwd for a bucket, so the
 * encoded directory name can be mapped back to a human-readable path.
 * Best-effort; never throws.
 * @param {string} bucketDir
 * @param {string} [cwd]
 */
function _writeProjectMeta(bucketDir, cwd) {
  if (!cwd) {
    return;
  }
  try {
    const metaPath = path.join(bucketDir, '.project.json');
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    } catch {
      /* new */
    }
    meta.cwd = cwd;
    meta.updatedAt = Date.now();
    // 原子写:这个 marker 是 bucket → 真实 cwd 的唯一映射,写坏了整桶会话都认不回项目。
    // mode 0o666 = writeFileSync 默认值,本次迁移只换写入原语,不改权限。
    atomicWriteJson(metaPath, meta, { mode: 0o666 });
  } catch {
    /* best effort */
  }
}

/**
 * Locate an existing session file across project buckets.
 * Read-side resolver: scans one level of project sub-directories first, then
 * falls back to the flat (legacy) layout at the sessions root.
 *
 * @param {string} sessionId
 * @param {string} ext - file extension incl. dot, e.g. '.json', '.jsonl', '.checkpoint.json'
 * @returns {string|null} absolute path if found, else null
 */
function _locateSessionFile(sessionId, ext) {
  const safe = _safeId(sessionId);
  const root = _sessionsDir();
  const fileName = `${safe}${ext}`;

  // 1. Project buckets (one level deep)
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) {
      continue;
    }
    const candidate = path.join(root, ent.name, fileName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  // 2. Flat legacy layout
  const flat = path.join(root, fileName);
  if (fs.existsSync(flat)) {
    return flat;
  }

  return null;
}

/**
 * Recursively collect *.json snapshot files from the sessions store,
 * across project buckets and the flat legacy root.
 * Non-session sidecars that live beside snapshots are excluded: bucket markers
 * (.project.json), resume checkpoints (.checkpoint.json) and the provenance hash
 * chain (<session>.trace-chain.json, DESIGN-ARCH-047 P2). A chain is a JSON *array*,
 * so reading one as a session meta yields a phantom row whose sessionId is undefined,
 * which crashed `khy trace list` and polluted every list consumer.
 * @returns {string[]} absolute file paths
 */
const _SIDECAR_SUFFIXES = ['.checkpoint.json', '.trace-chain.json'];

function _isSessionSidecar(name) {
  return name === '.project.json' || _SIDECAR_SUFFIXES.some((s) => name.endsWith(s));
}

function _collectSnapshotFiles() {
  const root = _sessionsDir();
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    const full = path.join(root, ent.name);
    if (ent.isDirectory()) {
      let sub;
      try {
        sub = fs.readdirSync(full);
      } catch {
        continue;
      }
      for (const f of sub) {
        if (f.endsWith('.json') && !_isSessionSidecar(f)) {
          out.push(path.join(full, f));
        }
      }
    } else if (ent.name.endsWith('.json') && !_isSessionSidecar(ent.name)) {
      out.push(full);
    }
  }
  return out;
}

/**
 * Resolve the write path for a session file.
 * If projectDir is given, write into that bucket; otherwise locate an existing
 * file (any bucket / flat), falling back to the flat root for brand-new ids.
 *
 * @param {string} sessionId
 * @param {string} ext
 * @param {string} [projectDir] - target bucket directory for writes
 * @returns {string}
 */
function _resolvePath(sessionId, ext, projectDir) {
  const safe = _safeId(sessionId);
  if (projectDir) {
    return path.join(projectDir, `${safe}${ext}`);
  }
  const existing = _locateSessionFile(sessionId, ext);
  if (existing) {
    return existing;
  }
  return path.join(_sessionsDir(), `${safe}${ext}`);
}

function _filePath(sessionId, projectDir) {
  return _resolvePath(sessionId, '.json', projectDir);
}

function _jsonlPath(sessionId, projectDir) {
  return _resolvePath(sessionId, '.jsonl', projectDir);
}

/**
 * Public, read-only resolver for a session's JSONL transcript path (the SSOT for
 * where a session's sidecars co-locate). Exposed for sidecar producers such as
 * the trajectory replay ledger (DESIGN-ARCH-048), so they derive co-located file
 * paths without re-implementing path logic.
 */
function jsonlPathFor(sessionId, projectDir) {
  return _jsonlPath(sessionId, projectDir);
}

function _checkpointPath(sessionId, projectDir) {
  return _resolvePath(sessionId, '.checkpoint.json', projectDir);
}

function _uuid() {
  return crypto.randomBytes(8).toString('hex');
}

/**
 * G6: 原子写入 — tmp 文件 + fsync + rename
 * 从 DeepSeek-TUI session_manager.rs 学习
 *
 * 实现已收口到 utils/atomicWriteJson 的 atomicWriteText(同语义:同目录 tmp、0600、fsync、
 * rename)。**函数名与「失败即抛」的契约刻意保留**:persistSession/checkpoint 等 4 处调用点
 * 依赖异常向上传播(见 persistSession 注释),而 atomicWriteText 返回 false 从不抛。
 */
function _writeAtomic(filePath, data) {
  if (!atomicWriteText(filePath, data, { mode: 0o600, fsync: true })) {
    throw new Error(`原子写失败: ${filePath}`);
  }
}

// ── 持久化耐久性门控 ──
// 预防原则:把「每一次单次提示词」都当成「完成后进程即不可用」。会话每轮收尾
// (_persistLiveSession → persistSession → appendMessage) 写的 JSONL transcript 是
// resume/rewind 的**主恢复产物**;但此前 appendMessage 用裸 fs.appendFileSync 落盘,
// 数据只进 OS page cache —— 与本文件 snapshot 轨(_writeAtomic)、sidecar 哈希链
// (traceChain)、文件头自称的「G6: tmp+fsync+rename 防崩溃丢失」标准都不一致,机器级
// 崩溃/掉电会丢掉最后一轮已「写入」的字节。此处补齐:append 后对该文件描述符 fsync,
// 让「完成即落盘」真正落到稳定存储,而非仅缓存。
//
// 门控 KHY_DURABLE_TRANSCRIPT 默认开;`0/false/off/no` 关 → 逐字节回退到原
// fs.appendFileSync(同样的 data、同样的目标文件,无 fsync)。fail-soft:fsync 失败
// (只读 fd/特殊文件系统/平台不支持)绝不让消息写入失败 —— 数据已 append 成功,fsync
// 只是把缓存刷盘的额外保证,降级到「至少写进了缓存」严格不弱于回退路径。
const _DURABLE_FALSY = new Set(['0', 'false', 'off', 'no']);
function _durableTranscriptEnabled(env = process.env) {
  const raw = env && env.KHY_DURABLE_TRANSCRIPT;
  const v = String(raw === undefined || raw === null ? 'true' : raw)
    .trim()
    .toLowerCase();
  return !_DURABLE_FALSY.has(v);
}

// ── 会话持久化收尾提速门控(镜像上面 _durableTranscriptEnabled 的本地 CANON 读法)──
// 见 flagRegistry.KHY_SESSION_PERSIST_FAST:开(默认)→ 每轮免去对整份 JSONL 的双读(改
// per-file 计数记忆)+ 对进程内已建立的会话把快照写挪出本轮 tick;`0/false/off/no` 关 →
// 逐字节回退今日「双读 + 同步快照」。
const _PERSIST_FAST_FALSY = new Set(['0', 'false', 'off', 'no']);
function _sessionPersistFastEnabled(env = process.env) {
  const raw = env && env.KHY_SESSION_PERSIST_FAST;
  const v = String(raw === undefined || raw === null ? 'true' : raw)
    .trim()
    .toLowerCase();
  return !_PERSIST_FAST_FALSY.has(v);
}

// per-file 已追加计数 + 末条 uuid 记忆(仅本进程)。persistSession 是 JSONL 唯一追加者
// (appendMessage 无外部调用者)→ 进程内「已追加条数」恒等于 JSONL 行数,可替代每轮对整份
// 文件的两次 readFileSync(随会话增长 O(n)/turn 的纯浪费)。cache miss 时单次读盘播种。
// 不变量:count === 文件行数(只追加,从不截断);故与原「读文件数行」逐路径等价——包括
// 压缩/orphan-pop 使 messages.length < count 时两者都「不追加」直到再次越过历史高水位。
const _appendIndexCache = new Map(); // jsonlFile(abs) -> { count, lastUuid }
// 每个快照路径只允许最新一次 persist 的延迟写落地，防止旧 setImmediate 覆盖新 artifact。
const _snapshotWriteTokens = new Map(); // snapshotPath(abs) -> object token

/**
 * 耐久 append:把一行写入文件并 fsync 到稳定存储。
 * 门控关 → 逐字节等价于 fs.appendFileSync(filePath, data)(无 fsync)。
 * @param {string} filePath 目标文件绝对路径
 * @param {string} data 已含结尾换行的整行内容
 */
function _appendDurable(filePath, data) {
  if (!_durableTranscriptEnabled()) {
    fs.appendFileSync(filePath, data);
    return;
  }
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeSync(fd, data);
    // fsync 失败不应丢掉已写入的数据:append 已落到缓存(≥ 回退路径的保证),
    // 仅刷盘保证降级。fail-soft 吞掉异常,绝不让热路径消息写入抛错。
    try {
      fs.fsyncSync(fd);
    } catch {
      /* fsync 不可用 → 降级为已 append(不弱于回退) */
    }
  } finally {
    fs.closeSync(fd);
  }
}

// ── 单写者租约（ownerLease，对标 mcode runtime-owner-leases/）─────────────
// JSONL transcript 是 resume/rewind 的**主恢复产物**，此前 append 只有 fsync
// （进程内耐久）没有跨进程互斥：两个进程同写一个 dataHome 会把行交错成半行 JSON，
// 之后每次 resume 都读坏。租约把「谁能追加」收敛成一个写者。
//
// 三条语义，逐条对应任务书的降级要求：
//   ① 拿不到租约 → **不写**，并发出一条 loud notice（不是静默丢弃，也不是静默双写）；
//   ② 租约被中途接管 → 同样不写 + notice；
//   ③ 门控 KHY_OWNER_LEASE=0 / 模块不可用 → 无租约，行为与今日逐字节一致。
//
// 自愈：上次抢占失败超过 RETRY_MS 后会重试一次 acquire，所以对端崩溃后本进程
// 能在下一轮接管，不需要重启。
const _LEASE_RETRY_MS = 5_000;
let _sessionLease = null;
let _sessionLeaseRefusal = null;
let _sessionLeaseLastTry = 0;
let _sessionLeaseNoticeKey = '';

function _ensureSessionLease(now = Date.now()) {
  if (_sessionLease) {
    return;
  }
  if (_sessionLeaseRefusal && now - _sessionLeaseLastTry < _LEASE_RETRY_MS) {
    return; // 冷却中：不每条消息都去撞一次锁
  }
  _sessionLeaseLastTry = now;
  try {
    const ownerLease = require('./ownerLease');
    if (!ownerLease.isEnabled()) {
      return; // 门控关 → 无租约
    }
    const r = ownerLease.acquire(ownerLease.LEASE_NAMES.SESSION_WRITER, {
      processLabel: 'session',
    });
    if (r.ok && r.lease) {
      _sessionLease = r.lease;
      _sessionLeaseRefusal = null;
      return;
    }
    if (r.degraded) {
      return;
    }
    _sessionLeaseRefusal = r.reason || '租约获取失败';
  } catch (err) {
    // 模块不可用：记下原因并按「拿不到」走同一条拒绝路径，不静默放行。
    _sessionLeaseRefusal = `租约模块不可用（${(err && err.message) || err}）——按 fail-closed 拒绝写入`;
  }
}

/** 同一原因只 notice 一次（避免每条消息刷屏），换原因立即再 notice。 */
function _noticeLeaseRefusalOnce(reason) {
  if (_sessionLeaseNoticeKey === reason) {
    return;
  }
  _sessionLeaseNoticeKey = reason;
  try {
    console.error(`[sessionPersistence] ${reason}`);
  } catch {
    /* console 不可用 → 至少不改写行为 */
  }
}

/**
 * 写入前校验「我仍是会话 JSONL 的唯一写者」。
 * @returns {{ok:boolean, reason?:string}} ok=false 时调用方**不得**写入。
 */
function _assertSessionLeaseOwner() {
  _ensureSessionLease();
  if (!_sessionLease) {
    if (_sessionLeaseRefusal) {
      _noticeLeaseRefusalOnce(_sessionLeaseRefusal);
      return { ok: false, reason: _sessionLeaseRefusal };
    }
    return { ok: true }; // 门控关 / 降级 → 与今日一致
  }
  try {
    const ownerLease = require('./ownerLease');
    const gate = ownerLease.assertStillOwner(_sessionLease);
    if (!gate.ok) {
      _noticeLeaseRefusalOnce(gate.reason || '已不再是租约持有者');
      return { ok: false, reason: gate.reason };
    }
  } catch {
    /* 校验失败 → 不新增拒绝路径（acquire 已失败过才会到这儿） */
  }
  return { ok: true };
}

/** 租约现状（供 /status 与测试观测）。 */
function getSessionLeaseStatus() {
  return {
    held: !!_sessionLease,
    owner: _sessionLease
      ? { pid: _sessionLease.pid, instanceId: _sessionLease.instanceId, acquiredAt: _sessionLease.acquiredAt }
      : null,
    refusal: _sessionLeaseRefusal,
  };
}

/** 释放会话写租约（进程收尾用）。幂等。 */
function releaseSessionLease() {
  if (!_sessionLease) {
    return;
  }
  try {
    _sessionLease.release();
  } catch {
    /* best-effort */
  }
  _sessionLease = null;
  _sessionLeaseRefusal = null;
  _sessionLeaseNoticeKey = '';
  _sessionLeaseLastTry = 0;
}

// ── [DESIGN-ARCH-163] D3 图片引用化持久(content-addressed image_ref)──
// block-array 消息里的 base64 图像块原本整段写进 JSONL transcript(膨胀、rewind/fork
// 时自我复制)。D3 把字节materialize到 <dataHome>/images/<sha16>.<ext>(内容寻址,同
// 字节只落一次),transcript 里只留 {type:'image_ref', path, mimeType, bytes, sha16,
// scene?, ocrDigest?} 引用块;string content 逐字节不变。门控
// KHY_SESSION_IMAGE_PERSIST 默认开,0/false/off/no → 旧行为(base64 直接落盘)。
// 体积闸门:单图 >2MB 只存引用与摘要、不复制字节(磁盘保护)。
// 回读在 buildConversationChain:引用命中 → 还原 base64 图像块(与旧消费者完全等效),
// 文件缺失 → 诚实占位文本(带 sha16 与 OCR 摘要如有)。读侧按 image_ref 块的存在
// 无条件解析、不受写侧门控约束,否则历史引用块会以未知块类型漏给适配器。
const _IMAGE_PERSIST_FALSY = new Set(['0', 'false', 'off', 'no']);
function _imagePersistEnabled(env = process.env) {
  const raw = env && env.KHY_SESSION_IMAGE_PERSIST;
  const v = String(raw === undefined || raw === null ? 'true' : raw)
    .trim()
    .toLowerCase();
  return !_IMAGE_PERSIST_FALSY.has(v);
}

const IMAGE_PERSIST_MAX_BYTES = 2 * 1024 * 1024;

function _imagesDir() {
  const { getDataHome } = require('../utils/dataHome');
  return path.join(getDataHome(), 'images');
}

function _extForMime(mime) {
  const sub = String(mime || '').split('/')[1] || '';
  if (!/^[a-z0-9]{1,8}$/.test(sub)) return 'bin';
  return sub === 'jpeg' ? 'jpg' : sub;
}

function _dataUrlParts(url) {
  const m = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(url || ''));
  return m ? { mimeType: m[1], base64: m[2] } : null;
}

/**
 * 写侧:单个 base64 图像块(anthropic image / openai image_url data-URL)→ image_ref。
 * 不需要转换或任何一步失败 → 返回 null(调用方保留原块 = 旧行为)。
 */
function _imageBlockToRef(block) {
  let mimeType = '';
  let base64 = '';
  if (block.type === 'image' && block.source && block.source.type === 'base64') {
    mimeType = String(block.source.media_type || 'image/png');
    base64 = String(block.source.data || '');
  } else if (block.type === 'image_url' && block.image_url && typeof block.image_url.url === 'string') {
    const parts = _dataUrlParts(block.image_url.url);
    if (!parts) return null;
    mimeType = parts.mimeType;
    base64 = parts.base64;
  } else {
    return null;
  }
  if (base64.length < 64) return null;
  const buf = Buffer.from(base64, 'base64');
  if (!buf.length) return null;

  const sha16 = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const fileName = `${sha16}.${_extForMime(mimeType)}`;
  const ref = { type: 'image_ref', path: fileName, mimeType, bytes: buf.length, sha16 };
  if (typeof block.scene === 'string' && block.scene) ref.scene = block.scene;
  if (typeof block.ocrDigest === 'string' && block.ocrDigest) ref.ocrDigest = block.ocrDigest.slice(0, 400);

  if (buf.length > IMAGE_PERSIST_MAX_BYTES) {
    ref.stored = false; // 体积闸门:只留引用,不复制字节
    return ref;
  }
  const dir = _imagesDir();
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, fileName);
  if (!fs.existsSync(target)) {
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, target);
  }
  ref.stored = true;
  return ref;
}

/** 读侧:image_ref → 原 base64 图像块;文件缺失 → 诚实占位 text 块。绝不抛。 */
function _resolveImageRefs(content) {
  if (!Array.isArray(content)) return content;
  try {
    let changed = false;
    const out = content.map((b) => {
      if (!b || b.type !== 'image_ref') return b;
      changed = true;
      try {
        // path 只当文件名用:basename 收敛,防转录文件被写入 ../ 类路径后越界读盘。
        const fileName = path.basename(String(b.path || ''));
        const target = fileName ? path.join(_imagesDir(), fileName) : '';
        if (target && fs.existsSync(target)) {
          const buf = fs.readFileSync(target);
          return {
            type: 'image',
            source: { type: 'base64', media_type: b.mimeType || 'image/png', data: buf.toString('base64') },
          };
        }
      } catch {
        /* fall through to honest placeholder */
      }
      const who = String(b.sha16 || b.path || '未知');
      const missing = b.ocrDigest
        ? `图片正文缺失(引用 ${who}),OCR 摘要: ${b.ocrDigest}`
        : `图片正文缺失(引用 ${who}):字节未落盘或已被清理;需要精确视觉内容请重新附图`;
      return { type: 'text', text: missing };
    });
    return changed ? out : content;
  } catch {
    return content;
  }
}

// ── JSONL Transcript (借鉴 Claude Code append-only + parentUuid chain) ──

/**
 * 追加单条消息到 JSONL transcript.
 * 每条消息自动分配 uuid，parentUuid 指向前一条链式参与消息。
 *
 * @param {string} sessionId
 * @param {object} msg - { role, content, ... }
 * @param {string} [parentUuid] - 前一条消息的 uuid
 * @param {string} [projectDir] - 目标项目桶目录（写侧）
 * @param {Array<object>} [_traceChainBatch] - 可选批累加器（ Medium-1 批量写链用）
 * @returns {{ uuid: string, parentUuid: string|null }}
 */
function appendMessage(sessionId, msg, parentUuid = null, projectDir = null, _traceChainBatch = null) {
  if (!sessionId) {
    return null;
  }

  const uuid = msg.uuid || _uuid();
  // [DESIGN-ARCH-163] D3 写侧:block-array 里的 base64 图像块引用化(门控关/string → 逐字节旧行为)。
  let content = msg.content || '';
  if (Array.isArray(content) && _imagePersistEnabled()) {
    try {
      content = content.map((b) => {
        if (!b || typeof b !== 'object') return b;
        try {
          return _imageBlockToRef(b) || b;
        } catch {
          return b; // 单块失败 → 原样落盘(旧行为),绝不阻断整条消息
        }
      });
    } catch {
      /* keep raw content */
    }
  }
  const entry = {
    uuid,
    parentUuid: parentUuid || null,
    role: msg.role || 'unknown',
    content,
    timestamp: msg.timestamp || Date.now(),
    isMeta: msg.isMeta || false,
    isCompactSummary: msg.isCompactSummary || false,
  };

  // 让逐回合回溯(rewind)的 checkpointId 随 JSONL 往返存活(单一真源 rewindResume)。
  // 门控 KHY_REWIND_PERSIST 关 → 不搬任何字段 = 写出的行字节不变(向后兼容)。
  try {
    require('./rewindResume').carryRewindFields(msg, entry);
  } catch {
    /* fail-soft */
  }

  // Optional structured turn artifacts: ordered turn timeline (_timeline),
  // tool-call summaries (_toolCalls) and turn stats (_turnStats). Present-only
  // pass-through — when the caller did not attach them, the emitted JSONL line
  // stays byte-identical to the legacy format (backward-compat red line). Old
  // readers ignore unknown fields, same additive contract as `_khyTrace`.
  try {
    if (Array.isArray(msg._timeline) && msg._timeline.length > 0) {
      entry._timeline = msg._timeline;
    }
    if (Array.isArray(msg._toolCalls) && msg._toolCalls.length > 0) {
      entry._toolCalls = msg._toolCalls;
    }
    if (
      msg._desktopTranscript &&
      typeof msg._desktopTranscript === 'object' &&
      Object.keys(msg._desktopTranscript).length > 0
    ) {
      entry._desktopTranscript = msg._desktopTranscript;
    }
    if (
      msg._turnStats &&
      typeof msg._turnStats === 'object' &&
      Object.keys(msg._turnStats).length > 0
    ) {
      entry._turnStats = msg._turnStats;
    }
  } catch {
    /* fail-soft: artifacts are additive evidence, never block the write */
  }

  // DESIGN-ARCH-047: 附加溯源信封 `_khyTrace`（增量、向后兼容；旧 reader 忽略未知字段）。
  // 显式传入则原样保留；否则据 role + 可选 provenance 提示盖戳。缺省 fail-safe 到
  // khy-local / verified，绝不把本地内容误标为外部。
  try {
    const khyTrace = require('./domain/trajectory/trajectoryProvenance/khyTrace');
    if (msg._khyTrace && typeof msg._khyTrace === 'object') {
      entry._khyTrace = msg._khyTrace;
    } else {
      const hint =
        msg._khyProvenance && typeof msg._khyProvenance === 'object' ? msg._khyProvenance : {};
      entry._khyTrace = khyTrace.makeTrace({
        producer: hint.producer,
        producerId: hint.producerId,
        trust: hint.trust,
        kind: hint.kind || (entry.role === 'assistant' ? khyTrace.KIND.TEXT : undefined),
        at: entry.timestamp,
        contradictions: hint.contradictions,
      });
    }
  } catch {
    /* trace 是增量证据，失败绝不阻断消息写入 */
  }

  const jsonlFile = _jsonlPath(sessionId, projectDir);
  const dir = path.dirname(jsonlFile);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* exists */
  }

  // append-only: 追加一行 JSON。
  // 耐久写:每轮收尾写的 transcript 是 resume/rewind 主恢复产物,append 后 fsync 刷盘
  // (与 snapshot _writeAtomic / 文件头 G6 标准一致),让「完成即落盘」落到稳定存储。
  // 门控 KHY_DURABLE_TRANSCRIPT 关 → 字节回退到 fs.appendFileSync(无 fsync)。
  //
  // 单写者租约前置:拿不到/已失去租约 → **不写**(返回 null),并由
  // _assertSessionLeaseOwner 发出一次 loud notice。宁可少写一行让人看见,
  // 也不两个进程交错写把 JSONL 写成半行。
  if (!_assertSessionLeaseOwner().ok) {
    return null;
  }
  _appendDurable(jsonlFile, JSON.stringify(entry) + '\n');

  // DESIGN-ARCH-047 P2: 防篡改 sidecar 哈希链（与 JSONL 并列、append-only）。
  // 把本条 turn 绑定进 prevHash→hash 链，事后改 transcript 会被 verify 当场抓出。
  // best-effort：链失败绝不让消息写入失败（防呆②：fail-soft，断/缺链告警不 brick）。
  try {
    const traceChain = require('./domain/trajectory/trajectoryProvenance/traceChain');
    const tr = entry._khyTrace || {};
    const tcRecord = {
      uuid: entry.uuid,
      producer: tr.producer,
      trust: tr.trust,
      content: entry.content,
      at: entry.timestamp,
    };
    if (Array.isArray(_traceChainBatch)) {
      _traceChainBatch.push(tcRecord);
    } else {
      traceChain.append(traceChain.chainPathFor(jsonlFile), tcRecord);
    }
  } catch {
    /* 链是事后审计 evidence，写入失败不阻断热路径 */
  }

  return { uuid, parentUuid: entry.parentUuid };
}

/**
 * 从 JSONL transcript 重建对话链。
 * 从 leafUuid 反向遍历 parentUuid 链，返回完整消息序列。
 *
 * @param {string} sessionId
 * @param {string} [leafUuid] - 末端 uuid, null 则自动取最后一条
 * @returns {Array<object>} 按时间顺序排列的消息链
 */
function buildConversationChain(sessionId, leafUuid = null) {
  const jsonlFile = _jsonlPath(sessionId);
  if (!fs.existsSync(jsonlFile)) {
    return [];
  }

  const raw = fs.readFileSync(jsonlFile, 'utf-8');
  const lines = raw.split('\n').filter(Boolean);
  if (lines.length === 0) {
    return [];
  }

  // 构建 uuid -> entry 映射
  const byUuid = new Map();
  let lastUuid = null;
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.uuid) {
        byUuid.set(entry.uuid, entry);
        lastUuid = entry.uuid;
      }
    } catch {
      /* skip corrupt line */
    }
  }

  // 从 leaf 反向遍历
  const leaf = leafUuid || lastUuid;
  if (!leaf) {
    return [];
  }

  const chain = [];
  let current = leaf;
  const visited = new Set();
  while (current && byUuid.has(current) && !visited.has(current)) {
    visited.add(current);
    chain.unshift(byUuid.get(current));
    current = byUuid.get(current).parentUuid;
  }

  // [DESIGN-ARCH-163] D3 读侧:image_ref 在此回解析为原图像块(消费者与旧行为完全等效),
  // 文件缺失则降级为诚实占位文本。盘上原始行不动——校验/审计轨照常看到落盘原文。
  return chain.map((e) => {
    try {
      return e && Array.isArray(e.content) ? { ...e, content: _resolveImageRefs(e.content) } : e;
    } catch {
      return e;
    }
  });
}

/**
 * DESIGN-ARCH-047 P5: 只读校验某会话的防篡改 sidecar 哈希链。
 * 交叉核对链记录与盘上 JSONL 正文（contentHash），同时抓「改链」「改正文」「删行」。
 * 路径解析复用本模块 `_jsonlPath`（单一真源），不向调用方泄露私有内部。
 * fail-soft：任何异常 → `{available:false}`，绝不抛（防呆②：缺/断链告警不 brick）。
 *
 * @param {string} sessionId
 * @returns {{ok:boolean, available:boolean, length:number, brokenAt:number|null, reason:string|null}}
 */
function verifyTraceChain(sessionId) {
  try {
    const jsonlFile = _jsonlPath(sessionId);
    if (!fs.existsSync(jsonlFile)) {
      return {
        ok: false,
        available: false,
        length: 0,
        brokenAt: null,
        reason: 'transcript 不存在',
      };
    }
    const traceChain = require('./domain/trajectory/trajectoryProvenance/traceChain');
    const chainFile = traceChain.chainPathFor(jsonlFile);
    const entries = buildConversationChain(sessionId);
    return traceChain.verifyAgainstEntries(chainFile, entries);
  } catch (e) {
    return {
      ok: false,
      available: false,
      length: 0,
      brokenAt: null,
      reason: e && e.message ? e.message : String(e),
    };
  }
}

/**
 * 获取 JSONL transcript 的所有 leaf UUID (没有子节点的消息)
 * @param {string} sessionId
 * @returns {string[]}
 */
function getLeafUuids(sessionId) {
  const jsonlFile = _jsonlPath(sessionId);
  if (!fs.existsSync(jsonlFile)) {
    return [];
  }

  const raw = fs.readFileSync(jsonlFile, 'utf-8');
  const lines = raw.split('\n').filter(Boolean);

  const allUuids = new Set();
  const parentUuids = new Set();
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.uuid) {
        allUuids.add(entry.uuid);
      }
      if (entry.parentUuid) {
        parentUuids.add(entry.parentUuid);
      }
    } catch {
      /* skip */
    }
  }

  return [...allUuids].filter((u) => !parentUuids.has(u));
}

/**
 * Persist a session to disk (双轨: JSONL + JSON snapshot).
 * @param {string} sessionId - Unique session identifier
 * @param {object} state - Session state to persist
 * @param {Array} state.messages - Conversation messages
 * @param {string} [state.title] - Session title
 * @param {string} [state.model] - Model used
 * @param {object} [state.metadata] - Additional metadata
 * @returns {string} sessionId
 */
function persistSession(sessionId, state) {
  if (!sessionId) {
    sessionId = 'sess-' + crypto.randomBytes(4).toString('hex');
  }

  const messages = state.messages || [];
  const cwd = (state.metadata && state.metadata.cwd) || process.cwd();
  const bucketDir = _bucketDirFromCwd(cwd);
  _writeProjectMeta(bucketDir, cwd);

  // ── JSONL 追加（增量写入新消息） ──
  const jsonlFile = _jsonlPath(sessionId, bucketDir);
  const _fast = _sessionPersistFastEnabled();

  let existingCount = 0;
  let seededLastUuid = null; // fast 路径下从缓存/单次读得到的末条 uuid
  let _cacheHit = false;

  if (_fast) {
    const cached = _appendIndexCache.get(jsonlFile);
    if (cached) {
      existingCount = cached.count;
      seededLastUuid = cached.lastUuid;
      _cacheHit = true;
    } else {
      // 单次全量读:一趟同时得到 行数 + 末条 uuid(替代原来的两次 readFileSync）。
      try {
        const raw = fs.readFileSync(jsonlFile, 'utf-8');
        const lines = raw.split('\n');
        let count = 0;
        let lastLine = '';
        for (let i = 0; i < lines.length; i++) {
          if (lines[i]) {
            count++;
            lastLine = lines[i];
          }
        }
        existingCount = count;
        if (count > 0) {
          try {
            seededLastUuid = (JSON.parse(lastLine) || {}).uuid || null;
          } catch {
            seededLastUuid = null;
          }
        }
      } catch {
        /* 新文件 */ existingCount = 0;
        seededLastUuid = null;
      }
    }
  } else {
    // 逐字节回退:原路径第一次全量读(仅数行)。
    try {
      const raw = fs.readFileSync(jsonlFile, 'utf-8');
      existingCount = raw.split('\n').filter(Boolean).length;
    } catch {
      /* 新文件 */
    }
  }

  if (messages.length > existingCount) {
    // 只追加新消息
    let parentUuid = _fast ? seededLastUuid : null;
    // 取已有的最后一个 uuid 作为 parent
    if (!_fast && existingCount > 0) {
      try {
        const raw = fs.readFileSync(jsonlFile, 'utf-8');
        const lines = raw.split('\n').filter(Boolean);
        const last = JSON.parse(lines[lines.length - 1]);
        parentUuid = last.uuid || null;
      } catch {
        /* ok */
      }
    }

    let appendedCount = 0;
    // Medium-1: 批量累积 trace chain 记录,循环结束后一次写出,把 O(n²) 读写成 O(n)。
    const _tcBatch = [];
    for (let i = existingCount; i < messages.length; i++) {
      const result = appendMessage(sessionId, messages[i], parentUuid, bucketDir, _tcBatch);
      if (result) {
        parentUuid = result.uuid;
        appendedCount += 1;
      }
    }
    if (_tcBatch.length > 0) {
      try {
        const traceChain = require('./domain/trajectory/trajectoryProvenance/traceChain');
        traceChain.appendBatch(traceChain.chainPathFor(jsonlFile), _tcBatch);
      } catch {
        /* 链是事后审计 evidence，批量写入失败不阻断热路径 */
      }
    }
    // 只有真实追加成功的行才推进缓存；lease 拒写时下一次必须从真实磁盘位置重试。
    if (_fast) {
      _appendIndexCache.set(jsonlFile, { count: existingCount + appendedCount, lastUuid: parentUuid });
    }
  } else if (_fast) {
    // 未追加(含压缩/orphan-pop 使 messages.length ≤ existingCount)也把播种值写回缓存,
    // 免下轮再次全量读盘;count 保持等于文件行数,不变量成立。
    _appendIndexCache.set(jsonlFile, { count: existingCount, lastUuid: seededLastUuid });
  }

  // ── JSON 快照 (保持兼容) ──
  const data = {
    sessionId,
    title: state.title || '',
    model: state.model || '',
    messages,
    messageCount: messages.length,
    metadata: state.metadata || {},
    createdAt: state.createdAt || Date.now(),
    updatedAt: Date.now(),
  };

  const _snapshotPath = _filePath(sessionId, bucketDir);
  const _snapshotToken = {};
  _snapshotWriteTokens.set(_snapshotPath, _snapshotToken);
  const _writeSnapshot = () => {
    _writeAtomic(_snapshotPath, JSON.stringify(data, null, 2));

    // Write-through to search index (best-effort, non-blocking)
    try {
      const searchIndex = require('./sessionSearchIndex');
      searchIndex.init();
      searchIndex.indexSession(sessionId, data);
    } catch {
      /* search index is optional */
    }
  };

  // 快照是兼容/元数据产物:权威恢复源是已同步 fsync 落盘的 JSONL,且 restoreSession 的消息
  // 取自 JSONL、仅从快照补 title/model/metadata。故对**进程内已建立**的会话(cache hit=非
  // 首轮/非 fork/非 resume 首触)把「整份 pretty re-stringify + 阻塞 fsync + rename」挪出本轮
  // 收尾 tick,让用户回车后可立刻输入下一条(setImmediate 在下一次用户输入前必已排空,内容
  // 与同步写字节相同)。首轮/fork/新会话(cache miss)仍同步写,保证紧随其后的同步读回(如
  // /fork → resumePersistedSession 取 title/model/metadata)拿得到。门控关 → 一律同步(逐字节
  // 回退今日行为,含 _writeAtomic 抛错向上传播)。
  if (_fast && _cacheHit && state.syncSnapshot !== true) {
    setImmediate(() => {
      if (_snapshotWriteTokens.get(_snapshotPath) !== _snapshotToken) return;
      try {
        _writeSnapshot();
      } catch {
        /* best-effort: JSONL 才是权威源 */
      }
    });
  } else {
    _writeSnapshot();
  }

  return sessionId;
}

/**
 * G6: 保存检查点 — 中间状态快照，不覆盖主文件
 */
function saveCheckpoint(sessionId, state) {
  if (!sessionId) {
    return;
  }
  const cwd = (state.metadata && state.metadata.cwd) || process.cwd();
  const bucketDir = _bucketDirFromCwd(cwd);
  const data = {
    sessionId,
    checkpoint: true,
    messages: state.messages || [],
    metadata: state.metadata || {},
    savedAt: Date.now(),
  };
  try {
    _writeAtomic(_checkpointPath(sessionId, bucketDir), JSON.stringify(data));
  } catch {
    /* 检查点失败不中断主流程 */
  }
}

/**
 * G6: 加载检查点 — 如果主文件损坏，尝试从检查点恢复
 */
function loadCheckpoint(sessionId) {
  try {
    const raw = fs.readFileSync(_checkpointPath(sessionId), 'utf-8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Restore a session from disk.
 * 优先从 JSONL transcript 重建，退回 JSON snapshot，最后尝试检查点。
 * @param {string} sessionId
 * @param {object} [opts]
 * @param {string} [opts.leafUuid] - 指定分支末端
 * @returns {object|null}
 */
function restoreSession(sessionId, opts = {}) {
  // 尝试 JSONL 优先
  const chain = buildConversationChain(sessionId, opts.leafUuid || null);
  if (chain.length > 0) {
    // 补充元数据从 JSON snapshot
    let meta = {};
    try {
      const raw = fs.readFileSync(_filePath(sessionId), 'utf-8');
      meta = JSON.parse(raw);
    } catch {
      /* ok */
    }
    const snapshotMessages = Array.isArray(meta.messages) ? meta.messages : [];
    const snapshotByUuid = new Map(
      snapshotMessages
        .filter((m) => m && typeof m === 'object' && m.uuid)
        .map((m) => [m.uuid, m])
    );
    const snapshotAssistants = snapshotMessages.filter(
      (m) => m && typeof m === 'object' && m.role === 'assistant'
    );
    const artifactKeys = ['_timeline', '_toolCalls', '_turnStats', '_desktopTranscript'];
    let assistantOrdinal = 0;
    return {
      sessionId,
      title: meta.title || '',
      model: meta.model || '',
      messages: chain.map((e, index) => {
        const currentAssistantOrdinal = e.role === 'assistant' ? assistantOrdinal++ : -1;
        const m = {
          role: e.role,
          content: e.content,
          uuid: e.uuid,
          parentUuid: e.parentUuid,
          timestamp: e.timestamp,
        };
        // JSONL 行本身可能已带产物；快照通常更新（attachTurnArtifacts 在行追加后执行），
        // 因此按 uuid 覆盖，再以同下标角色/内容一致作为老会话的安全兜底。
        const snapshotAssistant = currentAssistantOrdinal >= 0
          ? snapshotAssistants[currentAssistantOrdinal]
          : null;
        const snapshotMessage =
          snapshotByUuid.get(e.uuid) ||
          snapshotMessages.find((m) =>
            m &&
            m.role === e.role &&
            JSON.stringify(m.content) === JSON.stringify(e.content) &&
            artifactKeys.some((key) => m[key] !== undefined)
          ) ||
          (snapshotAssistant && artifactKeys.some((key) => snapshotAssistant[key] !== undefined)
            ? snapshotAssistant
            : null) ||
          (snapshotMessages[index] &&
          snapshotMessages[index].role === e.role &&
          JSON.stringify(snapshotMessages[index].content) === JSON.stringify(e.content)
            ? snapshotMessages[index]
            : null);
        if (e.isMeta !== undefined || snapshotMessage?.isMeta !== undefined) {
          m.isMeta = e.isMeta === true || snapshotMessage?.isMeta === true;
        }
        if (e.isCompactSummary !== undefined || snapshotMessage?.isCompactSummary !== undefined) {
          m.isCompactSummary = e.isCompactSummary === true || snapshotMessage?.isCompactSummary === true;
        }
        for (const key of artifactKeys) {
          if (e[key] !== undefined) m[key] = e[key];
          if (snapshotMessage && snapshotMessage[key] !== undefined) m[key] = snapshotMessage[key];
        }
        // 把回溯字段(checkpointId)从 JSONL 条目搬回消息(门控关 → 恒等,m 不变)。
        try {
          require('./rewindResume').carryRewindFields(e, m);
        } catch {
          /* fail-soft */
        }
        return m;
      }),
      messageCount: chain.length,
      metadata: meta.metadata || {},
      createdAt: meta.createdAt || (chain[0] && chain[0].timestamp) || Date.now(),
      updatedAt:
        meta.updatedAt ||
        (chain[chain.length - 1] && chain[chain.length - 1].timestamp) ||
        Date.now(),
      _source: 'jsonl',
    };
  }

  // 退回 JSON snapshot
  try {
    const raw = fs.readFileSync(_filePath(sessionId), 'utf-8');
    return { ...JSON.parse(raw), _source: 'json' };
  } catch {
    // 会话快照 JSON 损坏/截断:承 sessionFileRepair 叶(此前零消费者),先尝试结构修复再
    // 还原,而不是直接把整段会话丢给检查点/null。直接服务「完整的简单的还原」——损坏快照
    // 从「整段丢失」变「salvage 后还原」。门控 KHY_SESSION_FILE_REPAIR 关 → 跳过修复,逐字节
    // 回退到旧的 checkpoint/null。fail-soft:修复任何异常都落回既有兜底,绝不打断还原。
    const _repairEnabled = !['0', 'false', 'off', 'no'].includes(
      String(process.env.KHY_SESSION_FILE_REPAIR || 'true')
        .trim()
        .toLowerCase()
    );
    if (_repairEnabled) {
      try {
        const { repairSessionFile, tryParsePartialJson } = require('./sessionFileRepair');
        const _snapPath = _filePath(sessionId);
        const res = repairSessionFile(_snapPath, { dryRun: false, backup: true });
        if (res && res.repaired) {
          // 修复重写了快照(原子写 + .bak):re-read 干净结果还原。
          const raw = fs.readFileSync(_snapPath, 'utf-8');
          const parsed = JSON.parse(raw);
          const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
          return { ...parsed, messageCount: msgs.length, _source: 'json-repaired' };
        }
        // 修复未重写(截断前缀 partial-parse 出的对象本身「有效无警告」→ 叶子按约定不落盘),
        // 但磁盘仍是坏的:最后一搏用同叶 tryParsePartialJson 从原始字节 salvage 出可用会话。
        const salvaged = tryParsePartialJson(fs.readFileSync(_snapPath, 'utf-8'));
        if (salvaged && typeof salvaged === 'object') {
          const msgs = Array.isArray(salvaged.messages) ? salvaged.messages : [];
          if (msgs.length > 0) {
            return { ...salvaged, messageCount: msgs.length, _source: 'json-repaired' };
          }
        }
      } catch {
        /* fail-soft:修复失败 → 落回既有兜底 */
      }
    }
    // 最后尝试检查点
    const checkpoint = loadCheckpoint(sessionId);
    if (checkpoint) {
      return { ...checkpoint, _source: 'checkpoint' };
    }
    return null;
  }
}

// ── Parsed-metadata cache (L2a of [DESIGN-PERF-003]) ──
// listPersistedSessions() sits on the TUI startup critical path: the first frame
// reaches it via sessionColorState._seedOnce → getCurrentSessionId, and the todo
// store resolves the session id through the same route, so the work was done
// twice in one frame. Each call used to readFileSync + JSON.parse EVERY snapshot
// — hundreds of files, ~10MB of JSON parsed with the event loop held.
//
// Cache the parsed metadata per file, keyed by (mtimeMs, size), so a repeat call
// only stats. Output is unchanged: a file whose mtime or size moved is re-read,
// entries for vanished files are pruned, and callers still get a fresh object.
// Hence no gate and no caller changes are needed. The one theoretical stale
// window is a file rewritten to an identical size within the same mtime tick.
let _sessionMetaCache = new Map(); // absPath -> { mtimeMs, size, meta }

/**
 * Build the listed metadata for one snapshot's parsed JSON.
 * @param {string} file absolute snapshot path
 * @param {object} data parsed JSON
 * @param {string} root sessions root, so a root-level file reports projectDir ''
 * @returns {object} metadata row
 */
// Synthetic user-role messages that the agent loop injects into history. They
// are protocol payloads, not things the human typed, so they must never become
// the session's display title (sidebar used to show "[Tool Result] You are a
// gener...", "[SYSTEM: ...]", "/cost请用 shell ..." as task names).
const _SYNTHETIC_USER_PREFIXES = [
  '[Tool Result]',
  '[Tool execution results]',
  '[SYSTEM:',
  // ⚠ [DESIGN-ARCH-198] §2.1（W2）：重复请求轮次旁注用的是**无冒号**形态
  // 「[SYSTEM] 重复请求识别:…」（注入点见 toolUseLoopCore）。此前只收 '[SYSTEM:'
  // → 这条**不是人敲的**旁注被当成真人输入，参与会话标题选取与「合成消息」判定。
  '[SYSTEM]',
  '[结构化提示词]',
  '@',
  '#',
  '$',
  '/',
];

// Leading punctuation survives content flattening (e.g. an empty first part
// leaves "，请用一句话介绍你自己"); strip it so titles start with a word.
const _LEADING_PUNCT_RE = /^[\s，。、,.!！?？：:；;…·\-—_]+/;

/**
 * Flatten one message's content (string | part array | {text}) to display text.
 * @param {unknown} content
 * @returns {string}
 */
function _flattenMessageContent(content) {
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === 'object' ? p.text || '' : String(p || '')))
      .join(' ');
  }
  if (content && typeof content === 'object') return content.text || '';
  return String(content || '');
}

/**
 * True when a user-role message was machine-injected (tool result relay,
 * system protocol, slash/@-command) and is unfit as a title source.
 * @param {string} text flattened content
 * @returns {boolean}
 */
function _isSyntheticUserMessage(text) {
  return _SYNTHETIC_USER_PREFIXES.some((p) => text.startsWith(p));
}

/**
 * Pick the first real (human-typed) user message as the title candidate.
 * Falls back to the first user message of any kind when every entry is
 * synthetic, so the field stays populated.
 * @param {Array<{role?: string, content?: unknown}>|undefined} messages
 * @returns {string} cleaned single-line text, max 200 chars
 */
function _pickTitleCandidate(messages) {
  if (!Array.isArray(messages)) return '';
  const users = messages.filter((m) => m && m.role === 'user');
  const flattened = users.map((m) => _flattenMessageContent(m.content).replace(/\s+/g, ' ').trim());
  const real = flattened.find((t) => t && !_isSyntheticUserMessage(t));
  let chosen = real !== undefined ? real : flattened.find((t) => t) || '';
  if (real === undefined) {
    // Pathological session (every user message synthetic): keep a non-empty
    // fallback but strip the injection markers so the title stays readable.
    let stripped = chosen;
    for (let i = 0; i < 3; i++) {
      const marker = _SYNTHETIC_USER_PREFIXES.find((p) => stripped.startsWith(p));
      if (!marker) break;
      stripped = stripped.slice(marker.length).trim();
    }
    chosen = stripped;
  }
  return chosen.replace(_LEADING_PUNCT_RE, '').slice(0, 200);
}

function _buildSessionMeta(file, data, root) {
  const projectDir = path.dirname(file);
  const firstUserMessage = _pickTitleCandidate(data.messages);
  // 来源标记（[DESIGN-ARCH-183] §4）：会话落库那一刻写进 metadata.source。
  // 分组读时直接用它归组，不靠标题猜 —— 老会话没有这个字段，按「无来源」处理。
  const source = (data.metadata && data.metadata.source) || null;
  return {
    sessionId: data.sessionId,
    title: data.title || '(untitled)',
    model: data.model || '',
    messageCount: data.messageCount || 0,
    createdAt: data.createdAt || 0,
    updatedAt: data.updatedAt || 0,
    projectDir: projectDir === root ? '' : projectDir,
    cwd: (data.metadata && data.metadata.cwd) || '',
    firstUserMessage,
    sourceType: source && typeof source.type === 'string' ? source.type : '',
    sourceId: source && source.id !== undefined && source.id !== null ? String(source.id) : '',
    // AGT-03：列表投影带上会话属主（迁移前落盘的旧会话为空串）。
    // 只加字段、不改既有字段；读取方按「空串 = 无属主」处理。
    ownerUserId:
      data.metadata && data.metadata.ownerUserId != null
        ? String(data.metadata.ownerUserId)
        : '',
    // 会话类型（[API 测试隔离]）：只有**显式**标记为 'api_test' 的会话才会被
    // 普通会话列表过滤掉。老快照没有这个字段 → 空串 → 一律按普通聊天处理。
    // 判据只看这一个显式标记，绝不按标题/字数/时长猜测。
    sessionType:
      data.metadata && typeof data.metadata.sessionType === 'string'
        ? data.metadata.sessionType
        : '',
    apiTestMarkedAt:
      data.metadata && Number.isFinite(Number(data.metadata.apiTestMarkedAt))
        ? Number(data.metadata.apiTestMarkedAt)
        : 0,
    // 归档（[智能整理]）：显式 metadata.archived === true 才从普通列表隐藏。
    // 归档 ≠ 删除：JSONL/快照原样保留，`listArchivedSessions` 可列、可恢复。
    archived: Boolean(data.metadata && data.metadata.archived === true),
    archivedAt:
      data.metadata && Number.isFinite(Number(data.metadata.archivedAt))
        ? Number(data.metadata.archivedAt)
        : 0,
    // 收藏 / 置顶 / 重要：当前 UI 没有写入入口（只读识别），但智能整理的
    // 「保护条件优先于评分」必须认这些字段 —— 未来侧栏加上入口即可自动生效。
    starred: Boolean(data.metadata && data.metadata.starred === true),
    pinned: Boolean(data.metadata && data.metadata.pinned === true),
    important: Boolean(data.metadata && data.metadata.important === true),
  };
}

/**
 * Metadata for one snapshot file, served from the cache when the file's
 * (mtimeMs, size) is unchanged; otherwise re-read and re-parsed. Unreadable or
 * corrupt files return null so the caller skips them — the behaviour before the
 * cache existed. `seen` collects the files the cache now tracks so the caller can
 * prune ones that disappeared.
 *
 * @param {string} file
 * @param {string} root
 * @param {Set<string>} seen
 * @returns {object|null}
 */
function _readSessionMetaCached(file, root, seen) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const cached = _sessionMetaCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    seen.add(file);
    return cached.meta;
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    const meta = _buildSessionMeta(file, data, root);
    _sessionMetaCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, meta });
    seen.add(file);
    return meta;
  } catch {
    return null; // corrupt — skip, and deliberately do not cache
  }
}

/**
 * List all persisted sessions with metadata.
 *
 * 默认**不含**显式标记为 API 测试的会话（`metadata.sessionType === 'api_test'`）：
 * 测试记录属于独立管理面，不能污染普通聊天列表。需要测试会话时用
 * `listApiTestSessions()` 或 `{ includeApiTests: true }`。
 * 老快照没有该字段 → 一律按普通聊天返回（默认行为逐字节不变）。
 *
 * @param {object} [opts]
 * @param {number} [opts.limit=50]
 * @param {boolean} [opts.includeApiTests=false] 是否把 API 测试会话也列出来
 * @param {boolean} [opts.includeArchived=false] 是否把已归档会话也列出来
 * @returns {Array<{ sessionId: string, title: string, model: string, messageCount: number, updatedAt: number, projectDir: string, cwd: string, sourceType: string, sourceId: string, sessionType: string }>}
 */
function listPersistedSessions(opts = {}) {
  const root = _sessionsDir();
  const limit = opts.limit || 50;
  const includeApiTests = opts.includeApiTests === true;
  const includeArchived = opts.includeArchived === true;

  const files = _collectSnapshotFiles();
  if (files.length === 0) {
    return [];
  }

  const seen = new Set();
  const sessions = [];
  for (const file of files) {
    const meta = _readSessionMetaCached(file, root, seen);
    if (meta) {
      if (!includeApiTests && meta.sessionType === 'api_test') {
        continue;
      }
      // 归档 = 显式状态（metadata.archived）。默认从普通列表隐藏，但会话
      // 文件与消息一条不动；归档列表走 listArchivedSessions。
      if (!includeArchived && meta.archived === true) {
        continue;
      }
      // Fresh object per call, as before the cache — callers may mutate rows.
      sessions.push(Object.assign({}, meta));
    }
  }
  // Drop metadata for snapshots that no longer exist (deleted / cleaned up).
  if (_sessionMetaCache.size !== seen.size) {
    for (const key of Array.from(_sessionMetaCache.keys())) {
      if (!seen.has(key)) {
        _sessionMetaCache.delete(key);
      }
    }
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return sessions.slice(0, limit);
}

/**
 * 列出显式标记为 API 测试的历史会话（新→旧）。
 * 与 `listPersistedSessions` 共用同一份快照解析缓存，不另读一遍盘。
 *
 * @param {number} [limit=200]
 * @returns {Array<object>}
 */
function listApiTestSessions(limit = 200) {
  const safeLimit = Number(limit) > 0 ? Math.min(Number(limit), 1000) : 200;
  const root = _sessionsDir();
  const files = _collectSnapshotFiles();
  if (files.length === 0) return [];
  const seen = new Set();
  const sessions = [];
  for (const file of files) {
    const meta = _readSessionMetaCached(file, root, seen);
    if (meta && meta.sessionType === 'api_test') {
      sessions.push(Object.assign({}, meta));
    }
  }
  if (_sessionMetaCache.size !== seen.size) {
    for (const key of Array.from(_sessionMetaCache.keys())) {
      if (!seen.has(key)) _sessionMetaCache.delete(key);
    }
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return sessions.slice(0, safeLimit);
}

/**
 * 显式把一条历史会话标记为 API 测试（移入测试管理面，从普通列表隐藏）。
 * 只写快照 metadata，不动 JSONL 正文、不改 sessionId、不移动文件。
 *
 * @param {string} sessionId
 * @param {object} [extra] 附加到 metadata.apiTest 的信息（供应商/模型/原因等）
 * @returns {boolean}
 */
function markSessionAsApiTest(sessionId, extra = {}) {
  return updateSessionMetadata(
    sessionId,
    {
      sessionType: 'api_test',
      apiTestMarkedAt: Date.now(),
      apiTest: extra && typeof extra === 'object' ? extra : {},
    },
    { touchUpdatedAt: false },
  );
}

/**
 * 取消 API 测试标记（恢复为普通聊天）。写回 'chat' 而不是删键：
 * 只加字段、不删字段，旧读取方（只认 'api_test'）行为不变。
 * @param {string} sessionId
 * @returns {boolean}
 */
function unmarkSessionAsApiTest(sessionId) {
  return updateSessionMetadata(
    sessionId,
    {
      sessionType: 'chat',
      apiTestMarkedAt: 0,
      apiTest: {},
    },
    { touchUpdatedAt: false },
  );
}

/**
 * 列出已归档的历史会话（新→旧）。归档是**元数据状态**，不是删除、也不是移动
 * 文件：`restoreSession` / JSONL 正文全部原样。与普通列表共用快照解析缓存。
 *
 * @param {number} [limit=500]
 * @returns {Array<object>}
 */
function listArchivedSessions(limit = 500) {
  const safeLimit = Number(limit) > 0 ? Math.min(Number(limit), 5000) : 500;
  const root = _sessionsDir();
  const files = _collectSnapshotFiles();
  if (files.length === 0) return [];
  const seen = new Set();
  const sessions = [];
  for (const file of files) {
    const meta = _readSessionMetaCached(file, root, seen);
    if (meta && meta.archived === true) {
      sessions.push(Object.assign({}, meta));
    }
  }
  if (_sessionMetaCache.size !== seen.size) {
    for (const key of Array.from(_sessionMetaCache.keys())) {
      if (!seen.has(key)) _sessionMetaCache.delete(key);
    }
  }
  sessions.sort((a, b) => (b.archivedAt || b.updatedAt) - (a.archivedAt || a.updatedAt));
  return sessions.slice(0, safeLimit);
}

/**
 * 归档一条会话：写 metadata.archived/archivedAt，不动消息、不移动文件。
 * 普通列表默认不再显示它；`unarchiveSession` 可随时恢复。
 *
 * @param {string} sessionId
 * @param {object} [extra] 附加审计信息（如整理来源）
 * @returns {boolean}
 */
function archiveSession(sessionId, extra = {}) {
  return updateSessionMetadata(
    sessionId,
    {
      archived: true,
      archivedAt: Date.now(),
      archivedBy: extra && typeof extra === 'object' ? extra : {},
    },
    { touchUpdatedAt: false },
  );
}

/**
 * 取消归档（恢复为普通聊天）。写回 false/0 而不是删键：只加字段、不删字段，
 * 旧读取方（只认 archived===true）行为不变。
 * @param {string} sessionId
 * @returns {boolean}
 */
function unarchiveSession(sessionId) {
  return updateSessionMetadata(
    sessionId,
    {
      archived: false,
      archivedAt: 0,
      archivedBy: {},
    },
    { touchUpdatedAt: false },
  );
}

/**
 * 按需读取一条会话的消息，供智能整理扫描使用（只读）。
 *
 * 与 `restoreSession` 的区别：不重建 parentUuid 链、不读快照里的产物字段，
 * 只按行顺序解析 JSONL 前 maxMessages 条；JSONL 不存在时退回快照 messages。
 * 返回的条数由调用方限制，保证「不一次性把全部消息加载到前端」。
 *
 * @param {string} sessionId
 * @param {{maxMessages?: number}} [opts]
 * @returns {{messages: Array<object>, totalLines: number, truncated: boolean, source: string}}
 */
function readSessionForScan(sessionId, opts = {}) {
  const maxMessages = Math.max(1, Math.min(1000, Number(opts.maxMessages) || 200));
  const jsonlFile = _jsonlPath(sessionId);
  try {
    if (fs.existsSync(jsonlFile)) {
      const raw = fs.readFileSync(jsonlFile, 'utf-8');
      const lines = raw.split('\n');
      const messages = [];
      let totalLines = 0;
      for (const line of lines) {
        if (!line) continue;
        totalLines += 1;
        if (messages.length >= maxMessages) continue;
        try {
          const entry = JSON.parse(line);
          if (entry && typeof entry === 'object') {
            messages.push({
              role: entry.role,
              content: entry.content,
              timestamp: entry.timestamp,
              _toolCalls: entry._toolCalls,
              attachments: entry.attachments,
            });
          }
        } catch {
          /* 跳过损坏行：扫描是建议器，不为一行坏数据阻断整次 */
        }
      }
      return {
        messages,
        totalLines,
        truncated: totalLines > messages.length,
        source: 'jsonl',
      };
    }
    // 没有 JSONL：退回快照正文（旧会话可能只有 .json）。
    const snap = JSON.parse(fs.readFileSync(_filePath(sessionId), 'utf-8'));
    const all = Array.isArray(snap.messages) ? snap.messages : [];
    return {
      messages: all.slice(0, maxMessages),
      totalLines: all.length,
      truncated: all.length > maxMessages,
      source: 'json',
    };
  } catch {
    return { messages: [], totalLines: 0, truncated: false, source: 'none' };
  }
}

/**
 * 删除持久化会话（**硬删除**，不可恢复）。
 * @param {string} sessionId
 * @returns {boolean}
 */
function deleteSession(sessionId) {
  let removed = false;
  for (const ext of ['.json', '.jsonl', '.checkpoint.json']) {
    const target = _locateSessionFile(sessionId, ext);
    if (target) {
      try {
        fs.unlinkSync(target);
        removed = true;
      } catch {
        /* ignore */
      }
    }
  }
  // Remove from search index
  try {
    const searchIndex = require('./sessionSearchIndex');
    searchIndex.removeSessionIndex(sessionId);
  } catch {
    /* optional */
  }
  return removed;
}

/**
 * Rename (set the title of) a persisted session.
 *
 * Titles live in the JSON snapshot (single source of truth for metadata); the
 * JSONL transcript is append-only and carries no title, so a rename only needs
 * to rewrite the snapshot atomically and refresh the search index. The on-disk
 * `cwd`/bucket is preserved by writing back into the snapshot's own directory.
 *
 * @param {string} sessionId
 * @param {string} newTitle - trimmed and capped at 200 chars (mirrors the web store)
 * @returns {boolean} true if a snapshot was found and updated
 */
function renameSession(sessionId, newTitle) {
  const file = _locateSessionFile(sessionId, '.json');
  if (!file) {
    return false;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return false;
  }

  data.title = String(newTitle == null ? '' : newTitle)
    .trim()
    .slice(0, 200);
  // 手动改名标记：后续自动标题（终端/桌面续写时按首条用户消息重新生成）不得
  // 再覆盖用户亲口定的标题，两端共用同一份快照。
  const meta =
    data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata)
      ? { ...data.metadata }
      : {};
  if (data.title) {
    meta.titleSource = 'user';
  } else {
    delete meta.titleSource;
  }
  data.metadata = meta;
  data.updatedAt = Date.now();

  try {
    _writeAtomic(file, JSON.stringify(data, null, 2));
  } catch {
    return false;
  }

  // Refresh the search index title (best-effort, non-blocking).
  try {
    const searchIndex = require('./sessionSearchIndex');
    searchIndex.init();
    searchIndex.indexSession(data.sessionId || sessionId, data);
  } catch {
    /* search index is optional */
  }

  return true;
}

/**
 * Cheaply load a session's snapshot metadata WITHOUT rebuilding the message chain.
 *
 * `listPersistedSessions` projects away `metadata` (only surfaces `cwd`), and
 * `restoreSession` rebuilds the full JSONL message chain (heavy). The session
 * topology only needs each node's `metadata` (forkedFrom + insight/memory slots)
 * plus title/updatedAt/messageCount — all of which live in the JSON snapshot.
 * This reads just that snapshot.
 *
 * @param {string} sessionId
 * @returns {{ sessionId, title, model, messageCount, updatedAt, createdAt, metadata }|null}
 */
function loadSessionMeta(sessionId) {
  const file = _locateSessionFile(sessionId, '.json');
  if (!file) {
    return null;
  }
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return {
      sessionId: data.sessionId || sessionId,
      title: data.title || '',
      model: data.model || '',
      messageCount: data.messageCount || 0,
      updatedAt: data.updatedAt || 0,
      createdAt: data.createdAt || 0,
      metadata: data.metadata && typeof data.metadata === 'object' ? data.metadata : {},
    };
  } catch {
    return null;
  }
}

/**
 * Patch a persisted session's `metadata` in place (mirror of renameSession).
 *
 * Metadata lives in the JSON snapshot (single source of truth); the JSONL
 * transcript is append-only and carries no metadata. So an in-place metadata
 * update only needs to rewrite the snapshot atomically and refresh the search
 * index — far cheaper than a full restore→persist round-trip. Used by the
 * session-topology slots (insight / memory / per-node systemPrompt).
 *
 * @param {string} sessionId
 * @param {object} patch - shallow-merged into the snapshot's `metadata`
 * @param {{touchUpdatedAt?: boolean}} [opts] touchUpdatedAt=false 时保留原 updatedAt
 *   （归档/标记这类**整理元数据**不该让会话假装「刚聊过」）
 * @returns {boolean} true if a snapshot was found and updated
 */
function updateSessionMetadata(sessionId, patch, opts = {}) {
  if (!patch || typeof patch !== 'object') {
    return false;
  }
  const file = _locateSessionFile(sessionId, '.json');
  if (!file) {
    return false;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return false;
  }

  data.metadata = Object.assign({}, data.metadata || {}, patch);
  if (!opts || opts.touchUpdatedAt !== false) {
    data.updatedAt = Date.now();
  }

  try {
    _writeAtomic(file, JSON.stringify(data, null, 2));
  } catch {
    return false;
  }

  // Refresh the search index (best-effort, non-blocking).
  try {
    const searchIndex = require('./sessionSearchIndex');
    searchIndex.init();
    searchIndex.indexSession(data.sessionId || sessionId, data);
  } catch {
    /* search index is optional */
  }

  return true;
}

/**
 * Remove sessions older than the threshold.
 * @param {number} [olderThanMs=604800000] - Default: 7 days
 * @returns {number} Number of sessions cleaned up
 */
function cleanupStaleSessions(olderThanMs = 7 * 24 * 60 * 60 * 1000) {
  const cutoff = Date.now() - olderThanMs;
  let cleaned = 0;

  const files = _collectSnapshotFiles();
  for (const file of files) {
    try {
      const raw = fs.readFileSync(file, 'utf-8');
      const data = JSON.parse(raw);
      if ((data.updatedAt || 0) < cutoff) {
        const base = file.replace(/\.json$/, '');
        for (const ext of ['.json', '.jsonl', '.checkpoint.json']) {
          try {
            fs.unlinkSync(base + ext);
          } catch {
            /* may not exist */
          }
        }
        cleaned++;
      }
    } catch {
      /* skip */
    }
  }

  return cleaned;
}

module.exports = {
  // 权威会话目录（只读解析器）：桌面端文件监听等同源消费者用它定位，禁止各处再拼。
  sessionsDir: _sessionsDir,
  persistSession,
  restoreSession,
  listPersistedSessions,
  listApiTestSessions,
  listArchivedSessions,
  markSessionAsApiTest,
  unmarkSessionAsApiTest,
  archiveSession,
  unarchiveSession,
  readSessionForScan,
  deleteSession,
  renameSession,
  loadSessionMeta,
  updateSessionMetadata,
  cleanupStaleSessions,
  saveCheckpoint,
  loadCheckpoint,
  // JSONL API (新增)
  appendMessage,
  buildConversationChain,
  getLeafUuids,
  verifyTraceChain,
  jsonlPathFor,
  // exported for guard tests (title derivation quality)
  _buildSessionMeta,
  _pickTitleCandidate,
  _isSyntheticUserMessage,
  // exported for [DESIGN-ARCH-163] D3 tests
  _imagePersistEnabled,
  _imagesDir,
  _imageBlockToRef,
  _resolveImageRefs,
  IMAGE_PERSIST_MAX_BYTES,
  // 单写者租约（ownerLease）观测/收尾
  getSessionLeaseStatus,
  releaseSessionLease,
  _assertSessionLeaseOwner,
};

// Register as the bulk session source for sessionSearchIndex.reindexAll, so the
// search index never has to require persistence back (breaks the R3 cycle; the
// port is a zero-dep leaf). DESIGN-ARCH-020.
try {
  require('./sessionSourcePort').registerSessionSource(module.exports);
} catch {
  /* port optional — reindex simply degrades to a no-op without a source */
}
