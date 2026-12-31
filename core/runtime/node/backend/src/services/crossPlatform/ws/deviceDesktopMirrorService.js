'use strict';

/**
 * deviceDesktopMirrorService.js — F-11 电脑桌面投到手机并反向操控（PC 侧会话服务）。
 *
 * 方向与 F-07/F-08 相反：桌面主进程是采集方，手机是观看/操控方。
 *   - 会话由手机 `desktop:start` 或桌面主进程 admin POST /desktop/start 发起；
 *     PC 通过 `sendFrame(deviceId, frame)` 给手机下发 `desktop:start` / `desktop:stop`。
 *   - 桌面主进程把桌面 JPEG 经 loopback admin POST /desktop/frame 送进来；
 *     主路径编码成 KHYB 二进制帧（kind DESKTOP_JPEG=4）走 `sendBinary`，同时
 *     下发 `desktop:state` JSON 元数据（seq/宽高/字节数）作为控制面兜底。
 *   - 手机 `desktop:input` 先校验（归一化坐标 0..1、kind、文本上限、60/s 限频、
 *     enabled + allowInput + operator 三重闸门），入队等桌面主进程轮询
 *     GET /desktop/inputs；桌面主进程注入后用 POST /desktop/input-ack 回执，
 *     PC 再发 `desktop:input:ack` 给手机。
 *   - 活动感知空闲停止：帧、输入、桌面输入轮询都算活动；超过 30s 无活动自动
 *     以 `idle_timeout` 结束并通知两端。
 *
 * 默认全部关闭（enabled=false，allowInput=false）；所有入口 fail-soft，不向调用方抛错。
 */

const crypto = require('crypto');
const {
  FRAME_TYPES, LIMITS, ERROR_CODES, BINARY_FRAME, encodeBinaryFrame, parseBinaryFrame,
} = require('@khy/core/contracts');

const PROTOCOL_VERSION = 2;

const DESKTOP_STATES = Object.freeze(['idle', 'pending', 'active', 'stopped', 'error']);
const DESKTOP_INPUT_KINDS = Object.freeze(new Set([
  'tap', 'move', 'down', 'up', 'click', 'scroll', 'key', 'text', 'back', 'home',
]));
const DESKTOP_ROLES = Object.freeze(new Set(['operator', 'viewer']));
const DEFAULT_IDLE_STOP_MS = 30000;
const DEFAULT_MAX_SESSIONS = 2;
const DEFAULT_MAX_QUEUE = 256;
const DEFAULT_QUALITY = 70;
const MIN_QUALITY = 30;
const MAX_QUALITY = 90;
const MIN_LONG_SIDE = 320;

function _clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function _isUnitNumber(v) {
  if (v === undefined || v === null || v === '') return false;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1;
}

function _sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function _nowMs(now) {
  return typeof now === 'function' ? Number(now()) || Date.now() : Date.now();
}

/** Normalize desktop:start parameters into the contract caps. Pure for mirror tests. */
function normalizeDesktopStart(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const fps = _clampInt(raw.fps, 1, LIMITS.DESKTOP_MAX_FPS, LIMITS.DESKTOP_DEFAULT_FPS);
  const quality = _clampInt(raw.quality, MIN_QUALITY, MAX_QUALITY, DEFAULT_QUALITY);
  const maxWidth = _clampInt(
    raw.max_width !== undefined ? raw.max_width : (raw.maxWidth !== undefined ? raw.maxWidth : raw.max_long_side),
    MIN_LONG_SIDE, LIMITS.DESKTOP_MAX_LONG_SIDE, LIMITS.DESKTOP_MAX_LONG_SIDE,
  );
  let role = String(raw.role === undefined || raw.role === null ? '' : raw.role).trim().toLowerCase();
  if (!DESKTOP_ROLES.has(role)) role = 'operator';
  let allowInput;
  if (raw.allow_input !== undefined) allowInput = raw.allow_input === true;
  else if (raw.allowInput !== undefined) allowInput = raw.allowInput === true;
  const requestedModes = Array.isArray(raw.input_modes) ? raw.input_modes : [];
  const inputModes = requestedModes.filter((mode) => mode === 'absolute' || mode === 'relative');
  if (inputModes.length === 0) inputModes.push('absolute', 'relative');
  const maxInputHz = _clampInt(raw.max_input_hz, 1, LIMITS.DESKTOP_MAX_INPUT_HZ, LIMITS.DESKTOP_MAX_INPUT_HZ);
  const coalesceMs = _clampInt(raw.coalesce_ms, 1, 50, LIMITS.DESKTOP_COALESCE_MS);
  const profile = ['operation', 'balanced', 'quality'].includes(String(raw.profile))
    ? String(raw.profile)
    : 'operation';
  return { fps, quality, maxWidth, role, allowInput, inputModes, maxInputHz, coalesceMs, frameAck: raw.frame_ack === true, profile };
}

/**
 * Validate one desktop:input payload. Mirrors the phone-side rules:
 * coordinates must be normalized 0..1, text capped by DESKTOP_MAX_TEXT,
 * scroll deltas clamped to wheel-sized notches.
 */
function validateDesktopInput(raw, opts = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const maxText = Number(opts.maxText) > 0 ? Math.floor(Number(opts.maxText)) : LIMITS.DESKTOP_MAX_TEXT;
  const kind = String(src.kind || '').trim().toLowerCase();
  if (!DESKTOP_INPUT_KINDS.has(kind)) {
    return {
      ok: false,
      code: ERROR_CODES.CONTROL_BAD_INPUT,
      message: `不支持的桌面输入类型「${kind || '空'}」：可用 tap/move/down/up/click/scroll/key/text/back/home`,
    };
  }
  const out = { kind };
  const mode = src.mode === 'relative' || src.relative === true ? 'relative' : 'absolute';
  if (mode === 'relative') out.mode = 'relative';
  if (src.source !== undefined && src.source !== null && String(src.source).trim()) {
    out.source = String(src.source).trim().slice(0, 32);
  }
  if (kind === 'tap' || kind === 'click' || kind === 'move' || kind === 'down' || kind === 'up') {
    if (mode === 'relative') {
      if (kind === 'move') {
        const dx = Number(src.dx);
        const dy = Number(src.dy);
        if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
          return {
            ok: false,
            code: ERROR_CODES.CONTROL_BAD_INPUT,
            message: '相对移动 move 缺少有效 dx/dy：请按触控板位移发送',
          };
        }
        out.dx = Math.max(-2000, Math.min(2000, Math.round(dx)));
        out.dy = Math.max(-2000, Math.min(2000, Math.round(dy)));
        return { ok: true, input: out };
      }
      if (kind === 'click' || kind === 'down' || kind === 'up') {
        const button = String(src.button === undefined || src.button === null || src.button === '' ? 'left' : src.button).trim().toLowerCase();
        if (!new Set(['left', 'right', 'middle']).has(button)) {
          return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: `不支持的鼠标按键「${button}」：可用 left/right/middle` };
        }
        out.button = button;
      }
      return { ok: true, input: out };
    }
    if (!_isUnitNumber(src.x) || !_isUnitNumber(src.y)) {
      return {
        ok: false,
        code: ERROR_CODES.CONTROL_BAD_INPUT,
        message: `输入 ${kind} 缺少 0..1 归一化坐标 (x,y)：坐标超出范围时请先换算再发送`,
      };
    }
    out.x = Number(src.x);
    out.y = Number(src.y);
    if (src.x2 !== undefined && src.x2 !== null && src.x2 !== '') {
      if (!_isUnitNumber(src.x2)) {
        return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入字段 x2 必须是 0..1 归一化坐标' };
      }
      out.x2 = Number(src.x2);
    }
    if (src.y2 !== undefined && src.y2 !== null && src.y2 !== '') {
      if (!_isUnitNumber(src.y2)) {
        return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入字段 y2 必须是 0..1 归一化坐标' };
      }
      out.y2 = Number(src.y2);
    }
    if (kind === 'click' || kind === 'down' || kind === 'up') {
      const button = String(src.button === undefined || src.button === null ? 'left' : src.button).trim().toLowerCase();
      if (!new Set(['left', 'right', 'middle']).has(button)) {
        return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: `不支持的鼠标按键「${button}」：可用 left/right/middle` };
      }
      out.button = button;
    }
    return { ok: true, input: out };
  }
  if (kind === 'scroll') {
    if (mode === 'absolute') {
      if (!_isUnitNumber(src.x) || !_isUnitNumber(src.y)) {
        return {
          ok: false,
          code: ERROR_CODES.CONTROL_BAD_INPUT,
          message: '输入 scroll 缺少 0..1 归一化坐标 (x,y)：滚轮位置必须归一化',
        };
      }
      out.x = Number(src.x);
      out.y = Number(src.y);
    }
    if (mode === 'absolute' && src.x2 !== undefined && src.x2 !== null && src.x2 !== '') {
      if (!_isUnitNumber(src.x2)) {
        return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入字段 x2 必须是 0..1 归一化坐标' };
      }
      out.x2 = Number(src.x2);
    }
    if (mode === 'absolute' && src.y2 !== undefined && src.y2 !== null && src.y2 !== '') {
      if (!_isUnitNumber(src.y2)) {
        return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入字段 y2 必须是 0..1 归一化坐标' };
      }
      out.y2 = Number(src.y2);
    }
    const dyRaw = src.delta_y !== undefined ? src.delta_y : src.deltaY;
    const dxRaw = src.delta_x !== undefined ? src.delta_x : src.deltaX;
    const dy = Number(dyRaw);
    const dx = Number(dxRaw);
    out.delta_y = Number.isFinite(dy) ? Math.max(-10, Math.min(10, Math.round(dy))) : 0;
    out.delta_x = Number.isFinite(dx) ? Math.max(-10, Math.min(10, Math.round(dx))) : 0;
    if (out.delta_y === 0 && out.delta_x === 0) out.delta_y = 1;
    return { ok: true, input: out };
  }
  if (kind === 'key') {
    const key = String(src.key === undefined || src.key === null ? '' : src.key).trim();
    if (!key) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入 key 不能为空：请给出按键名或单字符' };
    }
    if (key.length > 64) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入 key 过长（上限 64 字符）：请使用按键名' };
    }
    if (key.indexOf('\u0000') >= 0) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入 key 含 NUL 控制字符：请清理后重试' };
    }
    out.key = key.toLowerCase();
    return { ok: true, input: out };
  }
  if (kind === 'text') {
    const text = String(src.text === undefined || src.text === null ? '' : src.text);
    if (!text.trim()) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入 text 不能为空：请输入要发送到电脑的文字' };
    }
    if (text.length > maxText) {
      return {
        ok: false,
        code: ERROR_CODES.CONTROL_BAD_INPUT,
        message: `输入 text 超过上限 ${maxText} 字符（实际 ${text.length}）：请分段输入`,
      };
    }
    if (text.indexOf('\u0000') >= 0) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入 text 含 NUL 控制字符：请清理后重试' };
    }
    out.text = text;
    return { ok: true, input: out };
  }
  // back / home
  return { ok: true, input: out };
}

