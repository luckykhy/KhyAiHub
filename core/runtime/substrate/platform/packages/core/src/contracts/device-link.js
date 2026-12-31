'use strict';

/**
 * Device Link protocol v2 — canonical, dependency-light contract shared by
 * Node backend and the Flutter client. Keep every shape mechanically mirrorable.
 *
 * Identity is device-signature only (EC P-256 ECDSA; no token fallback).
 * All failures use the unified error frame; there is no `enroll:error` type.
 */

const DEVICE_LINK_PROTOCOL_VERSION = 2;

const FRAME_TYPES = Object.freeze({
  AUTH: 'auth',
  AUTH_OK: 'auth:ok',
  AUTH_ERROR: 'auth:error',
  PING: 'ping',
  PONG: 'pong',
  ERROR: 'error',
  COMMAND: 'command',
  REMOTE_EVENT: 'remote:event',
  SESSION_JOIN: 'session:join',
  SESSION_LEAVE: 'session:leave',
  SESSION_JOINED: 'session:joined',
  SESSION_ERROR: 'session:error',
  ENROLL_REQUEST: 'enroll:request',
  ENROLL_OK: 'enroll:ok',
  FILE_MANIFEST: 'file:manifest',
  FILE_MANIFEST_ACK: 'file:manifest:ack',
  FILE_OFFER: 'file:offer',
  FILE_ACCEPT: 'file:accept',
  FILE_REJECT: 'file:reject',
  FILE_CHUNK: 'file:chunk',
  FILE_ACK: 'file:ack',
  FILE_COMPLETE: 'file:complete',
  FILE_DONE: 'file:done',
  FILE_CANCEL: 'file:cancel',
  CLIPBOARD_UPDATE: 'clipboard:update',
  CLIPBOARD_ACK: 'clipboard:ack',
  NOTIFICATION_LIST: 'notification:list',
  NOTIFICATION_READ: 'notification:read',
  NOTIFICATION_DISMISS: 'notification:dismiss',

  // F-07 screen streaming (MJPEG / H.264 stages)
  SCREEN_START: 'screen:start',
  SCREEN_STOP: 'screen:stop',
  SCREEN_STATE: 'screen:state',
  SCREEN_FRAME: 'screen:frame',
  SCREEN_ACK: 'screen:ack',

  // F-08 PC reverse control of the phone
  REMOTE_CONTROL_START: 'remote:control:start',
  REMOTE_CONTROL_STOP: 'remote:control:stop',
  REMOTE_CONTROL_STATE: 'remote:control:state',
  REMOTE_INPUT: 'remote:input',
  REMOTE_INPUT_ACK: 'remote:input:ack',

  // F-10 terminal/session takeover
  TERMINAL_SUBSCRIBE: 'terminal:subscribe',
  TERMINAL_UNSUBSCRIBE: 'terminal:unsubscribe',
  TERMINAL_OUTPUT: 'terminal:output',
  TERMINAL_STATE: 'terminal:state',
  TERMINAL_INPUT: 'terminal:input',
  TERMINAL_INTERRUPT: 'terminal:interrupt',

  // F-11 desktop screen mirroring to the phone
  DESKTOP_START: 'desktop:start',
  DESKTOP_STOP: 'desktop:stop',
  DESKTOP_STATE: 'desktop:state',
  DESKTOP_FRAME: 'desktop:frame',
  DESKTOP_FRAME_ACK: 'desktop:frame:ack',
  DESKTOP_INPUT: 'desktop:input',
  DESKTOP_INPUT_ACK: 'desktop:input:ack',

  // F-12 sensitive Android data (SMS / contacts / call log / calendar)
  DATA_QUERY: 'data:query',
  DATA_RESULT: 'data:result',
  DATA_CLEAR: 'data:clear',
  DATA_STATE: 'data:state',

  // Mobile project workspace (ADR-0006)
  DEV_PROJECT_SYNC_REQUEST: 'dev:project.sync.request',
  DEV_PROJECT_SYNC_PLAN: 'dev:project.sync.plan',
  DEV_PROJECT_SYNC_PULL: 'dev:project.sync.pull',
  DEV_PROJECT_SYNC_COMMIT: 'dev:project.sync.commit',
  DEV_SESSION_LEASE_REQUEST: 'dev:session.lease.request',
  DEV_SESSION_LEASE_GRANT: 'dev:session.lease.grant',
  DEV_SESSION_HANDOFF: 'dev:session.handoff',
  DEV_BUILD_REQUEST: 'dev:build.request',
  DEV_BUILD_EVENT: 'dev:build.event',
  DEV_BUILD_RESULT: 'dev:build.result',
});

