'use strict';

/**
 * relayServer.js — standalone room relay for cross-network phone ↔ PC links (F-09).
 *
 * Neither side needs a public port: both dial outbound, authenticate with their
 * own device key, and the relay forwards directed messages inside the room
 * configured at enrollment. Offline targets get a bounded per-device queue that
 * replays in `seq` order on reconnect; `msg_id` keeps retries and replays
 * idempotent.
 *
 * Security posture:
 *   - Enrollment is only via an admin-token-protected HTTP POST (loopback or
 *     TLS operator path) or a pre-seeded config. There is no "room + shared
 *     token" auth, no token query parameter, and no token fallback in `auth`.
 *   - Plain `ws://` is only the reverse-proxy or local-test transport. When no
 *     TLS material is given the default bind is loopback; a public plaintext
 *     bind requires an explicit host/env override.
 *   - Logs carry routing metadata only; payloads and text bodies never reach
 *     the logger.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { WebSocketServer, WebSocket } = require('ws');
const protocol = require('./relayProtocol');

const {
  RELAY_PROTOCOL_VERSION,
  RELAY_DEFAULT_PORT,
  FRAME_TYPES,
  AUTH_ERROR_CODES,
  ERROR_CODES,
  MAX_SKEW_MS,
  SEEN_LIMIT,
  DEFAULT_RELAY_LIMITS,
  isRecord,
  isValidRoom,
  parseDevicePublicKey,
  verifyDeviceSignature,
  validateAuthFrame,
  validateRegisterFrame,
  validateSendFrame,
  validateAckFrame,
  makeErrorFrame,
} = protocol;

const ADMIN_REGISTER_PATH = '/relay/register';
const ADMIN_SUMMARY_PATH = '/relay/summary';
const HEALTH_PATH = '/healthz';
const ADMIN_TOKEN_HEADER = 'x-khy-admin-token';
const ADMIN_BODY_LIMIT = 64 * 1024;
const CLOSE_POLICY = 1008;

// Only these fields may reach a log sink. Anything user-supplied (payload,
// body, text, headers) is dropped by construction rather than by regex.
const SAFE_LOG_FIELDS = new Set([
  'connectionId', 'previousConnectionId', 'deviceId', 'room', 'fromDeviceId', 'toDeviceId',
  'msg_id', 'seq', 'bytes', 'code', 'frameType', 'status', 'pending', 'queue',
  'connections', 'ip', 'protocol', 'port', 'tls', 'admin', 'reason', 'count', 'replayed', 'platform',
]);

function redactLogFields(fields) {
  const out = {};
  if (!isRecord(fields)) return out;
  for (const [key, value] of Object.entries(fields)) {
    if (!SAFE_LOG_FIELDS.has(key) || value === undefined || value === null) continue;
    if (typeof value === 'string') out[key] = value.length > 200 ? value.slice(0, 200) : value;
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return out;
}

function parsePort(raw, fallback) {
  const n = parseInt(String(raw === undefined || raw === null ? '' : raw).trim(), 10);
  if (Number.isFinite(n) && n >= 0 && n <= 65535) return n;
  return fallback;
}

function defaultRelayPort(env = process.env) {
  const fromEnv = parsePort(env && env.KHY_RELAY_PORT, NaN);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  try {
    const defaults = require('../../../constants/serviceDefaults');
    const fromDefaults = Number(defaults.RELAY_PORT);
    if (Number.isFinite(fromDefaults) && fromDefaults > 0 && fromDefaults <= 65535) return fromDefaults;
  } catch {
    // serviceDefaults is shared with other writers; absence of RELAY_PORT is not fatal.
  }
  return RELAY_DEFAULT_PORT;
}

function positiveInt(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function timingSafeTokenEquals(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string' || !expected) return false;
  const left = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const right = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(left, right);
}

function readTlsMaterial(value) {
  if (value === undefined || value === null || value === '') return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value !== 'string') return null;
  if (value.includes('-----BEGIN')) return Buffer.from(value, 'utf8');
  return fs.readFileSync(path.resolve(value));
}

function resolveTlsOptions(opts, env) {
  const tls = opts.tls && typeof opts.tls === 'object' ? opts.tls : {};
  const pfxRaw = opts.pfx !== undefined ? opts.pfx : (tls.pfx !== undefined ? tls.pfx : env.KHY_RELAY_TLS_PFX);
  const passphrase = opts.passphrase !== undefined
    ? opts.passphrase
    : (tls.passphrase !== undefined ? tls.passphrase : env.KHY_RELAY_TLS_PFX_PASSPHRASE);
  const certRaw = opts.cert !== undefined ? opts.cert : (tls.cert !== undefined ? tls.cert : env.KHY_RELAY_TLS_CERT);
  const keyRaw = opts.key !== undefined ? opts.key : (tls.key !== undefined ? tls.key : env.KHY_RELAY_TLS_KEY);
  if (pfxRaw) {
    const pfx = readTlsMaterial(pfxRaw);
    if (!pfx) return null;
    return { pfx, ...(passphrase ? { passphrase: String(passphrase) } : {}) };
  }
  if (certRaw && keyRaw) {
    const cert = readTlsMaterial(certRaw);
    const key = readTlsMaterial(keyRaw);
    if (!cert || !key) return null;
    return { cert, key };
  }
  return null;
}

function normalizeIp(addr) {
  return String(addr || '').replace(/^::ffff:/, '') || 'unknown';
}

function readBody(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        finish({ ok: false, tooLarge: true });
        try { req.destroy(); } catch { /* already gone */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => finish({ ok: true, buffer: Buffer.concat(chunks) }));
    req.on('error', (err) => finish({ ok: false, error: String((err && err.message) || err) }));
  });
}

function listenOnce(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (err) => { cleanup(); reject(err); };
    const onListening = () => { cleanup(); resolve(); };
    const cleanup = () => {
      server.removeListener('error', onError);
      server.removeListener('listening', onListening);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    try {
      server.listen(port, host);
    } catch (err) {
      cleanup();
      reject(err);
    }
  });
}

function resolveLimits(opts = {}) {
  const source = { ...(opts.limits && typeof opts.limits === 'object' ? opts.limits : {}) };
  for (const key of Object.keys(DEFAULT_RELAY_LIMITS)) {
    if (source[key] === undefined && opts[key] !== undefined) source[key] = opts[key];
  }
  const limits = {};
  for (const [key, fallback] of Object.entries(DEFAULT_RELAY_LIMITS)) {
    limits[key] = positiveInt(source[key], fallback);
  }
  return limits;
}

function resolveDevicesConfig(opts, env) {
  if (Array.isArray(opts.devices)) return opts.devices;
  const file = opts.devicesFile || env.KHY_RELAY_DEVICES_FILE || '';
  if (!file) return [];
  const raw = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
  if (Array.isArray(raw)) return raw;
  if (raw && Array.isArray(raw.devices)) return raw.devices;
  throw new Error('relay 设备配置文件必须是数组或 { devices: [] }');
}