function _searchParam(search, ...keys) {
  if (!search) return '';
  for (const key of keys) {
    try {
      if (typeof search.get === 'function') {
        const v = search.get(key);
        if (v !== null && v !== undefined && String(v) !== '') return String(v);
      } else if (typeof search === 'object' && Object.prototype.hasOwnProperty.call(search, key)) {
        const v = search[key];
        if (v !== undefined && v !== null && String(v) !== '') return String(v);
      }
    } catch { /* malformed search params */ }
  }
  return '';
}

function _decodeBase64Jpeg(value, maxFrameBytes) {
  let raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return { ok: false, code: 'empty', message: '帧数据为空' };
  if (raw.startsWith('data:')) {
    const comma = raw.indexOf(',');
    if (comma >= 0) raw = raw.slice(comma + 1);
  }
  raw = raw.replace(/\s+/g, '');
  // Reject base64 whose decoded size would exceed the cap before allocating.
  if (raw.length > Math.ceil(maxFrameBytes * 4 / 3) + 16) {
    return { ok: false, code: 'too_large', message: `帧 base64 长度 ${raw.length} 超过上限` };
  }
  if (!/^[A-Za-z0-9+/_-]+=*$/.test(raw)) {
    return { ok: false, code: 'bad_base64', message: '帧 base64 含非法字符' };
  }
  let buf;
  try {
    buf = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  } catch {
    return { ok: false, code: 'bad_base64', message: '帧 base64 解码失败' };
  }
  if (buf.length === 0) return { ok: false, code: 'empty', message: '帧解码后为空' };
  if (buf.length > maxFrameBytes) {
    return { ok: false, code: 'too_large', message: `帧大小 ${buf.length} 超过上限 ${maxFrameBytes}` };
  }
  return { ok: true, payload: buf };
}