const DIRECTIONS = Object.freeze({
  PHONE_TO_PC: 'phone2pc',
  PC_TO_PHONE: 'pc2phone',
});

/** Sender/receiver roles per file frame (direction-neutral contract). */
const FILE_FRAME_ROLES = Object.freeze({
  'file:manifest': 'sender',
  'file:manifest:ack': 'receiver',
  'file:offer': 'sender',
  'file:accept': 'receiver',
  'file:reject': 'receiver',
  'file:chunk': 'sender',
  'file:ack': 'receiver',
  'file:complete': 'sender',
  'file:done': 'receiver',
  'file:cancel': 'sender',
});

const ERROR_CODES = Object.freeze({
  INVALID_JSON: 'INVALID_JSON',
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INTERNAL: 'INTERNAL',
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  FEATURE_UNSUPPORTED: 'FEATURE_UNSUPPORTED',
  INVALID_STATE: 'INVALID_STATE',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  PAIR_WINDOW_CLOSED: 'PAIR_WINDOW_CLOSED',
  PAIR_TICKET_INVALID: 'PAIR_TICKET_INVALID',
  PAIR_TICKET_EXPIRED: 'PAIR_TICKET_EXPIRED',
  SIGNATURE_INVALID: 'SIGNATURE_INVALID',
  ENCODING_MISMATCH: 'ENCODING_MISMATCH',
  DEVICE_ID_MISMATCH: 'DEVICE_ID_MISMATCH',
  KEY_CONFLICT: 'KEY_CONFLICT',
  SLOTS_FULL: 'SLOTS_FULL',
  TRANSFER_FORBIDDEN: 'TRANSFER_FORBIDDEN',
  MANIFEST_TOO_LARGE: 'MANIFEST_TOO_LARGE',
  OFFSET_MISMATCH: 'OFFSET_MISMATCH',
  HASH_MISMATCH: 'HASH_MISMATCH',
  TRANSFER_TIMEOUT: 'TRANSFER_TIMEOUT',
  FILE_MANIFEST_PAGE_INVALID: 'FILE_MANIFEST_PAGE_INVALID',
  DEVICE_NOT_CONNECTED: 'DEVICE_NOT_CONNECTED',
  SCREEN_UNAVAILABLE: 'SCREEN_UNAVAILABLE',
  SCREEN_PERMISSION_DENIED: 'SCREEN_PERMISSION_DENIED',
  SCREEN_BUSY: 'SCREEN_BUSY',
  SCREEN_FRAME_TOO_LARGE: 'SCREEN_FRAME_TOO_LARGE',
  CONTROL_DISABLED: 'CONTROL_DISABLED',
  CONTROL_RATE_LIMITED: 'CONTROL_RATE_LIMITED',
  CONTROL_FORBIDDEN: 'CONTROL_FORBIDDEN',
  CONTROL_BAD_INPUT: 'CONTROL_BAD_INPUT',
  TERMINAL_FORBIDDEN: 'TERMINAL_FORBIDDEN',
  TERMINAL_NOT_FOUND: 'TERMINAL_NOT_FOUND',
  DESKTOP_UNAVAILABLE: 'DESKTOP_UNAVAILABLE',
  DATA_PERMISSION_DENIED: 'DATA_PERMISSION_DENIED',
  DATA_KIND_UNSUPPORTED: 'DATA_KIND_UNSUPPORTED',
  DATA_CLEAR_FAILED: 'DATA_CLEAR_FAILED',
  PROJECT_NOT_FOUND: 'PROJECT_NOT_FOUND',
  PROJECT_INVALID: 'PROJECT_INVALID',
  BUILD_DISABLED: 'BUILD_DISABLED',
  SESSION_LEASED: 'SESSION_LEASED',
  SESSION_NOT_FOUND: 'SESSION_NOT_FOUND',
});

const IDEMPOTENCY = Object.freeze({
  KEY_FIELD: 'msg_id',
  CAPACITY: 4096,
  TTL_MS: 10 * 60 * 1000,
});