class RelayDeviceRegistry {
  constructor(opts = {}) {
    this._byDeviceId = new Map();
    this._seen = new Map();
    this._stateFile = opts.stateFile || null;
    this._now = typeof opts.now === 'function' ? opts.now : (() => Date.now());
    this._maxDevices = positiveInt(opts.maxDevices, 0);
    if (this._stateFile) this._load();
    if (Array.isArray(opts.devices)) {
      for (const row of opts.devices) {
        const result = this.enroll(row || {});
        if (!result.ok) {
          throw new Error(`relay 预登记设备失败（${result.code || 'invalid'}）：${row && row.deviceId ? row.deviceId : 'unknown'}`);
        }
      }
    }
  }

  enroll({ deviceId, publicKey, room, userId, platform, deviceName } = {}) {
    const parsed = parseDevicePublicKey(publicKey);
    if (!parsed.ok) return parsed;
    const claimed = typeof deviceId === 'string' ? deviceId.trim() : '';
    if (!claimed || claimed !== parsed.deviceId) {
      return { ok: false, code: AUTH_ERROR_CODES.DEVICE_ID_MISMATCH };
    }
    if (!isValidRoom(room)) {
      return { ok: false, code: AUTH_ERROR_CODES.ROOM_MISMATCH };
    }
    const canonicalKey = parsed.der.toString('base64');
    const existing = this._byDeviceId.get(parsed.deviceId);
    if (existing) {
      if (existing.publicKey !== canonicalKey) {
        return { ok: false, code: AUTH_ERROR_CODES.KEY_CHANGED };
      }
      if (existing.room !== room) {
        // Moving an enrolled key to another tenant would let one room's admin
        // silently absorb another room's device; require forgetting it first.
        return { ok: false, code: AUTH_ERROR_CODES.ROOM_MISMATCH };
      }
      existing.platform = platform || existing.platform;
      existing.deviceName = deviceName || existing.deviceName;
      existing.lastSeenAt = this._now();
      this._save();
      return {
        ok: true,
        deviceId: parsed.deviceId,
        room,
        alreadyEnrolled: true,
        enrolledAt: existing.enrolledAt,
      };
    }
    if (this._maxDevices > 0 && this._byDeviceId.size >= this._maxDevices) {
      return { ok: false, code: 'device_slots_full' };
    }
    const enrolledAt = this._now();
    this._byDeviceId.set(parsed.deviceId, {
      deviceId: parsed.deviceId,
      publicKey: canonicalKey,
      keyAlg: parsed.alg,
      room,
      userId: userId === undefined || userId === null || userId === '' ? 'local' : String(userId),
      platform: platform || 'android',
      deviceName: deviceName || '',
      enrolledAt,
      lastSeenAt: enrolledAt,
    });
    this._save();
    return { ok: true, deviceId: parsed.deviceId, room, alreadyEnrolled: false, enrolledAt };
  }

  get(deviceId) {
    return this._byDeviceId.get(String(deviceId || '')) || null;
  }

  list() {
    return [...this._byDeviceId.values()].map((row) => ({ ...row }));
  }

  forget(deviceId) {
    const id = String(deviceId || '');
    const had = this._byDeviceId.delete(id);
    this._seen.delete(id);
    if (had) this._save();
    return had;
  }

  clear() {
    this._byDeviceId.clear();
    this._seen.clear();
    this._save();
  }

  verifyAuthFrame(frame) {
    const validated = validateAuthFrame(frame);
    if (!validated.ok) return validated;
    const value = validated.value;
    const parsed = parseDevicePublicKey(value.publicKey);
    if (!parsed.ok) return parsed;
    if (value.deviceId !== parsed.deviceId) {
      return { ok: false, code: AUTH_ERROR_CODES.KEY_CHANGED };
    }
    const enrolled = this._byDeviceId.get(parsed.deviceId);
    if (!enrolled) return { ok: false, code: AUTH_ERROR_CODES.NOT_ENROLLED };
    if (enrolled.publicKey !== parsed.der.toString('base64')) {
      return { ok: false, code: AUTH_ERROR_CODES.KEY_CHANGED };
    }
    if (value.room && value.room !== enrolled.room) {
      return { ok: false, code: AUTH_ERROR_CODES.ROOM_MISMATCH };
    }
    const now = this._now();
    if (Math.abs(now - value.ts) > MAX_SKEW_MS) {
      return { ok: false, code: AUTH_ERROR_CODES.STALE_TS };
    }
    let seen = this._seen.get(parsed.deviceId);
    if (!seen) {
      seen = new Set();
      this._seen.set(parsed.deviceId, seen);
    }
    if (seen.has(value.ts)) return { ok: false, code: AUTH_ERROR_CODES.REPLAY };
    if (!verifyDeviceSignature(parsed, value.deviceId, value.ts, value.sig)) {
      return { ok: false, code: AUTH_ERROR_CODES.BAD_SIGNATURE };
    }
    seen.add(value.ts);
    if (seen.size > SEEN_LIMIT) {
      const drop = seen.size - SEEN_LIMIT;
      let i = 0;
      for (const v of seen) {
        if (i++ >= drop) break;
        seen.delete(v);
      }
    }
    enrolled.lastSeenAt = now;
    return {
      ok: true,
      deviceId: parsed.deviceId,
      room: enrolled.room,
      userId: enrolled.userId,
      platform: enrolled.platform,
      deviceName: enrolled.deviceName,
    };
  }

  _load() {
    try {
      if (!fs.existsSync(this._stateFile)) return;
      const raw = JSON.parse(fs.readFileSync(this._stateFile, 'utf8'));
      for (const row of raw.devices || []) {
        if (row && row.deviceId && row.publicKey && isValidRoom(row.room)) {
          this._byDeviceId.set(row.deviceId, row);
        }
      }
    } catch {
      // A corrupt file fails closed: everyone must re-enroll through admin.
    }
  }

