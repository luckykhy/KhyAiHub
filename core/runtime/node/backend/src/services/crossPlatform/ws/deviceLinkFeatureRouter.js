'use strict';

/**
 * deviceLinkFeatureRouter.js — 已鉴权链路上的能力帧路由。
 *
 * 闸门：只处理 context.deviceId 明确的已鉴权连接；帧里若带 deviceId 必须与
 * 当前连接一致（device 归属校验）。msg_id 走 LRU/10 分钟幂等账本（重复帧
 * 直接吞掉，不重复执行）。帧类型前缀 file:/clipboard:/notification:/remote:
 * 归本路由；message center / session 帧由调用方先交给 messageCenterDispatcher。
 *
 * 当前进程里没有注册具体能力实现时返回统一 error（不静默成功）；F-04/05/06
 * 通过 registerHandler 挂实现，wss 与 router 的边界保持不变。
 */

const { DEVICE_LINK_PROTOCOL_VERSION, FRAME_TYPES } = require('@khy/core/contracts');

const IDEMPOTENCY_CAPACITY = 4096;
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;
const FEATURE_PREFIXES = ['file:', 'clipboard:', 'notification:', 'remote:', 'transfer:', 'screen:', 'terminal:', 'desktop:', 'data:', 'dev:'];

const _handlers = new Map();
const _seen = new Map(); // msg_id → expiresAt (insertion order = LRU age)
let _errorSeq = 0;

function _now() {
  return Date.now();
}

function _isFeatureType(type) {
  if (typeof type !== 'string' || !type) return false;
  return FEATURE_PREFIXES.some((prefix) => type.startsWith(prefix));
}

function _pruneSeen(now) {
  for (const [key, expiresAt] of _seen) {
    if (expiresAt <= now) _seen.delete(key);
    else break;
  }
  while (_seen.size > IDEMPOTENCY_CAPACITY) {
    const oldest = _seen.keys().next().value;
    if (oldest === undefined) break;
    _seen.delete(oldest);
  }
}

function _isDuplicate(msgId) {
  if (!msgId) return false;
  const now = _now();
  _pruneSeen(now);
  const expiresAt = _seen.get(String(msgId));
  if (expiresAt && expiresAt > now) return true;
  _seen.delete(String(msgId));
  _seen.set(String(msgId), now + IDEMPOTENCY_TTL_MS);
  _pruneSeen(now);
  return false;
}

function errorFrame(msg, code, message, details) {
  const now = _now();
  _errorSeq = (_errorSeq + 1) % 1000000000;
  const frame = {
    type: FRAME_TYPES.ERROR,
    protocol: DEVICE_LINK_PROTOCOL_VERSION,
    msg_id: `error-${now}-${_errorSeq}`,
    timestamp: now,
    code: String(code || 'ERROR'),
    message: String(message || '请求处理失败'),
  };
  // 统一 error 的关联键：手机按 reply_to 匹配待决 enroll/请求，缺它只能当无主错误丢弃。
  if (msg && msg.msg_id) frame.reply_to = String(msg.msg_id);
  if (details && typeof details === 'object') frame.details = details;
  return frame;
}

function _sendError(context, msg, code, message, details) {
  try { context.send(errorFrame(msg, code, message, details)); } catch { /* socket may be gone */ }
}

/** 挂一个能力实现；实现自己负责回包，抛错由路由器转成统一 error。 */
function registerHandler(type, handler) {
  if (typeof type !== 'string' || typeof handler !== 'function') return false;
  _handlers.set(type, handler);
  return true;
}

function unregisterHandler(type) {
  return _handlers.delete(type);
}

function getHandler(type) {
  return _handlers.get(type) || null;
}

function resetForTest() {
  _handlers.clear();
  _seen.clear();
}

/**
 * @param {{deviceId:string, userId:string, platform:string, send:Function, broadcast?:Function}} context
 * @param {object} msg parsed frame
 * @returns {boolean} true = 本帧已被能力路由接管（不必再报未知类型）
 */
function handle(context, msg) {
  if (!context || !context.deviceId || typeof context.send !== 'function') return false;
  if (!msg || typeof msg.type !== 'string') return false;
  if (!_isFeatureType(msg.type)) return false;

  if (msg.deviceId !== undefined && msg.deviceId !== null && String(msg.deviceId) !== String(context.deviceId)) {
    _sendError(context, msg, 'FORBIDDEN', '帧里的 deviceId 与当前连接身份不一致');
    return true;
  }
  if (_isDuplicate(msg.msg_id)) {
    return true;
  }

  const handler = _handlers.get(msg.type);
  if (!handler) {
    _sendError(context, msg, 'FEATURE_UNSUPPORTED', `当前版本未启用能力帧：${msg.type}`);
    return true;
  }
  try {
    handler(context, msg);
  } catch (err) {
    _sendError(context, msg, (err && err.code) || 'INTERNAL', (err && err.message) || '能力帧处理失败');
  }
  return true;
}

module.exports = {
  IDEMPOTENCY_CAPACITY,
  IDEMPOTENCY_TTL_MS,
  FEATURE_PREFIXES,
  errorFrame,
  registerHandler,
  unregisterHandler,
  getHandler,
  handle,
  resetForTest,
};
