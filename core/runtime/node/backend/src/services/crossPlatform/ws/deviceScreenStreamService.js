'use strict';

/**
 * deviceScreenStreamService.js — F-07 手机屏幕实时串流（PC 侧会话与帧汇聚）。
 *
 * 电脑端是观看方，发起 screen:start、收手机的 KHYB 二进制帧，并把最新帧
 * 分发给本机 viewer（Web 查看器 / 桌面端）。会话按 deviceId 唯一；没有观看者
 * 超过 5s 自动发 screen:stop（清单 F-07 的硬要求）。手机侧也以 PC 的周期
 * screen:ack 作为「有人看」的证据，两边都停得住。
 *
 * 二进制帧编码真源在 @khy/core/contracts：magic KHYB + 16 字节头；payload
 * 直接是 JPEG 或 H.264 字节，不走 JSON/base64 控制面（清单 F-07 开发点 2）。
 */

const crypto = require('crypto');
const {
  FRAME_TYPES, LIMITS, ERROR_CODES, BINARY_FRAME, parseBinaryFrame, encodeBinaryFrame,
} = require('@khy/core/contracts');

const PROTOCOL_VERSION = 2;

function _clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/** 把 screen:start 的请求参数收敛到契约上限内；纯函数，便于两边镜像测试。 */
function normalizeScreenStart(input = {}) {
  const raw = input && typeof input === 'object' ? input : {};
  const formatRaw = String(raw.format || 'mjpeg').toLowerCase();
  const format = formatRaw === 'h264' ? 'h264' : 'mjpeg';
  const width = _clampInt(raw.width, 160, 1920, 0);
  const height = _clampInt(raw.height, 160, 1920, 0);
  let longSide = Math.max(width, height);
  let w = width;
  let h = height;
  if (!w || !h) {
    const requested = _clampInt(raw.max_long_side || raw.long_side, 480, LIMITS.SCREEN_MAX_LONG_SIDE, LIMITS.SCREEN_DEFAULT_LONG_SIDE);
    longSide = requested;
    w = 0;
    h = 0;
  } else if (longSide > LIMITS.SCREEN_MAX_LONG_SIDE) {
    const scale = LIMITS.SCREEN_MAX_LONG_SIDE / longSide;
    w = Math.max(160, Math.round(w * scale));
    h = Math.max(160, Math.round(h * scale));
    longSide = Math.max(w, h);
  }
  const fpsDefault = format === 'h264' ? Math.min(LIMITS.SCREEN_DEFAULT_FPS, LIMITS.SCREEN_H264_MAX_FPS) : LIMITS.SCREEN_DEFAULT_FPS;
  const fps = _clampInt(raw.fps, LIMITS.SCREEN_MIN_FPS, format === 'h264' ? Math.min(LIMITS.SCREEN_MAX_FPS, LIMITS.SCREEN_H264_MAX_FPS) : LIMITS.SCREEN_MAX_FPS, fpsDefault);
  const quality = _clampInt(raw.quality, LIMITS.SCREEN_MIN_QUALITY, LIMITS.SCREEN_MAX_QUALITY, LIMITS.SCREEN_DEFAULT_QUALITY);
  const bitrate = _clampInt(raw.bitrate, 150000, LIMITS.SCREEN_MAX_BITRATE, LIMITS.SCREEN_DEFAULT_BITRATE);
  return {
    format,
    width: w,
    height: h,
    longSide,
    fps,
    quality,
    bitrate,
  };
}

