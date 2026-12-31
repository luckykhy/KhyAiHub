'use strict';

/**
 * relayProtocol.js — wire contract for the cross-network relay (F-09).
 *
 * The relay is store-and-forward: both phone and PC dial outbound, and the
 * relay only forwards `deliver` frames to a target device inside the same
 * enrolled room. Identity is the device's own signature over `deviceId|ts`
 * (the same payload shape as device-link); there is no shared room token and
 * no token in the URL.
 *
 * Ed25519 is the relay's primary key type. EC P-256 is also accepted because
 * the existing Android device identity is P-256; refusing it would force every
 * installed phone to mint a second key before it could use the relay.
 */

const crypto = require('crypto');

const RELAY_PROTOCOL_VERSION = 1;

// Local fallback until `constants/serviceDefaults.js` exports RELAY_PORT.
// The server resolves env/serviceDefaults first and only falls back here.
const RELAY_DEFAULT_PORT = 8795;

const FRAME_TYPES = Object.freeze({
  AUTH: 'auth',
  AUTH_OK: 'auth:ok',
  AUTH_ERROR: 'auth:error',
  REGISTER: 'register',
  REGISTER_OK: 'register:ok',
  SEND: 'send',
  DELIVER: 'deliver',
  ACK: 'ack',
  PING: 'ping',
  PONG: 'pong',
  ERROR: 'error',
});

// Lowercase auth failure codes mirror deviceSignatureAuth so the client can
// present the same reason for a rejected device on either link.
const AUTH_ERROR_CODES = Object.freeze({
  SIGNATURE_MISSING: 'signature_missing',
  BAD_KEY: 'encoding_mismatch',
  DEVICE_ID_MISMATCH: 'device_id_mismatch',
  NOT_ENROLLED: 'device_not_enrolled',
  BAD_SIGNATURE: 'payload_mismatch',
  STALE_TS: 'clock_skew',
  REPLAY: 'nonce_replay',
  KEY_CHANGED: 'key_mismatch',
  ROOM_MISMATCH: 'room_mismatch',
  PROTOCOL_MISMATCH: 'protocol_mismatch',
  TOKEN_AUTH_DISABLED: 'token_auth_disabled',
});

const ERROR_CODES = Object.freeze({
  INVALID_JSON: 'INVALID_JSON',
  INVALID_FRAME: 'INVALID_FRAME',
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  ALREADY_AUTHENTICATED: 'ALREADY_AUTHENTICATED',
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  ROOM_MISMATCH: 'ROOM_MISMATCH',
  DEVICE_ID_MISMATCH: 'DEVICE_ID_MISMATCH',
  TARGET_NOT_FOUND: 'TARGET_NOT_FOUND',
  QUEUE_FULL: 'QUEUE_FULL',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  RATE_LIMITED: 'RATE_LIMITED',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  ACK_MISMATCH: 'ACK_MISMATCH',
  ADMIN_DISABLED: 'ADMIN_DISABLED',
  INTERNAL: 'INTERNAL',
});

const MAX_SKEW_MS = 5 * 60 * 1000;
const SEEN_LIMIT = 4096;
const MAX_MSG_ID_LENGTH = 128;
const MAX_ROOM_LENGTH = 64;

const DEFAULT_RELAY_LIMITS = Object.freeze({
  maxMessageBytes: 1024 * 1024,
  maxQueueMessages: 200,
  maxQueueBytes: 2 * 1024 * 1024,
  queueTtlMs: 60 * 60 * 1000,
  maxAckLedger: 4096,
  maxConnections: 256,
  maxConnectionsPerIp: 32,
  rateLimitPerSec: 100,
  rateLimitBurst: 200,
  authTimeoutMs: 10000,
  heartbeatIntervalMs: 30000,
});

const ROOM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MSG_ID_PATTERN = /^[^\u0000-\u001f\u007f]{1,128}$/;
const SAFE_ERROR_EXTRA = new Set(['reply_to', 'msg_id', 'deviceId', 'room', 'seq', 'toDeviceId', 'fromDeviceId']);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidRoom(room) {
  return typeof room === 'string' && room.length <= MAX_ROOM_LENGTH && ROOM_PATTERN.test(room);
}

function isValidMsgId(msgId) {
  return typeof msgId === 'string' && msgId.length <= MAX_MSG_ID_LENGTH && MSG_ID_PATTERN.test(msgId);
}