  _save() {
    if (!this._stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this._stateFile), { recursive: true });
      const tmp = `${this._stateFile}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, devices: this.list() }, null, 2), 'utf8');
      fs.renameSync(tmp, this._stateFile);
    } catch {
      // Non-fatal: the in-memory registry still serves this process.
    }
  }
}

function createRelayRuntime(opts = {}) {
  const env = opts.env || process.env;
  const now = typeof opts.now === 'function' ? opts.now : (() => Date.now());
  const limits = resolveLimits(opts);
  const tlsOptions = resolveTlsOptions(opts, env);
  const secure = Boolean(tlsOptions);
  const requestedPort = opts.port !== undefined
    ? parsePort(opts.port, defaultRelayPort(env))
    : defaultRelayPort(env);
  const host = opts.host || env.KHY_RELAY_HOST || (secure ? '0.0.0.0' : '127.0.0.1');

  let adminToken = null;
  let generatedAdminToken = false;
  const envAdminToken = env.KHY_RELAY_ADMIN_TOKEN || '';
  if (opts.adminToken === null || opts.adminToken === false || opts.adminToken === '') {
    adminToken = null;
  } else if (typeof opts.adminToken === 'string' && opts.adminToken.trim()) {
    adminToken = opts.adminToken.trim();
  } else if (envAdminToken) {
    adminToken = String(envAdminToken);
  } else {
    adminToken = crypto.randomBytes(24).toString('hex');
    generatedAdminToken = true;
  }

  const registry = opts.registry && typeof opts.registry.get === 'function'
    ? opts.registry
    : new RelayDeviceRegistry({
      stateFile: opts.registryFile || env.KHY_RELAY_REGISTRY_FILE || null,
      now,
      devices: resolveDevicesConfig(opts, env),
      maxDevices: opts.maxDevices,
    });

  const logger = typeof opts.log === 'function'
    ? opts.log
    : (typeof opts.logger === 'function' ? opts.logger : null);

  const ctx = {
    opts,
    env,
    now,
    limits,
    tlsOptions,
    secure,
    requestedPort,
    host,
    adminToken,
    generatedAdminToken,
    registry,
    startedAt: now(),
    stats: {
      connections: 0,
      rejectedConnections: 0,
      authSuccess: 0,
      authFailures: 0,
      registers: 0,
      accepted: 0,
      forwarded: 0,
      acked: 0,
      deduped: 0,
      replayed: 0,
      rejected: 0,
      expired: 0,
      rateLimited: 0,
      adminEnrolls: 0,
    },
    connections: new Map(),
    conns: new Set(),
    ipCounts: new Map(),
    deviceStates: new Map(),
    connectionSeq: 0,
    actualPort: null,
    actualHost: host,
    httpServer: null,
    wss: null,
  };
  ctx.logEvent = (level, event, fields) => {
    if (!logger) return;
    try {
      logger({ ts: now(), level, event, ...redactLogFields(fields) });
    } catch {
      // A broken log sink must never take the relay down.
    }
  };
  return ctx;
}

function stateFor(ctx, deviceId, room) {
  let state = ctx.deviceStates.get(deviceId);
  if (!state) {
    state = { deviceId, room, nextSeq: 1, queue: [], queueBytes: 0, ledger: new Map() };
    ctx.deviceStates.set(deviceId, state);
  }
  return state;
}

function setLedger(ctx, state, record) {
  if (state.ledger.has(record.msg_id)) state.ledger.delete(record.msg_id);
  state.ledger.set(record.msg_id, { ...record, updatedAt: ctx.now() });
  while (state.ledger.size > ctx.limits.maxAckLedger) {
    state.ledger.delete(state.ledger.keys().next().value);
  }
}

function pruneExpired(ctx, state) {
  if (!state || !state.queue.length) return 0;
  const nowMs = ctx.now();
  const kept = [];
  let removed = 0;
  let removedBytes = 0;
  for (const entry of state.queue) {
    const ttlMs = Number(entry.ttlMs) > 0 ? Number(entry.ttlMs) : ctx.limits.queueTtlMs;
    if (nowMs - entry.receivedAt <= ttlMs) {
      kept.push(entry);
      continue;
    }
    removed++;
    removedBytes += entry.payloadBytes || 0;
    ctx.stats.expired++;
    setLedger(ctx, state, {
      seq: entry.seq,
      msg_id: entry.msg_id,
      fromDeviceId: entry.fromDeviceId,
      status: 'expired',
    });
    ctx.logEvent('info', 'queue_expire', {
      deviceId: state.deviceId,
      room: state.room,
      seq: entry.seq,
      msg_id: entry.msg_id,
      bytes: entry.payloadBytes,
    });
  }
  if (removed > 0) {
    state.queue = kept;
    state.queueBytes = Math.max(0, state.queueBytes - removedBytes);
  }
  return removed;
}

function countActiveConnections(ctx) {
  let n = 0;
  for (const conn of ctx.conns) {
    if (conn.ws.readyState === WebSocket.OPEN || conn.ws.readyState === WebSocket.CONNECTING) n++;
  }
  return n;
}

function countAuthedConnections(ctx) {
  let n = 0;
  for (const conn of ctx.conns) {
    if (conn.authed && (conn.ws.readyState === WebSocket.OPEN || conn.ws.readyState === WebSocket.CONNECTING)) n++;
  }
  return n;
}

function onlineTarget(ctx, deviceId) {
  const conn = ctx.connections.get(deviceId);
  if (!conn || !conn.authed || !conn.registered) return null;
  if (conn.ws.readyState !== WebSocket.OPEN) return null;
  return conn;
}

function sendTo(ws, frame) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

function sendError(ctx, conn, code, message, extra = {}) {
  ctx.stats.rejected++;
  return sendTo(conn.ws, makeErrorFrame(code, message, extra));
}

function closeSocket(ws, code, reason) {
  try {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close(code, reason);
    }
  } catch {
    // Socket already gone.
  }
}

function authErrorFrame(ctx, code, message, deviceId) {
  return {
    type: FRAME_TYPES.AUTH_ERROR,
    error: message || '设备签名校验失败',
    code,
    deviceId: deviceId || '',
    timestamp: ctx.now(),
  };
}

function deliverFrameFor(ctx, conn, entry) {
  return {
    type: FRAME_TYPES.DELIVER,
    seq: entry.seq,
    room: entry.room,
    deviceId: conn.deviceId,
    fromDeviceId: entry.fromDeviceId,
    toDeviceId: conn.deviceId,
    payload: entry.payload,
    msg_id: entry.msg_id,
    timestamp: ctx.now(),
  };
}

function forwardEntry(ctx, conn, entry, replayed) {
  const sent = sendTo(conn.ws, deliverFrameFor(ctx, conn, entry));
  if (!sent) return false;
  ctx.stats.forwarded++;
  if (replayed) ctx.stats.replayed++;
  ctx.logEvent('info', 'deliver', {
    connectionId: conn.id,
    deviceId: conn.deviceId,
    room: conn.room,
    fromDeviceId: entry.fromDeviceId,
    toDeviceId: conn.deviceId,
    seq: entry.seq,
    msg_id: entry.msg_id,
    bytes: entry.payloadBytes,
    replayed: replayed === true,
  });
  return true;
}

function ackFrameFor(ctx, { msg_id, seq, room, fromDeviceId, toDeviceId, status, deduped }) {
  return {
    type: FRAME_TYPES.ACK,
    msg_id,
    seq,
    room,
    fromDeviceId,
    toDeviceId,
    status,
    ...(deduped ? { deduped: true } : {}),
    timestamp: ctx.now(),
  };
}

function handleAuth(ctx, conn, msg) {
  const verdict = ctx.registry.verifyAuthFrame(msg);
  if (!verdict.ok) {
    ctx.stats.authFailures++;
    sendTo(conn.ws, authErrorFrame(ctx, verdict.code, verdict.message || '设备签名校验失败', msg && msg.deviceId));
    closeSocket(conn.ws, CLOSE_POLICY, `auth failed: ${verdict.code}`);
    ctx.logEvent('warn', 'auth_fail', {
      connectionId: conn.id,
      deviceId: typeof (msg && msg.deviceId) === 'string' ? msg.deviceId : '',
      code: verdict.code,
    });
    return false;
  }
  const deviceId = verdict.deviceId;
  conn.authed = true;
  conn.deviceId = deviceId;
  conn.room = verdict.room;
  conn.userId = verdict.userId;
  conn.platform = verdict.platform;
  conn.authedAt = ctx.now();
  if (conn.authTimer) {
    clearTimeout(conn.authTimer);
    conn.authTimer = null;
  }
  const previous = ctx.connections.get(deviceId);
  ctx.connections.set(deviceId, conn);
  if (previous && previous !== conn) {
    closeSocket(previous.ws, CLOSE_POLICY, 'replaced by newer connection');
    ctx.logEvent('info', 'auth_replace', {
      connectionId: conn.id,
      previousConnectionId: previous.id,
      deviceId,
      room: verdict.room,
    });
  }
  ctx.stats.authSuccess++;
  sendTo(conn.ws, {
    type: FRAME_TYPES.AUTH_OK,
    protocol: RELAY_PROTOCOL_VERSION,
    deviceId,
    room: verdict.room,
    userId: verdict.userId,
    platform: verdict.platform,
    via: 'device-signature',
    timestamp: ctx.now(),
  });
  ctx.logEvent('info', 'auth', {
    connectionId: conn.id,
    deviceId,
    room: verdict.room,
    platform: verdict.platform,
    ip: conn.ip,
  });
  return true;
}

function handleRegister(ctx, conn, msg) {
  const validated = validateRegisterFrame(msg);
  if (!validated.ok) {
    sendError(ctx, conn, validated.code, validated.message, { deviceId: conn.deviceId, reply_to: msg && msg.msg_id });
    return;
  }
  const value = validated.value;
  if (value.deviceId && value.deviceId !== conn.deviceId) {
    sendError(ctx, conn, ERROR_CODES.DEVICE_ID_MISMATCH, 'register 的 deviceId 与已鉴权设备不一致', { deviceId: conn.deviceId });
    return;
  }
  if (value.room !== conn.room) {
    sendError(ctx, conn, ERROR_CODES.ROOM_MISMATCH, 'register 的房间与登记房间不一致：请重新配对或联系管理员', {
      deviceId: conn.deviceId,
      room: value.room,
    });
    closeSocket(conn.ws, CLOSE_POLICY, 'room mismatch');
    ctx.logEvent('warn', 'register_room_mismatch', { connectionId: conn.id, deviceId: conn.deviceId, room: value.room });
    return;
  }
  const state = stateFor(ctx, conn.deviceId, conn.room);
  pruneExpired(ctx, state);
  conn.registered = true;
  if (!conn.registeredAt) conn.registeredAt = ctx.now();
  ctx.stats.registers++;
  sendTo(conn.ws, {
    type: FRAME_TYPES.REGISTER_OK,
    protocol: RELAY_PROTOCOL_VERSION,
    deviceId: conn.deviceId,
    room: conn.room,
    seq: state.nextSeq - 1,
    pending: state.queue.length,
    timestamp: ctx.now(),
  });
  ctx.logEvent('info', 'register', {
    connectionId: conn.id,
    deviceId: conn.deviceId,
    room: conn.room,
    pending: state.queue.length,
    seq: state.nextSeq - 1,
  });
  for (const entry of state.queue.slice().sort((a, b) => (b.priority || 0) - (a.priority || 0) || a.seq - b.seq)) {
    forwardEntry(ctx, conn, entry, true);
  }
}

function dedupeAckPayload(ctx, conn, state, value, target) {
  const queuedEntry = state.queue.find((entry) => entry.msg_id === value.msg_id) || null;
  const ledgerEntry = state.ledger.get(value.msg_id) || null;
  if (!queuedEntry && !ledgerEntry) return null;
  const originalFrom = queuedEntry ? queuedEntry.fromDeviceId : ledgerEntry.fromDeviceId;
  if (originalFrom && originalFrom !== conn.deviceId) {
    sendError(ctx, conn, ERROR_CODES.IDEMPOTENCY_CONFLICT, 'msg_id 已被另一台设备占用：请更换 msg_id 后重试', {
      reply_to: value.msg_id,
      msg_id: value.msg_id,
    });
    return { handled: true };
  }
  ctx.stats.deduped++;
  const seq = queuedEntry ? queuedEntry.seq : ledgerEntry.seq;
  let status;
  if (queuedEntry) {
    const targetConn = onlineTarget(ctx, target.deviceId);
    if (targetConn && forwardEntry(ctx, targetConn, queuedEntry, false)) status = 'delivered';
    else status = 'queued';
  } else if (ledgerEntry.status === 'acked') {
    status = 'acked';
  } else if (ledgerEntry.status === 'expired') {
    status = 'expired';
  } else {
    status = 'queued';
  }
  sendTo(conn.ws, ackFrameFor(ctx, {
    msg_id: value.msg_id,
    seq,
    room: conn.room,
    fromDeviceId: conn.deviceId,
    toDeviceId: target.deviceId,
    status,
    deduped: true,
  }));
  ctx.logEvent('info', 'send_dedupe', {
    connectionId: conn.id,
    deviceId: conn.deviceId,
    room: conn.room,
    toDeviceId: target.deviceId,
    seq,
    msg_id: value.msg_id,
    status,
  });
  return { handled: true };
}

function handleSend(ctx, conn, msg) {
  const validated = validateSendFrame(msg, { maxMessageBytes: ctx.limits.maxMessageBytes });
  if (!validated.ok) {
    sendError(ctx, conn, validated.code, validated.message, {
      reply_to: msg && msg.msg_id,
      msg_id: msg && msg.msg_id,
      fromDeviceId: conn.deviceId,
    });
    ctx.logEvent('warn', 'send_reject', {
      connectionId: conn.id,
      deviceId: conn.deviceId,
      code: validated.code,
      msg_id: msg && msg.msg_id,
    });
    return;
  }
  const value = validated.value;
  if (value.room && value.room !== conn.room) {
    sendError(ctx, conn, ERROR_CODES.ROOM_MISMATCH, 'send 的房间与当前房间不一致', {
      reply_to: value.msg_id,
      msg_id: value.msg_id,
    });
    return;
  }
  const target = ctx.registry.get(value.toDeviceId);
  if (!target || target.room !== conn.room) {
    // Same response for "never enrolled" and "enrolled in another room" so
    // cross-room probing cannot tell tenants apart.
    sendError(ctx, conn, ERROR_CODES.TARGET_NOT_FOUND, '目标设备不在当前房间或未登记：请确认双方已登记且房间一致', {
      reply_to: value.msg_id,
      msg_id: value.msg_id,
      toDeviceId: value.toDeviceId,
    });
    ctx.logEvent('warn', 'send_target_missing', {
      connectionId: conn.id,
      deviceId: conn.deviceId,
      room: conn.room,
      toDeviceId: value.toDeviceId,
      msg_id: value.msg_id,
    });
    return;
  }
  const state = stateFor(ctx, target.deviceId, conn.room);
  pruneExpired(ctx, state);

  const deduped = dedupeAckPayload(ctx, conn, state, value, target);
  if (deduped) return;

  if (value.delivery === 'live') {
    const seq = state.nextSeq++;
    const entry = {
      seq,
      room: conn.room,
      msg_id: value.msg_id,
      fromDeviceId: conn.deviceId,
      payload: value.payload,
      payloadBytes: value.payloadBytes,
      receivedAt: ctx.now(),
      delivery: 'live',
      ttlMs: value.ttlMs,
      priority: value.priority,
      coalesceKey: value.coalesceKey,
    };
    const targetConn = onlineTarget(ctx, target.deviceId);
    const delivered = Boolean(targetConn && forwardEntry(ctx, targetConn, entry, false));
    ctx.stats.accepted++;
    if (!delivered) ctx.stats.dropped = (ctx.stats.dropped || 0) + 1;
    sendTo(conn.ws, ackFrameFor(ctx, {
      msg_id: value.msg_id,
      seq,
      room: conn.room,
      fromDeviceId: conn.deviceId,
      toDeviceId: target.deviceId,
      status: delivered ? 'delivered' : 'dropped',
    }));
    ctx.logEvent('info', 'send_live', {
      connectionId: conn.id,
      deviceId: conn.deviceId,
      toDeviceId: target.deviceId,
      msg_id: value.msg_id,
      status: delivered ? 'delivered' : 'dropped',
      bytes: value.payloadBytes,
    });
    return;
  }

  if (state.queue.length >= ctx.limits.maxQueueMessages
    || state.queueBytes + value.payloadBytes > ctx.limits.maxQueueBytes) {
    sendError(ctx, conn, ERROR_CODES.QUEUE_FULL, `目标设备离线队列已满（${state.queue.length}/${ctx.limits.maxQueueMessages} 条）：请稍后重试`, {
      reply_to: value.msg_id,
      msg_id: value.msg_id,
      toDeviceId: target.deviceId,
    });
    ctx.logEvent('warn', 'queue_full', {
      connectionId: conn.id,
      deviceId: conn.deviceId,
      toDeviceId: target.deviceId,
      pending: state.queue.length,
      msg_id: value.msg_id,
    });
    return;
  }

  const seq = state.nextSeq++;
  const entry = {
    seq,
    room: conn.room,
    msg_id: value.msg_id,
    fromDeviceId: conn.deviceId,
    payload: value.payload,
    payloadBytes: value.payloadBytes,
    receivedAt: ctx.now(),
    delivery: value.delivery,
    ttlMs: value.ttlMs,
    priority: value.priority,
    coalesceKey: value.coalesceKey,
  };
  state.queue.push(entry);
  state.queueBytes += value.payloadBytes;
  setLedger(ctx, state, { seq, msg_id: value.msg_id, fromDeviceId: conn.deviceId, status: 'pending' });
  ctx.stats.accepted++;

  const targetConn = onlineTarget(ctx, target.deviceId);
  let status = 'queued';
  if (targetConn && forwardEntry(ctx, targetConn, entry, false)) status = 'delivered';
  sendTo(conn.ws, ackFrameFor(ctx, {
    msg_id: value.msg_id,
    seq,
    room: conn.room,
    fromDeviceId: conn.deviceId,
    toDeviceId: target.deviceId,
    status,
    deduped: false,
  }));
  ctx.logEvent('info', 'send', {
    connectionId: conn.id,
    deviceId: conn.deviceId,
    room: conn.room,
    toDeviceId: target.deviceId,
    seq,
    msg_id: value.msg_id,
    bytes: value.payloadBytes,
    status,
  });
}

function handleAck(ctx, conn, msg) {
  const validated = validateAckFrame(msg);
  if (!validated.ok) {
    sendError(ctx, conn, validated.code, validated.message, { reply_to: msg && msg.msg_id, msg_id: msg && msg.msg_id });
    return;
  }
  const value = validated.value;
  if (value.room && value.room !== conn.room) {
    sendError(ctx, conn, ERROR_CODES.ROOM_MISMATCH, 'ack 的房间与当前房间不一致', {
      reply_to: value.msg_id,
      msg_id: value.msg_id,
    });
    return;
  }
  const state = stateFor(ctx, conn.deviceId, conn.room);
  pruneExpired(ctx, state);
  const index = state.queue.findIndex((entry) => entry.msg_id === value.msg_id);
  if (index < 0) {
    // Duplicate acks are normal after replay; unknown acks stay idempotent.
    ctx.logEvent('info', 'ack_duplicate', {
      connectionId: conn.id,
      deviceId: conn.deviceId,
      msg_id: value.msg_id,
      seq: value.seq,
    });
    return;
  }
  const entry = state.queue[index];
  if (value.seq !== null && value.seq !== entry.seq) {
    sendError(ctx, conn, ERROR_CODES.ACK_MISMATCH, `ack seq ${value.seq} 与消息 seq ${entry.seq} 不一致`, {
      reply_to: value.msg_id,
      msg_id: value.msg_id,
      seq: value.seq,
    });
    return;
  }
  state.queue.splice(index, 1);
  state.queueBytes = Math.max(0, state.queueBytes - (entry.payloadBytes || 0));
  setLedger(ctx, state, {
    seq: entry.seq,
    msg_id: entry.msg_id,
    fromDeviceId: entry.fromDeviceId,
    status: 'acked',
  });
  ctx.stats.acked++;
  ctx.logEvent('info', 'ack', {
    connectionId: conn.id,
    deviceId: conn.deviceId,
    room: conn.room,
    fromDeviceId: entry.fromDeviceId,
    toDeviceId: conn.deviceId,
    seq: entry.seq,
    msg_id: entry.msg_id,
  });
}

function handlePing(ctx, conn, msg) {
  const at = ctx.now();
  conn.lastPongAt = at;
  const frame = { type: FRAME_TYPES.PONG, timestamp: at };
  if (msg && typeof msg.ts === 'number' && Number.isFinite(msg.ts)) frame.ts = msg.ts;
  sendTo(conn.ws, frame);
}

function consumeRateToken(ctx, conn, kind = 'control') {
  const at = ctx.now();
  const media = kind === 'media';
  const tokensKey = media ? 'mediaTokens' : 'tokens';
  const refillKey = media ? 'lastMediaRefillAt' : 'lastRefillAt';
  const elapsed = Math.max(0, at - (conn[refillKey] || at));
  conn[tokensKey] = Math.min(ctx.limits.rateLimitBurst, (conn[tokensKey] ?? ctx.limits.rateLimitBurst) + (elapsed / 1000) * ctx.limits.rateLimitPerSec);
  conn[refillKey] = at;
  if (conn[tokensKey] < 1) return false;
  conn[tokensKey] -= 1;
  return true;
}

function onWsMessage(ctx, conn, buf) {
  let msg;
  try {
    msg = JSON.parse(buf.toString('utf8'));
  } catch {
    sendTo(conn.ws, makeErrorFrame(ERROR_CODES.INVALID_JSON, '帧不是合法 JSON'));
    return;
  }
  if (!isRecord(msg) || typeof msg.type !== 'string' || !msg.type) {
    sendError(conn, ERROR_CODES.INVALID_FRAME, '帧缺少 type 字段');
    return;
  }
  const media = msg.type === FRAME_TYPES.SEND && msg.delivery === 'live';
  if (!consumeRateToken(ctx, conn, media ? 'media' : 'control')) {
    ctx.stats.rateLimited++;
    if (ctx.now() - conn.lastRateNoticeAt > 1000) {
      conn.lastRateNoticeAt = ctx.now();
      sendTo(conn.ws, makeErrorFrame(ERROR_CODES.RATE_LIMITED, '消息速率超限：请降低发送频率后重试'));
    }
    return;
  }
  if (msg.type === FRAME_TYPES.PING) {
    handlePing(ctx, conn, msg);
    return;
  }
  if (msg.type === FRAME_TYPES.AUTH) {
    if (conn.authed) {
      sendError(ctx, conn, ERROR_CODES.ALREADY_AUTHENTICATED, '当前连接已鉴权：无需重复发送 auth');
      return;
    }
    handleAuth(ctx, conn, msg);
    return;
  }
  if (!conn.authed) {
    sendTo(conn.ws, makeErrorFrame(
      ERROR_CODES.UNAUTHENTICATED,
      '未鉴权：请先发送 auth 帧并等待 auth:ok 后再发其他帧',
      { reply_to: msg.msg_id, deviceId: typeof msg.deviceId === 'string' ? msg.deviceId : '' },
    ));
    closeSocket(conn.ws, CLOSE_POLICY, 'not authenticated');
    ctx.logEvent('warn', 'unauth_frame', { connectionId: conn.id, frameType: msg.type, code: ERROR_CODES.UNAUTHENTICATED });
    return;
  }
  switch (msg.type) {
    case FRAME_TYPES.REGISTER:
      handleRegister(ctx, conn, msg);
      break;
    case FRAME_TYPES.SEND:
      handleSend(ctx, conn, msg);
      break;
    case FRAME_TYPES.ACK:
      handleAck(ctx, conn, msg);
      break;
    case FRAME_TYPES.ERROR:
      ctx.logEvent('info', 'client_error', { connectionId: conn.id, deviceId: conn.deviceId, code: String(msg.code || '') });
      break;
    default:
      sendError(ctx, conn, ERROR_CODES.UNKNOWN_TYPE, `不支持的帧类型：${String(msg.type).slice(0, 64)}`, {
        reply_to: msg.msg_id,
        msg_id: msg.msg_id,
      });
  }
}

function cleanupConnection(ctx, conn) {
  if (conn.closed) return;
  conn.closed = true;
  if (conn.authTimer) {
    clearTimeout(conn.authTimer);
    conn.authTimer = null;
  }
  ctx.conns.delete(conn);
  const count = (ctx.ipCounts.get(conn.ip) || 1) - 1;
  if (count > 0) ctx.ipCounts.set(conn.ip, count);
  else ctx.ipCounts.delete(conn.ip);
  if (conn.deviceId && ctx.connections.get(conn.deviceId) === conn) {
    ctx.connections.delete(conn.deviceId);
  }
  ctx.logEvent('info', 'close', {
    connectionId: conn.id,
    deviceId: conn.deviceId || '',
    room: conn.room || '',
    code: conn.closeCode || 0,
  });
}

function handleWsConnection(ctx, ws, req) {
  const ip = normalizeIp(req.socket && req.socket.remoteAddress);
  if (countActiveConnections(ctx) >= ctx.limits.maxConnections) {
    ctx.stats.rejectedConnections++;
    ctx.logEvent('warn', 'connection_reject', { reason: 'max_connections' });
    closeSocket(ws, 1013, 'relay busy');
    return;
  }
  if ((ctx.ipCounts.get(ip) || 0) >= ctx.limits.maxConnectionsPerIp) {
    ctx.stats.rejectedConnections++;
    ctx.logEvent('warn', 'connection_reject', { reason: 'max_connections_per_ip', ip });
    closeSocket(ws, CLOSE_POLICY, 'too many connections');
    return;
  }
  ctx.stats.connections++;
  ctx.ipCounts.set(ip, (ctx.ipCounts.get(ip) || 0) + 1);
  const conn = {
    id: `c${++ctx.connectionSeq}`,
    ws,
    ip,
    authed: false,
    registered: false,
    deviceId: null,
    room: null,
    userId: null,
    platform: null,
    connectedAt: ctx.now(),
    authedAt: 0,
    registeredAt: 0,
    lastPongAt: 0,
    tokens: ctx.limits.rateLimitBurst,
    lastRefillAt: ctx.now(),
    lastRateNoticeAt: 0,
    authTimer: null,
    closed: false,
    closeCode: 0,
  };
  ctx.conns.add(conn);
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
    conn.lastPongAt = ctx.now();
  });
  conn.authTimer = setTimeout(() => {
    if (conn.authed || conn.closed) return;
    ctx.stats.authFailures++;
    sendTo(ws, makeErrorFrame(
      ERROR_CODES.UNAUTHENTICATED,
      `鉴权超时：连接后 ${Math.round(ctx.limits.authTimeoutMs / 1000)}s 内未完成 auth 帧校验，请检查网络与设备时钟后重连`,
    ));
    closeSocket(ws, CLOSE_POLICY, 'auth timeout');
    ctx.logEvent('warn', 'auth_timeout', { connectionId: conn.id, ip });
  }, ctx.limits.authTimeoutMs);
  if (typeof conn.authTimer.unref === 'function') conn.authTimer.unref();

  ws.on('message', (buf) => onWsMessage(ctx, conn, buf));
  ws.on('close', (code) => {
    conn.closeCode = code || 0;
    cleanupConnection(ctx, conn);
  });
  ws.on('error', (err) => {
    ctx.logEvent('warn', 'socket_error', { connectionId: conn.id, code: err && err.code ? String(err.code) : 'unknown' });
    cleanupConnection(ctx, conn);
  });
  ctx.logEvent('info', 'connection', { connectionId: conn.id, ip, protocol: RELAY_PROTOCOL_VERSION });
}

function sendJson(res, status, body) {
  try {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  } catch {
    // Client disconnected mid-response.
  }
}

function adminAuthorized(ctx, req) {
  if (!ctx.adminToken) return { ok: false, status: 403, code: ERROR_CODES.ADMIN_DISABLED };
  const presented = req.headers && req.headers[ADMIN_TOKEN_HEADER];
  if (typeof presented !== 'string' || !timingSafeTokenEquals(presented, ctx.adminToken)) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }
  return { ok: true };
}

function handleAdminRegister(ctx, res, body) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8') || '{}');
  } catch {
    sendJson(res, 400, { ok: false, code: 'invalid_json', error: '请求体不是合法 JSON' });
    return;
  }
  if (!isRecord(parsed)) {
    sendJson(res, 400, { ok: false, code: 'invalid_body', error: '请求体必须是 JSON 对象' });
    return;
  }
  const result = ctx.registry.enroll({
    deviceId: parsed.deviceId,
    publicKey: parsed.publicKey,
    room: parsed.room,
    userId: parsed.userId,
    platform: parsed.platform,
    deviceName: parsed.deviceName,
  });
  if (!result.ok) {
    ctx.stats.rejected++;
    sendJson(res, 400, {
      ok: false,
      code: result.code || 'enroll_failed',
      error: '设备登记被拒绝：请核对 deviceId/公钥派生值/房间名',
    });
    return;
  }
  ctx.stats.adminEnrolls++;
  ctx.logEvent('info', 'admin_enroll', {
    deviceId: result.deviceId,
    room: result.room,
    admin: true,
    status: result.alreadyEnrolled ? 'idempotent' : 'enrolled',
  });
  sendJson(res, 200, {
    ok: true,
    deviceId: result.deviceId,
    room: result.room,
    alreadyEnrolled: result.alreadyEnrolled,
    enrolledAt: result.enrolledAt,
  });
}

async function handleHttp(ctx, req, res) {
  try {
    let url;
    try {
      url = new URL(req.url || '/', 'http://relay.invalid');
    } catch {
      sendJson(res, 400, { ok: false, code: 'bad_request', error: '请求 URL 非法' });
      return;
    }
    if (url.searchParams.has('token') || url.searchParams.has('adminToken') || url.searchParams.has('access_token')) {
      // Tokens belong in headers or device signatures, never in URLs/log lines.
      sendJson(res, 400, { ok: false, code: 'token_in_url_forbidden', error: '禁止在 URL 查询参数中携带 token' });
      return;
    }
    const method = req.method || 'GET';
    if (url.pathname === HEALTH_PATH && method === 'GET') {
      sendJson(res, 200, { ok: true, service: 'khy-relay', protocol: RELAY_PROTOCOL_VERSION, tls: ctx.secure });
      return;
    }
    if (url.pathname === ADMIN_SUMMARY_PATH && method === 'GET') {
      const auth = adminAuthorized(ctx, req);
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, code: auth.code, error: auth.status === 401 ? 'unauthorized' : '管理员登记接口未启用' });
        return;
      }
      sendJson(res, 200, getSummary(ctx));
      return;
    }
    if (url.pathname === ADMIN_REGISTER_PATH && method === 'POST') {
      const auth = adminAuthorized(ctx, req);
      if (!auth.ok) {
        sendJson(res, auth.status, { ok: false, code: auth.code, error: auth.status === 401 ? 'unauthorized' : '管理员登记接口未启用' });
        return;
      }
      const contentType = String((req.headers && req.headers['content-type']) || '').split(';')[0].trim().toLowerCase();
      if (contentType !== 'application/json') {
        sendJson(res, 415, { ok: false, code: 'unsupported_media_type', error: '登记接口只接受 application/json' });
        return;
      }
      const body = await readBody(req, ADMIN_BODY_LIMIT);
      if (!body.ok) {
        sendJson(res, body.tooLarge ? 413 : 400, {
          ok: false,
          code: body.tooLarge ? 'body_too_large' : 'bad_body',
          error: body.tooLarge ? '请求体超过登记上限' : '读取请求体失败',
        });
        return;
      }
      handleAdminRegister(ctx, res, body.buffer);
      return;
    }
    sendJson(res, 404, { ok: false, code: 'not_found', error: 'not found' });
  } catch {
    sendJson(res, 500, { ok: false, code: ERROR_CODES.INTERNAL, error: 'internal_error' });
  }
}

function getSummary(ctx) {
  for (const state of ctx.deviceStates.values()) pruneExpired(ctx, state);
  let pendingMessages = 0;
  let pendingBytes = 0;
  const devices = [];
  const registryRows = typeof ctx.registry.list === 'function' ? ctx.registry.list() : [];
  for (const row of registryRows) {
    const state = ctx.deviceStates.get(row.deviceId);
    const pending = state ? state.queue.length : 0;
    const pendingForDevice = state ? state.queueBytes : 0;
    pendingMessages += pending;
    pendingBytes += pendingForDevice;
    devices.push({
      deviceId: row.deviceId,
      room: row.room,
      platform: row.platform,
      online: onlineTarget(ctx, row.deviceId) !== null,
      pending,
      pendingBytes: pendingForDevice,
      seq: state ? state.nextSeq - 1 : 0,
    });
  }
  const roomMap = new Map();
  for (const dev of devices) {
    const room = roomMap.get(dev.room) || { room: dev.room, devices: 0, online: 0, pending: 0 };
    room.devices += 1;
    if (dev.online) room.online += 1;
    room.pending += dev.pending;
    roomMap.set(dev.room, room);
  }
  return {
    ok: true,
    protocol: RELAY_PROTOCOL_VERSION,
    startedAt: ctx.startedAt,
    tls: ctx.secure,
    listening: ctx.actualPort !== null
      ? { host: ctx.actualHost, port: ctx.actualPort, tls: ctx.secure }
      : null,
    connections: {
      active: countActiveConnections(ctx),
      authed: countAuthedConnections(ctx),
      total: ctx.stats.connections,
      rejected: ctx.stats.rejectedConnections,
    },
    auth: { success: ctx.stats.authSuccess, failures: ctx.stats.authFailures },
    messages: {
      accepted: ctx.stats.accepted,
      forwarded: ctx.stats.forwarded,
      acked: ctx.stats.acked,
      deduped: ctx.stats.deduped,
      replayed: ctx.stats.replayed,
      rejected: ctx.stats.rejected,
      expired: ctx.stats.expired,
    },
    queues: {
      pendingMessages,
      pendingBytes,
      rateLimited: ctx.stats.rateLimited,
    },
    rooms: [...roomMap.values()],
    devices,
    limits: {
      maxMessageBytes: ctx.limits.maxMessageBytes,
      maxQueueMessages: ctx.limits.maxQueueMessages,
      maxQueueBytes: ctx.limits.maxQueueBytes,
      queueTtlMs: ctx.limits.queueTtlMs,
    },
  };
}

function createRelayServer(opts = {}) {
  const ctx = createRelayRuntime(opts);
  const httpServer = ctx.secure ? https.createServer(ctx.tlsOptions) : http.createServer();
  httpServer.on('request', (req, res) => { handleHttp(ctx, req, res); });
  httpServer.on('error', (err) => {
    ctx.logEvent('warn', 'http_error', { code: err && err.code ? String(err.code) : 'unknown' });
  });
  if (ctx.secure) {
    httpServer.on('tlsClientError', (err) => {
      ctx.logEvent('warn', 'tls_error', { code: err && err.code ? String(err.code) : 'unknown' });
    });
  }
  const wss = new WebSocketServer({
    server: httpServer,
    maxPayload: ctx.limits.maxMessageBytes + 8192,
  });
  wss.on('error', (err) => {
    ctx.logEvent('warn', 'wss_error', { code: err && err.code ? String(err.code) : 'unknown' });
  });
  wss.on('connection', (ws, req) => handleWsConnection(ctx, ws, req));
  ctx.httpServer = httpServer;
  ctx.wss = wss;

  const sweeper = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        try { ws.terminate(); } catch { /* already gone */ }
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* dying socket */ }
    }
  }, ctx.limits.heartbeatIntervalMs);
  if (typeof sweeper.unref === 'function') sweeper.unref();

  const pruneIntervalMs = Math.max(1000, Math.min(30000, Math.floor(ctx.limits.queueTtlMs / 4)));
  const pruner = setInterval(() => {
    for (const state of ctx.deviceStates.values()) pruneExpired(ctx, state);
  }, pruneIntervalMs);
  if (typeof pruner.unref === 'function') pruner.unref();

  const ready = (async () => {
    await listenOnce(httpServer, ctx.requestedPort, ctx.host);
    const addr = httpServer.address();
    ctx.actualPort = addr && typeof addr === 'object' ? addr.port : ctx.requestedPort;
    ctx.actualHost = addr && typeof addr === 'object' ? addr.address : ctx.host;
    const scheme = ctx.secure ? 'wss' : 'ws';
    const urlHost = ctx.actualHost.includes(':') ? `[${ctx.actualHost}]` : ctx.actualHost;
    const info = {
      port: ctx.actualPort,
      host: ctx.actualHost,
      address: ctx.actualHost,
      url: `${scheme}://${urlHost}:${ctx.actualPort}`,
      protocol: RELAY_PROTOCOL_VERSION,
      tls: ctx.secure,
    };
    ctx.logEvent('info', 'listening', {
      port: ctx.actualPort,
      host: ctx.actualHost,
      protocol: RELAY_PROTOCOL_VERSION,
      tls: ctx.secure,
    });
    return info;
  })();

  let closePromise = null;
  function close() {
    if (closePromise) return closePromise;
    closePromise = new Promise((resolve) => {
      clearInterval(sweeper);
      clearInterval(pruner);
      for (const conn of ctx.conns) {
        if (conn.authTimer) {
          clearTimeout(conn.authTimer);
          conn.authTimer = null;
        }
        try { conn.ws.close(1001, 'relay shutting down'); } catch { /* already gone */ }
      }
      for (const ws of wss.clients) {
        try { ws.close(1001, 'relay shutting down'); } catch { /* already gone */ }
      }
      let pending = 2;
      const finish = () => {
        pending -= 1;
        if (pending <= 0) resolve();
      };
      try { wss.close(finish); } catch { finish(); }
      try {
        httpServer.close(finish);
      } catch {
        finish();
      }
      // ws close handshakes can linger on half-open clients; do not block shutdown on them.
      const killer = setTimeout(() => {
        for (const ws of wss.clients) {
          try { ws.terminate(); } catch { /* already gone */ }
        }
        for (const conn of ctx.conns) {
          try { conn.ws.terminate(); } catch { /* already gone */ }
        }
      }, 100);
      if (typeof killer.unref === 'function') killer.unref();
    });
    return closePromise;
  }

  function endpointUrl() {
    if (ctx.actualPort === null) return null;
    const scheme = ctx.secure ? 'wss' : 'ws';
    const urlHost = ctx.actualHost.includes(':') ? `[${ctx.actualHost}]` : ctx.actualHost;
    return `${scheme}://${urlHost}:${ctx.actualPort}`;
  }

  return {
    ready,
    close,
    getSummary: () => getSummary(ctx),
    get port() { return ctx.actualPort; },
    get host() { return ctx.actualHost; },
    get address() {
      return ctx.actualPort === null
        ? null
        : { host: ctx.actualHost, port: ctx.actualPort, tls: ctx.secure, url: endpointUrl() };
    },
    get url() { return endpointUrl(); },
    get endpoint() { return endpointUrl(); },
    get tls() { return ctx.secure; },
    get protocol() { return RELAY_PROTOCOL_VERSION; },
    get adminToken() { return ctx.adminToken; },
    get adminTokenGenerated() { return ctx.generatedAdminToken; },
    get registry() { return ctx.registry; },
    get server() { return httpServer; },
    get wss() { return wss; },
  };
}