function _coerceBody(body) {
  if (body === undefined || body === null) return {};
  if (Buffer.isBuffer(body)) {
    try {
      const parsed = JSON.parse(body.toString('utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  if (typeof body === 'string') {
    const text = body.trim();
    if (!text) return {};
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof body === 'object' ? body : {};
}

function createDeviceDesktopMirrorService(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const enabled = opts.enabled === true;
  const allowInput = opts.allowInput === true;
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const note = typeof opts.note === 'function' ? opts.note : () => {};
  const sendFrame = typeof opts.sendFrame === 'function' ? opts.sendFrame : () => false;
  const sendBinary = typeof opts.sendBinary === 'function' ? opts.sendBinary : () => false;
  const getTransportHealth = typeof opts.getTransportHealth === 'function'
    ? opts.getTransportHealth
    : () => ({ transport: 'lan', bufferedBytes: 0 });
  const maxSessions = Number(opts.maxSessions) > 0 ? Math.floor(Number(opts.maxSessions)) : DEFAULT_MAX_SESSIONS;
  const maxFrameBytes = Number(opts.maxFrameBytes) > 0
    ? Math.floor(Number(opts.maxFrameBytes))
    : LIMITS.DESKTOP_MAX_FRAME_BYTES;
  const maxText = Number(opts.maxText) > 0 ? Math.floor(Number(opts.maxText)) : LIMITS.DESKTOP_MAX_TEXT;
  const maxPerSec = Number(opts.maxPerSec) > 0 ? Math.floor(Number(opts.maxPerSec)) : LIMITS.REMOTE_INPUT_MAX_PER_SEC;
  const maxMotionPerSec = Number(opts.maxMotionPerSec) > 0 ? Math.floor(Number(opts.maxMotionPerSec)) : 240;
  const maxDiscretePerSec = Number(opts.maxDiscretePerSec) > 0 ? Math.floor(Number(opts.maxDiscretePerSec)) : maxPerSec;
  const maxBufferedBytes = Number(opts.maxBufferedBytes) > 0
    ? Math.floor(Number(opts.maxBufferedBytes))
    : LIMITS.DESKTOP_MAX_BUFFERED_BYTES;
  const stateIntervalMs = Number(opts.stateIntervalMs) > 0
    ? Math.floor(Number(opts.stateIntervalMs))
    : LIMITS.DESKTOP_STATE_INTERVAL_MS;
  const auditMax = Number(opts.auditMax) > 0 ? Math.floor(Number(opts.auditMax)) : LIMITS.REMOTE_INPUT_AUDIT_MAX;
  const maxQueue = Number(opts.maxQueue) > 0 ? Math.floor(Number(opts.maxQueue)) : DEFAULT_MAX_QUEUE;
  const idleStopMs = Number(opts.idleStopMs) > 0 ? Math.floor(Number(opts.idleStopMs)) : DEFAULT_IDLE_STOP_MS;
  const autoTimers = opts.autoTimers !== false;
  const setIntervalImpl = typeof opts.setInterval === 'function' ? opts.setInterval : setInterval;
  const clearIntervalImpl = typeof opts.clearInterval === 'function' ? opts.clearInterval : clearInterval;

  const sessions = new Map(); // sessionId -> session (includes recently stopped/error)
  const deviceActive = new Map(); // deviceId -> sessionId (pending/active only)
  const audit = []; // newest at end
  const stats = {
    starts: 0,
    stops: 0,
    frames: 0,
    bytes: 0,
    binarySent: 0,
    binaryFailures: 0,
    jsonFallbackSent: 0,
    droppedFrames: 0,
    stateSkipped: 0,
    frameAcks: 0,
    inputs: 0,
    inputsQueued: 0,
    inputsRejected: 0,
    rateLimited: 0,
    acks: 0,
    idleStops: 0,
    errors: 0,
  };
  let msgSeq = 0;
  let lastStateChangeAt = 0;
  let lastSessionId = null;
  let idleTimer = null;
  let closed = false;

  function _safeNote(kind, detail) {
    try { note(kind, detail || {}); } catch { /* logging must not break mirroring */ }
  }

  function _pushAudit(entry) {
    audit.push({ ts: _nowMs(now), ...entry });
    while (audit.length > auditMax) audit.shift();
  }

  function _nextMsgId(prefix) {
    msgSeq += 1;
    return `${prefix}-${_nowMs(now).toString(36)}-${msgSeq}-${crypto.randomBytes(3).toString('hex')}`;
  }

  function _notify(deviceId, frame, context) {
    let sent = false;
    try {
      if (sendFrame(deviceId, frame) !== false) sent = true;
    } catch {
      sent = false;
    }
    if (!sent && context && typeof context.send === 'function' && String(context.deviceId || '') === String(deviceId || '')) {
      try { sent = context.send(frame) !== false; } catch { sent = false; }
    }
    return sent;
  }

  function _publicSession(s) {
    if (!s) return null;
    return {
      sessionId: s.sessionId,
      session_id: s.sessionId,
      deviceId: s.deviceId,
      device_id: s.deviceId,
      role: s.role,
      allowInput: s.allowInput === true,
      allow_input: s.allowInput === true,
      state: s.state,
      reason: s.reason || '',
      code: s.code || null,
      message: s.message || null,
      fps: s.fps,
      quality: s.quality,
      maxWidth: s.maxWidth,
      max_width: s.maxWidth,
      format: s.format,
      lastCaptureMs: s.lastCaptureMs,
      captureSource: s.captureSource,
      width: s.width,
      height: s.height,
      seq: s.seq,
      lastFrameSeq: s.seq,
      last_frame_seq: s.seq,
      frames: s.frames,
      bytes: s.bytes,
      inputSeq: s.inputSeq,
      lastInputSeq: s.inputSeq,
      last_input_seq: s.inputSeq,
      pendingInputs: s.pendingInputs.size,
      pending_inputs: s.pendingInputs.size,
      inputModes: s.inputModes,
      maxInputHz: s.maxInputHz,
      coalesceMs: s.coalesceMs,
      frameAck: s.frameAck === true,
      profile: s.profile,
      transport: s.transport,
      bufferedBytes: s.bufferedBytes,
      inputRttMs: s.inputRttMs,
      input_rtt_ms: s.inputRttMs,
      renderedFps: s.renderedFps,
      rendered_fps: s.renderedFps,
      droppedFrames: s.droppedFrames,
      dropped_frames: s.droppedFrames,
      lastReceivedSeq: s.lastReceivedSeq,
      last_received_seq: s.lastReceivedSeq,
      lastRenderedSeq: s.lastRenderedSeq,
      last_rendered_seq: s.lastRenderedSeq,
      cursorX: s.cursorX,
      cursor_x: s.cursorX,
      cursorY: s.cursorY,
      cursor_y: s.cursorY,
      lastAppliedInputSeq: s.lastAppliedInputSeq,
      last_applied_input_seq: s.lastAppliedInputSeq,
      createdAt: s.createdAt,
      startedAt: s.startedAt || null,
      lastFrameAt: s.lastFrameAt || null,
      lastActivityAt: s.lastActivityAt || null,
      lastInputAt: s.lastInputAt || null,
      lastInputPollAt: s.lastInputPollAt || null,
      stoppedAt: s.stoppedAt || null,
      error: s.lastError ? { ...s.lastError } : null,
    };
  }

  function _sendState(session, extra = {}) {
    const t = _nowMs(now);
    const { context, force, ...fields } = extra && typeof extra === 'object' ? extra : {};
    const stateChanged = session.lastStateSentState !== session.state;
    if (force !== true && !stateChanged && session.lastStateSentAt > 0 && t - session.lastStateSentAt < stateIntervalMs) {
      stats.stateSkipped += 1;
      return false;
    }
    session.lastStateSentAt = t;
    session.lastStateSentState = session.state;
    let health = { transport: session.transport || 'lan', bufferedBytes: session.bufferedBytes || 0 };
    try { health = getTransportHealth(session.deviceId) || health; } catch { /* keep last known health */ }
    session.transport = String(health.transport || session.transport || 'lan');
    session.bufferedBytes = Math.max(0, Number(health.bufferedBytes) || 0);
    const frame = {
      type: FRAME_TYPES.DESKTOP_STATE,
      protocol: PROTOCOL_VERSION,
      session_id: session.sessionId,
      state: session.state,
      reason: session.reason || '',
      fps: session.fps,
      quality: session.quality,
      max_width: session.maxWidth,
      format: session.format,
      width: session.width || undefined,
      height: session.height || undefined,
      seq: fields.seq !== undefined ? fields.seq : session.seq,
      code: fields.code !== undefined ? fields.code : (session.code || undefined),
      message: fields.message !== undefined ? fields.message : (session.message || undefined),
      capabilities: { relative_input: true, frame_ack: true, input_modes: session.inputModes },
      input_modes: session.inputModes,
      transport: session.transport,
      buffered_bytes: session.bufferedBytes,
      input_rtt_ms: session.inputRttMs,
      rendered_fps: session.renderedFps,
      dropped_frames: session.droppedFrames,
      cursor_x: session.cursorX || undefined,
      cursor_y: session.cursorY || undefined,
      last_received_seq: session.lastReceivedSeq,
      last_rendered_seq: session.lastRenderedSeq,
      ...fields,
      msg_id: _nextMsgId('desktop-state'),
      timestamp: t,
    };
    const sent = _notify(session.deviceId, frame, context);
    _safeNote('desktop-state', {
      deviceId: session.deviceId, sessionId: session.sessionId, state: session.state, reason: session.reason || null,
    });
    return sent;
  }

  function _sendErrorReply(context, msg, code, message) {
    if (!context || !context.deviceId) return false;
    const frame = {
      type: FRAME_TYPES.ERROR,
      protocol: PROTOCOL_VERSION,
      msg_id: _nextMsgId('desktop-error'),
      code: String(code || ERROR_CODES.INTERNAL),
      message: String(message || '桌面投屏请求失败'),
      timestamp: _nowMs(now),
    };
    if (msg && msg.msg_id) frame.reply_to = String(msg.msg_id);
    return _notify(String(context.deviceId), frame, context);
  }

  function _sendInputAck(session, payload, context) {
    if (!session) return false;
    const frame = {
      type: FRAME_TYPES.DESKTOP_INPUT_ACK,
      protocol: PROTOCOL_VERSION,
      session_id: session.sessionId,
      seq: Number(payload.seq) || 0,
      ok: payload.ok !== false,
      state: payload.state || (payload.ok === false ? 'rejected' : 'queued'),
      ...(payload.code ? { code: String(payload.code) } : {}),
      ...(payload.message ? { message: String(payload.message) } : {}),
      ...(payload.queued === true ? { queued: true } : {}),
      ...(payload.client_seq !== undefined ? { client_seq: payload.client_seq } : {}),
      ...(payload.last_applied_seq !== undefined ? { last_applied_seq: payload.last_applied_seq } : {}),
      ...(payload.cursor_x !== undefined ? { cursor_x: payload.cursor_x } : {}),
      ...(payload.cursor_y !== undefined ? { cursor_y: payload.cursor_y } : {}),
      ...(payload.input_rtt_ms !== undefined ? { input_rtt_ms: payload.input_rtt_ms } : {}),
      msg_id: _nextMsgId('desktop-input-ack'),
      timestamp: _nowMs(now),
    };
    return _notify(session.deviceId, frame, context);
  }

  function _findSession({ deviceId, sessionId } = {}) {
    const sid = sessionId ? String(sessionId) : '';
    // An explicit session_id must resolve to that exact session; falling back
    // to the device's current session would let a stale id touch a new one.
    if (sid) return sessions.has(sid) ? sessions.get(sid) : null;
    const did = deviceId ? String(deviceId) : '';
    if (did && deviceActive.has(did)) {
      const id = deviceActive.get(did);
      return sessions.get(id) || null;
    }
    return null;
  }

  function _activeCount() {
    let n = 0;
    for (const s of sessions.values()) {
      if (s.state === 'pending' || s.state === 'active') n += 1;
    }
    return n;
  }

  function _pruneStoppedSessions(keepId = null) {
    const limit = Math.max(maxSessions * 2, 8);
    while (sessions.size > limit) {
      let removed = false;
      for (const [id, s] of sessions) {
        if (id === keepId) continue;
        if (s.state === 'stopped' || s.state === 'error') {
          sessions.delete(id);
          removed = true;
          break;
        }
      }
      if (!removed) break;
    }
  }

  function _ensureIdleTimer() {
    if (!autoTimers || closed || idleTimer !== null) return;
    const period = Math.max(250, Math.min(5000, Math.floor(idleStopMs / 2)));
    try {
      idleTimer = setIntervalImpl(() => {
        try { sweepIdle(); } catch { /* timer must never throw */ }
      }, period);
      if (idleTimer && typeof idleTimer.unref === 'function') idleTimer.unref();
    } catch {
      idleTimer = null;
    }
  }

  function _clearIdleTimerIfIdle() {
    if (idleTimer === null) return;
    if (_activeCount() > 0) return;
    try { clearIntervalImpl(idleTimer); } catch { /* noop */ }
    idleTimer = null;
  }

  function _markEnded(session, state, reason, code, message) {
    const t = _nowMs(now);
    session.state = state === 'error' ? 'error' : 'stopped';
    session.reason = String(reason || (session.state === 'error' ? 'desktop_error' : 'stopped'));
    session.code = code || null;
    session.message = message || null;
    session.stoppedAt = t;
    if (session.deviceId && deviceActive.get(session.deviceId) === session.sessionId) {
      deviceActive.delete(session.deviceId);
    }
    session.pendingInputs.clear();
    lastStateChangeAt = t;
    lastSessionId = session.sessionId;
    _clearIdleTimerIfIdle();
  }

  function startSession(input = {}, meta = {}) {
    try {
      if (closed) return { ok: false, statusCode: 503, code: ERROR_CODES.INVALID_STATE, message: '桌面投屏服务已关闭' };
      if (!enabled) {
        return {
          ok: false,
          statusCode: 403,
          code: ERROR_CODES.DESKTOP_UNAVAILABLE,
          message: '电脑桌面投屏未启用（DESKTOP_UNAVAILABLE）：请在电脑端开启桌面投屏开关并重启设备链路服务后重试',
          nextStep: '在电脑端开启桌面投屏（enabled）后重启设备链路服务',
        };
      }
      const raw = input && typeof input === 'object' ? input : {};
      const deviceId = String(
        (meta && meta.deviceId) || raw.deviceId || raw.device_id || '',
      ).trim();
      if (!deviceId) {
        return {
          ok: false,
          statusCode: 400,
          code: ERROR_CODES.VALIDATION_ERROR,
          message: '缺少 deviceId：请选择要投屏的手机设备后重试',
        };
      }
      const sessionId = String(raw.session_id !== undefined ? raw.session_id : (raw.sessionId || '')).trim()
        || `desk-${crypto.randomUUID().slice(0, 12)}`;
      if (sessionId.length > 128) {
        return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: 'session_id 过长（上限 128 字符）' };
      }
      const profile = normalizeDesktopStart(raw);
      const existingForDevice = deviceActive.has(deviceId) ? sessions.get(deviceActive.get(deviceId)) : null;
      if (existingForDevice && (existingForDevice.state === 'pending' || existingForDevice.state === 'active')) {
        if (existingForDevice.sessionId === sessionId) {
          return {
            ok: true, statusCode: 200, reused: true, sessionId, session_id: sessionId,
            session: _publicSession(existingForDevice),
          };
        }
        return {
          ok: false,
          statusCode: 409,
          code: ERROR_CODES.SCREEN_BUSY,
          message: `该设备已有进行中的桌面镜像会话（${existingForDevice.sessionId}，${existingForDevice.state}）：请先停止当前会话后重试`,
        };
      }
      if (_activeCount() >= maxSessions) {
        _pruneStoppedSessions();
        if (_activeCount() >= maxSessions) {
          return {
            ok: false,
            statusCode: 429,
            code: ERROR_CODES.SCREEN_BUSY,
            message: `同时进行的桌面镜像会话过多（上限 ${maxSessions}）：请先停止一个会话后重试`,
          };
        }
      }
      const t = _nowMs(now);
      const session = {
        sessionId,
        deviceId,
        role: profile.role,
        allowInput: profile.allowInput === undefined ? true : profile.allowInput,
        state: 'pending',
        reason: 'awaiting_desktop',
        code: null,
        message: null,
        fps: profile.fps,
        quality: profile.quality,
        maxWidth: profile.maxWidth,
        inputModes: profile.inputModes,
        maxInputHz: profile.maxInputHz,
        coalesceMs: profile.coalesceMs,
        frameAck: profile.frameAck,
        profile: profile.profile,
        transport: 'lan',
        bufferedBytes: 0,
        inputRttMs: 0,
        renderedFps: 0,
        droppedFrames: 0,
        lastReceivedSeq: 0,
        lastRenderedSeq: 0,
        cursorX: 0,
        cursorY: 0,
        lastAppliedInputSeq: 0,
        lastStateSentAt: 0,
        lastStateSentState: '',
        lastFrameAckAt: 0,
        recentMotionAt: [],
        recentDiscreteAt: [],
        format: 'jpeg',
        lastCaptureMs: 0,
        captureSource: '',
        width: null,
        height: null,
        seq: 0,
        frames: 0,
        bytes: 0,
        inputSeq: 0,
        lastClientInputSeq: 0,
        pendingInputs: new Map(),
        recentAt: [],
        createdAt: t,
        startedAt: 0,
        lastFrameAt: 0,
        lastActivityAt: t,
        lastInputAt: 0,
        lastInputPollAt: 0,
        lastInputAckAt: 0,
        stoppedAt: 0,
        lastError: null,
        source: meta && meta.source ? String(meta.source) : 'unknown',
      };
      sessions.set(sessionId, session);
      deviceActive.set(deviceId, sessionId);
      lastStateChangeAt = t;
      lastSessionId = sessionId;
      const startFrame = {
        type: FRAME_TYPES.DESKTOP_START,
        protocol: PROTOCOL_VERSION,
        session_id: sessionId,
        fps: session.fps,
        quality: session.quality,
        max_width: session.maxWidth,
        role: session.role,
        allow_input: session.allowInput === true,
        input_modes: session.inputModes,
        max_input_hz: session.maxInputHz,
        coalesce_ms: session.coalesceMs,
        frame_ack: session.frameAck === true,
        profile: session.profile,
        capabilities: { relative_input: true, frame_ack: true, input_modes: session.inputModes },
        msg_id: `desktop-start-${sessionId}`,
        timestamp: t,
      };
      const sent = _notify(deviceId, startFrame, meta && meta.context);
      if (!sent) {
        sessions.delete(sessionId);
        deviceActive.delete(deviceId);
        return {
          ok: false,
          statusCode: 404,
          code: ERROR_CODES.DEVICE_NOT_CONNECTED,
          message: '目标手机不在线：请确认手机已配对并连上设备链路后重试',
        };
      }
      _pushAudit({
        sessionId, deviceId, kind: 'desktop:start', ok: true, source: session.source,
        role: session.role, fps: session.fps,
      });
      _sendState(session, { context: meta && meta.context });
      _ensureIdleTimer();
      stats.starts += 1;
      _safeNote('desktop-start', {
        deviceId, sessionId, fps: session.fps, quality: session.quality, maxWidth: session.maxWidth, role: session.role,
      });
      return {
        ok: true,
        statusCode: 200,
        sessionId,
        session_id: sessionId,
        session: _publicSession(session),
      };
    } catch (err) {
      stats.errors += 1;
      _safeNote('desktop-start-error', { message: String((err && err.message) || err).slice(0, 160) });
      return {
        ok: false,
        statusCode: 500,
        code: ERROR_CODES.INTERNAL,
        message: '创建桌面投屏会话失败：请重启电脑端设备链路服务后重试',
      };
    }
  }

  function stopSession(input = {}, meta = {}) {
    try {
      if (closed) return { ok: false, statusCode: 503, code: ERROR_CODES.INVALID_STATE, message: '桌面投屏服务已关闭' };
      const raw = input && typeof input === 'object' ? input : {};
      const session = _findSession({
        deviceId: (meta && meta.deviceId) || raw.deviceId || raw.device_id,
        sessionId: raw.sessionId || raw.session_id,
      });
      if (!session) {
        return { ok: true, statusCode: 200, stopped: false, message: '没有可停止的桌面镜像会话' };
      }
      if (session.state === 'stopped' || session.state === 'error') {
        return {
          ok: true, statusCode: 200, stopped: false, sessionId: session.sessionId,
          session: _publicSession(session), message: '会话已结束',
        };
      }
      const isError = raw.state === 'error' || raw.error === true;
      const reason = String(raw.reason || (isError ? 'desktop_error' : 'stopped'));
      const code = raw.code ? String(raw.code) : null;
      const message = raw.message ? String(raw.message) : null;
      const t = _nowMs(now);
      if (isError && (code || message)) {
        session.lastError = { code: code || ERROR_CODES.DESKTOP_UNAVAILABLE, message: message || '桌面采集失败', at: t };
      }
      const wasIdleTimeout = reason === 'idle_timeout';
      _markEnded(session, isError ? 'error' : 'stopped', reason, code, message);
      if (wasIdleTimeout) stats.idleStops += 1;
      const stopFrame = {
        type: FRAME_TYPES.DESKTOP_STOP,
        protocol: PROTOCOL_VERSION,
        session_id: session.sessionId,
        reason,
        ...(isError ? { code: code || ERROR_CODES.DESKTOP_UNAVAILABLE } : {}),
        ...(message ? { message } : {}),
        msg_id: `desktop-stop-${session.sessionId}-${t.toString(36)}`,
        timestamp: t,
      };
      _notify(session.deviceId, stopFrame, meta && meta.context);
      _sendState(session, {
        context: meta && meta.context,
        reason,
        ...(code ? { code } : {}),
        ...(message ? { message } : {}),
      });
      _pushAudit({
        sessionId: session.sessionId, deviceId: session.deviceId, kind: isError ? 'desktop:error' : 'desktop:stop',
        ok: !isError, reason, ...(code ? { code } : {}),
      });
      stats.stops += 1;
      _safeNote('desktop-stop', { deviceId: session.deviceId, sessionId: session.sessionId, reason, state: session.state });
      return {
        ok: true,
        statusCode: 200,
        stopped: true,
        sessionId: session.sessionId,
        session: _publicSession(session),
      };
    } catch (err) {
      stats.errors += 1;
      return { ok: false, statusCode: 500, code: ERROR_CODES.INTERNAL, message: '停止桌面投屏会话失败：请重启电脑端服务后重试' };
    }
  }

  function markSessionError(input = {}, meta = {}) {
    const raw = input && typeof input === 'object' ? input : {};
    return stopSession({ ...raw, state: 'error', error: true }, meta);
  }

  function ingestFrame(input = {}, meta = {}) {
    try {
      if (closed) return { ok: false, statusCode: 503, code: ERROR_CODES.INVALID_STATE, message: '桌面投屏服务已关闭' };
      if (!enabled) {
        return {
          ok: false, statusCode: 403, code: ERROR_CODES.DESKTOP_UNAVAILABLE,
          message: '电脑桌面投屏未启用（DESKTOP_UNAVAILABLE）：请在电脑端开启后重试',
        };
      }
      const raw = input && typeof input === 'object' ? input : {};
      const session = _findSession({
        deviceId: meta && meta.deviceId,
        sessionId: raw.sessionId || raw.session_id,
      });
      if (!session) {
        return {
          ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND,
          message: '桌面镜像会话不存在：请先在手机端点击「开始投屏」发起会话',
        };
      }
      if (session.state === 'stopped' || session.state === 'error') {
        return {
          ok: false, statusCode: 409, code: ERROR_CODES.INVALID_STATE,
          message: `桌面镜像会话已结束（${session.state}）：请重新开始投屏`,
        };
      }
      let payload = null;
      if (Buffer.isBuffer(raw.payload) || Buffer.isBuffer(raw.buffer)) {
        payload = Buffer.from(raw.payload || raw.buffer);
        if (payload.length === 0) {
          return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: '桌面帧为空：请等待桌面端采集到有效 JPEG 后重试' };
        }
        if (payload.length > maxFrameBytes) {
          stats.errors += 1;
          return {
            ok: false, statusCode: 413, code: ERROR_CODES.SCREEN_FRAME_TOO_LARGE,
            message: `桌面帧大小 ${payload.length} 字节超过上限 ${maxFrameBytes} 字节：请降低分辨率或质量后重试`,
            limit: maxFrameBytes, size: payload.length,
          };
        }
      } else {
        const b64 = raw.data_b64 !== undefined
          ? raw.data_b64
          : (raw.jpeg_b64 !== undefined
            ? raw.jpeg_b64
            : (raw.jpeg_base64 !== undefined
              ? raw.jpeg_base64
              : (raw.image_b64 !== undefined ? raw.image_b64 : raw.data)));
        const decoded = _decodeBase64Jpeg(b64, maxFrameBytes);
        if (!decoded.ok) {
          if (decoded.code === 'too_large') {
            stats.errors += 1;
            return {
              ok: false, statusCode: 413, code: ERROR_CODES.SCREEN_FRAME_TOO_LARGE,
              message: `${decoded.message}（上限 ${maxFrameBytes} 字节）：请降低分辨率或质量后重试`,
              limit: maxFrameBytes,
            };
          }
          return {
            ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR,
            message: `桌面帧 data_b64 非法（${decoded.message}）：请以 JPEG base64 重新发送`,
          };
        }
        payload = decoded.payload;
      }
      const t = _nowMs(now);
      let seq;
      if (raw.seq !== undefined && raw.seq !== null && raw.seq !== '') {
        const requested = Number(raw.seq);
        if (!Number.isFinite(requested) || requested < 0 || Math.floor(requested) !== requested) {
          return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: '桌面帧 seq 必须是非负整数' };
        }
        if (session.seq > 0 && requested <= session.seq) {
          stats.errors += 1;
          _safeNote('desktop-frame-stale', { deviceId: session.deviceId, sessionId: session.sessionId, seq: requested, last: session.seq });
          return {
            ok: false, statusCode: 409, code: ERROR_CODES.INVALID_STATE,
            message: `桌面帧序号乱序（seq=${requested} ≤ 已转发 ${session.seq}）：请按递增 seq 发送`,
            lastSeq: session.seq,
          };
        }
        seq = Math.floor(requested);
      } else {
        seq = session.seq + 1;
      }
      const ts = Number(raw.timestamp !== undefined ? raw.timestamp : raw.ts);
      const frameTs = Number.isFinite(ts) && ts > 0 ? Math.floor(ts) : t;
      const width = Number(raw.width) > 0 ? Math.round(Number(raw.width)) : null;
      const height = Number(raw.height) > 0 ? Math.round(Number(raw.height)) : null;
      const format = typeof raw.format === 'string' && raw.format.trim() ? raw.format.trim().toLowerCase().slice(0, 16) : 'jpeg';
      let health = { transport: session.transport || 'lan', bufferedBytes: session.bufferedBytes || 0 };
      try { health = getTransportHealth(session.deviceId) || health; } catch { /* keep last known health */ }
      session.transport = String(health.transport || session.transport || 'lan');
      session.bufferedBytes = Math.max(0, Number(health.bufferedBytes) || 0);
      if (session.pendingInputs.size > 0 || session.bufferedBytes > maxBufferedBytes) {
        stats.droppedFrames += 1;
        session.droppedFrames += 1;
        _safeNote('desktop-frame-dropped', {
          deviceId: session.deviceId, sessionId: session.sessionId, seq,
          reason: session.pendingInputs.size > 0 ? 'control_pending' : 'backpressure',
          bufferedBytes: session.bufferedBytes,
        });
        return {
          ok: true,
          statusCode: 200,
          sessionId: session.sessionId,
          session_id: session.sessionId,
          seq: session.seq,
          dropped: true,
          reason: session.pendingInputs.size > 0 ? 'control_pending' : 'backpressure',
          bufferedBytes: session.bufferedBytes,
        };
      }
      session.seq = seq;
      session.frames += 1;
      session.bytes += payload.length;
      session.lastFrameAt = t;
      session.lastActivityAt = t;
      if (width) session.width = width;
      if (height) session.height = height;
      session.format = format;
      const captureMs = Number(raw.capture_ms);
      if (Number.isFinite(captureMs) && captureMs >= 0) session.lastCaptureMs = Math.min(60000, Math.floor(captureMs));
      if (typeof raw.capture_source === 'string') session.captureSource = raw.capture_source.slice(0, 32);
      if (!session.startedAt) session.startedAt = t;
      if (session.state === 'pending') {
        session.state = 'active';
        session.reason = 'streaming';
        lastStateChangeAt = t;
      }
      const binary = encodeBinaryFrame(BINARY_FRAME.KINDS.DESKTOP_JPEG, seq, frameTs, payload);
      let delivered = false;
      try {
        delivered = sendBinary(session.deviceId, binary) !== false;
      } catch {
        delivered = false;
      }
      if (delivered) {
        stats.binarySent += 1;
      } else {
        stats.binaryFailures += 1;
        // Relay 当前只承载 JSON；二进制不可达时用已有 desktop:frame 契约兜底，
        // 手机端按 data_b64 解码同一张 JPEG，不另造第二套画面协议。
        const fallback = {
          type: 'desktop:frame',
          session_id: session.sessionId,
          data_b64: payload.toString('base64'),
          seq,
          timestamp: frameTs,
          width: width || session.width || undefined,
          height: height || session.height || undefined,
          format,
        };
        try {
          delivered = sendFrame(session.deviceId, fallback) !== false;
        } catch {
          delivered = false;
        }
        if (delivered) {
          stats.jsonFallbackSent += 1;
          _safeNote('desktop-frame-json-fallback', {
            deviceId: session.deviceId,
            sessionId: session.sessionId,
            seq,
          });
        } else {
          session.lastError = { code: 'binary_send_failed', message: '桌面帧未能送达手机：请确认手机链路在线', at: t };
          _safeNote('desktop-binary-send-failed', { deviceId: session.deviceId, sessionId: session.sessionId, seq });
        }
      }
      stats.frames += 1;
      stats.bytes += payload.length;
      _sendState(session, {
        context: meta && meta.context,
        seq,
        width: width || session.width || undefined,
        height: height || session.height || undefined,
        format,
        bytes: payload.length,
        frame_seq: seq,
        state: 'active',
        reason: 'streaming',
      });
      _pushAudit({
        sessionId: session.sessionId, deviceId: session.deviceId, kind: 'desktop:frame', seq: seq,
        ok: delivered, bytes: payload.length, width: width || null, height: height || null,
      });
      _safeNote('desktop-frame', {
        deviceId: session.deviceId, sessionId: session.sessionId, seq, bytes: payload.length, delivered,
      });
      return {
        ok: true,
        statusCode: 200,
        sessionId: session.sessionId,
        session_id: session.sessionId,
        seq,
        bytes: payload.length,
        binaryBytes: binary.length,
        delivered,
        state: session.state,
        width: width || session.width || null,
        height: height || session.height || null,
        session: _publicSession(session),
      };
    } catch (err) {
      stats.errors += 1;
      _safeNote('desktop-frame-error', { message: String((err && err.message) || err).slice(0, 160) });
      return {
        ok: false, statusCode: 500, code: ERROR_CODES.INTERNAL,
        message: '处理桌面帧失败：请重启电脑端设备链路服务后重试',
      };
    }
  }

  function _rejectInput(session, raw, res, meta) {
    stats.inputsRejected += 1;
    if (res.code === ERROR_CODES.CONTROL_RATE_LIMITED) stats.rateLimited += 1;
    const clientSeq = Number(raw && raw.seq);
    const seqForWire = Number.isFinite(clientSeq) && clientSeq > 0 ? Math.floor(clientSeq) : 0;
    const deviceId = session ? session.deviceId : String((meta && meta.deviceId) || (raw && (raw.deviceId || raw.device_id)) || '');
    if (session) {
      session.lastInputError = { code: res.code || ERROR_CODES.CONTROL_BAD_INPUT, message: res.message || '输入被拒绝', at: _nowMs(now) };
      _pushAudit({
        sessionId: session.sessionId, deviceId: session.deviceId, kind: (raw && raw.kind) || 'invalid', seq: seqForWire || null,
        ok: false, code: res.code || ERROR_CODES.CONTROL_BAD_INPUT,
      });
    } else if (deviceId) {
      _pushAudit({
        sessionId: raw && (raw.session_id || raw.sessionId) || null, deviceId, kind: (raw && raw.kind) || 'invalid',
        seq: seqForWire || null, ok: false, code: res.code || ERROR_CODES.CONTROL_BAD_INPUT,
      });
    }
    const sessionForAck = session || {
      sessionId: raw && (raw.session_id || raw.sessionId) || 'unknown',
      deviceId,
    };
    if (deviceId) {
      _sendInputAck(sessionForAck, {
        seq: seqForWire,
        ok: false,
        code: res.code || ERROR_CODES.CONTROL_BAD_INPUT,
        message: res.message || '输入被拒绝',
        state: 'rejected',
        ...(seqForWire > 0 ? { client_seq: seqForWire } : {}),
      }, meta && meta.context);
    }
    _safeNote('desktop-input-reject', {
      deviceId, sessionId: session ? session.sessionId : null, code: res.code || null, kind: raw && raw.kind,
    });
    return res;
  }

  function submitInput(raw = {}, meta = {}) {
    try {
      if (closed) return { ok: false, statusCode: 503, code: ERROR_CODES.INVALID_STATE, message: '桌面投屏服务已关闭' };
      if (!enabled) {
        return _rejectInput(null, raw, {
          ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_DISABLED,
          message: '电脑桌面投屏未启用（CONTROL_DISABLED）：请在电脑端开启桌面投屏后重试',
        }, meta);
      }
      if (!allowInput) {
        return _rejectInput(null, raw, {
          ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_FORBIDDEN,
          message: '电脑端未确认允许反向操控（CONTROL_FORBIDDEN）：请在电脑端开启输入授权（allowInput）后重试',
        }, meta);
      }
      const src = raw && typeof raw === 'object' ? raw : {};
      const ctxDeviceId = meta && meta.deviceId ? String(meta.deviceId) : '';
      const sessionIdRaw = src.session_id !== undefined ? src.session_id : src.sessionId;
      const session = _findSession({ deviceId: ctxDeviceId, sessionId: sessionIdRaw });
      if (!session) {
        return _rejectInput(null, src, {
          ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND,
          message: '没有进行中的桌面镜像会话：请先在手机端点击「开始投屏」',
        }, meta);
      }
      if (ctxDeviceId && session.deviceId && ctxDeviceId !== session.deviceId) {
        return _rejectInput(session, src, {
          ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_FORBIDDEN,
          message: '输入帧的会话不属于当前设备（CONTROL_FORBIDDEN）：请重新开始投屏',
        }, meta);
      }
      if (session.state === 'stopped' || session.state === 'error') {
        return _rejectInput(session, src, {
          ok: false, statusCode: 409, code: ERROR_CODES.INVALID_STATE,
          message: `桌面镜像会话已结束（${session.state}）：请重新开始投屏后再操作`,
        }, meta);
      }
      if (session.role !== 'operator') {
        return _rejectInput(session, src, {
          ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_FORBIDDEN,
          message: '仅 operator 角色可以反向操控桌面（CONTROL_FORBIDDEN）：请以操作者身份重新开始投屏',
        }, meta);
      }
      if (session.allowInput === false) {
        return _rejectInput(session, src, {
          ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_FORBIDDEN,
          message: '本次投屏会话未确认允许反向操控（CONTROL_FORBIDDEN）：请在开始投屏时勾选操控授权',
        }, meta);
      }
      const validated = validateDesktopInput(src, { maxText });
      if (!validated.ok) {
        return _rejectInput(session, src, {
          ok: false, statusCode: 400, code: validated.code, message: validated.message,
        }, meta);
      }
      const t = _nowMs(now);
      const motion = validated.input.kind === 'move' && validated.input.mode === 'relative';
      const bucket = motion ? session.recentMotionAt : session.recentDiscreteAt;
      const rateLimit = motion ? maxMotionPerSec : maxDiscretePerSec;
      for (let i = bucket.length - 1; i >= 0; i -= 1) {
        if (t - bucket[i] < 1000) break;
        bucket.splice(i, 1);
      }
      if (bucket.length >= rateLimit) {
        return _rejectInput(session, src, {
          ok: false,
          statusCode: 429,
          code: ERROR_CODES.CONTROL_RATE_LIMITED,
          message: motion
            ? `触控板移动过快（超过 ${rateLimit}/秒）：已丢弃部分旧移动，请继续拖动`
            : `桌面输入过快（超过 ${rateLimit}/秒）：请稍慢一点后重试`,
          retryAfterMs: 1000 - Math.max(0, t - (bucket[0] || t)),
        }, meta);
      }
      if (session.pendingInputs.size >= maxQueue) {
        return _rejectInput(session, src, {
          ok: false, statusCode: 429, code: ERROR_CODES.CONTROL_RATE_LIMITED,
          message: `桌面输入队列已满（上限 ${maxQueue} 条）：请确认电脑端正在取走输入后重试`,
        }, meta);
      }
      let clientSeq = 0;
      if (src.seq !== undefined && src.seq !== null && src.seq !== '') {
        const n = Number(src.seq);
        if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
          return _rejectInput(session, src, {
            ok: false, statusCode: 400, code: ERROR_CODES.CONTROL_BAD_INPUT,
            message: '输入 seq 必须是非负整数',
          }, meta);
        }
        clientSeq = Math.floor(n);
        if (clientSeq > 0 && clientSeq <= session.lastClientInputSeq) {
          return _rejectInput(session, src, {
            ok: false, statusCode: 409, code: ERROR_CODES.INVALID_STATE,
            message: `输入序号重复或过期（seq=${clientSeq} ≤ 已接收 ${session.lastClientInputSeq}）：请不要重放旧输入`,
          }, meta);
        }
      }
      const seq = clientSeq > 0 ? clientSeq : session.inputSeq + 1;
      session.inputSeq = Math.max(session.inputSeq, seq);
      if (clientSeq > 0) session.lastClientInputSeq = clientSeq;
      bucket.push(t);
      session.lastInputAt = t;
      session.lastActivityAt = t;
      const queueItem = {
        seq,
        sessionId: session.sessionId,
        session_id: session.sessionId,
        kind: validated.input.kind,
        ...validated.input,
        timestamp: t,
        receivedAt: t,
        ...(clientSeq > 0 ? { client_seq: clientSeq } : {}),
        msgId: `desktop-input-${session.sessionId}-${seq}`,
      };
      session.pendingInputs.set(seq, queueItem);
      const auditEntry = {
        sessionId: session.sessionId,
        deviceId: session.deviceId,
        kind: validated.input.kind,
        seq,
        ok: true,
        code: null,
      };
      if (validated.input.x !== undefined) auditEntry.x = validated.input.x;
      if (validated.input.y !== undefined) auditEntry.y = validated.input.y;
      if (validated.input.key !== undefined) auditEntry.key = validated.input.key;
      if (validated.input.text !== undefined) {
        auditEntry.textLength = validated.input.text.length;
        auditEntry.textHash = _sha256Short(validated.input.text);
      }
      _pushAudit(auditEntry);
      stats.inputs += 1;
      stats.inputsQueued += 1;
      const ackSent = _sendInputAck(session, {
        seq,
        ok: true,
        queued: true,
        state: 'queued',
        ...(clientSeq > 0 ? { client_seq: clientSeq } : {}),
      }, meta && meta.context);
      _safeNote('desktop-input', {
        deviceId: session.deviceId, sessionId: session.sessionId, kind: validated.input.kind, seq, queued: true, ackSent,
      });
      return {
        ok: true,
        statusCode: 200,
        sessionId: session.sessionId,
        session_id: session.sessionId,
        seq,
        queued: true,
        ackSent,
        input: { ...queueItem },
      };
    } catch (err) {
      stats.errors += 1;
      _safeNote('desktop-input-error', { message: String((err && err.message) || err).slice(0, 160) });
      return {
        ok: false, statusCode: 500, code: ERROR_CODES.INTERNAL,
        message: '处理桌面输入失败：请稍后重试或重新开始投屏',
      };
    }
  }

  function listInputs(query = {}) {
    try {
      const q = query && typeof query === 'object' ? query : {};
      const sessionId = String(q.session_id !== undefined ? q.session_id : (q.sessionId || '')).trim();
      if (!sessionId) {
        return {
          ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR,
          message: '缺少 session_id：请传入当前桌面镜像会话 ID',
        };
      }
      const session = _findSession({ sessionId });
      if (!session) {
        return {
          ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND,
          message: '桌面镜像会话不存在：请先在手机端开始投屏',
        };
      }
      const afterRaw = q.after_seq !== undefined ? q.after_seq : q.afterSeq;
      const afterSeq = Number.isFinite(Number(afterRaw)) && Number(afterRaw) > 0 ? Math.floor(Number(afterRaw)) : 0;
      const limitRaw = q.limit;
      const limit = Number.isFinite(Number(limitRaw)) && Number(limitRaw) > 0
        ? Math.min(500, Math.floor(Number(limitRaw)))
        : 200;
      const items = Array.from(session.pendingInputs.values())
        .filter((item) => item.seq > afterSeq)
        .sort((a, b) => a.seq - b.seq)
        .slice(0, limit)
        .map((item) => ({ ...item }));
      if (session.state === 'pending' || session.state === 'active') {
        const t = _nowMs(now);
        session.lastInputPollAt = t;
        session.lastActivityAt = t;
      }
      return {
        ok: true,
        statusCode: 200,
        sessionId: session.sessionId,
        session_id: session.sessionId,
        state: session.state,
        after_seq: afterSeq,
        count: items.length,
        pending: session.pendingInputs.size,
        lastSeq: session.inputSeq,
        inputs: items,
      };
    } catch (err) {
      stats.errors += 1;
      return { ok: false, statusCode: 500, code: ERROR_CODES.INTERNAL, message: '读取桌面输入队列失败：请稍后重试' };
    }
  }

  function ackInput(input = {}, meta = {}) {
    try {
      if (closed) return { ok: false, statusCode: 503, code: ERROR_CODES.INVALID_STATE, message: '桌面投屏服务已关闭' };
      const raw = input && typeof input === 'object' ? input : {};
      if (Array.isArray(raw.acks)) {
        const results = raw.acks.map((one) => ackInput({ ...one, session_id: one.session_id || one.sessionId || raw.session_id || raw.sessionId }, meta));
        return { ok: true, statusCode: 200, acked: results.filter((r) => r.acked).length, results };
      }
      const sessionId = String(raw.session_id !== undefined ? raw.session_id : (raw.sessionId || '')).trim();
      const session = _findSession({ deviceId: raw.deviceId || raw.device_id, sessionId });
      if (!session) {
        return {
          ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND,
          message: '桌面镜像会话不存在：无法确认输入回执',
        };
      }
      const seqNum = Number(raw.seq);
      const seq = Number.isFinite(seqNum) && seqNum > 0 ? Math.floor(seqNum) : 0;
      const appliedRaw = Number(raw.last_applied_seq ?? raw.lastAppliedSeq);
      const lastApplied = Number.isFinite(appliedRaw) && appliedRaw > 0 ? Math.floor(appliedRaw) : seq;
      const item = lastApplied > 0 ? session.pendingInputs.get(lastApplied) : null;
      let removedAny = false;
      if (lastApplied > 0) {
        for (const pendingSeq of Array.from(session.pendingInputs.keys())) {
          if (pendingSeq <= lastApplied) {
            session.pendingInputs.delete(pendingSeq);
            removedAny = true;
          }
        }
        session.lastAppliedInputSeq = Math.max(session.lastAppliedInputSeq, lastApplied);
      }
      const cursorX = Number(raw.cursor_x);
      const cursorY = Number(raw.cursor_y);
      const inputRttMs = Number(raw.input_rtt_ms);
      const ok = raw.ok !== false;
      const code = raw.code ? String(raw.code).slice(0, 64) : null;
      const message = raw.message ? String(raw.message).slice(0, 500) : null;
      const t = _nowMs(now);
      if (session.state === 'pending' || session.state === 'active') {
        session.lastInputAckAt = t;
        session.lastActivityAt = t;
      }
      if (!ok) {
        session.lastInputError = { seq, code: code || 'inject_failed', message: message || '电脑端注入输入失败', at: t };
      }
      let sent = false;
      if (item) {
        sent = _sendInputAck(session, {
          seq: lastApplied || seq,
          last_applied_seq: lastApplied || undefined,
          ok,
          state: ok ? 'applied' : 'failed',
          ...(code ? { code } : {}),
          ...(message ? { message } : {}),
          ...(item && item.client_seq !== undefined ? { client_seq: item.client_seq } : {}),
          ...(Number.isFinite(cursorX) ? { cursor_x: cursorX } : {}),
          ...(Number.isFinite(cursorY) ? { cursor_y: cursorY } : {}),
          ...(Number.isFinite(inputRttMs) ? { input_rtt_ms: inputRttMs } : {}),
        }, meta && meta.context);
        stats.acks += 1;
      }
      _pushAudit({
        sessionId: session.sessionId, deviceId: session.deviceId, kind: 'desktop:input:ack', seq,
        ok, matched: Boolean(item), code,
      });
      _safeNote('desktop-input-ack', {
        deviceId: session.deviceId, sessionId: session.sessionId, seq, ok, matched: Boolean(item),
      });
      return {
        ok: true,
        statusCode: 200,
        sessionId: session.sessionId,
        session_id: session.sessionId,
        seq: lastApplied || seq,
        last_applied_seq: lastApplied || undefined,
        acked: removedAny,
        matched: Boolean(item),
        okResult: ok,
        sent,
        pending: session.pendingInputs.size,
      };
    } catch (err) {
      stats.errors += 1;
      return { ok: false, statusCode: 500, code: ERROR_CODES.INTERNAL, message: '确认桌面输入回执失败：请稍后重试' };
    }
  }

  function sweepIdle() {
    if (closed) return [];
    const t = _nowMs(now);
    const ended = [];
    for (const session of Array.from(sessions.values())) {
      if (session.state !== 'pending' && session.state !== 'active') continue;
      const last = Math.max(
        Number(session.lastActivityAt) || 0,
        Number(session.lastFrameAt) || 0,
        Number(session.createdAt) || 0,
      );
      if (last > 0 && t - last > idleStopMs) {
        const res = stopSession({ sessionId: session.sessionId, reason: 'idle_timeout' }, { internal: true });
        if (res && res.stopped) ended.push(session.sessionId);
        _safeNote('desktop-idle-stop', {
          deviceId: session.deviceId, sessionId: session.sessionId, idleMs: t - last, limitMs: idleStopMs,
        });
      }
    }
    return ended;
  }

  function getStatus(query = {}) {
    try {
      const q = query && typeof query === 'object' ? query : {};
      const filterDevice = String(q.deviceId || q.device_id || '');
      const filterSession = String(q.sessionId || q.session_id || '');
      const list = [];
      for (const s of sessions.values()) {
        if (filterDevice && s.deviceId !== filterDevice) continue;
        if (filterSession && s.sessionId !== filterSession) continue;
        list.push(_publicSession(s));
      }
      const activeSessions = list.filter((s) => s.state === 'pending' || s.state === 'active');
      const last = lastSessionId ? _publicSession(sessions.get(lastSessionId)) : (list[list.length - 1] || null);
      let state = 'idle';
      let reason = '';
      if (list.some((s) => s.state === 'active')) {
        state = 'active';
        reason = (list.find((s) => s.state === 'active') || {}).reason || 'streaming';
      } else if (list.some((s) => s.state === 'pending')) {
        state = 'pending';
        reason = (list.find((s) => s.state === 'pending') || {}).reason || 'awaiting_desktop';
      } else if (last && (last.state === 'stopped' || last.state === 'error')) {
        state = last.state;
        reason = last.reason || '';
      }
      const current = activeSessions[0] || (last && (last.state === 'stopped' || last.state === 'error') ? last : null);
      return {
        enabled,
        allowInput,
        allow_input: allowInput,
        maxSessions,
        idleStopMs,
        maxFrameBytes,
        state,
        reason,
        activeCount: activeSessions.length,
        count: list.length,
        active: activeSessions.length,
        session: current,
        current,
        lastSession: last,
        sessions: list,
        auditCount: audit.length,
        stats: { ...stats },
        lastStateChangeAt: lastStateChangeAt || null,
      };
    } catch {
      return {
        enabled, allowInput, allow_input: allowInput, maxSessions, idleStopMs, maxFrameBytes,
        state: 'idle', reason: '', activeCount: 0, count: 0, sessions: [], session: null, auditCount: audit.length, stats: { ...stats },
      };
    }
  }

  function getAudit(limit = 50) {
    const n = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(auditMax, Math.floor(Number(limit)))) : 50;
    return { total: audit.length, entries: audit.slice(-n) };
  }

  function handleFrameAck(raw = {}, meta = {}) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const session = _findSession({
      deviceId: meta && meta.deviceId,
      sessionId: src.session_id || src.sessionId,
    });
    if (!session) return false;
    const received = Number(src.last_received_seq ?? src.lastReceivedSeq);
    const rendered = Number(src.last_rendered_seq ?? src.lastRenderedSeq);
    const dropped = Number(src.dropped);
    const fps = Number(src.rendered_fps ?? src.renderedFps);
    const rtt = Number(src.input_rtt_ms ?? src.inputRttMs);
    if (Number.isFinite(received)) session.lastReceivedSeq = Math.max(session.lastReceivedSeq, Math.floor(received));
    if (Number.isFinite(rendered)) session.lastRenderedSeq = Math.max(session.lastRenderedSeq, Math.floor(rendered));
    if (Number.isFinite(dropped)) session.droppedFrames = Math.max(session.droppedFrames, Math.floor(dropped));
    if (Number.isFinite(fps)) session.renderedFps = Math.max(0, Math.floor(fps));
    if (Number.isFinite(rtt)) session.inputRttMs = Math.max(0, Math.min(10000, Math.floor(rtt)));
    const transport = String(src.transport || '').trim().toLowerCase();
    if (transport === 'lan' || transport === 'relay' || transport === 'direct') session.transport = transport;
    session.lastFrameAckAt = _nowMs(now);
    session.lastActivityAt = session.lastFrameAckAt;
    stats.frameAcks += 1;
    return true;
  }

  function handleFrame(context, msg) {
    if (closed || !context || !context.deviceId || !msg || typeof msg.type !== 'string') return false;
    try {
      const deviceId = String(context.deviceId);
      const type = msg.type;
      if (type === FRAME_TYPES.DESKTOP_START) {
        const res = startSession({ ...msg, deviceId }, { deviceId, source: 'phone', context });
        if (!res.ok) {
          _sendErrorReply(context, msg, res.code, res.message);
        }
        return true;
      }
      if (type === FRAME_TYPES.DESKTOP_STOP) {
        const res = stopSession({
          sessionId: msg.session_id || msg.sessionId,
          reason: msg.reason || 'phone_stop',
          code: msg.code,
          message: msg.message,
        }, { deviceId, context });
        if (!res.ok) _sendErrorReply(context, msg, res.code, res.message);
        return true;
      }
      if (type === FRAME_TYPES.DESKTOP_INPUT) {
        submitInput(msg, { deviceId, context });
        return true;
      }
      if (type === FRAME_TYPES.DESKTOP_FRAME_ACK) {
        handleFrameAck(msg, { deviceId, context });
        return true;
      }
      if (type === FRAME_TYPES.DESKTOP_STATE) {
        const session = _findSession({ deviceId, sessionId: msg.session_id || msg.sessionId });
        if (session && (msg.state === 'error' || msg.state === 'stopped')) {
          const isErr = msg.state === 'error';
          stopSession({
            sessionId: session.sessionId,
            state: isErr ? 'error' : 'stopped',
            reason: msg.reason || (isErr ? 'phone_error' : 'phone_stop'),
            code: msg.code,
            message: msg.message,
          }, { deviceId, context });
        }
        return true;
      }
      if (type === FRAME_TYPES.DESKTOP_INPUT_ACK) return true;
      return false;
    } catch (err) {
      stats.errors += 1;
      _safeNote('desktop-frame-error', {
        deviceId: context && context.deviceId, type: msg && msg.type,
        message: String((err && err.message) || err).slice(0, 160),
      });
      return true;
    }
  }

  function onDeviceDisconnected(deviceId) {
    if (!deviceId) return null;
    const session = _findSession({ deviceId: String(deviceId) });
    if (!session || (session.state !== 'pending' && session.state !== 'active')) return null;
    _markEnded(session, 'stopped', 'device_disconnected', ERROR_CODES.DEVICE_NOT_CONNECTED, '手机链路断开，桌面投屏已停止');
    _sendState(session, { reason: 'device_disconnected', code: ERROR_CODES.DEVICE_NOT_CONNECTED, message: '手机链路断开，桌面投屏已停止' });
    _pushAudit({ sessionId: session.sessionId, deviceId: session.deviceId, kind: 'desktop:stop', ok: false, reason: 'device_disconnected' });
    _safeNote('desktop-stop', { deviceId: session.deviceId, sessionId: session.sessionId, reason: 'device_disconnected' });
    return session.sessionId;
  }

  function handleAdmin(req = {}) {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      const pathname = String(req.pathname || '/');
      const search = req.searchParams || new URLSearchParams();
      if (pathname === '/desktop/start' && method === 'POST') {
        const body = _coerceBody(req.body);
        const merged = {
          ...body,
          device_id: body.device_id || body.deviceId || _searchParam(search, 'device_id', 'deviceId') || undefined,
          session_id: body.session_id || body.sessionId || _searchParam(search, 'session_id', 'sessionId') || undefined,
        };
        const res = startSession(merged, { source: 'admin' });
        return { status: res.statusCode || 200, body: res };
      }
      if (pathname === '/desktop/stop' && method === 'POST') {
        const body = _coerceBody(req.body);
        const merged = {
          ...body,
          session_id: body.session_id || body.sessionId || _searchParam(search, 'session_id', 'sessionId') || undefined,
          device_id: body.device_id || body.deviceId || _searchParam(search, 'device_id', 'deviceId') || undefined,
        };
        const res = stopSession(merged, { source: 'admin' });
        return { status: res.statusCode || 200, body: res };
      }
      if (pathname === '/desktop/frame' && method === 'POST') {
        let body = req.body;
        let payloadInput;
        if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
          payloadInput = {
            session_id: _searchParam(search, 'session_id', 'sessionId') || undefined,
            seq: _searchParam(search, 'seq') || undefined,
            payload: Buffer.isBuffer(body) ? body : Buffer.from(body),
            width: _searchParam(search, 'width') || undefined,
            height: _searchParam(search, 'height') || undefined,
            format: _searchParam(search, 'format') || undefined,
            timestamp: _searchParam(search, 'timestamp', 'ts') || undefined,
          };
        } else {
          const obj = _coerceBody(body);
          payloadInput = {
            ...obj,
            session_id: obj.session_id || obj.sessionId || _searchParam(search, 'session_id', 'sessionId') || undefined,
            seq: obj.seq !== undefined ? obj.seq : (_searchParam(search, 'seq') || undefined),
          };
        }
        const res = ingestFrame(payloadInput, { source: 'admin' });
        return { status: res.statusCode || 200, body: res };
      }
      if (pathname === '/desktop/status' && method === 'GET') {
        const status = getStatus({
          session_id: _searchParam(search, 'session_id', 'sessionId'),
          device_id: _searchParam(search, 'device_id', 'deviceId'),
        });
        return { status: 200, body: { ok: true, ...status } };
      }
      if (pathname === '/desktop/inputs' && method === 'GET') {
        const res = listInputs({
          session_id: _searchParam(search, 'session_id', 'sessionId'),
          after_seq: _searchParam(search, 'after_seq', 'afterSeq'),
          limit: _searchParam(search, 'limit'),
        });
        return { status: res.statusCode || 200, body: res };
      }
      if (pathname === '/desktop/input-ack' && method === 'POST') {
        const body = _coerceBody(req.body);
        const merged = {
          ...body,
          session_id: body.session_id || body.sessionId || _searchParam(search, 'session_id', 'sessionId') || undefined,
        };
        const res = ackInput(merged, { source: 'admin' });
        return { status: res.statusCode || 200, body: res };
      }
      if (pathname === '/desktop/audit' && method === 'GET') {
        const limit = _searchParam(search, 'limit');
        return { status: 200, body: { ok: true, ...getAudit(limit || 50) } };
      }
      return null;
    } catch (err) {
      stats.errors += 1;
      _safeNote('desktop-admin-error', { message: String((err && err.message) || err).slice(0, 160) });
      return {
        status: 500,
        body: { ok: false, code: ERROR_CODES.INTERNAL, message: '桌面投屏管理请求处理失败：请重启电脑端设备链路服务后重试' },
      };
    }
  }

  function close() {
    if (closed) return;
    closed = true;
    if (idleTimer !== null) {
      try { clearIntervalImpl(idleTimer); } catch { /* noop */ }
      idleTimer = null;
    }
    for (const session of sessions.values()) {
      if (session.state === 'pending' || session.state === 'active') {
        try {
          _notify(session.deviceId, {
            type: FRAME_TYPES.DESKTOP_STOP,
            protocol: PROTOCOL_VERSION,
            session_id: session.sessionId,
            reason: 'server_closed',
            msg_id: `desktop-stop-${session.sessionId}-close`,
            timestamp: _nowMs(now),
          });
        } catch { /* best effort */ }
        session.state = 'stopped';
        session.reason = 'server_closed';
        session.stoppedAt = _nowMs(now);
        session.pendingInputs.clear();
      }
    }
    sessions.clear();
    deviceActive.clear();
  }

  return {
    startSession,
    stopSession,
    markSessionError,
    ingestFrame,
    submitInput,
    listInputs,
    ackInput,
    handleFrame,
    onDeviceDisconnected,
    onDeviceConnected: () => {},
    sweepIdle,
    getStatus,
    getAudit,
    handleAdmin,
    adminHandler: handleAdmin,
    close,
    isEnabled: () => enabled,
    isInputAllowed: () => allowInput,
    _sessions: sessions,
  };
}