function decodeBase64(text) {
  if (typeof text !== 'string') return null;
  const cleaned = text.trim().replace(/-/g, '+').replace(/_/g, '/');
  if (!cleaned || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) return null;
  try {
    const buf = Buffer.from(cleaned, 'base64');
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

/**
 * `sha256(spkiDer)` first 8 bytes as lowercase hex — byte-for-byte the device
 * id formula used by device-link (deviceSignatureAuth.deriveDeviceId / Android
 * DeviceIdentity.computeDeviceId).
 */
function deriveDeviceId(spkiDer) {
  return crypto.createHash('sha256').update(spkiDer).digest('hex').slice(0, 16);
}

/** @returns {{ok:true,key:KeyObject,der:Buffer,alg:'ed25519'|'ec-p256',deviceId:string}|{ok:false,code:string}} */
function parseDevicePublicKey(b64) {
  if (typeof b64 !== 'string' || !b64.trim()) {
    return { ok: false, code: AUTH_ERROR_CODES.SIGNATURE_MISSING };
  }
  const der = decodeBase64(b64);
  if (!der || der.length < 32) {
    return { ok: false, code: AUTH_ERROR_CODES.BAD_KEY };
  }
  let key;
  try {
    key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  } catch {
    return { ok: false, code: AUTH_ERROR_CODES.BAD_KEY };
  }
  if (key.asymmetricKeyType === 'ed25519') {
    return { ok: true, key, der, alg: 'ed25519', deviceId: deriveDeviceId(der) };
  }
  if (key.asymmetricKeyType === 'ec') {
    const curve = key.asymmetricKeyDetails && key.asymmetricKeyDetails.namedCurve;
    if (curve === 'prime256v1' || curve === 'secp256r1') {
      return { ok: true, key, der, alg: 'ec-p256', deviceId: deriveDeviceId(der) };
    }
  }
  return { ok: false, code: AUTH_ERROR_CODES.KEY_CHANGED };
}

/** Exact bytes the client signs: `deviceId|ts`. Identical to device-link. */
function authSigningPayload(deviceId, ts) {
  return `${deviceId}|${ts}`;
}

function verifyDeviceSignature(parsed, deviceId, ts, sigB64) {
  const sig = decodeBase64(sigB64);
  if (!sig) return false;
  const data = Buffer.from(authSigningPayload(deviceId, ts), 'utf8');
  try {
    if (parsed.alg === 'ed25519') {
      return crypto.verify(null, data, parsed.key, sig);
    }
    return crypto.verify('sha256', data, { key: parsed.key, dsaEncoding: 'der' }, sig);
  } catch {
    return false;
  }
}

function normalizeTs(raw) {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : NaN;
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function protocolFailure(frame) {
  if (frame.protocol === undefined || frame.protocol === null) return null;
  const proto = Number(frame.protocol);
  if (proto === RELAY_PROTOCOL_VERSION) return null;
  return {
    ok: false,
    code: ERROR_CODES.PROTOCOL_MISMATCH,
    message: `中转协议版本不一致（当前支持 v${RELAY_PROTOCOL_VERSION}）：请更新客户端后重试`,
  };
}

function validateAuthFrame(frame) {
  if (!isRecord(frame) || frame.type !== FRAME_TYPES.AUTH) {
    return { ok: false, code: AUTH_ERROR_CODES.SIGNATURE_MISSING, message: '缺少 auth 帧' };
  }
  if (Object.prototype.hasOwnProperty.call(frame, 'token')
    || Object.prototype.hasOwnProperty.call(frame, 'sharedToken')) {
    return {
      ok: false,
      code: AUTH_ERROR_CODES.TOKEN_AUTH_DISABLED,
      message: '中转只接受设备签名鉴权：共享房间 token 鉴权已禁用',
    };
  }
  const proto = protocolFailure(frame);
  if (proto) return { ...proto, code: AUTH_ERROR_CODES.PROTOCOL_MISMATCH };
  const deviceId = typeof frame.deviceId === 'string' ? frame.deviceId.trim() : '';
  if (!deviceId) {
    return { ok: false, code: AUTH_ERROR_CODES.DEVICE_ID_MISMATCH, message: 'deviceId 缺失' };
  }
  if (typeof frame.publicKey !== 'string' || !frame.publicKey.trim()) {
    return { ok: false, code: AUTH_ERROR_CODES.SIGNATURE_MISSING, message: 'publicKey 缺失' };
  }
  const ts = normalizeTs(frame.ts);
  if (!Number.isFinite(ts) || ts <= 0) {
    return { ok: false, code: AUTH_ERROR_CODES.STALE_TS, message: 'auth 时间戳缺失或非法' };
  }
  if (typeof frame.sig !== 'string' || !frame.sig.trim()) {
    return { ok: false, code: AUTH_ERROR_CODES.SIGNATURE_MISSING, message: '签名缺失' };
  }
  let room = null;
  if (frame.room !== undefined && frame.room !== null && frame.room !== '') {
    if (!isValidRoom(frame.room)) {
      return { ok: false, code: AUTH_ERROR_CODES.ROOM_MISMATCH, message: '房间名格式非法' };
    }
    room = frame.room;
  }
  return {
    ok: true,
    value: {
      deviceId,
      publicKey: frame.publicKey.trim(),
      ts,
      sig: frame.sig.trim(),
      room,
      protocol: RELAY_PROTOCOL_VERSION,
      platform: typeof frame.platform === 'string' ? frame.platform.slice(0, 32) : '',
      deviceName: typeof frame.deviceName === 'string' ? frame.deviceName.slice(0, 64) : '',
    },
  };
}

function validateRegisterFrame(frame) {
  if (!isRecord(frame) || frame.type !== FRAME_TYPES.REGISTER) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: '缺少 register 帧' };
  }
  const proto = protocolFailure(frame);
  if (proto) return proto;
  if (!isValidRoom(frame.room)) {
    return { ok: false, code: ERROR_CODES.ROOM_MISMATCH, message: '房间名缺失或格式非法' };
  }
  let deviceId = null;
  if (frame.deviceId !== undefined && frame.deviceId !== null && frame.deviceId !== '') {
    if (typeof frame.deviceId !== 'string' || !frame.deviceId.trim()) {
      return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'deviceId 格式非法' };
    }
    deviceId = frame.deviceId.trim();
  }
  return {
    ok: true,
    value: { room: frame.room, deviceId, protocol: RELAY_PROTOCOL_VERSION },
  };
}

