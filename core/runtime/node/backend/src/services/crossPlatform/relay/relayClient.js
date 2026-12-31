'use strict';

/**
 * relayClient.js — Node side of the F-09 room relay.
 *
 * The client dials the relay outbound, authenticates with the device's own
 * signature (`sign(deviceId|ts)` callback), registers its enrolled room and
 * then exchanges `send` / `deliver` / `ack` frames. Reconnects use exponential
 * backoff; auth rejection stops the loop instead of spinning against a wrong
 * key. Duplicate deliveries are acked again for the server but only handed to
 * `onDeliver` once per `msg_id`.
 */

const crypto = require('crypto');
const { WebSocket } = require('ws');
const protocol = require('./relayProtocol');

const {
  RELAY_PROTOCOL_VERSION,
  RELAY_DEFAULT_PORT,
  FRAME_TYPES,
  ERROR_CODES,
  isRecord,
  isValidMsgId,
  authSigningPayload,
  validateDeliverFrame,
} = protocol;

const SEEN_MSG_LIMIT = 4096;
const SEEN_MSG_TTL_MS = 10 * 60 * 1000;

function relayError(code, message) {
  const err = new Error(message || code);
  err.code = code || 'RELAY_ERROR';
  return err;
}

function positiveMs(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function resolveRelayEndpoint(opts, env) {
  const raw = opts.url || opts.endpoint || env.KHY_RELAY_URL || '';
  if (raw) {
    let url;
    try {
      url = new URL(String(raw));
    } catch {
      throw new Error('relay endpoint 非法：需要 wss:// 或 ws:// 地址');
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw new Error('relay endpoint 只支持 ws:// 或 wss://');
    }
    return url.toString();
  }
  const host = opts.host || env.KHY_RELAY_HOST || '';
  if (!host) {
    throw new Error('relay 需要 endpoint/url（或显式 host + port），没有默认公网主机');
  }
  let port = NaN;
  if (opts.port !== undefined) port = parseInt(String(opts.port), 10);
  else if (env.KHY_RELAY_PORT) port = parseInt(String(env.KHY_RELAY_PORT), 10);
  if (!Number.isFinite(port) || port <= 0 || port > 65535) port = RELAY_DEFAULT_PORT;
  const secure = opts.tls === true || opts.secure === true || env.KHY_RELAY_TLS === '1';
  return `${secure ? 'wss' : 'ws'}://${host}:${port}`;
}

function resolveSigner(opts) {
  const signer = typeof opts.sign === 'function'
    ? opts.sign
    : (typeof opts.signer === 'function' ? opts.signer : null);
  if (!signer) throw new Error('relay 需要 sign(payload) 签名回调（返回 base64 签名）');
  return signer;
}

function createClientContext(opts) {
  const env = opts.env || process.env;
  const url = resolveRelayEndpoint(opts, env);
  const allowInsecure = opts.allowInsecure === true;
  if (url.startsWith('ws:') && !allowInsecure) {
    throw new Error('禁止默认明文 ws 中转：请使用 wss://，或在反代/本地测试场景显式传入 allowInsecure:true');
  }
  const deviceId = String(opts.deviceId || '').trim();
  if (!deviceId) throw new Error('relay 需要 deviceId');
  const publicKey = String(opts.publicKey || '').trim();
  if (!publicKey) throw new Error('relay 需要 publicKey（SPKI base64）');
  const room = String(opts.room || '').trim();
  if (!room) throw new Error('relay 需要已登记的房间 room');
  const signer = resolveSigner(opts);
  const now = typeof opts.now === 'function' ? opts.now : (() => Date.now());
  const reconnectBaseMs = positiveMs(opts.reconnectBaseMs, 1000);
  const reconnectMaxMs = Math.max(reconnectBaseMs, positiveMs(opts.reconnectMaxMs, 30000));
  const ctx = {
    opts,
    env,
    url,
    deviceId,
    publicKey,
    room,
    signer,
    now,
    allowInsecure,
    wsOptions: opts.wsOptions && typeof opts.wsOptions === 'object' ? opts.wsOptions : {},
    autoReconnect: opts.autoReconnect !== false,
    reconnectBaseMs,
    reconnectMaxMs,
    backoffMs: reconnectBaseMs,
    connectTimeoutMs: positiveMs(opts.connectTimeoutMs, 10000),
    authTimeoutMs: positiveMs(opts.authTimeoutMs, 10000),
    registerTimeoutMs: positiveMs(opts.registerTimeoutMs, 10000),
    heartbeatMs: positiveMs(opts.heartbeatMs, 15000),
    pongWindowMs: positiveMs(opts.pongWindowMs, 45000),
    sendAckTimeoutMs: positiveMs(opts.sendAckTimeoutMs, 10000),
    state: 'idle',
    running: false,
    closed: false,
    ws: null,
    authed: false,
    registered: false,
    reconnectCount: 0,
    lastPongAt: 0,
    lastAuthAt: 0,
    lastInboundAt: 0,
    lastAck: null,
    lastError: null,
    authCode: '',
    serverSeq: 0,
    pending: 0,
    lastTs: 0,
    wake: null,
    reconnectTimer: null,
    authTimer: null,
    registerTimer: null,
    connectTimer: null,
    heartbeatTimer: null,
    loopPromise: null,
    pendingAcks: new Map(),
    seenMsgIds: new Map(),
    deliverChain: Promise.resolve(),
    deliverHandlers: [],
    stateHandlers: [],
    errorHandlers: [],
    ackHandlers: [],
  };
  if (typeof opts.onDeliver === 'function') ctx.deliverHandlers.push(opts.onDeliver);
  if (typeof opts.onState === 'function') ctx.stateHandlers.push(opts.onState);
  if (typeof opts.onError === 'function') ctx.errorHandlers.push(opts.onError);
  if (typeof opts.onAck === 'function') ctx.ackHandlers.push(opts.onAck);
  return ctx;
}

function snapshot(ctx) {
  return {
    state: ctx.state,
    connected: Boolean(ctx.ws && ctx.ws.readyState === WebSocket.OPEN),
    ready: ctx.state === 'ready',
    authed: ctx.authed,
    registered: ctx.registered,
    deviceId: ctx.deviceId,
    room: ctx.room,
    url: ctx.url,
    reconnectCount: ctx.reconnectCount,
    lastPongAt: ctx.lastPongAt,
    lastAuthAt: ctx.lastAuthAt,
    lastAck: ctx.lastAck ? { ...ctx.lastAck } : null,
    lastError: ctx.lastError ? { ...ctx.lastError } : null,
    authCode: ctx.authCode,
    serverSeq: ctx.serverSeq,
    pending: ctx.pending,
  };
}

function emitState(ctx) {
  const snap = snapshot(ctx);
  for (const handler of ctx.stateHandlers.slice()) {
    try { handler(snap); } catch { /* listener errors must not kill the loop */ }
  }
}

function setError(ctx, code, message) {
  const error = { code: String(code || 'RELAY_ERROR'), message: String(message || ''), at: ctx.now() };
  ctx.lastError = error;
  for (const handler of ctx.errorHandlers.slice()) {
    try { handler(error); } catch { /* listener error */ }
  }
  emitState(ctx);
}

function sendFrame(ctx, frame) {
  const ws = ctx.ws;
  if (!ws || ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

function clearTimer(ctx, key) {
  if (ctx[key]) {
    clearTimeout(ctx[key]);
    clearInterval(ctx[key]);
    ctx[key] = null;
  }
}

function rejectAllPending(ctx, code, message) {
  for (const [msgId, pending] of ctx.pendingAcks) {
    clearTimeout(pending.timer);
    pending.reject(relayError(code, message || `等待消息 ${msgId} 的 ack 失败：${code}`));
  }
  ctx.pendingAcks.clear();
}

function cleanupSocket(ctx, ws) {
  if (!ws || ctx.ws !== ws) return;
  clearTimer(ctx, 'connectTimer');
  clearTimer(ctx, 'authTimer');
  clearTimer(ctx, 'registerTimer');
  clearTimer(ctx, 'heartbeatTimer');
  ctx.ws = null;
  ctx.authed = false;
  ctx.registered = false;
  rejectAllPending(ctx, 'DISCONNECTED', '中转连接已断开：消息可能已入队，请用同一 msg_id 重试以幂等补发');
}

function makeAuthFrame(ctx) {
  // ts must be fresh per attempt; two reconnects in the same millisecond would
  // otherwise be rejected as a replay by the registry.
  const ts = Math.max(ctx.now(), ctx.lastTs + 1);
  ctx.lastTs = ts;
  const payload = authSigningPayload(ctx.deviceId, ts);
  return Promise.resolve()
    .then(() => ctx.signer(payload))
    .then((sig) => {
      if (typeof sig !== 'string' || !sig.trim()) {
        throw new Error('signer 返回空签名');
      }
      return {
        type: FRAME_TYPES.AUTH,
        protocol: RELAY_PROTOCOL_VERSION,
        deviceId: ctx.deviceId,
        publicKey: ctx.publicKey,
        room: ctx.room,
        ts,
        sig: sig.trim(),
        platform: ctx.opts.platform || 'node',
        deviceName: ctx.opts.deviceName || '',
      };
    });
}

function startHeartbeat(ctx, ws) {
  clearTimer(ctx, 'heartbeatTimer');
  ctx.heartbeatTimer = setInterval(() => {
    if (ctx.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
    const at = ctx.now();
    if (at - ctx.lastInboundAt > ctx.pongWindowMs) {
      setError(ctx, 'PONG_TIMEOUT', `中转 ${ctx.url} 心跳超时：${Math.round(ctx.pongWindowMs / 1000)}s 内未收到任何入站帧，正在重连`);
      try { ws.terminate(); } catch { /* already gone */ }
      return;
    }
    sendFrame(ctx, { type: FRAME_TYPES.PING, ts: at });
  }, ctx.heartbeatMs);
  if (typeof ctx.heartbeatTimer.unref === 'function') ctx.heartbeatTimer.unref();
}

function pruneSeenMsgs(ctx) {
  const cutoff = ctx.now() - SEEN_MSG_TTL_MS;
  for (const [id, ts] of ctx.seenMsgIds) {
    if (ts >= cutoff && ctx.seenMsgIds.size <= SEEN_MSG_LIMIT) break;
    ctx.seenMsgIds.delete(id);
  }
}

async function handleDeliver(ctx, frame) {
  const validated = validateDeliverFrame(frame);
  if (!validated.ok) {
    setError(ctx, 'INVALID_DELIVER', `入站 deliver 帧校验失败：${validated.message}`);
    return;
  }
  const msgId = frame.msg_id;
  pruneSeenMsgs(ctx);
  if (ctx.seenMsgIds.has(msgId)) {
    // Ack again so the relay can drop its retry, but never re-run the handler.
    sendFrame(ctx, {
      type: FRAME_TYPES.ACK,
      msg_id: msgId,
      seq: frame.seq,
      room: frame.room,
      deviceId: ctx.deviceId,
    });
    return;
  }
  ctx.seenMsgIds.set(msgId, ctx.now());
  try {
    for (const handler of ctx.deliverHandlers.slice()) {
      await handler(frame);
    }
  } catch (err) {
    ctx.seenMsgIds.delete(msgId);
    setError(ctx, 'DELIVER_HANDLER_FAILED', `处理入站消息 ${msgId} 失败，未回 ack（重连后会重投）：${err && err.message ? err.message : String(err)}`);
    return;
  }
  sendFrame(ctx, {
    type: FRAME_TYPES.ACK,
    msg_id: msgId,
    seq: frame.seq,
    room: frame.room,
    deviceId: ctx.deviceId,
  });
}

function settlePendingAck(ctx, msgId, ok, value) {
  const pending = ctx.pendingAcks.get(msgId);
  if (!pending) return false;
  ctx.pendingAcks.delete(msgId);
  clearTimeout(pending.timer);
  if (ok) pending.resolve(value);
  else pending.reject(value);
  return true;
}

function handleAckFromServer(ctx, msg) {
  const msgId = String(msg.msg_id || '');
  if (!msgId) return;
  ctx.lastAck = { ...msg };
  settlePendingAck(ctx, msgId, true, msg);
  for (const handler of ctx.ackHandlers.slice()) {
    try { handler({ ...msg }); } catch { /* listener error */ }
  }
}

function handleServerErrorFrame(ctx, msg) {
  const code = String(msg.code || ERROR_CODES.INTERNAL);
  const message = String(msg.message || '中转返回错误');
  const replyTo = String(msg.reply_to || msg.msg_id || '');
  setError(ctx, code, message);
  if (replyTo) {
    const pending = ctx.pendingAcks.get(replyTo);
    if (pending) {
      settlePendingAck(ctx, replyTo, false, relayError(code, `${message}（msg_id=${replyTo}）`));
      return;
    }
  }
  if (code === ERROR_CODES.UNAUTHENTICATED || code === ERROR_CODES.ROOM_MISMATCH) {
    try { ctx.ws && ctx.ws.close(1008, code); } catch { /* already gone */ }
  }
}

function handleAuthOk(ctx, ws, msg) {
  clearTimer(ctx, 'authTimer');
  ctx.authed = true;
  ctx.lastAuthAt = ctx.now();
  ctx.authCode = '';
  ctx.state = 'registering';
  emitState(ctx);
  sendFrame(ctx, {
    type: FRAME_TYPES.REGISTER,
    protocol: RELAY_PROTOCOL_VERSION,
    deviceId: ctx.deviceId,
    room: ctx.room,
  });
  ctx.registerTimer = setTimeout(() => {
    if (ctx.ws !== ws || ctx.registered) return;
    setError(ctx, 'REGISTER_TIMEOUT', `中转注册超时：${Math.round(ctx.registerTimeoutMs / 1000)}s 内未收到 register:ok，正在重连`);
    try { ws.terminate(); } catch { /* already gone */ }
  }, ctx.registerTimeoutMs);
  if (typeof ctx.registerTimer.unref === 'function') ctx.registerTimer.unref();
}

function handleAuthError(ctx, ws, msg) {
  clearTimer(ctx, 'authTimer');
  ctx.authed = false;
  ctx.authCode = String(msg.code || 'auth_rejected');
  ctx.state = 'rejected';
  setError(ctx, 'AUTH_REJECTED', `中转鉴权被拒（${ctx.authCode}）：请检查设备登记与时钟后重试`);
  try { ws.close(1008, ctx.authCode); } catch { /* already gone */ }
}

function handleRegisterOk(ctx, ws, msg) {
  clearTimer(ctx, 'registerTimer');
  ctx.registered = true;
  ctx.serverSeq = Number.isFinite(Number(msg.seq)) ? Number(msg.seq) : ctx.serverSeq;
  ctx.pending = Number.isFinite(Number(msg.pending)) ? Number(msg.pending) : ctx.pending;
  ctx.state = 'ready';
  ctx.backoffMs = ctx.reconnectBaseMs;
  ctx.lastInboundAt = ctx.now();
  startHeartbeat(ctx, ws);
  emitState(ctx);
}

function onClientFrame(ctx, ws, msg) {
  if (ctx.ws !== ws) return;
  if (!isRecord(msg) || typeof msg.type !== 'string') {
    setError(ctx, 'INVALID_FRAME', '中转返回了非对象帧，继续等待合法帧');
    return;
  }
  ctx.lastInboundAt = ctx.now();
  switch (msg.type) {
    case FRAME_TYPES.PONG:
      ctx.lastPongAt = ctx.now();
      break;
    case FRAME_TYPES.AUTH_OK:
      handleAuthOk(ctx, ws, msg);
      break;
    case FRAME_TYPES.AUTH_ERROR:
      handleAuthError(ctx, ws, msg);
      break;
    case FRAME_TYPES.REGISTER_OK:
      handleRegisterOk(ctx, ws, msg);
      break;
    case FRAME_TYPES.DELIVER:
      ctx.deliverChain = ctx.deliverChain
        .then(() => handleDeliver(ctx, msg))
        .catch((err) => setError(ctx, 'DELIVER_CHAIN_FAILED', err && err.message ? err.message : String(err)));
      break;
    case FRAME_TYPES.ACK:
      handleAckFromServer(ctx, msg);
      break;
    case FRAME_TYPES.ERROR:
      handleServerErrorFrame(ctx, msg);
      break;
    case FRAME_TYPES.REGISTER:
    case FRAME_TYPES.AUTH:
    case FRAME_TYPES.SEND:
    case FRAME_TYPES.PING:
      // Server never sends these; ignore quietly so a rogue peer cannot desync us.
      break;
    default:
      break;
  }
}

function runOneConnection(ctx) {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      cleanupSocket(ctx, ws);
      resolve();
    };
    let ws;
    try {
      ws = new WebSocket(ctx.url, ctx.wsOptions);
    } catch (err) {
      setError(ctx, 'CONNECT_FAILED', `建立到中转 ${ctx.url} 的连接失败：${err && err.message ? err.message : String(err)}`);
      resolve();
      return;
    }
    ctx.ws = ws;
    ctx.authed = false;
    ctx.registered = false;
    ctx.state = 'connecting';
    emitState(ctx);
    ctx.connectTimer = setTimeout(() => {
      if (ctx.ws !== ws || ws.readyState === WebSocket.OPEN) return;
      setError(ctx, 'CONNECT_TIMEOUT', `连接中转 ${ctx.url} 超时：${Math.round(ctx.connectTimeoutMs / 1000)}s 内未完成握手，正在重试`);
      try { ws.terminate(); } catch { /* already gone */ }
    }, ctx.connectTimeoutMs);
    if (typeof ctx.connectTimer.unref === 'function') ctx.connectTimer.unref();

    ws.on('open', () => {
      clearTimer(ctx, 'connectTimer');
      if (ctx.ws !== ws) return;
      ctx.state = 'authenticating';
      emitState(ctx);
      ctx.authTimer = setTimeout(() => {
        if (ctx.ws !== ws || ctx.authed) return;
        setError(ctx, 'AUTH_TIMEOUT', `中转 ${ctx.url} 鉴权超时：${Math.round(ctx.authTimeoutMs / 1000)}s 内未收到 auth:ok，正在重连`);
        try { ws.terminate(); } catch { /* already gone */ }
      }, ctx.authTimeoutMs);
      if (typeof ctx.authTimer.unref === 'function') ctx.authTimer.unref();
      makeAuthFrame(ctx)
        .then((frame) => {
          if (ctx.ws !== ws || ws.readyState !== WebSocket.OPEN) return;
          sendFrame(ctx, frame);
        })
        .catch((err) => {
          ctx.state = 'rejected';
          ctx.authCode = 'sign_failed';
          setError(ctx, 'SIGNER_FAILED', `生成设备签名失败：${err && err.message ? err.message : String(err)}`);
          try { ws.terminate(); } catch { /* already gone */ }
        });
    });
    ws.on('message', (data) => {
      let msg;
      try { msg = JSON.parse(data.toString('utf8')); } catch {
        setError(ctx, 'INVALID_JSON', '中转发来了无法解析的 JSON 帧');
        return;
      }
      onClientFrame(ctx, ws, msg);
    });
    ws.on('error', (err) => {
      if (ctx.ws === ws) {
        setError(ctx, 'SOCKET_ERROR', `中转连接 ${ctx.url} 出错：${err && err.message ? err.message : String(err)}`);
      }
    });
    ws.on('close', () => {
      clearTimer(ctx, 'connectTimer');
      done();
    });
  });
}

function waitReconnect(ctx, ms) {
  return new Promise((resolve) => {
    ctx.wake = () => {
      clearTimer(ctx, 'reconnectTimer');
      ctx.wake = null;
      resolve();
    };
    ctx.reconnectTimer = setTimeout(() => { if (ctx.wake) ctx.wake(); }, ms);
  });
}

async function connectLoop(ctx) {
  while (ctx.running) {
    await runOneConnection(ctx);
    if (!ctx.running) break;
    if (ctx.state === 'rejected' || !ctx.autoReconnect) break;
    ctx.state = 'reconnecting';
    emitState(ctx);
    const delay = ctx.backoffMs;
    ctx.backoffMs = Math.min(ctx.reconnectMaxMs, ctx.backoffMs * 2);
    await waitReconnect(ctx, delay);
    if (!ctx.running) break;
    ctx.reconnectCount += 1;
  }
  if (ctx.running && ctx.state !== 'rejected') {
    // autoReconnect:false ends on the first drop; report it instead of leaving
    // the snapshot stuck in 'authenticating'.
    ctx.running = false;
    ctx.state = 'disconnected';
    emitState(ctx);
  }
}

function startClient(ctx) {
  if (ctx.running) return;
  if (ctx.state === 'rejected' || ctx.state === 'closed') return;
  ctx.running = true;
  ctx.closed = false;
  ctx.state = 'connecting';
  emitState(ctx);
  ctx.loopPromise = connectLoop(ctx).catch((err) => {
    setError(ctx, 'LOOP_CRASHED', `中转重连循环异常退出：${err && err.message ? err.message : String(err)}`);
  });
}

async function closeClient(ctx) {
  ctx.running = false;
  ctx.state = 'closed';
  clearTimer(ctx, 'reconnectTimer');
  if (ctx.wake) ctx.wake();
  clearTimer(ctx, 'connectTimer');
  clearTimer(ctx, 'authTimer');
  clearTimer(ctx, 'registerTimer');
  clearTimer(ctx, 'heartbeatTimer');
  const ws = ctx.ws;
  ctx.ws = null;
  if (ws) {
    try { ws.terminate(); } catch { /* already gone */ }
  }
  rejectAllPending(ctx, 'CLIENT_CLOSED', '中转客户端已关闭，未完成的消息请稍后用同一 msg_id 重试');
  emitState(ctx);
  if (ctx.loopPromise) {
    try { await ctx.loopPromise; } catch { /* loop already reported */ }
  }
}

function reconnectNow(ctx) {
  if (ctx.state === 'rejected' || ctx.state === 'closed') return false;
  if (ctx.wake) {
    ctx.wake();
    return true;
  }
  if (!ctx.running) {
    startClient(ctx);
    return true;
  }
  return false;
}

function waitReady(ctx, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let timer = null;
    let off = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      if (off) off();
      off = null;
    };
    const check = () => {
      if (ctx.state === 'ready') {
        cleanup();
        resolve(snapshot(ctx));
        return true;
      }
      if (ctx.state === 'rejected') {
        cleanup();
        const err = relayError('AUTH_REJECTED', ctx.lastError ? ctx.lastError.message : '中转鉴权被拒绝');
        err.authCode = ctx.authCode;
        reject(err);
        return true;
      }
      if (ctx.state === 'closed') {
        cleanup();
        reject(relayError('CLOSED', '中转客户端已关闭'));
        return true;
      }
      return false;
    };
    if (check()) return;
    off = addHandler(ctx, 'stateHandlers', () => { check(); });
    timer = setTimeout(() => {
      cleanup();
      reject(relayError('READY_TIMEOUT', `等待中转 ${ctx.url} 就绪超时：请检查网络与设备登记状态后重试`));
    }, positiveMs(timeoutMs, 10000));
    if (!ctx.running && ctx.state === 'idle') startClient(ctx);
  });
}

