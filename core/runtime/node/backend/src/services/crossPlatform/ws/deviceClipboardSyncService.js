'use strict';

/**
 * deviceClipboardSyncService.js — 设备出向链路上的双向剪贴板同步引擎（PC 侧）。
 *
 * 默认关闭（features.clipboard / KHY_DEVICE_LINK_CLIPBOARD=1 才开启）。关闭时
 * 不轮询、不发 update；收到手机 update 统一回 pc_disabled error 并记下原因。
 *
 * 开启时：读数完成后才 setTimeout(pollMs) 串行轮询（绝不用 interval 重叠），
 * IO 全走 clipboardAsyncIo（不阻塞事件循环）。每一次复制/同步都过
 * normalizeClipboardText（CRLF/CR→LF，去末尾一个 LF）后算 sha256 摘要：
 * 摘要相同或命中 LRU16 echo 账本即抑制回发，避免双端互拷时形成假回环。
 * 出站与入站都受 800ms 最小间隔 + 30 条/分钟限频约束，拒因写进 /state 摘要。
 *
 * 隐私边界：剪贴板正文只进发往手机的帧和系统剪贴板写入调用，绝不落盘、绝不
 * 写日志/事件/摘要（日志只记 digest/长度/原因码）。
 */

const crypto = require('crypto');
const {
  FRAME_TYPES, DIRECTIONS, DEVICE_LINK_PROTOCOL_VERSION, ERROR_CODES, LIMITS,
  normalizeClipboardText, sha256Hex,
} = require('@khy/core/contracts');
const featureRouter = require('./deviceLinkFeatureRouter');
const defaults = require('../../../constants/serviceDefaults');
const clipboardAsyncIo = require('./clipboardAsyncIo');

const ORIGIN_PC = 'pc';
const PHONE_ORIGINS = new Set(['phone', 'phone2pc', 'android', 'mobile']);
const ECHO_CAPACITY = 16;
const PENDING_SEND_CAPACITY = 32;
const PENDING_SEND_TTL_MS = 5 * 60 * 1000;
const RATE_WINDOW_MS = 60 * 1000;

const MAX_TEXT = Number(defaults.CLIPBOARD_MAX) > 0 ? Number(defaults.CLIPBOARD_MAX) : LIMITS.CLIPBOARD_MAX_TEXT;
const MIN_INTERVAL_MS = Number(defaults.CLIPBOARD_MIN_INTERVAL) > 0
  ? Number(defaults.CLIPBOARD_MIN_INTERVAL)
  : LIMITS.CLIPBOARD_MIN_INTERVAL_MS;
const MAX_PER_MIN = Number(defaults.CLIPBOARD_MAX_PER_MIN) > 0
  ? Number(defaults.CLIPBOARD_MAX_PER_MIN)
  : LIMITS.CLIPBOARD_MAX_PER_MIN;
const POLL_MS = Number(defaults.CLIPBOARD_POLL) > 0
  ? Number(defaults.CLIPBOARD_POLL)
  : LIMITS.CLIPBOARD_POLL_MS;

function _deviceIdOf(context) {
  return context && context.deviceId ? String(context.deviceId) : '';
}

function _send(context, frame) {
  if (!context || typeof context.send !== 'function') return false;
  try {
    return context.send(frame) !== false;
  } catch {
    return false;
  }
}

function _normalizeAckStatus(msg) {
  const raw = msg.status !== undefined ? msg.status : (msg.state !== undefined ? msg.state : msg.result);
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    return String(raw).trim().toLowerCase().slice(0, 32);
  }
  if (msg.applied === true) return 'applied';
  if (msg.applied === false) return 'pending';
  if (msg.pending === true) return 'pending';
  return 'applied';
}