function payloadByteLength(payload) {
  try {
    const text = JSON.stringify(payload);
    if (text === undefined) return -1;
    return Buffer.byteLength(text, 'utf8');
  } catch {
    return -1;
  }
}

function validateSendFrame(frame, opts = {}) {
  if (!isRecord(frame) || frame.type !== FRAME_TYPES.SEND) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: '缺少 send 帧' };
  }
  const proto = protocolFailure(frame);
  if (proto) return proto;
  const toDeviceId = typeof frame.toDeviceId === 'string' ? frame.toDeviceId.trim() : '';
  if (!toDeviceId || toDeviceId.length > 64) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'toDeviceId 必填且格式非法' };
  }
  if (!isValidMsgId(frame.msg_id)) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'msg_id 必填（1-128 字符且不含控制字符）' };
  }
  if (!Object.prototype.hasOwnProperty.call(frame, 'payload')) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'payload 必填' };
  }
  let room = null;
  if (frame.room !== undefined && frame.room !== null && frame.room !== '') {
    if (!isValidRoom(frame.room)) {
      return { ok: false, code: ERROR_CODES.ROOM_MISMATCH, message: '房间名格式非法' };
    }
    room = frame.room;
  }
  const payloadBytes = payloadByteLength(frame.payload);
  if (payloadBytes < 0) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'payload 无法序列化为 JSON' };
  }
  const delivery = frame.delivery === 'live' ? 'live' : 'reliable';
  const defaultTtl = delivery === 'live' ? 0 : DEFAULT_RELAY_LIMITS.queueTtlMs;
  const ttlRaw = Number(frame.ttl_ms);
  const ttlMs = Number.isFinite(ttlRaw) && ttlRaw >= 0
    ? Math.min(delivery === 'live' ? 5000 : DEFAULT_RELAY_LIMITS.queueTtlMs, Math.floor(ttlRaw))
    : defaultTtl;
  const priorityRaw = Number(frame.priority);
  const priority = Number.isFinite(priorityRaw) ? Math.max(0, Math.min(9, Math.floor(priorityRaw))) : 0;
  const coalesceKey = typeof frame.coalesce_key === 'string' ? frame.coalesce_key.trim().slice(0, 128) : '';
  const maxBytes = Number(opts.maxMessageBytes) > 0
    ? Math.floor(Number(opts.maxMessageBytes))
    : DEFAULT_RELAY_LIMITS.maxMessageBytes;
  if (payloadBytes > maxBytes) {
    return {
      ok: false,
      code: ERROR_CODES.PAYLOAD_TOO_LARGE,
      message: `单条消息 ${payloadBytes} 字节超过上限 ${maxBytes}：请拆分后重试`,
      payloadBytes,
    };
  }
  return {
    ok: true,
    value: {
      toDeviceId,
      msg_id: frame.msg_id,
      payload: frame.payload,
      room,
      payloadBytes,
      delivery,
      ttlMs,
      priority,
      coalesceKey,
      protocol: RELAY_PROTOCOL_VERSION,
    },
  };
}