const LIMITS = Object.freeze({
  MAX_PAYLOAD_BYTES: 1024 * 1024,
  PAIR_WINDOW_TTL_MS: 120000,
  DISCOVERY_PORT: 8794,
  DISCOVERY_INTERVAL_MS: 1000,
  DISCOVERY_TTL_MS: 6000,
  DISCOVERY_PROTOCOL: 1,
  REMOTE_HTTP_PORT: 9413,
  REMOTE_TLS_PORT: 9417,
  IDEMPOTENCY_CAPACITY: 4096,
  IDEMPOTENCY_TTL_MS: 10 * 60 * 1000,
  MANIFEST_MAX_ENTRIES: 500,
  MANIFEST_MAX_BYTES: 262144,
  MANIFEST_MAX_TOTAL_ENTRIES: 5000,
  FILE_CHUNK_BYTES: 65536,
  FILE_MAX_CHUNK_BYTES: 262144,
  FILE_MAX_BYTES: 512 * 1024 * 1024,
  FILE_QUOTA_BYTES: 5 * 1024 * 1024 * 1024,
  FILE_MAX_CONCURRENT: 2,
  FILE_IDLE_MS: 60000,
  CLIPBOARD_MAX_TEXT: 16384,
  CLIPBOARD_MIN_INTERVAL_MS: 800,
  CLIPBOARD_MAX_PER_MIN: 30,
  CLIPBOARD_POLL_MS: 1000,
  NOTIFICATION_MAX_ITEMS: 200,
  NOTIFICATION_BATCH_MAX: 15,
  NOTIFICATION_BATCH_WINDOW_MS: 1200,
  NOTIFICATION_TEXT_MAX: 2000,

  // F-07 screen streaming
  SCREEN_DEFAULT_FPS: 10,
  SCREEN_MAX_FPS: 15,
  SCREEN_MIN_FPS: 1,
  SCREEN_DEFAULT_LONG_SIDE: 1280,
  SCREEN_MAX_LONG_SIDE: 1280,
  SCREEN_DEFAULT_QUALITY: 70,
  SCREEN_MIN_QUALITY: 30,
  SCREEN_MAX_QUALITY: 90,
  SCREEN_IDLE_STOP_MS: 5000,
  SCREEN_MAX_FRAME_BYTES: 1024 * 1024,
  SCREEN_DEFAULT_BITRATE: 1500000,
  SCREEN_MAX_BITRATE: 4000000,
  SCREEN_H264_MAX_FPS: 15,

  // F-08 reverse control
  REMOTE_INPUT_MAX_PER_SEC: 60,
  REMOTE_INPUT_MAX_TEXT: 4096,
  REMOTE_CONTROL_MAX_SESSIONS: 2,
  REMOTE_INPUT_AUDIT_MAX: 500,

  // F-10 terminal takeover
  TERMINAL_MAX_OUTPUT_CHARS: 8000,
  TERMINAL_BUFFER_ITEMS: 500,
  TERMINAL_MAX_INPUT_CHARS: 4096,

  // F-11 desktop mirroring
  DESKTOP_DEFAULT_FPS: 15,
  DESKTOP_MIN_FPS: 5,
  DESKTOP_MAX_FPS: 30,
  DESKTOP_MAX_FRAME_BYTES: 2 * 1024 * 1024,
  DESKTOP_MAX_LONG_SIDE: 1280,
  DESKTOP_MAX_TEXT: 2048,
  DESKTOP_MAX_INPUT_HZ: 120,
  DESKTOP_COALESCE_MS: 12,
  DESKTOP_STATE_INTERVAL_MS: 250,
  DESKTOP_MAX_BUFFERED_BYTES: 256 * 1024,

  // F-12 sensitive data
  DATA_QUERY_DEFAULT_LIMIT: 50,
  DATA_QUERY_MAX_LIMIT: 200,
  DATA_RESULT_MAX_ITEMS: 200,
  DATA_KEEP_ALIVE_MS: 30000,

  // F-13 unified update
  UPDATE_MANIFEST_VERSION: 1,
  UPDATE_CHECK_TIMEOUT_MS: 15000,
});