function createDeviceClipboardSyncService(options = {}) {
  let enabled = options.enabled === true;
  const io = options.io || null;
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const setTimeoutImpl = typeof options.setTimeout === 'function' ? options.setTimeout : setTimeout;
  const clearTimeoutImpl = typeof options.clearTimeout === 'function' ? options.clearTimeout : clearTimeout;
  const autoTimers = options.autoTimers !== false;
  const pollMs = Number(options.pollMs) > 0 ? Number(options.pollMs) : POLL_MS;
  const maxText = Number(options.maxText) > 0 ? Number(options.maxText) : MAX_TEXT;
  const minIntervalMs = Number.isFinite(Number(options.minIntervalMs)) && Number(options.minIntervalMs) >= 0
    ? Number(options.minIntervalMs)
    : MIN_INTERVAL_MS;
  const maxPerMinute = Number(options.maxPerMinute) > 0 ? Number(options.maxPerMinute) : MAX_PER_MIN;
  const getTargets = typeof options.getTargets === 'function' ? options.getTargets : () => [];
  const note = typeof options.note === 'function' ? options.note : () => {};

  const echo = new Map(); // digest -> { at, source }; insertion order = LRU age
  const sentUpdates = new Map(); // msg_id -> { digest, at, deviceId }
  const outboundTimestamps = [];
  const inboundTimestamps = [];
  const stats = {
    polls: 0,
    readErrors: 0,
    staleReads: 0,
    sent: 0,
    received: 0,
    applied: 0,
    duplicates: 0,
    echoSuppressed: 0,
    nonTextSkipped: 0,
    tooLongSkipped: 0,
    emptySkipped: 0,
    rateLimited: 0,
    rejected: 0,
    acks: 0,
    ackApplied: 0,
    ackPending: 0,
    ackDuplicate: 0,
    ackRejected: 0,
    errorsReceived: 0,
  };

  let lastObservedDigest = null;
  let currentDigest = null;
  let lastPollAt = 0;
  let lastReadAt = 0;
  let lastSentAt = 0;
  let lastAppliedAt = 0;
  let lastInboundAt = 0;
  let lastAckAt = 0;
  let lastErrorAt = 0;
  let lastSkip = null;
  let lastReject = null;
  let lastAck = null;
  let lastError = null;
  let inFlight = false;
  let closed = false;
  let timer = null;
  let pollGeneration = 0;
  let mutationSeq = 0;
  let msgSeq = 0;

  function _safeNote(kind, detail) {
    try { note(kind, detail || {}); } catch { /* logging must not break sync */ }
  }

  function _getIo() {
    if (io) return io;
    return clipboardAsyncIo.getDefaultClipboardIo();
  }

  function _targets() {
    let list;
    try { list = getTargets(); } catch { list = []; }
    if (!Array.isArray(list)) return [];
    return list.filter((t) => t && typeof t.send === 'function');
  }

  function echoAdd(digest, source) {
    if (!digest) return;
    if (echo.has(digest)) echo.delete(digest);
    echo.set(digest, { at: now(), source: source || 'sync' });
    while (echo.size > ECHO_CAPACITY) {
      const oldest = echo.keys().next().value;
      if (oldest === undefined) break;
      echo.delete(oldest);
    }
  }

  function echoHas(digest) {
    if (!digest || !echo.has(digest)) return false;
    const entry = echo.get(digest);
    echo.delete(digest);
    echo.set(digest, entry);
    return true;
  }

  function _pruneSent(nowMs) {
    for (const [id, rec] of sentUpdates) {
      if (nowMs - rec.at > PENDING_SEND_TTL_MS) sentUpdates.delete(id);
    }
    while (sentUpdates.size > PENDING_SEND_CAPACITY) {
      const oldest = sentUpdates.keys().next().value;
      if (oldest === undefined) break;
      sentUpdates.delete(oldest);
    }
  }

  function _pruneWindow(list, nowMs) {
    while (list.length > 0 && nowMs - list[0] >= RATE_WINDOW_MS) list.shift();
  }

  function _checkOutboundLimit(nowMs) {
    _pruneWindow(outboundTimestamps, nowMs);
    if (minIntervalMs > 0 && lastSentAt > 0 && nowMs - lastSentAt < minIntervalMs) {
      const elapsed = Math.max(0, nowMs - lastSentAt);
      return {
        limited: true,
        reason: 'min_interval',
        retryAfterMs: Math.max(0, minIntervalMs - elapsed),
        message: `电脑端剪贴板更新被限频：距上次发送 ${elapsed}ms，小于下限 ${minIntervalMs}ms，请稍后复制或关闭剪贴板同步开关`,
      };
    }
    if (outboundTimestamps.length >= maxPerMinute) {
      const oldest = outboundTimestamps[0] || nowMs;
      return {
        limited: true,
        reason: 'max_per_minute',
        retryAfterMs: Math.max(0, RATE_WINDOW_MS - (nowMs - oldest)),
        message: `电脑端剪贴板更新被限频：60 秒内已发送 ${outboundTimestamps.length} 条（上限 ${maxPerMinute} 条），请稍后重试`,
      };
    }
    return { limited: false };
  }

  function _checkInboundLimit(nowMs) {
    _pruneWindow(inboundTimestamps, nowMs);
    if (minIntervalMs > 0 && lastInboundAt > 0 && nowMs - lastInboundAt < minIntervalMs) {
      const elapsed = Math.max(0, nowMs - lastInboundAt);
      return {
        limited: true,
        reason: 'min_interval',
        retryAfterMs: Math.max(0, minIntervalMs - elapsed),
        message: `手机端剪贴板更新过于频繁：距上一条 ${elapsed}ms，小于下限 ${minIntervalMs}ms，请稍后重试或关闭一端开关`,
      };
    }
    if (inboundTimestamps.length >= maxPerMinute) {
      const oldest = inboundTimestamps[0] || nowMs;
      return {
        limited: true,
        reason: 'max_per_minute',
        retryAfterMs: Math.max(0, RATE_WINDOW_MS - (nowMs - oldest)),
        message: `手机端剪贴板更新过于频繁：60 秒内已接收 ${inboundTimestamps.length} 条（上限 ${maxPerMinute} 条），请稍后重试`,
      };
    }
    return { limited: false };
  }

  function _clearTimer() {
    pollGeneration += 1;
    if (timer !== null) {
      try { clearTimeoutImpl(timer); } catch { /* noop */ }
      timer = null;
    }
  }

  function _scheduleNext(delayMs) {
    if (!autoTimers || closed || !enabled) return;
    if (timer !== null) return;
    if (_targets().length === 0) return;
    const wait = Number.isFinite(Number(delayMs)) && Number(delayMs) >= 0 ? Number(delayMs) : pollMs;
    const gen = ++pollGeneration;
    timer = setTimeoutImpl(() => {
      timer = null;
      if (closed || !enabled) return;
      if (gen !== pollGeneration) return;
      if (_targets().length === 0) return;
      if (inFlight) return;
      void pollOnce();
    }, wait);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function _ackFrame(msg, status, digest, extra = {}) {
    const nowMs = now();
    msgSeq += 1;
    const frame = {
      type: FRAME_TYPES.CLIPBOARD_ACK,
      protocol: DEVICE_LINK_PROTOCOL_VERSION,
      msg_id: `clip-ack-${nowMs.toString(36)}-${msgSeq}`,
      source: ORIGIN_PC,
      origin: ORIGIN_PC,
      direction: DIRECTIONS.PC_TO_PHONE,
      status,
      digest: digest || '',
      applied: status === 'applied',
      ts: nowMs,
      timestamp: nowMs,
    };
    if (msg && msg.msg_id !== undefined && msg.msg_id !== null && msg.msg_id !== '') {
      frame.reply_to = String(msg.msg_id);
    }
    if (extra && typeof extra === 'object') Object.assign(frame, extra);
    return frame;
  }

  function _rejectInbound(context, msg, code, message, details, reason, nowMs) {
    const info = {
      code: String(code || 'VALIDATION_ERROR'),
      reason: String(reason || 'invalid'),
      message: String(message || '剪贴板更新校验失败：请检查手机端复制内容后重试'),
      at: nowMs,
      deviceId: _deviceIdOf(context),
    };
    stats.rejected += 1;
    lastReject = info;
    lastError = { code: info.code, message: info.message, at: nowMs };
    lastErrorAt = nowMs;
    _safeNote('clipboard-reject', {
      code: info.code,
      reason: info.reason,
      deviceId: info.deviceId,
    });
    _send(context, featureRouter.errorFrame(msg, info.code, info.message, details || { reason: info.reason }));
    return { ok: false, code: info.code, reason: info.reason };
  }

  async function handleUpdate(context, msg) {
    const nowMs = now();
    stats.received += 1;

    if (!enabled) {
      const message = '电脑端未开启剪贴板同步：请在电脑端设置 KHY_DEVICE_LINK_CLIPBOARD=1 并重启服务后重试，或在手机端关闭剪贴板同步开关';
      stats.rejected += 1;
      lastReject = {
        code: 'pc_disabled',
        reason: 'pc_disabled',
        message,
        at: nowMs,
        deviceId: _deviceIdOf(context),
      };
      lastError = { code: 'pc_disabled', message, at: nowMs };
      lastErrorAt = nowMs;
      _safeNote('clipboard-reject', { code: 'pc_disabled', reason: 'pc_disabled', deviceId: _deviceIdOf(context) });
      _send(context, featureRouter.errorFrame(msg, 'pc_disabled', message, { reason: 'pc_disabled' }));
      return { ok: false, code: 'pc_disabled', reason: 'pc_disabled' };
    }

    if (typeof msg.text !== 'string') {
      return _rejectInbound(
        context, msg, 'non_text',
        '剪贴板更新不是文本（text 必须是字符串）：仅支持文本或 URL，请在手机端复制纯文本后重试',
        { reason: 'non_text' }, 'non_text', nowMs,
      );
    }
    if (msg.text.includes('\0')) {
      return _rejectInbound(
        context, msg, 'non_text',
        '剪贴板文本包含 NUL 控制字符：仅支持纯文本或 URL，请在手机端重新复制文本后重试',
        { reason: 'non_text' }, 'non_text', nowMs,
      );
    }

    const normalized = normalizeClipboardText(msg.text);
    if (!normalized) {
      return _rejectInbound(
        context, msg, 'empty',
        '剪贴板文本为空（归一化后长度为 0）：请复制非空文本或 URL 后重试',
        { reason: 'empty' }, 'empty', nowMs,
      );
    }
    if (normalized.length > maxText) {
      return _rejectInbound(
        context, msg, 'text_too_long',
        `剪贴板文本过长（${normalized.length} 字符，上限 ${maxText} 字符）：请缩短内容后复制重试`,
        { reason: 'too_long', length: normalized.length, max: maxText }, 'too_long', nowMs,
      );
    }

    const rawOrigin = msg.origin !== undefined ? msg.origin : msg.source;
    if (rawOrigin === undefined || rawOrigin === null || String(rawOrigin).trim() === '') {
      return _rejectInbound(
        context, msg, 'bad_origin',
        '剪贴板更新缺少来源端 origin：请在手机端重新发送带 origin=phone 的更新',
        { reason: 'missing_origin' }, 'missing_origin', nowMs,
      );
    }
    const origin = String(rawOrigin).trim().toLowerCase();
    if (!PHONE_ORIGINS.has(origin)) {
      return _rejectInbound(
        context, msg, 'bad_origin',
        `剪贴板更新来源端 origin=${origin} 不合法：只接受手机端来源，电脑端不会回灌自来源的更新`,
        { reason: 'invalid_origin', origin }, 'invalid_origin', nowMs,
      );
    }
    if (msg.direction !== undefined && msg.direction !== null && String(msg.direction).trim() !== '') {
      const direction = String(msg.direction).trim().toLowerCase();
      if (direction !== DIRECTIONS.PHONE_TO_PC && direction !== 'phone_to_pc') {
        return _rejectInbound(
          context, msg, 'bad_origin',
          `剪贴板更新方向 direction=${direction} 不合法：期望 ${DIRECTIONS.PHONE_TO_PC}，请检查两端协议版本后重试`,
          { reason: 'invalid_direction', direction }, 'invalid_direction', nowMs,
        );
      }
    }

    const rawDigest = msg.digest !== undefined
      ? msg.digest
      : (msg.sha256 !== undefined ? msg.sha256 : msg.hash);
    if (rawDigest === undefined || rawDigest === null || String(rawDigest).trim() === '') {
      return _rejectInbound(
        context, msg, 'digest_mismatch',
        '剪贴板更新缺少摘要 digest（应为归一化文本的 sha256）：请在手机端重新计算后再发送',
        { reason: 'missing_digest' }, 'missing_digest', nowMs,
      );
    }
    const digest = String(rawDigest).trim().toLowerCase();
    const computed = sha256Hex(normalized);
    if (!/^[0-9a-f]{64}$/.test(digest) || digest !== computed) {
      return _rejectInbound(
        context, msg, 'digest_mismatch',
        `剪贴板摘要不一致（声明 digest=${digest.slice(0, 12)}… 与归一化文本 sha256=${computed.slice(0, 12)}… 不符）：请让手机端重新复制文本后重试`,
        { reason: 'digest_mismatch', expected: computed, received: digest }, 'digest_mismatch', nowMs,
      );
    }

    // Same content the PC clipboard already holds: acknowledge without rewriting
    // (echo/duplicate frames must not bounce a new update back to the phone).
    if (currentDigest === digest) {
      stats.duplicates += 1;
      echoAdd(digest, 'inbound');
      _safeNote('clipboard-update-duplicate', { deviceId: _deviceIdOf(context), digest });
      _send(context, _ackFrame(msg, 'duplicate', digest, {
        applied: false,
        code: 'duplicate',
        message: '重复内容已忽略（防回环/去重）',
        duplicate: true,
      }));
      return { ok: true, status: 'duplicate', duplicate: true, digest };
    }

    const limit = _checkInboundLimit(nowMs);
    if (limit.limited) {
      stats.rateLimited += 1;
      return _rejectInbound(
        context, msg, 'rate_limited', limit.message,
        { reason: limit.reason, retryAfterMs: limit.retryAfterMs }, limit.reason, nowMs,
      );
    }

    inboundTimestamps.push(nowMs);
    lastInboundAt = nowMs;

    // Bump before awaiting IO: an in-flight poll that read the old clipboard
    // must discard its stale result instead of sending it back to the phone.
    mutationSeq += 1;
    let writeRes;
    try {
      writeRes = await _getIo().write(normalized);
    } catch (err) {
      writeRes = {
        ok: false,
        code: 'CLIPBOARD_IO_ERROR',
        message: String((err && err.message) || err),
      };
    }
    if (closed) return { ok: false, code: 'CLOSED' };
    if (!writeRes || writeRes.ok !== true) {
      const isTimeout = writeRes && writeRes.code === 'CLIPBOARD_IO_TIMEOUT';
      const code = 'clipboard_write_failed';
      const detail = (writeRes && (writeRes.message || writeRes.code)) || '未知错误';
      const message = isTimeout
        ? `写入电脑剪贴板超时（${detail}）：请检查电脑桌面会话与系统剪贴板服务后重试`
        : `写入电脑剪贴板失败（${detail}）：请检查电脑桌面会话与系统剪贴板服务后重试`;
      const at = now();
      stats.rejected += 1;
      lastReject = {
        code,
        reason: isTimeout ? 'io_timeout' : 'io_error',
        message,
        at,
        deviceId: _deviceIdOf(context),
      };
      lastError = { code, message, at };
      lastErrorAt = at;
      _safeNote('clipboard-write-error', { code, reason: isTimeout ? 'io_timeout' : 'io_error', deviceId: _deviceIdOf(context) });
      _send(context, featureRouter.errorFrame(msg, code, message, {
        reason: isTimeout ? 'io_timeout' : 'io_error',
      }));
      return { ok: false, code, reason: isTimeout ? 'io_timeout' : 'io_error' };
    }

    currentDigest = digest;
    echoAdd(digest, 'inbound');
    lastAppliedAt = now();
    stats.applied += 1;
    _safeNote('clipboard-apply', { deviceId: _deviceIdOf(context), digest, length: normalized.length });
    _send(context, _ackFrame(msg, 'applied', digest));
    return { ok: true, status: 'applied', digest };
  }

  function handleAck(context, msg) {
    const nowMs = now();
    stats.acks += 1;
    lastAckAt = nowMs;
    if (!enabled) return { ok: false, code: 'pc_disabled' };

    _pruneSent(nowMs);
    const replyTo = msg.reply_to !== undefined && msg.reply_to !== null ? String(msg.reply_to) : '';
    const pending = replyTo ? sentUpdates.get(replyTo) || null : null;
    let status = _normalizeAckStatus(msg);
    const rawDigest = msg.digest !== undefined && msg.digest !== null
      ? String(msg.digest).trim().toLowerCase()
      : '';
    const deviceId = _deviceIdOf(context);

    if (rawDigest && pending && rawDigest !== pending.digest) {
      const message = '手机端确认摘要与电脑端发送摘要不一致：请让双端重新复制文本后重试';
      stats.ackRejected += 1;
      stats.rejected += 1;
      lastAck = {
        status: 'rejected',
        code: 'digest_mismatch',
        message,
        digest: rawDigest,
        at: nowMs,
        deviceId,
        replyTo,
      };
      lastReject = {
        code: 'digest_mismatch',
        reason: 'ack_digest_mismatch',
        message,
        at: nowMs,
        deviceId,
      };
      lastError = { code: 'digest_mismatch', message, at: nowMs };
      lastErrorAt = nowMs;
      _safeNote('clipboard-ack-mismatch', { code: 'digest_mismatch', deviceId });
      return { ok: false, code: 'digest_mismatch' };
    }

    if (status === 'duplicate') {
      stats.ackDuplicate += 1;
      lastAck = {
        status: 'duplicate',
        code: String(msg.code || 'duplicate').slice(0, 64),
        digest: rawDigest || (pending ? pending.digest : ''),
        at: nowMs,
        deviceId,
        replyTo,
      };
      _safeNote('clipboard-ack-duplicate', {
        deviceId,
        ...(replyTo ? { reply_to: replyTo } : {}),
      });
      return { ok: true, status: 'duplicate' };
    }

    const rejectedStatuses = new Set(['rejected', 'error', 'denied', 'disabled', 'failed']);
    if (rejectedStatuses.has(status) || (msg.code && status !== 'applied' && status !== 'pending')) {
      const code = String(msg.code || 'rejected').slice(0, 64);
      const message = String(msg.message || '手机端拒绝了剪贴板更新：请检查手机端剪贴板同步开关与权限后重试').slice(0, 500);
      stats.ackRejected += 1;
      stats.rejected += 1;
      lastAck = {
        status: 'rejected',
        code,
        message,
        digest: rawDigest || (pending ? pending.digest : ''),
        at: nowMs,
        deviceId,
        replyTo,
      };
      lastReject = {
        code,
        reason: String(msg.reason || 'ack_rejected').slice(0, 64),
        message,
        at: nowMs,
        deviceId,
      };
      lastError = { code, message, at: nowMs };
      lastErrorAt = nowMs;
      _safeNote('clipboard-ack-rejected', { code, deviceId });
      return { ok: false, code };
    }

    if (status === 'pending') stats.ackPending += 1;
    else {
      if (status !== 'ignored' && status !== 'applied') status = 'applied';
      stats.ackApplied += 1;
    }
    lastAck = {
      status,
      digest: rawDigest || (pending ? pending.digest : ''),
      at: nowMs,
      deviceId,
      replyTo,
    };
    _safeNote('clipboard-ack', {
      status,
      deviceId,
      ...(replyTo ? { reply_to: replyTo } : {}),
    });
    return { ok: true, status };
  }

  function handleErrorFrame(context, msg) {
    if (!enabled) return { ok: false, ignored: true };
    if (!msg || typeof msg !== 'object') return { ok: false, ignored: true };
    const nowMs = now();
    _pruneSent(nowMs);
    const replyTo = msg.reply_to !== undefined && msg.reply_to !== null ? String(msg.reply_to) : '';
    const pending = replyTo ? sentUpdates.get(replyTo) || null : null;
    const code = String(msg.code || 'ERROR').slice(0, 64);
    const related = Boolean(pending)
      || /CLIPBOARD|PC_DISABLED|PHONE_DISABLED|RATE_LIMITED|DIGEST_MISMATCH|TEXT_TOO_LONG|BAD_ORIGIN|NON_TEXT|^EMPTY$/i.test(code);
    if (!related) return { ok: false, ignored: true };
    const message = String(msg.message || '手机端返回剪贴板错误：请检查手机端剪贴板同步开关与权限后重试').slice(0, 500);
    stats.errorsReceived += 1;
    stats.rejected += 1;
    lastError = {
      code,
      message,
      at: nowMs,
      deviceId: _deviceIdOf(context),
      replyTo: replyTo || null,
    };
    lastErrorAt = nowMs;
    lastReject = {
      code,
      reason: String(msg.reason || 'peer_error').slice(0, 64),
      message,
      at: nowMs,
      deviceId: _deviceIdOf(context),
    };
    if (pending) sentUpdates.delete(replyTo);
    _safeNote('clipboard-peer-error', {
      code,
      deviceId: _deviceIdOf(context),
      ...(replyTo ? { reply_to: replyTo } : {}),
    });
    return { ok: true, code };
  }

  async function pollOnce() {
    if (!enabled) return { ok: false, reason: 'disabled' };
    if (closed) return { ok: false, reason: 'closed' };
    if (inFlight) return { ok: false, reason: 'busy' };
    if (_targets().length === 0) return { ok: false, reason: 'no_targets' };

    const nowMs = now();
    const seq = mutationSeq;
    const inFlightStart = ++msgSeq;
    inFlight = true;
    stats.polls += 1;
    lastPollAt = nowMs;

    let readRes;
    try {
      readRes = await _getIo().read();
    } catch (err) {
      readRes = {
        ok: false,
        code: 'CLIPBOARD_IO_ERROR',
        message: String((err && err.message) || err),
      };
    }
    inFlight = false;
    const doneAt = now();
    lastReadAt = doneAt;

    const finish = (result) => {
      // Completion-based scheduling: the next poll starts pollMs after this
      // read settled, so a slow PowerShell never overlaps the next spawn.
      if (autoTimers && !closed && enabled && _targets().length > 0 && !inFlight) {
        _scheduleNext(pollMs);
      }
      return result;
    };

    if (closed) return { ok: false, reason: 'closed' };
    if (!enabled) return { ok: false, reason: 'disabled' };
    if (seq !== mutationSeq) {
      stats.staleReads += 1;
      _safeNote('clipboard-skip', { reason: 'stale_read', poll: inFlightStart });
      return finish({ ok: true, skipped: 'stale' });
    }
    if (!readRes || readRes.ok !== true) {
      const code = (readRes && readRes.code) || 'CLIPBOARD_IO_ERROR';
      const message = (readRes && readRes.message) || '读取电脑剪贴板失败：请检查桌面会话与系统剪贴板服务后重试';
      stats.readErrors += 1;
      lastError = { code, message, at: doneAt };
      lastErrorAt = doneAt;
      _safeNote('clipboard-read-error', { code });
      return finish({ ok: false, code, message });
    }
    if (readRes.nonText) {
      stats.nonTextSkipped += 1;
      lastSkip = {
        reason: 'non_text',
        message: '电脑端剪贴板内容不是文本（图片/文件等）：仅支持文本或 URL，请复制文本后重试',
        at: doneAt,
      };
      _safeNote('clipboard-skip', { reason: 'non_text' });
      return finish({ ok: true, skipped: 'non_text' });
    }
    if (readRes.empty) {
      stats.emptySkipped += 1;
      lastSkip = {
        reason: 'empty',
        message: '电脑端剪贴板为空：请先复制文本或 URL 后重试',
        at: doneAt,
      };
      return finish({ ok: true, skipped: 'empty' });
    }

    const rawText = typeof readRes.text === 'string' ? readRes.text : '';
    const normalized = normalizeClipboardText(rawText);
    if (!normalized) {
      stats.emptySkipped += 1;
      lastSkip = {
        reason: 'empty',
        message: '电脑端剪贴板文本为空（归一化后长度为 0）：请先复制非空文本或 URL 后重试',
        at: doneAt,
      };
      return finish({ ok: true, skipped: 'empty' });
    }
    if (normalized.includes('\0')) {
      stats.nonTextSkipped += 1;
      lastSkip = {
        reason: 'non_text',
        message: '电脑端剪贴板文本包含 NUL 控制字符：仅支持纯文本或 URL，请重新复制文本后重试',
        at: doneAt,
      };
      _safeNote('clipboard-skip', { reason: 'non_text' });
      return finish({ ok: true, skipped: 'non_text' });
    }

    const digest = sha256Hex(normalized);
    currentDigest = digest;

    if (lastObservedDigest === digest) {
      return finish({ ok: true, skipped: 'unchanged', digest });
    }
    if (normalized.length > maxText) {
      stats.tooLongSkipped += 1;
      lastObservedDigest = digest;
      lastSkip = {
        reason: 'too_long',
        code: 'text_too_long',
        message: `电脑端复制的文本过长（${normalized.length} 字符，上限 ${maxText} 字符）：未发送到手机，请缩短后重试`,
        at: doneAt,
      };
      _safeNote('clipboard-skip', { reason: 'too_long', length: normalized.length });
      return finish({ ok: true, skipped: 'too_long', digest });
    }
    if (lastObservedDigest === null) {
      lastObservedDigest = digest;
      _safeNote('clipboard-baseline', { digest, length: normalized.length });
      return finish({ ok: true, skipped: 'baseline', digest });
    }
    if (echoHas(digest)) {
      stats.echoSuppressed += 1;
      lastObservedDigest = digest;
      lastSkip = {
        reason: 'echo',
        message: '检测到回声内容（刚由同步写入或发送过）：已跳过回发以防回环',
        at: doneAt,
      };
      _safeNote('clipboard-skip', { reason: 'echo', digest });
      return finish({ ok: true, skipped: 'echo', digest });
    }
    const limit = _checkOutboundLimit(doneAt);
    if (limit.limited) {
      stats.rateLimited += 1;
      lastObservedDigest = digest;
      lastSkip = {
        reason: 'rate_limited',
        cause: limit.reason,
        code: 'rate_limited',
        message: limit.message,
        at: doneAt,
      };
      _safeNote('clipboard-rate-limited', { reason: limit.reason });
      return finish({ ok: true, skipped: 'rate_limited', digest, reason: limit.reason });
    }

    const activeTargets = _targets();
    if (activeTargets.length === 0) return finish({ ok: false, reason: 'no_targets' });

    msgSeq += 1;
    const msgId = `clip-pc-${doneAt.toString(36)}-${msgSeq}-${crypto.randomBytes(3).toString('hex')}`;
    const frame = {
      type: FRAME_TYPES.CLIPBOARD_UPDATE,
      protocol: DEVICE_LINK_PROTOCOL_VERSION,
      msg_id: msgId,
      source: ORIGIN_PC,
      origin: ORIGIN_PC,
      direction: DIRECTIONS.PC_TO_PHONE,
      text: normalized,
      digest,
      chars: normalized.length,
      ts: doneAt,
      timestamp: doneAt,
    };
    let delivered = 0;
    for (const target of activeTargets) {
      let sent = false;
      try { sent = target.send(frame) !== false; } catch { sent = false; }
      if (sent) delivered += 1;
    }
    if (delivered === 0) {
      lastError = {
        code: 'clipboard_send_failed',
        message: '向手机发送剪贴板更新失败：目标连接不可用，请确认手机在线后重试',
        at: doneAt,
      };
      lastErrorAt = doneAt;
      lastSkip = {
        reason: 'send_failed',
        message: lastError.message,
        at: doneAt,
      };
      _safeNote('clipboard-send-failed', {});
      return finish({ ok: false, code: 'clipboard_send_failed' });
    }

    outboundTimestamps.push(doneAt);
    lastSentAt = doneAt;
    lastObservedDigest = digest;
    echoAdd(digest, 'outbound');
    sentUpdates.set(msgId, {
      digest,
      at: doneAt,
      deviceId: activeTargets[0] && activeTargets[0].deviceId ? String(activeTargets[0].deviceId) : '',
    });
    _pruneSent(doneAt);
    stats.sent += 1;
    lastSkip = null;
    _safeNote('clipboard-send', { digest, length: normalized.length, devices: delivered });
    return finish({ ok: true, sent: delivered, digest, msgId });
  }

  function start() {
    if (closed || !enabled || !autoTimers) return false;
    if (_targets().length === 0) return false;
    if (inFlight) return false;
    if (timer === null) void pollOnce();
    return true;
  }

  function stop() {
    _clearTimer();
  }

  function setEnabled(next) {
    const value = next === true;
    if (enabled === value) return enabled;
    enabled = value;
    if (!enabled) {
      _clearTimer();
      lastObservedDigest = null;
    } else if (autoTimers && !closed && _targets().length > 0 && !inFlight && timer === null) {
      void pollOnce();
    }
    return enabled;
  }

  function onDeviceConnected() {
    if (closed || !enabled || !autoTimers) return false;
    if (_targets().length === 0) return false;
    if (inFlight) return false;
    _clearTimer();
    void pollOnce();
    return true;
  }

  function onDeviceDisconnected() {
    if (_targets().length === 0) _clearTimer();
  }

  function close() {
    closed = true;
    _clearTimer();
  }

  async function handleFrame(context, msg) {
    if (!msg || typeof msg !== 'object') return false;
    try {
      if (msg.type === FRAME_TYPES.CLIPBOARD_UPDATE) {
        return await handleUpdate(context, msg);
      }
      if (msg.type === FRAME_TYPES.CLIPBOARD_ACK) {
        return handleAck(context, msg);
      }
    } catch (err) {
      if (msg.type === FRAME_TYPES.CLIPBOARD_UPDATE) {
        const message = `剪贴板更新处理失败（${String((err && err.message) || err).slice(0, 160)}）：请稍后重试或重新复制文本`;
        _safeNote('clipboard-internal-error', { deviceId: _deviceIdOf(context) });
        _send(context, featureRouter.errorFrame(msg, ERROR_CODES.INTERNAL, message));
        return { ok: false, code: ERROR_CODES.INTERNAL };
      }
    }
    return false;
  }

  function getSummary() {
    return {
      enabled,
      polling: enabled && !closed && inFlight,
      autoPolling: autoTimers && enabled && !closed,
      closed,
      pollMs,
      maxText,
      minIntervalMs,
      maxPerMinute,
      echoCapacity: ECHO_CAPACITY,
      echoSize: echo.size,
      targets: _targets().length,
      stats: { ...stats },
      lastPollAt: lastPollAt || null,
      lastReadAt: lastReadAt || null,
      lastSentAt: lastSentAt || null,
      lastAppliedAt: lastAppliedAt || null,
      lastAckAt: lastAckAt || null,
      lastErrorAt: lastErrorAt || null,
      lastDigest: currentDigest || null,
      lastSkip: lastSkip ? { ...lastSkip } : null,
      lastReject: lastReject ? { ...lastReject } : null,
      lastAck: lastAck ? { ...lastAck } : null,
      lastError: lastError ? { ...lastError } : null,
    };
  }

  return {
    handleFrame,
    handleUpdate,
    handleAck,
    handleErrorFrame,
    pollOnce,
    start,
    stop,
    close,
    setEnabled,
    isEnabled: () => enabled,
    onDeviceConnected,
    onDeviceDisconnected,
    getSummary,
    getTargetsCount: () => _targets().length,
    getEchoSize: () => echo.size,
  };
}

/**
 * 把服务挂到 feature router 的 clipboard:update / clipboard:ack 上。
 * 返回注销函数（只在当前 handler 仍是自己时注销，避免误删他人的注册）。
 */
function registerClipboardHandlers(service, router = featureRouter) {
  const targetRouter = router || featureRouter;
  const handler = (context, msg) => {
    Promise.resolve(service.handleFrame(context, msg)).catch(() => { /* handled inside service */ });
  };
  targetRouter.registerHandler(FRAME_TYPES.CLIPBOARD_UPDATE, handler);
  targetRouter.registerHandler(FRAME_TYPES.CLIPBOARD_ACK, handler);
  return function unregister() {
    try {
      if (typeof targetRouter.getHandler === 'function'
        && targetRouter.getHandler(FRAME_TYPES.CLIPBOARD_UPDATE) === handler) {
        targetRouter.unregisterHandler(FRAME_TYPES.CLIPBOARD_UPDATE);
      }
      if (typeof targetRouter.getHandler === 'function'
        && targetRouter.getHandler(FRAME_TYPES.CLIPBOARD_ACK) === handler) {
        targetRouter.unregisterHandler(FRAME_TYPES.CLIPBOARD_ACK);
      }
    } catch { /* router may already be reset */ }
  };
}

module.exports = {
  ORIGIN_PC,
  ORIGIN_PHONE: 'phone',
  ECHO_CAPACITY,
  PENDING_SEND_CAPACITY,
  DEFAULT_POLL_MS: POLL_MS,
  MAX_TEXT,
  MIN_INTERVAL_MS,
  MAX_PER_MIN,
  normalizeClipboardText,
  sha256Hex,
  createDeviceClipboardSyncService,
  registerClipboardHandlers,
};