function validateAckFrame(frame) {
  if (!isRecord(frame) || frame.type !== FRAME_TYPES.ACK) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: '缺少 ack 帧' };
  }
  if (!isValidMsgId(frame.msg_id)) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'ack 缺少合法的 msg_id' };
  }
  let seq = null;
  if (frame.seq !== undefined && frame.seq !== null) {
    const n = Number(frame.seq);
    if (!Number.isInteger(n) || n < 1) {
      return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'ack seq 必须为正整数' };
    }
    seq = n;
  }
  let room = null;
  if (frame.room !== undefined && frame.room !== null && frame.room !== '') {
    if (!isValidRoom(frame.room)) {
      return { ok: false, code: ERROR_CODES.ROOM_MISMATCH, message: '房间名格式非法' };
    }
    room = frame.room;
  }
  return { ok: true, value: { msg_id: frame.msg_id, seq, room } };
}

function validateDeliverFrame(frame) {
  if (!isRecord(frame) || frame.type !== FRAME_TYPES.DELIVER) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: '缺少 deliver 帧' };
  }
  const seq = Number(frame.seq);
  if (!Number.isInteger(seq) || seq < 1) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'deliver seq 非法' };
  }
  if (!isValidRoom(frame.room)) {
    return { ok: false, code: ERROR_CODES.ROOM_MISMATCH, message: 'deliver 房间名非法' };
  }
  const fromDeviceId = typeof frame.fromDeviceId === 'string' ? frame.fromDeviceId.trim() : '';
  const toDeviceId = typeof frame.toDeviceId === 'string' ? frame.toDeviceId.trim() : '';
  if (!fromDeviceId || !toDeviceId) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'deliver 缺少来源或目标设备' };
  }
  if (!isValidMsgId(frame.msg_id)) {
    return { ok: false, code: ERROR_CODES.INVALID_FRAME, message: 'deliver 缺少合法的 msg_id' };
  }
  return {
    ok: true,
    value: {
      seq,
      room: frame.room,
      deviceId: typeof frame.deviceId === 'string' ? frame.deviceId : toDeviceId,
      fromDeviceId,
      toDeviceId,
      msg_id: frame.msg_id,
      payload: frame.payload,
    },
  };
}

function makeErrorFrame(code, message, extra = {}) {
  const frame = {
    type: FRAME_TYPES.ERROR,
    code: String(code || ERROR_CODES.INTERNAL),
    message: String(message || '中转处理失败'),
  };
  if (isRecord(extra)) {
    for (const [key, value] of Object.entries(extra)) {
      if (!SAFE_ERROR_EXTRA.has(key)) continue;
      if (value === undefined || value === null) continue;
      frame[key] = value;
    }
  }
  return frame;
}

module.exports = {
  RELAY_PROTOCOL_VERSION,
  RELAY_DEFAULT_PORT,
  FRAME_TYPES,
  AUTH_ERROR_CODES,
  ERROR_CODES,
  MAX_SKEW_MS,
  SEEN_LIMIT,
  MAX_MSG_ID_LENGTH,
  DEFAULT_RELAY_LIMITS,
  isRecord,
  isValidRoom,
  isValidMsgId,
  decodeBase64,
  deriveDeviceId,
  parseDevicePublicKey,
  authSigningPayload,
  verifyDeviceSignature,
  validateAuthFrame,
  validateRegisterFrame,
  validateSendFrame,
  validateAckFrame,
  validateDeliverFrame,
  payloadByteLength,
  makeErrorFrame,
};