/**
 * Register desktop:* JSON frame handlers on the feature router. Accepts both
 * (router, service) and (service, router) call orders; returns an unregister
 * function that only removes handlers it installed.
 */
function registerDesktopHandlers(argA, argB, argC) {
  let router = null;
  let service = null;
  for (const arg of [argA, argB, argC]) {
    if (!arg || typeof arg !== 'object') continue;
    if (!router && typeof arg.registerHandler === 'function') router = arg;
    if (!service && typeof arg.handleFrame === 'function') service = arg;
  }
  if (!router) {
    try { router = require('./deviceLinkFeatureRouter'); } catch { router = null; }
  }
  if (!router || !service) return () => {};
  const targetRouter = router;
  const handler = (context, msg) => {
    try {
      const result = service.handleFrame(context, msg);
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } catch { /* service is fail-soft */ }
  };
  const types = [
    FRAME_TYPES.DESKTOP_START,
    FRAME_TYPES.DESKTOP_STOP,
    FRAME_TYPES.DESKTOP_INPUT,
    FRAME_TYPES.DESKTOP_STATE,
    FRAME_TYPES.DESKTOP_FRAME_ACK,
    FRAME_TYPES.DESKTOP_INPUT_ACK,
  ];
  for (const type of types) {
    try { targetRouter.registerHandler(type, handler); } catch { /* noop */ }
  }
  return function unregister() {
    try {
      if (typeof targetRouter.getHandler !== 'function') return;
      for (const type of types) {
        if (targetRouter.getHandler(type) === handler && typeof targetRouter.unregisterHandler === 'function') {
          targetRouter.unregisterHandler(type);
        }
      }
    } catch { /* router may already be reset */ }
  };
}

