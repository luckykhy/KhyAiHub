'use strict';

/**
 * deviceRemoteControlService.js — F-08 电脑反向控制手机（PC 侧控制会话与指令入口）。
 *
 * 职责边界：
 *  - 只允许 operator 角色发起控制与输入（viewer 只能看屏幕，不能点）；
 *  - 开控制默认关闭（opts.enabled 来自 KHY_DEVICE_LINK_CONTROL），需要显式开启；
 *  - 输入按 session 限流（默认 60/s，抗指令风暴），坐标必须是归一化 0..1，
 *    手机侧再用自己的 screen_metrics 映射到真实像素，旋转后坐标更稳；
 *  - 每次输入写审计（内存环形，默认 500 条），不记录敏感正文，只记长度/摘要；
 *  - 帧走设备链路 `remote:control:*` / `remote:input*`，不另开未鉴权端口。
 */

const crypto = require('crypto');
const { FRAME_TYPES, LIMITS, ERROR_CODES } = require('@khy/core/contracts');

const PROTOCOL_VERSION = 2;

const INPUT_KINDS = Object.freeze(new Set([
  'tap', 'click', 'longpress', 'swipe', 'scroll', 'move', 'key', 'text', 'back', 'home', 'recents',
]));

const ALLOWED_KEYS = Object.freeze(new Set([
  'back', 'home', 'recents', 'enter', 'delete', 'tab', 'escape', 'up', 'down', 'left', 'right',
  'volume_up', 'volume_down', 'power',
]));

function _sha256Short(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

function _isUnitNumber(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 && n <= 1;
}

/**
 * Validate and normalize one remote input payload. Returns `{ok, input}` or
 * `{ok:false, code, message}`; pure so phone/PC can mirror the same rules.
 */
function validateRemoteInput(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const kind = String(src.kind || '').trim().toLowerCase();
  if (!INPUT_KINDS.has(kind)) {
    return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: `不支持的输入类型「${kind || '空'}」：可用 tap/click/longpress/swipe/scroll/key/text/back/home/recents/move` };
  }
  const out = { kind };
  if (kind === 'tap' || kind === 'click' || kind === 'longpress' || kind === 'move') {
    if (!_isUnitNumber(src.x) || !_isUnitNumber(src.y)) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: `输入 ${kind} 缺少 0..1 归一化坐标 (x,y)` };
    }
    out.x = Number(src.x);
    out.y = Number(src.y);
    if (kind === 'longpress') {
      const d = Number(src.duration_ms);
      out.duration_ms = Number.isFinite(d) ? Math.max(100, Math.min(5000, Math.round(d))) : 600;
    }
    return { ok: true, input: out };
  }
  if (kind === 'swipe') {
    for (const k of ['x', 'y', 'x2', 'y2']) {
      if (!_isUnitNumber(src[k])) {
        return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: `输入 swipe 缺少 0..1 归一化坐标字段 ${k}` };
      }
      out[k] = Number(src[k]);
    }
    const d = Number(src.duration_ms);
    out.duration_ms = Number.isFinite(d) ? Math.max(50, Math.min(5000, Math.round(d))) : 300;
    return { ok: true, input: out };
  }
  if (kind === 'scroll') {
    if (!_isUnitNumber(src.x) || !_isUnitNumber(src.y)) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入 scroll 缺少 0..1 归一化坐标 (x,y)' };
    }
    const dy = Number(src.delta_y);
    const dx = Number(src.delta_x);
    out.x = Number(src.x);
    out.y = Number(src.y);
    out.delta_y = Number.isFinite(dy) ? Math.max(-10, Math.min(10, dy)) : 0;
    out.delta_x = Number.isFinite(dx) ? Math.max(-10, Math.min(10, dx)) : 0;
    if (out.delta_y === 0 && out.delta_x === 0) out.delta_y = 1;
    return { ok: true, input: out };
  }
  if (kind === 'key') {
    const key = String(src.key || '').trim().toLowerCase();
    if (!ALLOWED_KEYS.has(key)) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: `不支持的按键「${key || '空'}」：可用 ${Array.from(ALLOWED_KEYS).join('/')}` };
    }
    out.key = key;
    return { ok: true, input: out };
  }
  if (kind === 'text') {
    const text = String(src.text === undefined || src.text === null ? '' : src.text);
    if (!text.trim()) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入 text 不能为空：请输入要发送到手机的文字' };
    }
    if (text.length > LIMITS.REMOTE_INPUT_MAX_TEXT) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: `输入 text 超过上限 ${LIMITS.REMOTE_INPUT_MAX_TEXT} 字符：请分段输入` };
    }
    if (text.indexOf('\u0000') >= 0) {
      return { ok: false, code: ERROR_CODES.CONTROL_BAD_INPUT, message: '输入 text 含 NUL 控制字符：请清理后重试' };
    }
    out.text = text;
    return { ok: true, input: out };
  }
  // back / home / recents
  return { ok: true, input: out };
}