function addHandler(ctx, listKey, handler) {
  if (typeof handler !== 'function') return () => {};
  ctx[listKey].push(handler);
  return () => {
    const i = ctx[listKey].indexOf(handler);
    if (i >= 0) ctx[listKey].splice(i, 1);
  };
}

function generateMsgId(ctx) {
  if (typeof ctx.opts.msgIdPrefix === 'string' && ctx.opts.msgIdPrefix) {
    return `${ctx.opts.msgIdPrefix}-${crypto.randomUUID()}`;
  }
  return crypto.randomUUID();
}

function sendMessage(ctx, toDeviceId, payload, options = {}) {
  return new Promise((resolve, reject) => {
    if (ctx.state !== 'ready') {
      reject(relayError('NOT_READY', `中转 ${ctx.url} 尚未就绪（当前状态 ${ctx.state}）：请先等待 auth:ok 与 register:ok 后重试`));
      return;
    }
    const target = typeof toDeviceId === 'string' ? toDeviceId.trim() : '';
    if (!target) {
      reject(relayError('VALIDATION_ERROR', 'send 需要目标 toDeviceId'));
      return;
    }
    const msgId = options.msg_id || options.msgId || generateMsgId(ctx);
    if (!isValidMsgId(msgId)) {
      reject(relayError('VALIDATION_ERROR', 'msg_id 需为 1-128 字符且不含控制字符'));
      return;
    }
    if (ctx.pendingAcks.has(msgId)) {
      reject(relayError('DUPLICATE_PENDING_MSG_ID', `msg_id ${msgId} 已有等待 ack 的请求：请等待原 ack 或更换 msg_id`));
      return;
    }
    const frame = {
      type: FRAME_TYPES.SEND,
      protocol: RELAY_PROTOCOL_VERSION,
      room: options.room || ctx.room,
      toDeviceId: target,
      payload,
      msg_id: msgId,
      delivery: options.delivery === 'live' ? 'live' : 'reliable',
      ...(options.ttl_ms !== undefined ? { ttl_ms: options.ttl_ms } : {}),
      ...(options.priority !== undefined ? { priority: options.priority } : {}),
      ...(options.coalesce_key ? { coalesce_key: options.coalesce_key } : {}),
    };
    if (!sendFrame(ctx, frame)) {
      reject(relayError('NOT_CONNECTED', '发送 send 帧失败：中转连接当前不可用'));
      return;
    }
    const timeoutMs = positiveMs(options.timeoutMs, options.delivery === 'live' ? 1500 : ctx.sendAckTimeoutMs);
    const timer = setTimeout(() => {
      if (!ctx.pendingAcks.has(msgId)) return;
      ctx.pendingAcks.delete(msgId);
      reject(relayError('ACK_TIMEOUT', `发送到 ${target} 的 msg_id=${msgId} 在 ${timeoutMs}ms 内未收到 ack：消息可能已入队，可用同一 msg_id 重试以幂等补发`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    ctx.pendingAcks.set(msgId, { resolve, reject, timer, toDeviceId: target });
  });
}

function createRelayClient(opts = {}) {
  const ctx = createClientContext(opts || {});
  const client = {
    connect() { startClient(ctx); return client; },
    start() { startClient(ctx); return client; },
    close() { return closeClient(ctx); },
    reconnectNow() { return reconnectNow(ctx); },
    waitReady(timeoutMs) { return waitReady(ctx, timeoutMs); },
    send(toDeviceId, payload, options) { return sendMessage(ctx, toDeviceId, payload, options); },
    sendFrame(frame) { return sendFrame(ctx, frame); },
    onDeliver(handler) { return addHandler(ctx, 'deliverHandlers', handler); },
    onState(handler) { return addHandler(ctx, 'stateHandlers', handler); },
    onError(handler) { return addHandler(ctx, 'errorHandlers', handler); },
    onAck(handler) { return addHandler(ctx, 'ackHandlers', handler); },
    getState() { return snapshot(ctx); },
    get state() { return ctx.state; },
    get connected() { return Boolean(ctx.ws && ctx.ws.readyState === WebSocket.OPEN); },
    get authed() { return ctx.authed; },
    get registered() { return ctx.registered; },
    get deviceId() { return ctx.deviceId; },
    get room() { return ctx.room; },
    get url() { return ctx.url; },
    get reconnectCount() { return ctx.reconnectCount; },
  };
  if (opts.autoConnect !== false) startClient(ctx);
  return client;
}

module.exports = {
  createRelayClient,
  relayError,
  resolveRelayEndpoint,
  RELAY_DEFAULT_PORT,
  RELAY_PROTOCOL_VERSION,
};