/** Build a standalone adminHandler bound to a service (module-level helper). */
function createDesktopAdminHandler(service) {
  if (!service || typeof service.adminHandler !== 'function') {
    return () => null;
  }
  return (req) => {
    try {
      return service.adminHandler(req);
    } catch {
      return {
        status: 500,
        body: { ok: false, code: ERROR_CODES.INTERNAL, message: '桌面投屏管理请求处理失败：请重启电脑端设备链路服务后重试' },
      };
    }
  };
}

// Exposed so callers that need to parse a raw KHYB frame from tests/other
// transports do not depend on the contract module separately.
function parseDesktopBinaryFrame(buffer) {
  return parseBinaryFrame(buffer);
}

module.exports = {
  PROTOCOL_VERSION,
  DESKTOP_STATES,
  DESKTOP_INPUT_KINDS,
  DESKTOP_ROLES,
  DEFAULT_IDLE_STOP_MS,
  DEFAULT_MAX_SESSIONS,
  DEFAULT_QUALITY,
  normalizeDesktopStart,
  validateDesktopInput,
  createDeviceDesktopMirrorService,
  registerDesktopHandlers,
  createDesktopAdminHandler,
  desktopAdminHandler: createDesktopAdminHandler,
  parseDesktopBinaryFrame,
};