function createDeviceRemoteControlService(opts = {}) {
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();
  const enabled = opts.enabled === true;
  const allowInput = opts.allowInput !== false;
  const maxPerSec = Number(opts.maxPerSec) > 0 ? Number(opts.maxPerSec) : LIMITS.REMOTE_INPUT_MAX_PER_SEC;
  const maxSessions = Number(opts.maxSessions) > 0 ? Number(opts.maxSessions) : LIMITS.REMOTE_CONTROL_MAX_SESSIONS;
  const auditMax = Number(opts.auditMax) > 0 ? Number(opts.auditMax) : LIMITS.REMOTE_INPUT_AUDIT_MAX;
  const sendFrame = typeof opts.sendFrame === 'function' ? opts.sendFrame : () => false;
  const note = typeof opts.note === 'function' ? opts.note : () => {};

  const sessions = new Map(); // sessionId -> session
  const deviceSession = new Map(); // deviceId -> sessionId
  const audit = []; // newest at end
  let sessionSeq = 0;
  let inputSeq = 0;
  let closed = false;

  function _pushAudit(entry) {
    audit.push({ ts: now(), ...entry });
    while (audit.length > auditMax) audit.shift();
  }

  function _publicSession(s) {
    return {
      sessionId: s.sessionId,
      deviceId: s.deviceId,
      role: s.role,
      state: s.state,
      createdAt: s.createdAt,
      lastInputAt: s.lastInputAt || null,
      inputCount: s.inputCount,
      lastSeq: s.lastSeq,
      code: s.code || null,
      message: s.message || null,
    };
  }

  function _findSession({ deviceId, sessionId }) {
    if (sessionId && sessions.has(String(sessionId))) return sessions.get(String(sessionId));
    if (deviceId && deviceSession.has(String(deviceId))) {
      const id = deviceSession.get(String(deviceId));
      return sessions.get(id) || null;
    }
    return null;
  }

  function _sendControlFrame(type, session, extra = {}) {
    return sendFrame(session.deviceId, {
      type,
      protocol: PROTOCOL_VERSION,
      session_id: session.sessionId,
      role: session.role,
      ...extra,
      msg_id: extra.msg_id || `${type.replace(/:/g, '-')}-${session.sessionId}-${++sessionSeq}`,
      timestamp: now(),
    });
  }

  function startControl(input = {}) {
    if (closed) return { ok: false, statusCode: 503, code: ERROR_CODES.INVALID_STATE, message: '反向控制服务已关闭' };
    if (!enabled) {
      return {
        ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_DISABLED,
        message: '电脑反向控制手机未启用（CONTROL_DISABLED）：请在电脑端设置环境变量 KHY_DEVICE_LINK_CONTROL=1 后重启设备链路服务',
      };
    }
    const role = String(input.role || 'viewer').trim().toLowerCase();
    if (role !== 'operator') {
      return {
        ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_FORBIDDEN,
        message: '仅 operator 角色可以发起反向控制（CONTROL_FORBIDDEN）：请在电脑端切换为操作者权限后重试',
      };
    }
    const deviceId = String(input.deviceId || input.device_id || '').trim();
    if (!deviceId) {
      return { ok: false, statusCode: 400, code: ERROR_CODES.VALIDATION_ERROR, message: '缺少 deviceId：请选择要控制的手机' };
    }
    const existing = _findSession({ deviceId });
    if (existing && (existing.state === 'active' || existing.state === 'requested')) {
      return { ok: true, statusCode: 200, session: _publicSession(existing), reused: true };
    }
    if (sessions.size >= maxSessions) {
      for (const [id, s] of sessions) {
        if (s.state === 'stopped' || s.state === 'error') { sessions.delete(id); break; }
      }
      if (sessions.size >= maxSessions) {
        return { ok: false, statusCode: 429, code: ERROR_CODES.SCREEN_BUSY, message: `同时进行的控制会话过多（上限 ${maxSessions}）：请先停止一个控制会话` };
      }
    }
    const session = {
      sessionId: String(input.sessionId || input.session_id || '').trim() || `ctl-${crypto.randomUUID().slice(0, 12)}`,
      deviceId,
      role: 'operator',
      state: 'requested',
      createdAt: now(),
      openedAt: now(),
      lastInputAt: 0,
      inputCount: 0,
      lastSeq: 0,
      recentAt: [],
      code: null,
      message: null,
      acks: new Map(),
    };
    sessions.set(session.sessionId, session);
    deviceSession.set(deviceId, session.sessionId);
    const sent = _sendControlFrame(FRAME_TYPES.REMOTE_CONTROL_START, session, { role: 'operator' });
    if (!sent) {
      sessions.delete(session.sessionId);
      deviceSession.delete(deviceId);
      return { ok: false, statusCode: 404, code: ERROR_CODES.DEVICE_NOT_CONNECTED, message: '目标手机不在线：请确认手机已配对并连上设备链路后重试' };
    }
    note('control-start', { deviceId, sessionId: session.sessionId, role: 'operator' });
    _pushAudit({ sessionId: session.sessionId, deviceId, kind: 'control:start', ok: true });
    return { ok: true, statusCode: 200, session: _publicSession(session) };
  }

  function stopControl(input = {}) {
    const session = _findSession({ deviceId: input.deviceId || input.device_id, sessionId: input.sessionId || input.session_id });
    if (!session) return { ok: true, statusCode: 200, stopped: false };
    const reason = String(input.reason || 'stopped');
    session.state = 'stopped';
    session.code = null;
    session.message = null;
    if (deviceSession.get(session.deviceId) === session.sessionId) deviceSession.delete(session.deviceId);
    try { _sendControlFrame(FRAME_TYPES.REMOTE_CONTROL_STOP, session, { reason }); } catch { /* phone gone */ }
    _pushAudit({ sessionId: session.sessionId, deviceId: session.deviceId, kind: 'control:stop', ok: true, reason });
    note('control-stop', { deviceId: session.deviceId, sessionId: session.sessionId, reason });
    return { ok: true, statusCode: 200, stopped: true, sessionId: session.sessionId };
  }

  /**
   * PC 前端每次鼠标/键盘动作调用这里；所有闸门（启用、operator、会话在线、
   * 限流、字段合法）都集中在这一条路径，避免多个入口漂移。
   */
  function submitInput(raw = {}) {
    if (closed) return { ok: false, statusCode: 503, code: ERROR_CODES.INVALID_STATE, message: '反向控制服务已关闭' };
    if (!enabled) {
      return { ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_DISABLED, message: '电脑反向控制手机未启用（CONTROL_DISABLED）：请设置 KHY_DEVICE_LINK_CONTROL=1 后重启设备链路服务' };
    }
    if (!allowInput) {
      return { ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_FORBIDDEN, message: '当前策略禁止输入（CONTROL_FORBIDDEN）：请确认电脑端操作授权后再试' };
    }
    const role = raw.role === undefined ? 'operator' : String(raw.role).toLowerCase();
    if (role !== 'operator') {
      return { ok: false, statusCode: 403, code: ERROR_CODES.CONTROL_FORBIDDEN, message: '仅 operator 角色可以发送控制指令（CONTROL_FORBIDDEN）：请切换为操作者权限' };
    }
    const deviceId = String(raw.deviceId || raw.device_id || '').trim();
    const session = _findSession({ deviceId, sessionId: raw.sessionId || raw.session_id });
    if (!session) {
      return { ok: false, statusCode: 404, code: ERROR_CODES.NOT_FOUND, message: '没有进行中的控制会话：请先点击「申请控制权限」开始控制' };
    }
    if (session.state === 'stopped' || session.state === 'error') {
      return { ok: false, statusCode: 409, code: ERROR_CODES.INVALID_STATE, message: `控制会话已结束（${session.state}）：请重新申请控制权限后再操作` };
    }
    const validated = validateRemoteInput(raw);
    if (!validated.ok) {
      _pushAudit({ sessionId: session.sessionId, deviceId: session.deviceId, kind: 'invalid', ok: false, code: validated.code });
      return { ok: false, statusCode: 400, code: validated.code, message: validated.message };
    }
    const t = now();
    session.recentAt = session.recentAt.filter((x) => t - x < 1000);
    if (session.recentAt.length >= maxPerSec) {
      _pushAudit({ sessionId: session.sessionId, deviceId: session.deviceId, kind: validated.input.kind, ok: false, code: ERROR_CODES.CONTROL_RATE_LIMITED });
      return {
        ok: false, statusCode: 429, code: ERROR_CODES.CONTROL_RATE_LIMITED,
        message: `控制指令过快（超过 ${maxPerSec}/秒）：请稍慢一点，手势已合并等待重试`,
      };
    }
    session.recentAt.push(t);
    inputSeq += 1;
    const seq = inputSeq;
    const msgId = `remote-input-${session.sessionId}-${seq}`;
    const frame = {
      type: FRAME_TYPES.REMOTE_INPUT,
      protocol: PROTOCOL_VERSION,
      session_id: session.sessionId,
      seq,
      ...validated.input,
      msg_id: msgId,
      timestamp: t,
    };
    const sent = sendFrame(session.deviceId, frame);
    session.lastSeq = seq;
    session.lastInputAt = t;
    session.inputCount += 1;
    session.acks.set(seq, { ts: t, kind: validated.input.kind });
    while (session.acks.size > 64) session.acks.delete(session.acks.keys().next().value);
    const auditEntry = {
      sessionId: session.sessionId,
      deviceId: session.deviceId,
      kind: validated.input.kind,
      seq,
      ok: sent,
      code: sent ? null : ERROR_CODES.DEVICE_NOT_CONNECTED,
    };
    if (validated.input.x !== undefined) auditEntry.x = validated.input.x;
    if (validated.input.y !== undefined) auditEntry.y = validated.input.y;
    if (validated.input.text !== undefined) {
      auditEntry.textLength = validated.input.text.length;
      auditEntry.textHash = _sha256Short(validated.input.text);
    }
    if (validated.input.key !== undefined) auditEntry.key = validated.input.key;
    _pushAudit(auditEntry);
    if (!sent) {
      return { ok: false, statusCode: 404, code: ERROR_CODES.DEVICE_NOT_CONNECTED, message: '控制指令未能送达手机：设备可能已断开，请确认链路在线后重试' };
    }
    return { ok: true, statusCode: 200, seq, msgId, sessionId: session.sessionId };
  }

  function handleFrame(context, msg) {
    if (closed || !enabled || !context || !context.deviceId || !msg || typeof msg.type !== 'string') return false;
    const deviceId = String(context.deviceId);
    if (msg.type === FRAME_TYPES.REMOTE_CONTROL_STATE) {
      const session = _findSession({ deviceId, sessionId: msg.session_id });
      if (!session) return true;
      const state = String(msg.state || '');
      if (state === 'active' || state === 'granted') {
        session.state = 'active';
      } else if (state === 'stopped' || state === 'revoked' || state === 'disabled') {
        session.state = 'stopped';
        if (deviceSession.get(deviceId) === session.sessionId) deviceSession.delete(deviceId);
      } else if (state === 'error') {
        session.state = 'error';
        session.code = msg.code || ERROR_CODES.CONTROL_FORBIDDEN;
        session.message = msg.message || '手机端拒绝了反向控制';
      } else if (state === 'requested') {
        session.state = 'requested';
      }
      if (msg.code) session.code = msg.code;
      if (msg.message) session.message = msg.message;
      _pushAudit({
        sessionId: session.sessionId, deviceId, kind: 'control:state', state,
        ok: state !== 'error', code: msg.code || null,
      });
      note('control-state', { deviceId, sessionId: session.sessionId, state, code: msg.code || null });
      return true;
    }
    if (msg.type === FRAME_TYPES.REMOTE_INPUT_ACK) {
      const session = _findSession({ deviceId, sessionId: msg.session_id });
      if (!session) return true;
      const seq = Number(msg.seq);
      const acked = session.acks.get(seq);
      if (acked) {
        acked.ackAt = now();
        acked.ok = msg.ok !== false;
        if (msg.ok === false) acked.code = msg.code || ERROR_CODES.CONTROL_BAD_INPUT;
      }
      _pushAudit({
        sessionId: session.sessionId, deviceId, kind: 'remote:input:ack', seq,
        ok: msg.ok !== false, code: msg.code || null,
      });
      return true;
    }
    return false;
  }

  function getSummary() {
    const list = [];
    for (const s of sessions.values()) list.push(_publicSession(s));
    return {
      enabled,
      allowInput,
      count: list.length,
      active: list.filter((s) => s.state === 'active' || s.state === 'requested').length,
      sessions: list,
      auditCount: audit.length,
    };
  }

  function getAudit(limit = 50) {
    const n = Number.isFinite(Number(limit)) ? Math.max(1, Math.min(auditMax, Math.floor(Number(limit)))) : 50;
    return { total: audit.length, entries: audit.slice(-n) };
  }

  function onDeviceDisconnected(deviceId) {
    if (!deviceId) return;
    const session = _findSession({ deviceId });
    if (session && session.state !== 'stopped') {
      session.state = 'stopped';
      session.code = ERROR_CODES.DEVICE_NOT_CONNECTED;
      session.message = '手机链路断开，控制会话已结束';
      if (deviceSession.get(deviceId) === session.sessionId) deviceSession.delete(deviceId);
    }
  }

  function handleAdmin(req = {}) {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = String(req.pathname || '/');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const search = req.searchParams || new URLSearchParams();
    if (pathname === '/control/start' && method === 'POST') {
      const res = startControl(body);
      return { status: res.statusCode || 200, body: res };
    }
    if (pathname === '/control/stop' && method === 'POST') {
      const res = stopControl(body);
      return { status: res.statusCode || 200, body: res };
    }
    if (pathname === '/control/input' && method === 'POST') {
      const res = submitInput(body);
      return { status: res.statusCode || 200, body: res };
    }
    if (pathname === '/control/state' && method === 'GET') {
      const deviceId = String(search.get('deviceId') || search.get('device_id') || '');
      return { status: 200, body: { ok: true, ...getSummary(), activeSession: deviceId ? _publicSessionOrNull(_findSession({ deviceId })) : null } };
    }
    if (pathname === '/control/audit' && method === 'GET') {
      const limit = Number(search.get('limit'));
      return { status: 200, body: { ok: true, ...getAudit(Number.isFinite(limit) ? limit : 50) } };
    }
    return null;
  }

  function _publicSessionOrNull(s) {
    return s ? _publicSession(s) : null;
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const s of sessions.values()) {
      if (s.state === 'active' || s.state === 'requested') {
        try { _sendControlFrame(FRAME_TYPES.REMOTE_CONTROL_STOP, s, { reason: 'server_closed' }); } catch { /* best effort */ }
      }
    }
    sessions.clear();
    deviceSession.clear();
  }

  return {
    startControl,
    stopControl,
    submitInput,
    handleFrame,
    onDeviceDisconnected,
    onDeviceConnected: () => {},
    getSummary,
    getAudit,
    handleAdmin,
    close,
    isEnabled: () => enabled,
  };
}

module.exports = {
  INPUT_KINDS,
  ALLOWED_KEYS,
  validateRemoteInput,
  createDeviceRemoteControlService,
};