/** Required/optional fields per frame type (documentation + validation base). */
const FIELD_TABLE = Object.freeze({
  auth: { required: ['deviceId', 'publicKey', 'ts', 'sig'], optional: ['platform', 'deviceName', 'protocol', 'msg_id'] },
  ping: { required: [], optional: ['ts', 'msg_id'] },
  'auth:ok': { required: ['deviceId', 'userId', 'via', 'protocol'], optional: ['platforms', 'timestamp'] },
  'auth:error': { required: ['error'], optional: ['code', 'deviceId'] },
  error: { required: ['code', 'message'], optional: ['protocol', 'msg_id', 'reply_to', 'details', 'timestamp'] },
  command: { required: ['command'], optional: ['payload', 'sessionId', 'msg_id'] },
  'remote:event': { required: ['payload'], optional: ['sessionId', 'msg_id'] },
  'session:join': { required: ['sessionId'], optional: ['protocol'] },
  'session:leave': { required: ['sessionId'] },
  'session:joined': { required: ['sessionId'], optional: ['participants', 'protocol'] },
  'enroll:request': { required: ['deviceId', 'publicKey', 'ts', 'sig', 'ticket'], optional: ['platform', 'deviceName', 'msg_id', 'protocol'] },
  'enroll:ok': {
    required: ['deviceId', 'userId', 'protocol', 'registeredAt', 'alreadyEnrolled'],
    optional: ['msg_id', 'reply_to', 'timestamp'],
  },
  'file:manifest': {
    required: ['direction', 'manifest_id', 'page', 'page_count', 'total_entries', 'total_bytes', 'entries'],
    optional: ['final', 'msg_id'],
  },
  'file:manifest:ack': {
    required: ['direction', 'manifest_id', 'page', 'page_count', 'accepted'],
    optional: ['total_entries', 'total_bytes', 'complete', 'reply_to', 'msg_id'],
  },
  'file:offer': {
    required: ['direction', 'manifest_id', 'path', 'size', 'sha256'],
    optional: ['chunk_size', 'msg_id'],
  },
  'file:accept': {
    required: ['direction', 'manifest_id', 'path', 'offset'],
    optional: ['size', 'sha256', 'chunk_size', 'reply_to', 'msg_id'],
  },
  'file:reject': {
    required: ['direction', 'manifest_id', 'path'],
    optional: ['code', 'reason', 'message', 'reply_to', 'msg_id'],
  },
  'file:chunk': {
    required: ['direction', 'manifest_id', 'path', 'offset', 'data_b64'],
    optional: ['msg_id'],
  },
  'file:ack': {
    required: ['direction', 'manifest_id', 'path', 'offset'],
    optional: ['size', 'received', 'reply_to', 'msg_id'],
  },
  'file:complete': {
    required: ['direction', 'manifest_id', 'path', 'size', 'sha256'],
    optional: ['msg_id'],
  },
  'file:done': {
    required: ['direction', 'manifest_id', 'path', 'size', 'sha256'],
    optional: ['saved_path', 'reply_to', 'msg_id'],
  },
  'file:cancel': {
    required: ['direction', 'manifest_id'],
    optional: ['path', 'reason', 'msg_id'],
  },
  'screen:start': {
    required: ['session_id', 'format'],
    optional: ['width', 'height', 'fps', 'quality', 'bitrate', 'viewer_id', 'msg_id'],
  },
  'screen:stop': { required: ['session_id'], optional: ['reason', 'msg_id'] },
  'screen:state': {
    required: ['session_id', 'state'],
    optional: ['format', 'width', 'height', 'fps', 'rotation', 'encoder', 'code', 'message', 'seq', 'timestamp', 'msg_id'],
  },
  'screen:frame': {
    required: ['session_id', 'seq', 'format', 'data_b64'],
    optional: ['width', 'height', 'timestamp', 'key', 'msg_id'],
  },
  'screen:ack': { required: ['session_id', 'seq'], optional: ['rtt_ms', 'dropped', 'msg_id'] },
  'remote:control:start': {
    required: ['session_id', 'role'],
    optional: ['msg_id', 'timestamp'],
  },
  'remote:control:stop': { required: ['session_id'], optional: ['reason', 'msg_id'] },
  'remote:control:state': {
    required: ['session_id', 'state'],
    optional: ['role', 'code', 'message', 'timestamp', 'msg_id'],
  },
  'remote:input': {
    required: ['session_id', 'kind'],
    optional: ['x', 'y', 'x2', 'y2', 'duration_ms', 'text', 'key', 'seq', 'screen_w', 'screen_h', 'rotation', 'msg_id'],
  },
  'remote:input:ack': {
    required: ['session_id', 'seq'],
    optional: ['ok', 'code', 'message', 'msg_id'],
  },
  'terminal:subscribe': { required: ['session_id'], optional: ['mode', 'from_seq', 'msg_id'] },
  'terminal:unsubscribe': { required: ['session_id'], optional: ['msg_id'] },
  'terminal:output': {
    required: ['session_id', 'seq', 'text'],
    optional: ['stream', 'timestamp', 'truncated', 'msg_id'],
  },
  'terminal:state': {
    required: ['session_id', 'state'],
    optional: ['mode', 'seq', 'code', 'message', 'msg_id'],
  },
  'terminal:input': { required: ['session_id', 'text'], optional: ['msg_id'] },
  'terminal:interrupt': { required: ['session_id'], optional: ['msg_id'] },
  'desktop:start': {
    required: ['session_id'],
    optional: ['fps', 'quality', 'max_width', 'role', 'allow_input', 'input_modes', 'max_input_hz', 'coalesce_ms', 'frame_ack', 'profile', 'msg_id'],
  },
  'desktop:stop': { required: ['session_id'], optional: ['reason', 'msg_id'] },
  'desktop:state': {
    required: ['session_id', 'state'],
    optional: [
      'fps', 'format', 'width', 'height', 'quality', 'max_width', 'reason', 'role', 'allow_input',
      'code', 'message', 'seq', 'frame_seq', 'bytes', 'capabilities', 'transport',
      'cursor_x', 'cursor_y', 'input_rtt_ms', 'rendered_fps', 'dropped_frames',
      'queued_bytes', 'buffered_bytes', 'last_received_seq', 'last_rendered_seq', 'msg_id',
    ],
  },
  'desktop:frame': {
    required: ['session_id', 'seq', 'data_b64'],
    optional: ['width', 'height', 'format', 'timestamp', 'transport', 'msg_id'],
  },
  'desktop:frame:ack': {
    required: ['session_id', 'last_received_seq'],
    optional: ['last_rendered_seq', 'dropped', 'rendered_fps', 'input_rtt_ms', 'transport', 'timestamp', 'msg_id'],
  },
  'desktop:input': {
    required: ['session_id', 'kind'],
    optional: [
      'x', 'y', 'x2', 'y2', 'button', 'text', 'key', 'seq', 'screen_w', 'screen_h',
      'mode', 'source', 'dx', 'dy', 'msg_id',
    ],
  },
  'desktop:input:ack': {
    required: ['session_id', 'seq'],
    optional: ['ok', 'code', 'message', 'last_applied_seq', 'cursor_x', 'cursor_y', 'input_rtt_ms', 'msg_id'],
  },
  'data:query': {
    required: ['query_id', 'kind'],
    optional: ['limit', 'since_ms', 'package', 'search', 'msg_id'],
  },
  'data:result': {
    required: ['query_id', 'kind', 'items', 'total'],
    optional: ['truncated', 'code', 'message', 'msg_id'],
  },
  'data:clear': { required: ['kind'], optional: ['confirm', 'msg_id'] },
  'data:state': {
    required: ['kind', 'permission'],
    optional: ['enabled', 'item_count', 'msg_id'],
  },
  'dev:project.sync.request': {
    required: ['project_id', 'local'],
    optional: ['base', 'msg_id'],
  },
  'dev:project.sync.plan': {
    required: ['project_id', 'plan'],
    optional: ['remote', 'base', 'reply_to', 'msg_id'],
  },
  'dev:project.sync.pull': {
    required: ['project_id', 'paths'],
    optional: ['msg_id'],
  },
  'dev:project.sync.commit': {
    required: ['project_id', 'base'],
    optional: ['pushed', 'deleted', 'reply_to', 'msg_id', 'ok'],
  },
  'dev:session.lease.request': {
    required: ['session_id'],
    optional: ['holder', 'project_id', 'ttl_ms', 'msg_id'],
  },
  'dev:session.lease.grant': {
    required: ['session_id', 'holder', 'lease_id', 'expires_at', 'ok'],
    optional: ['project_id', 'reason', 'reply_to', 'msg_id'],
  },
  'dev:session.handoff': {
    required: ['session_id', 'to'],
    optional: ['from', 'project_id', 'lease_id', 'expires_at', 'ok', 'reason', 'reply_to', 'msg_id'],
  },
  'dev:build.request': {
    required: ['project_id', 'kind'],
    optional: ['entries', 'options', 'msg_id'],
  },
  'dev:build.event': {
    required: ['job_id', 'state'],
    optional: ['progress', 'message', 'log', 'msg_id'],
  },
  'dev:build.result': {
    required: ['job_id', 'ok'],
    optional: ['artifact_path', 'transfer_path', 'sha256', 'bytes', 'package', 'message', 'reply_to', 'msg_id'],
  },
});