function buildCliOptions(env = process.env) {
  const opts = {
    env,
    log: (entry) => {
      try { process.stderr.write(`${JSON.stringify(entry)}\n`); } catch { /* stderr gone */ }
    },
  };
  if (env.KHY_RELAY_PORT) opts.port = env.KHY_RELAY_PORT;
  if (env.KHY_RELAY_HOST) opts.host = env.KHY_RELAY_HOST;
  if (env.KHY_RELAY_ADMIN_TOKEN) opts.adminToken = env.KHY_RELAY_ADMIN_TOKEN;
  if (env.KHY_RELAY_TLS_PFX) {
    opts.tls = {
      pfx: env.KHY_RELAY_TLS_PFX,
      ...(env.KHY_RELAY_TLS_PFX_PASSPHRASE ? { passphrase: env.KHY_RELAY_TLS_PFX_PASSPHRASE } : {}),
    };
  } else if (env.KHY_RELAY_TLS_CERT && env.KHY_RELAY_TLS_KEY) {
    opts.tls = { cert: env.KHY_RELAY_TLS_CERT, key: env.KHY_RELAY_TLS_KEY };
  }
  if (env.KHY_RELAY_REGISTRY_FILE) opts.registryFile = env.KHY_RELAY_REGISTRY_FILE;
  if (env.KHY_RELAY_DEVICES_FILE) opts.devicesFile = env.KHY_RELAY_DEVICES_FILE;
  return opts;
}