/** 帧费率/自适应降档：当最近窗口内帧率超出目标或排队拥塞时给出下一个档位。 */
function adaptScreenProfile(current, stats = {}) {
  const c = normalizeScreenStart(current || {});
  const dropped = Number(stats.dropped) || 0;
  const measuredFps = Number(stats.measuredFps);
  let fps = c.fps;
  let quality = c.quality;
  if (dropped > 0 || (Number.isFinite(measuredFps) && measuredFps > c.fps * 1.2)) {
    fps = Math.max(LIMITS.SCREEN_MIN_FPS, Math.floor(c.fps * 0.75));
    quality = Math.max(LIMITS.SCREEN_MIN_QUALITY, quality - 10);
  } else if (Number.isFinite(measuredFps) && measuredFps < c.fps * 0.6 && stats.stable) {
    fps = Math.min(LIMITS.SCREEN_MAX_FPS, c.fps + 1);
    quality = Math.min(LIMITS.SCREEN_MAX_QUALITY, quality + 5);
  }
  return { ...c, fps, quality };
}

function createDeviceScreenStreamService(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const idleStopMs = Number(opts.sessionIdleMs) > 0 ? Number(opts.sessionIdleMs) : LIMITS.SCREEN_IDLE_STOP_MS;
  const maxFrameBytes = Number(opts.maxFrameBytes) > 0 ? Number(opts.maxFrameBytes) : LIMITS.SCREEN_MAX_FRAME_BYTES;
  const sendFrame = typeof opts.sendFrame === 'function' ? opts.sendFrame : () => false;
  const note = typeof opts.note === 'function' ? opts.note : () => {};
  const enabled = opts.enabled !== false;
  const maxSessions = Number(opts.maxSessions) > 0 ? Number(opts.maxSessions) : 8;

  const sessions = new Map(); // sessionId -> session
  const deviceActive = new Map(); // deviceId -> sessionId
  const subscribers = new Set();
  let sessionSeq = 0;
  let closed = false;

  function _emitState(session, state, extra = {}) {
    const payload = {
      type: 'state',
      session_id: session.sessionId,
      deviceId: session.deviceId,
      state,
      format: session.format,
      width: session.width || null,
      height: session.height || null,
      fps: session.fps,
      timestamp: now(),
      ...extra,
    };
    for (const sink of Array.from(subscribers)) {
      try { sink(payload); } catch { /* one bad viewer must not break others */ }
    }
    note('screen-state', { deviceId: session.deviceId, sessionId: session.sessionId, state, ...extra });
  }

  function _clearIdleTimer(session) {
    if (session && session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  function _scheduleIdleStop(session) {
    _clearIdleTimer(session);
    if (!session || session.viewers.size > 0 || session.state !== 'streaming') return;
    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (!session || session.viewers.size > 0 || session.state !== 'streaming') return;
      stopSession({ deviceId: session.deviceId, sessionId: session.sessionId, reason: 'no_viewer' });
    }, idleStopMs);
    if (typeof session.idleTimer.unref === 'function') session.idleTimer.unref();
  }

  function _findSession({ deviceId, sessionId }) {
    if (sessionId && sessions.has(String(sessionId))) return sessions.get(String(sessionId));
    if (deviceId && deviceActive.has(String(deviceId))) {
      const id = deviceActive.get(String(deviceId));
      const s = sessions.get(id);
      if (s) return s;
    }
    return null;
  }

  function _markStopped(session, reason, code, message) {
    _clearIdleTimer(session);
    session.state = 'stopped';
    session.stopReason = reason || 'stopped';
    session.stoppedAt = now();
    if (session.deviceId && deviceActive.get(session.deviceId) === session.sessionId) {
      deviceActive.delete(session.deviceId);
    }
    _emitState(session, 'stopped', { reason: session.stopReason, ...(code ? { code } : {}), ...(message ? { message } : {}) });
  }

  function startSession(input = {}) {
    if (closed) return { ok: false, statusCode: 503, code: ERROR_CODES.INVALID_STATE, message: '串流服务已关闭' };
    if (!enabled) {
      return {
        ok: false, statusCode: 403, code: ERROR_CODES.SCREEN_UNAVAILABLE,
        message: '手机屏幕串流未启用（SCREEN_UNAVAILABLE）：请确认 KHY_DEVICE_LINK_SCREEN 未被关闭并重启设备链路服务',
      };
    }
    const deviceId = String(input.deviceId || input.device_id || '').trim();
    if (!deviceId) {
      return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: '缺少 deviceId：请选择要查看的手机设备' };
    }
    const profile = normalizeScreenStart(input);
    const requestedViewer = input.viewerId ? String(input.viewerId) : '';
    const existing = _findSession({ deviceId });
    if (existing && existing.state === 'streaming' && existing.format === profile.format) {
      if (requestedViewer && !existing.viewers.has(requestedViewer)) existing.viewers.add(requestedViewer);
      _clearIdleTimer(existing);
      return { ok: true, statusCode: 200, session: _publicSession(existing), reused: true };
    }
    if (existing && existing.state !== 'stopped') {
      stopSession({ deviceId, sessionId: existing.sessionId, reason: 'replaced' });
    }
    if (sessions.size >= maxSessions) {
      // 清掉最老的已停止会话
      for (const [id, s] of sessions) {
        if (s.state === 'stopped') { sessions.delete(id); break; }
      }
      if (sessions.size >= maxSessions) {
        return { ok: false, statusCode: 429, code: ERROR_CODES.SCREEN_BUSY, message: `串流会话过多（上限 ${maxSessions}）：请先停止一个会话后重试` };
      }
    }
    const sessionId = String(input.session_id || input.sessionId || '').trim()
      || `scr-${crypto.randomUUID().slice(0, 12)}`;
    const session = {
      sessionId,
      deviceId,
      format: profile.format,
      width: profile.width || null,
      height: profile.height || null,
      longSide: profile.longSide,
      fps: profile.fps,
      quality: profile.quality,
      bitrate: profile.bitrate,
      state: 'starting',
      viewers: new Set(requestedViewer ? [requestedViewer] : []),
      createdAt: now(),
      startedAt: 0,
      lastFrameAt: 0,
      lastAckAt: 0,
      lastState: null,
      lastEncoder: null,
      rotation: null,
      seq: -1,
      frames: 0,
      bytes: 0,
      droppedFrames: 0,
      idleTimer: null,
      stopReason: null,
      error: null,
    };
    sessions.set(sessionId, session);
    deviceActive.set(deviceId, sessionId);
    sessionSeq += 1;
    const sent = sendFrame(deviceId, {
      type: FRAME_TYPES.SCREEN_START,
      protocol: PROTOCOL_VERSION,
      session_id: sessionId,
      format: profile.format,
      width: profile.width || undefined,
      height: profile.height || undefined,
      fps: profile.fps,
      quality: profile.quality,
      bitrate: profile.bitrate,
      viewer_id: requestedViewer || undefined,
      msg_id: `screen-start-${sessionSeq}`,
      timestamp: now(),
    });
    if (!sent) {
      sessions.delete(sessionId);
      deviceActive.delete(deviceId);
      return { ok: false, statusCode: 404, code: ERROR_CODES.DEVICE_NOT_CONNECTED, message: '目标手机不在线：请确认手机已配对并连上设备链路后重试' };
    }
    note('screen-start', { deviceId, sessionId, format: profile.format, fps: profile.fps });
    return { ok: true, statusCode: 200, session: _publicSession(session) };
  }

  function stopSession(input = {}) {
    const session = _findSession({ deviceId: input.deviceId || input.device_id, sessionId: input.sessionId || input.session_id });
    if (!session) return { ok: true, statusCode: 200, stopped: false, message: '没有可停止的串流会话' };
    const reason = String(input.reason || 'stopped');
    _markStopped(session, reason);
    try {
      sendFrame(session.deviceId, {
        type: FRAME_TYPES.SCREEN_STOP,
        protocol: PROTOCOL_VERSION,
        session_id: session.sessionId,
        reason,
        msg_id: `screen-stop-${crypto.randomUUID().slice(0, 8)}`,
        timestamp: now(),
      });
    } catch { /* best effort */ }
    note('screen-stop', { deviceId: session.deviceId, sessionId: session.sessionId, reason });
    return { ok: true, statusCode: 200, stopped: true, sessionId: session.sessionId };
  }

  function addViewer({ sessionId, deviceId, viewerId }) {
    const session = _findSession({ sessionId, deviceId });
    if (!session) return { ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND, message: '串流会话不存在：请先发送 screen:start 开始查看' };
    if (viewerId) session.viewers.add(String(viewerId));
    _clearIdleTimer(session);
    return { ok: true, statusCode: 200, session: _publicSession(session) };
  }

  function removeViewer({ sessionId, deviceId, viewerId }) {
    const session = _findSession({ sessionId, deviceId });
    if (!session) return { ok: true, statusCode: 200 };
    if (viewerId) session.viewers.delete(String(viewerId));
    else session.viewers.clear();
    if (session.viewers.size === 0) _scheduleIdleStop(session);
    return { ok: true, statusCode: 200, session: _publicSession(session) };
  }

  function _ingestFrame(session, { kind, seq, ts32, payload }) {
    if (!session || session.state === 'stopped') return false;
    if (!payload || payload.length === 0) return false;
    if (payload.length > maxFrameBytes) {
      session.error = { code: ERROR_CODES.SCREEN_FRAME_TOO_LARGE, message: `帧大小 ${payload.length} 超过上限 ${maxFrameBytes}` };
      note('screen-frame-too-large', { deviceId: session.deviceId, sessionId: session.sessionId, bytes: payload.length });
      return false;
    }
    if (session.seq >= 0 && Number(seq) <= session.seq) {
      session.droppedFrames += 1;
      return false;
    }
    session.seq = Number(seq) || 0;
    session.lastFrameAt = now();
    if (!session.startedAt) session.startedAt = session.lastFrameAt;
    session.frames += 1;
    session.bytes += payload.length;
    session.lastFrame = { kind, seq: session.seq, ts32, payload: Buffer.from(payload) };
    if (session.state === 'starting') {
      session.state = 'streaming';
      _emitState(session, 'streaming', { seq: session.seq });
    }
    const event = {
      type: 'frame',
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      format: session.format,
      kind,
      seq: session.seq,
      ts32,
      payload: Buffer.from(payload),
      binary: encodeBinaryFrame(kind, session.seq, ts32, payload),
    };
    let delivered = 0;
    for (const sink of Array.from(subscribers)) {
      try { sink(event); delivered += 1; } catch { /* keep serving */ }
    }
    // PC → phone keepalive: 手机以收到 screen:ack 作为「还有观看者」的证据。
    if (delivered > 0 && session.lastFrameAt - session.lastAckAt >= 1000) {
      session.lastAckAt = session.lastFrameAt;
      try {
        sendFrame(session.deviceId, {
          type: FRAME_TYPES.SCREEN_ACK,
          protocol: PROTOCOL_VERSION,
          session_id: session.sessionId,
          seq: session.seq,
          rtt_ms: 0,
          msg_id: `screen-ack-${session.sessionId}-${session.seq}`,
        });
      } catch { /* phone may have gone away */ }
    }
    return true;
  }

  function handleBinaryFrame(context, buffer) {
    if (closed || !enabled || !context || !context.deviceId) return false;
    const parsed = parseBinaryFrame(buffer);
    if (!parsed.ok) {
      note('screen-binary-invalid', { deviceId: context.deviceId, code: parsed.code });
      return false;
    }
    const session = _findSession({ deviceId: context.deviceId });
    if (!session) return false;
    if (parsed.kind === BINARY_FRAME.KINDS.SCREEN_MJPEG && session.format !== 'mjpeg') return false;
    if ((parsed.kind === BINARY_FRAME.KINDS.SCREEN_H264_KEY || parsed.kind === BINARY_FRAME.KINDS.SCREEN_H264_DELTA)
      && session.format !== 'h264') return false;
    return _ingestFrame(session, {
      kind: parsed.kind, seq: parsed.seq, ts32: parsed.ts32, payload: parsed.payload,
    });
  }

  function handleFrame(context, msg) {
    if (closed || !enabled || !context || !context.deviceId || !msg || typeof msg.type !== 'string') return false;
    const deviceId = String(context.deviceId);
    if (msg.type === FRAME_TYPES.SCREEN_STATE) {
      const session = _findSession({ deviceId, sessionId: msg.session_id });
      if (!session) return true;
      session.lastState = String(msg.state || '');
      if (msg.format) session.format = String(msg.format) === 'h264' ? 'h264' : 'mjpeg';
      if (Number(msg.width) > 0) session.width = Number(msg.width);
      if (Number(msg.height) > 0) session.height = Number(msg.height);
      if (Number(msg.fps) > 0) session.fps = Number(msg.fps);
      if (msg.rotation !== undefined) session.rotation = msg.rotation;
      if (msg.encoder) session.lastEncoder = String(msg.encoder);
      if (session.lastState === 'started' || session.lastState === 'streaming') {
        if (session.state === 'starting') session.state = 'streaming';
        _emitState(session, 'streaming', { encoder: session.lastEncoder, rotation: session.rotation });
      } else if (session.lastState === 'stopped' || session.lastState === 'error'
        || session.lastState === 'locked' || session.lastState === 'background') {
        session.error = session.lastState === 'error' ? { code: msg.code || ERROR_CODES.SCREEN_UNAVAILABLE, message: msg.message || '手机屏幕采集失败' } : null;
        _markStopped(session, session.lastState, msg.code, msg.message);
      }
      return true;
    }
    if (msg.type === FRAME_TYPES.SCREEN_FRAME) {
      const session = _findSession({ deviceId, sessionId: msg.session_id });
      if (!session) return true;
      const b64 = String(msg.data_b64 || '');
      if (!b64 || b64.length > Math.ceil(maxFrameBytes * 4 / 3) + 16) return true;
      let payload;
      try { payload = Buffer.from(b64, 'base64'); } catch { return true; }
      const format = String(msg.format || session.format);
      const kind = format === 'h264'
        ? (msg.key === false ? BINARY_FRAME.KINDS.SCREEN_H264_DELTA : BINARY_FRAME.KINDS.SCREEN_H264_KEY)
        : BINARY_FRAME.KINDS.SCREEN_MJPEG;
      _ingestFrame(session, { kind, seq: Number(msg.seq) || 0, ts32: Number(msg.timestamp || now()) & 0xffffffff, payload });
      return true;
    }
    if (msg.type === FRAME_TYPES.SCREEN_ACK) return true;
    return false;
  }

  function subscribe(sink) {
    if (typeof sink !== 'function') return () => {};
    subscribers.add(sink);
    return () => subscribers.delete(sink);
  }

  function onDeviceDisconnected(deviceId) {
    if (!deviceId) return;
    const session = _findSession({ deviceId });
    if (!session) return;
    _clearIdleTimer(session);
    _markStopped(session, 'device_disconnected');
  }

  function _publicSession(session) {
    return {
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      format: session.format,
      width: session.width,
      height: session.height,
      fps: session.fps,
      quality: session.quality,
      bitrate: session.bitrate,
      state: session.state,
      viewers: Array.from(session.viewers),
      frames: session.frames,
      bytes: session.bytes,
      seq: session.seq,
      rotation: session.rotation,
      encoder: session.lastEncoder,
      lastFrameAt: session.lastFrameAt || null,
      createdAt: session.createdAt,
      error: session.error,
      stopReason: session.stopReason,
    };
  }

  function getSummary() {
    const list = [];
    for (const session of sessions.values()) list.push(_publicSession(session));
    return {
      count: list.length,
      active: list.filter((s) => s.state === 'streaming' || s.state === 'starting').length,
      sessions: list,
    };
  }

  function getSession(input) {
    let session = _findSession({ deviceId: input && (input.deviceId || input.device_id), sessionId: input && (input.sessionId || input.session_id) });
    if (!session && input && (input.deviceId || input.device_id)) {
      const wanted = String(input.deviceId || input.device_id);
      for (const s of sessions.values()) {
        if (s.deviceId === wanted && (!session || s.createdAt >= session.createdAt)) session = s;
      }
    }
    if (!session) return null;
    const latest = session.seq >= 0 ? {
      seq: session.seq,
      bytes: session.frames > 0 ? session.bytes / session.frames : 0,
      timestamp: session.lastFrameAt,
    } : null;
    return { ..._publicSession(session), latest };
  }

  function latestFrame(input = {}) {
    const session = _findSession({ deviceId: input.deviceId || input.device_id, sessionId: input.sessionId || input.session_id });
    if (!session) return null;
    const frame = session.lastFrame && session.lastFrame.payload
      ? {
        data_b64: Buffer.from(session.lastFrame.payload).toString('base64'),
        kind: session.lastFrame.kind,
        seq: session.lastFrame.seq,
        timestamp: session.lastFrame.ts32,
        format: session.format,
        binary: encodeBinaryFrame(session.lastFrame.kind, session.lastFrame.seq, session.lastFrame.ts32, session.lastFrame.payload),
      }
      : null;
    return frame ? { sessionId: session.sessionId, deviceId: session.deviceId, frame } : null;
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const session of sessions.values()) {
      _clearIdleTimer(session);
    }
    sessions.clear();
    deviceActive.clear();
    subscribers.clear();
  }

  function handleAdmin(req = {}) {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = String(req.pathname || '/');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const search = req.searchParams || new URLSearchParams();
    if (pathname === '/screen/start' && method === 'POST') {
      const res = startSession(body);
      return { status: res.statusCode || 200, body: res };
    }
    if (pathname === '/screen/stop' && method === 'POST') {
      const res = stopSession(body);
      return { status: res.statusCode || 200, body: res };
    }
    if (pathname === '/screen/viewer/join' && method === 'POST') {
      const res = addViewer({ deviceId: body.deviceId, sessionId: body.sessionId, viewerId: body.viewerId });
      return { status: res.statusCode || 200, body: res };
    }
    if (pathname === '/screen/viewer/leave' && method === 'POST') {
      const res = removeViewer({ deviceId: body.deviceId, sessionId: body.sessionId, viewerId: body.viewerId });
      return { status: res.statusCode || 200, body: res };
    }
    if (pathname === '/screen/status' && method === 'GET') {
      const deviceId = String(search.get('deviceId') || search.get('device_id') || '');
      const session = deviceId ? getSession({ deviceId }) : null;
      return { status: 200, body: { ok: true, ...getSummary(), activeSession: session } };
    }
    if (pathname === '/screen/latest' && method === 'GET') {
      const deviceId = String(search.get('deviceId') || search.get('device_id') || '');
      const sessionId = String(search.get('sessionId') || search.get('session_id') || '');
      const latest = latestFrame({ deviceId, sessionId });
      return latest
        ? { status: 200, body: { ok: true, ...latest } }
        : { status: 404, body: { ok: false, code: ERROR_CODES.NOT_FOUND, message: '当前没有可用屏幕帧：请先开始查看手机屏幕' } };
    }
    return null;
  }

  return {
    startSession,
    stopSession,
    addViewer,
    removeViewer,
    handleBinaryFrame,
    handleFrame,
    subscribe,
    onDeviceDisconnected,
    onDeviceConnected: () => {},
    getSummary,
    getSession,
    latestFrame,
    handleAdmin,
    close,
    _sessions: sessions,
  };
}

module.exports = {
  normalizeScreenStart,
  adaptScreenProfile,
  createDeviceScreenStreamService,
};