/**
 * Binary frame header shared by screen streaming (F-07), desktop mirroring
 * (F-11) and any future hot-path media. 16-byte big-endian header:
 *   magic 'KHYB' (4) | version u8 (1) | kind u8 (1) | flags u16 (2)
 *   | seq u32 (4) | ts32 u32 (4) | payload bytes
 * Control-plane JSON frames stay small; binary payloads never get base64'd on
 * the hot streaming path. `ts32` is the low 32 bits of epoch ms; receivers only
 * use it for ordering/logging and reconstruct wall time from receipt.
 */
const BINARY_FRAME = Object.freeze({
  MAGIC: 'KHYB',
  VERSION: 1,
  HEADER_BYTES: 16,
  KINDS: Object.freeze({
    SCREEN_MJPEG: 1,
    SCREEN_H264_KEY: 2,
    SCREEN_H264_DELTA: 3,
    DESKTOP_JPEG: 4,
  }),
});

function encodeBinaryFrame(kind, seq, ts, payload) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload === undefined || payload === null ? [] : payload);
  const head = Buffer.alloc(BINARY_FRAME.HEADER_BYTES);
  head.write(BINARY_FRAME.MAGIC, 0, 4, 'ascii');
  head.writeUInt8(BINARY_FRAME.VERSION, 4);
  head.writeUInt8(Number(kind) & 0xff, 5);
  head.writeUInt16BE(0, 6);
  head.writeUInt32BE(Number(seq || 0) >>> 0, 8);
  head.writeUInt32BE(Number(ts || 0) >>> 0, 12);
  return Buffer.concat([head, body]);
}