async function runRelayCli() {
  const env = process.env;
  let server;
  try {
    server = createRelayServer(buildCliOptions(env));
    const info = await server.ready;
    process.stdout.write(`[relay] 正在监听 ${info.url}（协议 v${info.protocol}${info.tls ? '，TLS' : '，明文反代模式'}）\n`);
    if (server.adminTokenGenerated) {
      process.stderr.write('[relay] 未设置 KHY_RELAY_ADMIN_TOKEN：本次启动的登记令牌为随机值；请设置环境变量以固定它\n');
      if (env.KHY_RELAY_PRINT_ADMIN_TOKEN === '1') {
        process.stderr.write(`[relay] 登记令牌：${server.adminToken}\n`);
      }
    }
  } catch (err) {
    process.stderr.write(`[relay] 启动失败：${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
    return;
  }
  const stop = () => {
    server.close().then(() => process.exit(0), () => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

if (require.main === module) {
  runRelayCli();
}

module.exports = {
  createRelayServer,
  RelayDeviceRegistry,
  redactLogFields,
  defaultRelayPort,
  RELAY_DEFAULT_PORT,
  RELAY_PROTOCOL_VERSION,
  ADMIN_REGISTER_PATH,
  ADMIN_SUMMARY_PATH,
  HEALTH_PATH,
  ADMIN_TOKEN_HEADER,
};