function parseBinaryFrame(buf) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (data.length < BINARY_FRAME.HEADER_BYTES) {
    return { ok: false, code: 'BINARY_FRAME_TOO_SHORT', message: '二进制帧短于 16 字节头部' };
  }
  if (data.toString('ascii', 0, 4) !== BINARY_FRAME.MAGIC) {
    return { ok: false, code: 'BINARY_FRAME_BAD_MAGIC', message: '二进制帧魔数非法（需 KHYB）' };
  }
  const version = data.readUInt8(4);
  if (version !== BINARY_FRAME.VERSION) {
    return { ok: false, code: 'BINARY_FRAME_UNSUPPORTED_VERSION', message: `不支持的二进制帧版本：${version}` };
  }
  const kind = data.readUInt8(5);
  const flags = data.readUInt16BE(6);
  const seq = data.readUInt32BE(8);
  const ts32 = data.readUInt32BE(12);
  return { ok: true, version, kind, flags, seq, ts32, payload: data.subarray(BINARY_FRAME.HEADER_BYTES) };
}

/**
 * LAN discovery announcement (UDP 8794, JSON). This allowlist is deliberately
 * free of any secret: no admin token, no enrollment ticket, no shared key.
 * A phone rejects announcements carrying a `token`-like field or an
 * `enrollTicket`; only the QR payload may carry the one-time ticket.
 */
const DISCOVERY_ANNOUNCEMENT_FIELDS = Object.freeze([
  'service',
  'type',
  'protocol',
  'deviceLinkProtocol',
  'apiBaseUrl',
  // Phone's PairingPayloadParser reads deviceLinkUrl/publicKey; the
  // wssEndpoint/publicKeyB64 aliases keep older/other consumers working.
  'deviceLinkUrl',
  'wssEndpoint',
  'wssPort',
  'certFingerprint',
  'publicKey',
  'publicKeyB64',
  'hostName',
  'ttlMs',
  'ts',
]);

const DISCOVERY_TYPES = Object.freeze({
  ANNOUNCEMENT: 'khy:discovery',
  PROBE: 'khy:discovery:probe',
});

function normalizeClipboardText(text) {
  let value = String(text === null || text === undefined ? '' : text);
  value = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (value.endsWith('\n')) value = value.slice(0, -1);
  return value;
}

function sha256Hex(text) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(String(text === null || text === undefined ? '' : text), 'utf8').digest('hex');
}

/**
 * `enroll|deviceId|ts|sha256hex(ticket)` — the exact bytes signed by the device's
 * P-256 private key during enroll:request. Accepts the already-computed sha256
 * hex of the ticket so both ends can verify without re-hashing.
 */
function enrollSigningPayload(deviceId, ts, ticketHash) {
  return `enroll|${String(deviceId || '')}|${String(ts)}|${String(ticketHash || '').toLowerCase()}`;
}

/** Shared vector; the Android JVM / Dart contract tests read the same fixture. */
const ENROLL_SIGNING_VECTORS = Object.freeze({
  ticket: 'KHY-PAIR-2026-12-23-ABCD1234',
  deviceId: 'd8e32686bbefd39f',
  ts: 1766500000000,
  ticketSha256Hex: '0f42892f3ee583b4b5e8b72be0aa4d083551ea8f36197e899881df6e593fdf85',
  payload: 'enroll|d8e32686bbefd39f|1766500000000|0f42892f3ee583b4b5e8b72be0aa4d083551ea8f36197e899881df6e593fdf85',
});

const FILE_SENDER_FRAMES = Object.freeze([
  FRAME_TYPES.FILE_MANIFEST,
  FRAME_TYPES.FILE_OFFER,
  FRAME_TYPES.FILE_CHUNK,
  FRAME_TYPES.FILE_COMPLETE,
  FRAME_TYPES.FILE_CANCEL,
]);
const FILE_RECEIVER_FRAMES = Object.freeze([
  FRAME_TYPES.FILE_MANIFEST_ACK,
  FRAME_TYPES.FILE_ACCEPT,
  FRAME_TYPES.FILE_REJECT,
  FRAME_TYPES.FILE_ACK,
  FRAME_TYPES.FILE_DONE,
]);

const FILE_FLOW_VECTORS = Object.freeze({
  phone2pc: Object.freeze({
    direction: DIRECTIONS.PHONE_TO_PC,
    sender: 'phone',
    receiver: 'pc',
    senderFrames: FILE_SENDER_FRAMES,
    receiverFrames: FILE_RECEIVER_FRAMES,
    manifest: {
      type: FRAME_TYPES.FILE_MANIFEST,
      direction: DIRECTIONS.PHONE_TO_PC,
      manifest_id: 'm1',
      page: 1,
      page_count: 1,
      total_entries: 1,
      total_bytes: 5,
      entries: [{ path: 'hello.txt', size: 5, is_dir: false }],
      msg_id: 'v-p2p-1',
    },
    chunk: {
      type: FRAME_TYPES.FILE_CHUNK,
      direction: DIRECTIONS.PHONE_TO_PC,
      manifest_id: 'm1',
      path: 'hello.txt',
      offset: 0,
      data_b64: 'aGVsbG8=',
      msg_id: 'v-p2p-2',
    },
  }),
  pc2phone: Object.freeze({
    direction: DIRECTIONS.PC_TO_PHONE,
    sender: 'pc',
    receiver: 'phone',
    senderFrames: FILE_SENDER_FRAMES,
    receiverFrames: FILE_RECEIVER_FRAMES,
    manifest: {
      type: FRAME_TYPES.FILE_MANIFEST,
      direction: DIRECTIONS.PC_TO_PHONE,
      manifest_id: 'm2',
      page: 1,
      page_count: 1,
      total_entries: 1,
      total_bytes: 5,
      entries: [{ path: 'note.txt', size: 5, is_dir: false }],
      msg_id: 'v-p2c-1',
    },
    chunk: {
      type: FRAME_TYPES.FILE_CHUNK,
      direction: DIRECTIONS.PC_TO_PHONE,
      manifest_id: 'm2',
      path: 'note.txt',
      offset: 0,
      data_b64: 'aGVsbG8=',
      msg_id: 'v-p2c-2',
    },
  }),
});

module.exports = {
  DEVICE_LINK_PROTOCOL_VERSION,
  FRAME_TYPES,
  DIRECTIONS,
  FILE_FRAME_ROLES,
  ERROR_CODES,
  IDEMPOTENCY,
  LIMITS,
  FIELD_TABLE,
  BINARY_FRAME,
  encodeBinaryFrame,
  parseBinaryFrame,
  DISCOVERY_ANNOUNCEMENT_FIELDS,
  DISCOVERY_TYPES,
  normalizeClipboardText,
  sha256Hex,
  enrollSigningPayload,
  ENROLL_SIGNING_VECTORS,
  FILE_FLOW_VECTORS,
};
