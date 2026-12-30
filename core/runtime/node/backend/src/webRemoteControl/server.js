'use strict';

/**
 * server.js — 移动端远程控制（Web Remote Control）的 HTTP + WebSocket 服务。
 *
 * 与 src/bridge/bridgeServer.js 的分工：bridge 远程控制的是**本机正在跑的 CLI REPL**，
 * 本服务控制的是桌面端窗口自己的工作区会话（任务列表、消息流、发消息、工具审批）。
 * 两者是两条独立通道，不互相代理。
 *
 * 传输只有局域网直连：ZCode 真源走的是厂商云 relay（见 [DESIGN-ARCH-092] §7.21 与
 * zcode-analysis 反解出的 WebRemoteControlDeviceTransport），本仓没有任何中继服务，
 * relay 档另案登记，不在本文件里假装存在。
 *
 * 安全默认：bind 127.0.0.1。开局域网必须显式（lanEnabled 或 KHY_REMOTE_BIND_HOST）。
 * 鉴权：一次性配对码 → 桌面端人肉确认 → token；角色 viewer 只读、operator 可发消息。
 * 工具执行权限始终由桌面端 desktopGate 判定，本服务只转达同意/拒绝。
 */

const http = require('http');
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { URL } = require('url');

const { REMOTE_TLS_DEFAULT_PORT } = require('../constants/serviceDefaults');
const {
  STATUS,
  ROLE,
  INBOUND,
  OUTBOUND,
  ERROR_CODE,
  PAIR_CODE_TTL_MS,
  HEARTBEAT_INTERVAL_MS,
  SOCKET_IDLE_LIMIT_MS,
  TERMINAL_LIMITS,
  isTerminalType,
  isWriteAction,
  parseFrame,
  scopeAllows,
  makeError,
} = require('./protocol');
const { getLanIPv4 } = require('../../../../../../terminal/src/cli/handlers/mobile');
const { renderMobilePage } = require('./mobilePage');

const MAX_PORT_RETRIES = 3;
const HEALTH_PATH = '/r/health';
const PAGE_PATH = '/r';
const WS_PATH = '/r/ws';

function normalizeFingerprint(value) {
  return String(value || '').replace(/:/g, '').trim().toLowerCase();
}

function loadWs() {
  try {
    const mod = require('ws');
    return mod.WebSocketServer || mod.Server || mod;
  } catch {
    throw new Error('ws 依赖缺失：请在 core/runtime/node/backend 下执行 npm install');
  }
}

async function renderQrDataUrl(url) {
  let QRCode;
  try {
    QRCode = require('qrcode');
  } catch {
    return null; // 面板有「复制链接」兜底，二维码不是唯一路径
  }
  try {
    return await QRCode.toDataURL(String(url), { margin: 1, width: 280, errorCorrectionLevel: 'M' });
  } catch {
    return null;
  }
}

/**
 * @param {object} opts
 * @param {object} opts.pairing        PairingStore 实例
 * @param {object} opts.capabilities   { listWorkspaces, listTasks, loadSession,
 *                                       sendMessage, abort, respondControl, gateState }
 * @param {number} [opts.port]
 * @param {boolean} [opts.lanEnabled]
 * @param {(s:object)=>void} [opts.onStatus]
 * @param {(r:object)=>void} [opts.onPairRequest]
 * @param {object} [opts.logger]
 */
function createWebRemoteServer(opts = {}) {
  const pairing = opts.pairing;
  const caps = opts.capabilities || {};
  const logger = opts.logger || null;
  const basePort = Number(opts.port) > 0 ? Number(opts.port) : null;
  if (!pairing) throw new Error('createWebRemoteServer: pairing 必填');
  if (!basePort) throw new Error('createWebRemoteServer: port 必填（取自 serviceDefaults）');

  // env 显式给出绑定地址即视为知情开启局域网；否则 lanEnabled 开关决定。
  // isLanEnabled() 优先于静态值：调用方（桌面 main）在运行期切开关时不必重建服务。
  const envBind = String(process.env.KHY_REMOTE_BIND_HOST || '').trim();
  const lanActive = () =>
    typeof opts.isLanEnabled === 'function' ? Boolean(opts.isLanEnabled()) : Boolean(opts.lanEnabled);
  const bindHostOf = () => envBind || (lanActive() ? '0.0.0.0' : '127.0.0.1');

  let server = null;
  let wss = null;
  let port = 0;
  let status = STATUS.IDLE;
  let detail = '等待连接。';
  let code = null; // { code, expiresAt }
  let qrDataUrl = null;
  let browser = null; // 当前唯一的手机连接
  let browserAuth = null; // { deviceId, role, token }
  let seq = 0;
  let forwarded = 0;
  let theme = 'dark';
  let idleTimer = null;
  // 可选 HTTPS 监听（与 HTTP 9413 并存，共享 request handler / WS 状态）。
  let tlsServer = null;
  let tlsEnabled = false;
  let tlsPort = 0;
  const tlsOpts = opts.tls && typeof opts.tls === 'object' ? opts.tls : null;
  const configuredTlsPort = Number(tlsOpts && tlsOpts.tlsPort) > 0
    ? Math.floor(Number(tlsOpts.tlsPort))
    : (Number(opts.tlsPort) > 0 ? Math.floor(Number(opts.tlsPort)) : REMOTE_TLS_DEFAULT_PORT);
  const tlsFingerprint = tlsOpts && tlsOpts.fingerprint ? normalizeFingerprint(tlsOpts.fingerprint) : null;
  const initialTlsError = opts.tlsUnavailableReason
    ? String(opts.tlsUnavailableReason)
    : (opts.tlsError ? String(opts.tlsError) : null);
  let tlsError = initialTlsError;

  // ── F-10 终端/会话接管状态 ──────────────────────────────────────
  // 写入是独立授权：role=operator 只是前提，还要桌面端显式 allowWrite
  // （初始选项 / 按设备 / 按会话 / 运行期 grantTerminalWrite）。
  function normalizeWriteGrant(value) {
    if (typeof value === 'function') return value;
    if (value && typeof value === 'object' && typeof value.allowWrite === 'boolean') return value.allowWrite;
    return value === true;
  }
  const initialWriteGrant = normalizeWriteGrant(
    opts.allowWrite !== undefined
      ? opts.allowWrite
      : (opts.terminalWriteGrant !== undefined ? opts.terminalWriteGrant : opts.terminalAllowWrite),
  );
  let terminalWriteGrant = initialWriteGrant;
  const terminalDeviceGrants = new Map();
  const terminalSessionGrants = new Map();
  // sessionId -> { sessionId, role, deviceId, subscribedAt, buffering, mode, unsubscribe }
  const terminalSubscriptions = new Map();
  // sessionId -> { items: [], nextSeq } 环形缓冲（每会话最多 TERMINAL_BUFFER_ITEMS 条）
  const terminalBuffers = new Map();
  const MAX_BUFFERED_SESSIONS = 100;
  const TERMINAL_AUDIT_MAX = 500;
  const terminalAuditRing = [];
  const terminalAuditFile = (() => {
    const raw = opts.terminalAuditFile ?? opts.auditFile;
    return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  })();

  function sha256Hex(text) {
    return crypto.createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex');
  }

  function redactSensitive(message, sensitive) {
    let out = String(message == null ? '' : message);
    const secret = sensitive == null ? '' : String(sensitive);
    if (secret.length >= 2) out = out.split(secret).join('[已隐藏输入]');
    return out.replace(/[\r\n]+/g, ' ').slice(0, 160);
  }

  function recordTerminalAudit({ kind, sessionId, role, deviceId, text, ok, code }) {
    const textStr = text == null ? '' : String(text);
    const record = {
      ts: Date.now(),
      timestamp: new Date().toISOString(),
      role: role || (browserAuth && browserAuth.role) || null,
      deviceId: deviceId || (browserAuth && browserAuth.deviceId) || null,
      sessionId: sessionId ? String(sessionId).slice(0, 200) : null,
      kind: String(kind || 'unknown'),
      textHash: textStr ? sha256Hex(textStr) : null,
      textLength: textStr.length,
      ok: Boolean(ok),
    };
    if (code) record.code = String(code);
    terminalAuditRing.push(record);
    while (terminalAuditRing.length > TERMINAL_AUDIT_MAX) terminalAuditRing.shift();
    if (terminalAuditFile) {
      try {
        const dir = path.dirname(terminalAuditFile);
        if (dir && dir !== '.') fs.mkdirSync(dir, { recursive: true });
        fs.appendFileSync(terminalAuditFile, `${JSON.stringify(record)}\n`, 'utf8');
      } catch (err) {
        logger?.warn?.(`[web-remote] 终端审计写入失败: ${String((err && err.message) || err).slice(0, 160)}`);
      }
    }
    return record;
  }

  function isTerminalWriteGranted(sessionId) {
    const sid = sessionId == null ? '' : String(sessionId).trim();
    if (sid && terminalSessionGrants.has(sid)) return Boolean(terminalSessionGrants.get(sid));
    const deviceId = browserAuth && browserAuth.deviceId ? String(browserAuth.deviceId) : '';
    if (deviceId && terminalDeviceGrants.has(deviceId)) return Boolean(terminalDeviceGrants.get(deviceId));
    if (typeof terminalWriteGrant === 'function') {
      try {
        return Boolean(terminalWriteGrant({
          sessionId: sid || null,
          role: browserAuth ? browserAuth.role : null,
          deviceId: deviceId || null,
        }));
      } catch {
        return false;
      }
    }
    return Boolean(terminalWriteGrant);
  }

  function notifyTerminalGrant(sessionId) {
    if (!browser) return;
    const sid = sessionId ? String(sessionId) : null;
    const granted = isTerminalWriteGranted(sid);
    send(browser, {
      type: OUTBOUND.TERMINAL_STATE,
      sessionId: sid,
      state: 'grant',
      writeGranted: granted,
      allowWrite: granted,
    });
  }

  /**
   * 桌面端显式授权/撤销终端写入。
   *   grantTerminalWrite(true|false)               → 全局开关
   *   grantTerminalWrite('sess_1', true|false)     → 按会话
   *   grantTerminalWrite({ sessionId, allowWrite }) / { deviceId, allowWrite } / { allowWrite }
   */
  function grantTerminalWrite(arg1, arg2) {
    let sessionId = null;
    let deviceId = null;
    let allowed = true;
    if (arg1 === undefined) {
      allowed = true;
    } else if (typeof arg1 === 'boolean') {
      allowed = arg1;
    } else if (typeof arg1 === 'string') {
      sessionId = arg1.trim();
      if (arg2 !== undefined) allowed = Boolean(arg2);
    } else if (arg1 && typeof arg1 === 'object') {
      if (arg1.allowWrite !== undefined) allowed = Boolean(arg1.allowWrite);
      if (typeof arg1.sessionId === 'string' && arg1.sessionId.trim()) sessionId = arg1.sessionId.trim();
      if (typeof arg1.deviceId === 'string' && arg1.deviceId.trim()) deviceId = arg1.deviceId.trim();
    }
    if (sessionId) {
      terminalSessionGrants.set(sessionId, allowed);
    } else if (deviceId) {
      terminalDeviceGrants.set(deviceId, allowed);
    } else {
      terminalWriteGrant = allowed;
    }
    notifyTerminalGrant(sessionId);
    return {
      ok: true,
      sessionId,
      deviceId,
      writeGranted: isTerminalWriteGranted(sessionId),
    };
  }

  function terminalBufferFor(sessionId, create) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    let buf = terminalBuffers.get(sid);
    if (!buf && create) {
      buf = { items: [], nextSeq: 1 };
      terminalBuffers.set(sid, buf);
      if (terminalBuffers.size > MAX_BUFFERED_SESSIONS) {
        for (const [id] of terminalBuffers) {
          if (id !== sid && !terminalSubscriptions.has(id)) {
            terminalBuffers.delete(id);
            break;
          }
        }
      }
    }
    return buf || null;
  }

  function normalizeTerminalOutput(sessionId, payload) {
    let text = '';
    let stream = 'stdout';
    let timestamp = Date.now();
    let truncated = false;
    if (typeof payload === 'string') {
      text = payload;
    } else if (payload && typeof payload === 'object') {
      if (typeof payload.text === 'string') text = payload.text;
      else if (typeof payload.data === 'string') text = payload.data;
      else if (payload.chunk != null) text = String(payload.chunk);
      if (payload.stream) stream = String(payload.stream).slice(0, 24);
      if (Number.isFinite(Number(payload.timestamp))) timestamp = Number(payload.timestamp);
      if (payload.truncated === true) truncated = true;
    } else if (payload != null) {
      text = String(payload);
    }
    const limit = TERMINAL_LIMITS.MAX_OUTPUT_CHARS;
    if (text.length > limit) {
      text = text.slice(0, limit);
      truncated = true;
    }
    return { sessionId: String(sessionId), text, stream, timestamp, truncated };
  }

  function ingestTerminalOutput(sessionId, payload, { send: shouldSend = true } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return null;
    const norm = normalizeTerminalOutput(sid, payload);
    const buf = terminalBufferFor(sid, true);
    const item = {
      sessionId: sid,
      seq: buf.nextSeq,
      text: norm.text,
      stream: norm.stream,
      timestamp: norm.timestamp,
      truncated: norm.truncated,
    };
    buf.nextSeq += 1;
    buf.items.push(item);
    while (buf.items.length > TERMINAL_LIMITS.BUFFER_ITEMS) buf.items.shift();
    if (shouldSend) {
      const sub = terminalSubscriptions.get(sid);
      if (sub && !sub.buffering && browser) {
        send(browser, { type: OUTBOUND.TERMINAL_OUTPUT, ...item });
      }
    }
    return item;
  }

  function replayTerminalBuffer(sessionId, fromSeq) {
    if (!browser) return 0;
    const buf = terminalBufferFor(sessionId, false);
    if (!buf || !buf.items.length) return 0;
    const minSeq = Number.isFinite(Number(fromSeq)) ? Number(fromSeq) : null;
    let count = 0;
    for (const item of buf.items) {
      if (minSeq !== null && item.seq < minSeq) continue;
      if (send(browser, { type: OUTBOUND.TERMINAL_OUTPUT, ...item, replayed: true })) count += 1;
    }
    return count;
  }

  function latestTerminalSeq(sessionId) {
    const buf = terminalBufferFor(sessionId, false);
    return buf && buf.items.length ? buf.items[buf.items.length - 1].seq : 0;
  }

  function sendTerminalState(sessionId, state, meta = {}) {
    if (!browser) return false;
    const sid = sessionId ? String(sessionId) : null;
    const extra = meta && typeof meta === 'object' ? meta : {};
    return send(browser, {
      type: OUTBOUND.TERMINAL_STATE,
      sessionId: sid,
      state: String(state || 'unknown'),
      ...extra,
    });
  }

  function cleanupTerminalSubscriptions(reason) {
    const ids = Array.from(terminalSubscriptions.keys());
    const entries = Array.from(terminalSubscriptions.values());
    terminalSubscriptions.clear();
    for (const sub of entries) {
      const role = sub.role || (browserAuth && browserAuth.role) || null;
      try {
        if (typeof sub.unsubscribe === 'function') {
          Promise.resolve(sub.unsubscribe({ sessionId: sub.sessionId, reason })).catch(() => {});
        } else if (typeof caps.unsubscribeSession === 'function') {
          Promise.resolve(caps.unsubscribeSession({ sessionId: sub.sessionId, role, reason })).catch(() => {});
        }
      } catch (err) {
        logger?.warn?.(`[web-remote] 终端退订清理失败 session=${sub.sessionId.slice(0, 80)}: ${String((err && err.message) || err).slice(0, 120)}`);
      }
    }
    return ids.length;
  }

  function terminalRoleForbiddenMessage(role, type) {
    if (isTerminalType(type) && isWriteAction(type)) {
      return `权限不足（FORBIDDEN）：当前是 ${role} 角色，只能查看终端输出；终端输入/中断需要 operator 角色并在桌面端开启终端写入授权（allowWrite）。请在桌面端设备列表把该设备角色改为 operator 并开启终端写入授权后重试。`;
    }
    return `权限不足（FORBIDDEN）：当前是 ${role} 角色，不支持 ${type}。需要发消息请在桌面端设备列表把角色改为 operator 后重试。`;
  }

  function terminalGrantForbiddenMessage() {
    return '终端写入未授权（FORBIDDEN）：当前 operator 角色尚未获得桌面端终端写入授权（allowWrite）。请操作者在电脑端「远程控制」面板为本次会话开启「允许终端输入/中断」后重试。';
  }

  function tlsNote() {
    return tlsError ? ` · HTTPS 未启用：${tlsError}` : '';
  }

  function emit(next, nextDetail) {
    status = next;
    detail = nextDetail ?? detail;
    onStatusChange();
  }

  function onStatusChange() {
    try {
      opts.onStatus?.({ status, detail, url: pairUrl(), code, qrDataUrl, port, ...tlsStatus() });
    } catch (err) {
      logger?.warn?.(`[web-remote] onStatus 回调异常: ${String(err)}`);
    }
  }

  function tlsStatus() {
    return {
      tlsEnabled: Boolean(tlsEnabled),
      tlsPort: tlsEnabled ? tlsPort : 0,
      tlsFingerprint,
      tlsError: tlsError || null,
      tls: {
        enabled: Boolean(tlsEnabled),
        port: tlsEnabled ? tlsPort : 0,
        configuredPort: configuredTlsPort,
        fingerprint: tlsFingerprint,
        error: tlsError || null,
      },
    };
  }

  function displayHost() {
    const bind = bindHostOf();
    if (bind !== '0.0.0.0') return bind === '0.0.0.0' ? '127.0.0.1' : bind;
    return getLanIPv4().best || '127.0.0.1';
  }

  function pairUrl() {
    if (!port) return null;
    const host = displayHost();
    // 手机 APK 原生 WebView 只 pin 自签证书；TLS 可用时优先 https，HTTP 9413 仍保留给浏览器。
    const useTls = tlsEnabled && tlsPort > 0;
    const scheme = useTls ? 'https' : 'http';
    const actualPort = useTls ? tlsPort : port;
    const base = `${scheme}://${host}:${actualPort}${PAGE_PATH}`;
    return code ? `${base}#p=${code.code}` : base;
  }

  function send(ws, payload) {
    if (!ws || ws.readyState !== 1) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch (err) {
      logger?.warn?.(`[web-remote] 发送失败: ${String(err)}`);
      return false;
    }
  }

  function sendError(ws, codeName, message, requestId) {
    const frame = makeError(codeName, message);
    if (requestId) frame.requestId = requestId;
    send(ws, frame);
  }

  function dropBrowser(ws, codeName, message) {
    const target = ws || browser;
    if (target && target.readyState === 1) {
      try {
        // 必须等 send 刷完再 close：立刻 close 会把刚排队的错误帧丢掉，
        // 手机就永远不知道为什么被踢，还会拿着作废的 token 无限重连。
        target.send(JSON.stringify(makeError(codeName, message)), () => {
          try {
            target.close();
          } catch {
            /* 已关闭 */
          }
        });
      } catch {
        try {
          target.close();
        } catch {
          /* 已关闭 */
        }
      }
    }
    if (target === browser || !ws) {
      cleanupTerminalSubscriptions('browser_dropped');
      browser = null;
      browserAuth = null;
    }
  }

  async function ensureCode() {
    if (code && code.expiresAt > Date.now()) return code;
    code = pairing.issueCode();
    qrDataUrl = await renderQrDataUrl(pairUrl());
    return code;
  }

  // ── 入站消息处理 ──────────────────────────────────────────────

  async function handleBootstrap(ws, msg) {
    // 一次只允许一个手机页面（ZCode singlePageNote / sessionConflict 的兑现）。
    if (browser && browser !== ws && status === STATUS.ACTIVE) {
      return dropBrowser(ws, ERROR_CODE.CONFLICT, '这个链接已被另一个页面占用（SESSION_CONFLICT）：同一时间只允许一台手机连接。请关闭旧页面后重新扫码。');
    }
    const presented = String(msg.pairCode || '').trim().toUpperCase();
    const token = String(msg.token || '').trim();

    if (token) {
      const v = pairing.validateToken(token);
      if (!v.valid) {
        return dropBrowser(ws, ERROR_CODE.EXPIRED, '配对会话已失效（SESSION_EXPIRED）：桌面端重启或刷新二维码后旧 token 作废。请回到桌面端重新生成二维码后扫码。');
      }
      browser = ws;
      browserAuth = { deviceId: v.device.deviceId, role: v.device.role, token };
      await replyBootstrap(ws, true);
      emit(STATUS.ACTIVE, `手机已连接 · ${v.device.name || v.device.deviceId}（${v.device.role}），已转发 ${forwarded} 条事件`);
      return;
    }

    if (!presented) {
      return dropBrowser(ws, ERROR_CODE.UNAUTHORIZED, '缺少配对凭据（UNAUTHORIZED）：链接里既没有有效 token 也没有配对码。请回到桌面端重新扫码或打开新链接。');
    }
    const submitted = pairing.submitPairing(presented, msg.deviceInfo || null);
    if (!submitted.ok) {
      const expired = submitted.code === 'SESSION_EXPIRED';
      return dropBrowser(
        ws,
        expired ? ERROR_CODE.EXPIRED : ERROR_CODE.NOT_FOUND,
        expired
          ? '配对码已过期（SESSION_EXPIRED）：配对码 10 分钟内有效，超时即作废。请在桌面端刷新二维码后重新扫码。'
          : '配对码无效（SESSION_NOT_FOUND）：该配对码已被使用或桌面端已作废此链接。请在桌面端刷新二维码后重新扫码。',
      );
    }
    send(ws, { type: OUTBOUND.PAIR_PENDING, pairingId: submitted.pairingId, ttlMs: PAIR_CODE_TTL_MS });
    // 记住这个 socket：桌面端点「同意」时要凭它把 bootstrap 响应发回去。
    // browserAuth 仍为 null，所以确认前它只能收到 UNAUTHORIZED。
    browser = ws;
    browserAuth = null;
    pairing.pendingRequests().forEach((r) => opts.onPairRequest?.(r));
    emit(STATUS.RUNNING, `等待桌面端确认配对 · ${submitted.deviceInfo?.name || '未知设备'}（配对码 ${submitted.pairingId}，10 分钟内有效）`);
    return undefined;
  }

  async function replyBootstrap(ws, ok, issuedToken) {
    let workspaces = [];
    let gate = null;
    try {
      workspaces = (await caps.listWorkspaces?.()) || [];
      gate = caps.gateState ? await caps.gateState() : null;
    } catch (err) {
      logger?.warn?.(`[web-remote] bootstrap 工作区枚举失败: ${String(err)}`);
    }
    send(ws, {
      type: OUTBOUND.BOOTSTRAP,
      requestId: 'bootstrap',
      ok,
      result: {
        workspaces,
        gate,
        role: browserAuth?.role || null,
        // token 只在桌面端刚签发的那一次随响应下发，手机存 sessionStorage 供重连。
        token: issuedToken || null,
        heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS,
        theme,
        allowWrite: isTerminalWriteGranted(null),
        terminal: {
          available: typeof caps.subscribeSession === 'function',
          writeGranted: isTerminalWriteGranted(null),
          grantRequired: true,
          maxOutputChars: TERMINAL_LIMITS.MAX_OUTPUT_CHARS,
          bufferItems: TERMINAL_LIMITS.BUFFER_ITEMS,
          maxInputChars: TERMINAL_LIMITS.MAX_INPUT_CHARS,
        },
      },
    });
  }

  // ── F-10 终端/会话接管处理器 ───────────────────────────────────

  async function handleTerminalSubscribe(ws, msg, rid) {
    const sessionId = String(msg.sessionId || '').trim();
    if (!sessionId) {
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '终端订阅缺少会话标识（UNSUPPORTED_ACTION）：请求里没有 sessionId。请先回到任务列表打开一个会话，再从「终端」视图选择并订阅该会话。', rid);
    }
    if (typeof caps.subscribeSession !== 'function') {
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '桌面端未提供终端流能力（UNSUPPORTED_ACTION）：当前电脑端版本没有开放会话终端订阅。请把电脑端与手机端更新到同一版本后重试。', rid);
    }
    const role = browserAuth?.role || null;
    const deviceId = browserAuth?.deviceId || null;
    const sub = {
      sessionId,
      role,
      deviceId,
      subscribedAt: Date.now(),
      buffering: true,
      mode: role === ROLE.OPERATOR && isTerminalWriteGranted(sessionId) ? 'write' : 'readonly',
      unsubscribe: null,
    };
    terminalSubscriptions.set(sessionId, sub);
    let pendingState = null;
    let pendingEvents = [];
    const onOutput = (payload) => {
      ingestTerminalOutput(sessionId, payload, { send: !sub.buffering });
    };
    const onState = (state, meta) => {
      let stateName = state;
      let stateMeta = meta;
      if (state && typeof state === 'object') {
        stateMeta = state;
        stateName = state.state;
      }
      if (!stateName) return;
      if (sub.buffering) {
        pendingState = { state: String(stateName), meta: stateMeta && typeof stateMeta === 'object' ? stateMeta : {} };
        return;
      }
      const granted = isTerminalWriteGranted(sessionId);
      sendTerminalState(sessionId, String(stateName), {
        mode: sub.mode,
        writeGranted: granted,
        allowWrite: granted,
        ...(stateMeta && typeof stateMeta === 'object' ? stateMeta : {}),
      });
    };
    const onEvent = (event) => {
      if (!event) return;
      if (sub.buffering) {
        if (pendingEvents.length < 50) pendingEvents.push(event);
        return;
      }
      if (browser) send(browser, { type: OUTBOUND.SESSION_EVENT, sessionId, event });
    };
    let result;
    try {
      result = await caps.subscribeSession({
        sessionId,
        role,
        deviceId,
        allowWrite: isTerminalWriteGranted(sessionId),
        mode: sub.mode,
        onOutput,
        onState,
        onEvent,
      });
    } catch (err) {
      terminalSubscriptions.delete(sessionId);
      const detail = redactSensitive(String((err && err.message) || err), '');
      logger?.warn?.(`[web-remote] 终端订阅失败 session=${sessionId.slice(0, 80)}: ${detail}`);
      return sendError(ws, ERROR_CODE.HOST_UNAVAILABLE, `终端订阅失败（DESKTOP_DISCONNECTED）：桌面端处理会话 ${sessionId.slice(0, 80)} 订阅时出错（${detail}）。请确认桌面端 host 进程仍在运行后重试。`, rid);
    }
    if (terminalSubscriptions.get(sessionId) !== sub) return undefined;
    if (result && result.ok === false) {
      terminalSubscriptions.delete(sessionId);
      const code = result.code || ERROR_CODE.UNSUPPORTED_ACTION;
      const detail = redactSensitive(String(result.message || '桌面端未接受该会话的订阅'), '');
      return sendError(ws, code, `终端订阅未被接受（${code}）：${detail}。请确认该会话仍在运行，并在电脑端刷新会话列表后重试。`, rid);
    }
    if (typeof result === 'function') sub.unsubscribe = result;
    else if (result && typeof result.unsubscribe === 'function') sub.unsubscribe = result.unsubscribe;
    if (result && result.mode) sub.mode = String(result.mode).slice(0, 24);
    const initialOutput = result
      ? (result.backlog !== undefined ? result.backlog : (result.initialOutput !== undefined ? result.initialOutput : result.output))
      : undefined;
    if (Array.isArray(initialOutput)) {
      for (const item of initialOutput) ingestTerminalOutput(sessionId, item, { send: false });
    } else if (typeof initialOutput === 'string' || (initialOutput && typeof initialOutput === 'object')) {
      ingestTerminalOutput(sessionId, initialOutput, { send: false });
    }
    sub.buffering = false;
    const fromSeq = msg.fromSeq !== undefined && Number.isFinite(Number(msg.fromSeq)) ? Number(msg.fromSeq) : null;
    const replayed = replayTerminalBuffer(sessionId, fromSeq);
    const granted = isTerminalWriteGranted(sessionId);
    sendTerminalState(sessionId, 'subscribed', {
      mode: sub.mode,
      seq: latestTerminalSeq(sessionId),
      writeGranted: granted,
      allowWrite: granted,
      replayed,
      available: true,
      ...(result && result.state ? { sessionState: String(result.state).slice(0, 40) } : {}),
    });
    if (pendingState) {
      const st = pendingState;
      pendingState = null;
      sendTerminalState(sessionId, st.state, { mode: sub.mode, writeGranted: granted, allowWrite: granted, ...st.meta });
    }
    for (const ev of pendingEvents) {
      if (browser) send(browser, { type: OUTBOUND.SESSION_EVENT, sessionId, event: ev });
    }
    pendingEvents = [];
    return undefined;
  }

  async function handleTerminalUnsubscribe(ws, msg, rid) {
    const sessionId = String(msg.sessionId || '').trim();
    if (!sessionId) {
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '终端退订缺少会话标识（UNSUPPORTED_ACTION）：请求里没有 sessionId。请重新选择要退订的会话后再试。', rid);
    }
    const sub = terminalSubscriptions.get(sessionId) || null;
    terminalSubscriptions.delete(sessionId);
    let capabilityCalled = false;
    try {
      if (sub && typeof sub.unsubscribe === 'function') {
        capabilityCalled = true;
        await sub.unsubscribe({ sessionId, reason: 'client_unsubscribe' });
      } else if (typeof caps.unsubscribeSession === 'function') {
        capabilityCalled = true;
        await caps.unsubscribeSession({ sessionId, role: browserAuth?.role || null });
      }
    } catch (err) {
      const detail = redactSensitive(String((err && err.message) || err), '');
      logger?.warn?.(`[web-remote] 终端退订清理失败 session=${sessionId.slice(0, 80)}: ${detail}`);
    }
    // 本地订阅已移除；桌面端没有退订钩子时也绝不把手机卡在「已订阅」假象里，
    // 同时回一帧 UNSUPPORTED_ACTION 让调用方明确知道钩子缺失。
    sendTerminalState(sessionId, 'unsubscribed', {
      ok: true,
      capabilityCalled,
      wasSubscribed: Boolean(sub),
      ...(capabilityCalled ? {} : { warning: ERROR_CODE.UNSUPPORTED_ACTION }),
    });
    if (!capabilityCalled) {
      sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '桌面端未提供终端退订能力（UNSUPPORTED_ACTION）：当前电脑端没有取消订阅钩子，本地订阅已停止、不会再收到该会话输出。请刷新电脑端远程控制页或更新到支持终端流的版本。', rid);
    }
    return undefined;
  }

  async function handleTerminalInput(ws, msg, rid) {
    const sessionId = String(msg.sessionId || '').trim();
    const text = typeof msg.text === 'string' ? msg.text : (msg.text == null ? '' : String(msg.text));
    const role = browserAuth?.role || null;
    const deviceId = browserAuth?.deviceId || null;
    const auditBase = { kind: INBOUND.TERMINAL_INPUT, sessionId, role, deviceId, text };
    if (role !== ROLE.OPERATOR) {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.FORBIDDEN });
      return sendError(ws, ERROR_CODE.FORBIDDEN, terminalRoleForbiddenMessage(role, INBOUND.TERMINAL_INPUT), rid);
    }
    if (!sessionId) {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.UNSUPPORTED_ACTION });
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '终端输入缺少会话标识（UNSUPPORTED_ACTION）：请求里没有 sessionId。请先在终端视图选择要操作的会话后重试。', rid);
    }
    if (!text) {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.UNSUPPORTED_ACTION });
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '终端输入为空（UNSUPPORTED_ACTION）：没有可发送的命令。请先输入内容再点发送。', rid);
    }
    if (text.length > TERMINAL_LIMITS.MAX_INPUT_CHARS) {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.UNSUPPORTED_ACTION });
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, `终端输入过长（UNSUPPORTED_ACTION）：${text.length} 字符超过上限 ${TERMINAL_LIMITS.MAX_INPUT_CHARS} 字符。请把命令拆成多段后重试。`, rid);
    }
    if (!isTerminalWriteGranted(sessionId)) {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.FORBIDDEN });
      return sendError(ws, ERROR_CODE.FORBIDDEN, terminalGrantForbiddenMessage(), rid);
    }
    if (typeof caps.sessionInput !== 'function') {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.UNSUPPORTED_ACTION });
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '桌面端未提供终端输入能力（UNSUPPORTED_ACTION）：当前电脑端版本没有开放向会话写入输入。请把电脑端更新到支持终端流的新版本后重试。', rid);
    }
    try {
      const r = await caps.sessionInput({ sessionId, text, role, deviceId, allowWrite: true });
      if (r && r.ok === false) {
        const code = r.code || ERROR_CODE.UNSUPPORTED_ACTION;
        const detail = redactSensitive(String(r.message || '桌面端未接受本次输入'), text);
        recordTerminalAudit({ ...auditBase, ok: false, code });
        return sendError(ws, code, `终端输入未被接受（${code}）：${detail}。请确认该会话仍在运行、写入授权仍有效后重试。`, rid);
      }
      recordTerminalAudit({ ...auditBase, ok: true });
      send(ws, { type: OUTBOUND.TERMINAL_EVENT, sessionId, kind: 'input_ack', requestId: rid, ok: true, accepted: true });
      return undefined;
    } catch (err) {
      const detail = redactSensitive(String((err && err.message) || err), text);
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.HOST_UNAVAILABLE });
      logger?.warn?.(`[web-remote] 终端输入失败 session=${sessionId.slice(0, 80)}: ${detail}`);
      return sendError(ws, ERROR_CODE.HOST_UNAVAILABLE, `终端输入失败（DESKTOP_DISCONNECTED）：${detail}。请确认桌面端 host 进程仍在运行后重试。`, rid);
    }
  }

  async function handleTerminalInterrupt(ws, msg, rid) {
    const sessionId = String(msg.sessionId || '').trim();
    const role = browserAuth?.role || null;
    const deviceId = browserAuth?.deviceId || null;
    const auditBase = { kind: INBOUND.TERMINAL_INTERRUPT, sessionId, role, deviceId, text: '' };
    if (role !== ROLE.OPERATOR) {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.FORBIDDEN });
      return sendError(ws, ERROR_CODE.FORBIDDEN, terminalRoleForbiddenMessage(role, INBOUND.TERMINAL_INTERRUPT), rid);
    }
    if (!sessionId) {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.UNSUPPORTED_ACTION });
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '终端中断缺少会话标识（UNSUPPORTED_ACTION）：请求里没有 sessionId。请先在终端视图选择要操作的会话后重试。', rid);
    }
    if (!isTerminalWriteGranted(sessionId)) {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.FORBIDDEN });
      return sendError(ws, ERROR_CODE.FORBIDDEN, terminalGrantForbiddenMessage(), rid);
    }
    if (typeof caps.sessionInterrupt !== 'function') {
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.UNSUPPORTED_ACTION });
      return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '桌面端未提供终端中断能力（UNSUPPORTED_ACTION）：当前电脑端版本没有开放中断会话。请把电脑端更新到支持终端流的新版本后重试。', rid);
    }
    try {
      const r = await caps.sessionInterrupt({ sessionId, role, deviceId, allowWrite: true });
      if (r && r.ok === false) {
        const code = r.code || ERROR_CODE.UNSUPPORTED_ACTION;
        const detail = redactSensitive(String(r.message || '桌面端未接受中断请求'), '');
        recordTerminalAudit({ ...auditBase, ok: false, code });
        return sendError(ws, code, `终端中断未被接受（${code}）：${detail}。请确认该会话仍在运行后重试。`, rid);
      }
      recordTerminalAudit({ ...auditBase, ok: true });
      send(ws, { type: OUTBOUND.TERMINAL_EVENT, sessionId, kind: 'interrupt_ack', requestId: rid, ok: true, accepted: true });
      return undefined;
    } catch (err) {
      const detail = redactSensitive(String((err && err.message) || err), '');
      recordTerminalAudit({ ...auditBase, ok: false, code: ERROR_CODE.HOST_UNAVAILABLE });
      logger?.warn?.(`[web-remote] 终端中断失败 session=${sessionId.slice(0, 80)}: ${detail}`);
      return sendError(ws, ERROR_CODE.HOST_UNAVAILABLE, `终端中断失败（DESKTOP_DISCONNECTED）：${detail}。请确认桌面端 host 进程仍在运行后重试。`, rid);
    }
  }

  async function dispatch(ws, msg) {
    const type = msg.khy_type;
    const rid = msg.requestId;
    if (!browserAuth) {
      return sendError(ws, ERROR_CODE.UNAUTHORIZED, '尚未通过配对校验（UNAUTHORIZED）：桌面端还没点「同意」或 token 已失效。请在桌面端点「同意」后重试，或重新扫码。', rid);
    }
    if (!scopeAllows(browserAuth.role, type)) {
      if (isTerminalType(type) && isWriteAction(type)) {
        recordTerminalAudit({
          kind: type,
          sessionId: msg.sessionId,
          role: browserAuth.role,
          text: type === INBOUND.TERMINAL_INPUT ? msg.text : '',
          ok: false,
          code: ERROR_CODE.FORBIDDEN,
        });
      }
      return sendError(ws, ERROR_CODE.FORBIDDEN, terminalRoleForbiddenMessage(browserAuth.role, type), rid);
    }
    try {
      switch (type) {
        case INBOUND.HEARTBEAT:
          return send(ws, { type: OUTBOUND.HEARTBEAT, client_ts: msg.client_ts ?? Date.now() });
        case INBOUND.WORKSPACE_LIST:
          return send(ws, { type: OUTBOUND.WORKSPACE_LIST, requestId: rid, ok: true, result: await caps.listWorkspaces() });
        case INBOUND.TASK_LIST:
          return send(ws, { type: OUTBOUND.TASK_LIST, requestId: rid, ok: true, result: await caps.listTasks({ workspacePath: msg.workspacePath }) });
        case INBOUND.SESSION_MESSAGES:
          return send(ws, { type: OUTBOUND.SESSION_MESSAGES, requestId: rid, ok: true, result: await caps.loadSession({ sessionId: msg.sessionId }) });
        case INBOUND.SESSION_SEND: {
          const text = String(msg.text || '').trim();
          if (!text) return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, '消息内容为空（UNSUPPORTED_ACTION）：没有可发送的文本。请先输入内容再点发送。', rid);
          send(ws, { type: OUTBOUND.SESSION_SEND, requestId: rid, ok: true, result: { accepted: true } });
          const p = caps.sendMessage({ sessionId: msg.sessionId, text });
          Promise.resolve(p).catch((err) => {
            sendError(ws, ERROR_CODE.HOST_UNAVAILABLE, `模型无输出（DESKTOP_DISCONNECTED）：${String(err && err.message ? err.message : err).slice(0, 200)}。请运行 khy gateway status 检查通道后重试`);
          });
          return undefined;
        }
        case INBOUND.SESSION_ABORT:
          await caps.abort?.();
          return send(ws, { type: OUTBOUND.SESSION_SEND, requestId: rid, ok: true, result: { aborted: true } });
        case INBOUND.CONTROL_RESPONSE:
          await caps.respondControl?.({ requestId: msg.requestId, response: msg.response });
          return undefined;
        case INBOUND.TERMINAL_SUBSCRIBE:
          return handleTerminalSubscribe(ws, msg, rid);
        case INBOUND.TERMINAL_UNSUBSCRIBE:
          return handleTerminalUnsubscribe(ws, msg, rid);
        case INBOUND.TERMINAL_INPUT:
          return handleTerminalInput(ws, msg, rid);
        case INBOUND.TERMINAL_INTERRUPT:
          return handleTerminalInterrupt(ws, msg, rid);
        default:
          return sendError(ws, ERROR_CODE.UNSUPPORTED_ACTION, `不支持的动作（UNSUPPORTED_ACTION）：${type} 不在协议允许列表。请把两端更新到同一版本后重试。`, rid);
      }
    } catch (err) {
      logger?.warn?.(`[web-remote] ${type} 处理失败: ${String(err)}`);
      return sendError(ws, ERROR_CODE.HOST_UNAVAILABLE, `桌面端处理 ${type} 失败（DESKTOP_DISCONNECTED）：${String(err && err.message ? err.message : err).slice(0, 200)}。请确认桌面端 host 进程仍在运行后重试。`, rid);
    }
  }

  // ── 生命周期 ─────────────────────────────────────────────────

  function listenOn(candidate) {
    return new Promise((resolve, rejectFn) => {
      const probe = http.createServer();
      const onError = (err) => {
        probe.removeListener('listening', ok);
        rejectFn(err);
      };
      const ok = () => probe.close(() => resolve(candidate));
      probe.once('error', onError);
      probe.listen(candidate, bindHostOf(), ok);
    });
  }

  function attachSocket(ws, req) {
    // 同源校验：手机页由本服务直出，Origin 必须等于本服务地址（原生客户端无 Origin 放行）。
    const origin = String(req.headers.origin || '').trim();
    if (origin) {
      try {
        const o = new URL(origin);
        if (o.hostname !== displayHost() && o.hostname !== 'localhost' && o.hostname !== '127.0.0.1') {
          ws.close(1008, 'cross-origin');
          return;
        }
      } catch {
        ws.close(1008, 'bad-origin');
        return;
      }
    }
    ws.__lastActivity = Date.now();
    logger?.info?.(
      `[web-remote] 手机页接入 ${req.socket.remoteAddress || '?'} origin=${req.headers.origin || '-'} ua=${String(req.headers['user-agent'] || '').slice(0, 60)}`,
    );
    ws.on('message', (raw) => {
      ws.__lastActivity = Date.now();
      const parsed = parseFrame(raw);
      if (!parsed.ok) {
        logger?.warn?.(`[web-remote] 入站帧被拒 ${req.socket.remoteAddress || '?'}: ${parsed.reason}`);
        sendError(ws, parsed.code, parsed.reason);
        return;
      }
      const m = parsed.message;
      logger?.info?.(
        `[web-remote] 收到 ${m.khy_type} · ${req.socket.remoteAddress || '?'}${m.token ? ' token=有' : ''}${m.pairCode ? ' pairCode=有' : ''}`,
      );
      if (m.khy_type === INBOUND.BOOTSTRAP) {
        theme = ['dark', 'light'].includes(m.theme) ? m.theme : theme;
        void handleBootstrap(ws, m);
        return;
      }
      void dispatch(ws, m);
    });
    ws.on('close', () => {
      if (ws === browser) {
        cleanupTerminalSubscriptions('socket_closed');
        browser = null;
        browserAuth = null;
        if (status === STATUS.ACTIVE) {
          emit(STATUS.RUNNING, `等待手机连接 · ${pairUrl() || '本地地址'}（桌面端会话仍在运行，未中断）${tlsNote()}`);
        }
      }
    });
  }

  function handleRequest(req, res) {
    const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (u.pathname === HEALTH_PATH) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, service: 'khy-web-remote' }));
      return;
    }
    if (u.pathname === PAGE_PATH || u.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderMobilePage({ heartbeatIntervalMs: HEARTBEAT_INTERVAL_MS }));
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }

  function handleUpgrade(req, socket, head) {
    const u = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    if (u.pathname !== WS_PATH) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => attachSocket(ws, req));
  }

  async function startTls() {
    let candidate = null;
    try {
      const pfx = fs.readFileSync(String((tlsOpts && tlsOpts.p12Path) || ''));
      // 构造期读 pfx/passphrase，坏口令/坏文件在这里就报错，不会半启动。
      candidate = https.createServer({
        pfx,
        passphrase: String((tlsOpts && tlsOpts.passphrase) || ''),
        minVersion: 'TLSv1.2',
      }, handleRequest);
      candidate.on('upgrade', handleUpgrade);
      await new Promise((resolve, rejectFn) => {
        const onError = (err) => {
          candidate.removeListener('listening', onListening);
          rejectFn(err);
        };
        const onListening = () => {
          candidate.removeListener('error', onError);
          resolve();
        };
        candidate.once('error', onError);
        candidate.once('listening', onListening);
        candidate.listen(configuredTlsPort, bindHostOf());
      });
      tlsServer = candidate;
      tlsPort = configuredTlsPort;
      tlsEnabled = true;
      tlsError = null;
      logger?.info?.(
        `[web-remote] HTTPS 已监听 ${bindHostOf()}:${tlsPort}${tlsFingerprint ? ` pin=${tlsFingerprint}` : ''}`,
      );
      return true;
    } catch (err) {
      if (candidate) {
        try {
          candidate.close();
        } catch {
          /* not listening yet */
        }
      }
      tlsServer = null;
      tlsPort = 0;
      tlsEnabled = false;
      tlsError = err && err.code === 'EADDRINUSE'
        ? `端口 ${configuredTlsPort} 被占用（EADDRINUSE），HTTP ${port} 仍可用；请释放该端口后重启远程控制`
        : `证书材料无法加载或监听 ${configuredTlsPort} 失败（${String((err && err.message) || err).slice(0, 160)}），HTTP ${port} 仍可用；请检查 device-link.p12 与口令后重启远程控制`;
      logger?.warn?.(`[web-remote] ${tlsError}`);
      return false;
    }
  }

  async function start() {
    if (server) return { port, url: pairUrl(), status, tlsPort: tlsEnabled ? tlsPort : 0 };
    emit(STATUS.STARTING, `启动远程控制服务，探测端口 ${basePort}…`);
    let lastErr = null;
    for (let i = 0; i <= MAX_PORT_RETRIES; i += 1) {
      const candidate = basePort + i;
      try {
        // eslint-disable-next-line no-await-in-loop
        await listenOn(candidate);
        port = candidate;
        break;
      } catch (err) {
        lastErr = err;
        logger?.warn?.(`[web-remote] 端口 ${candidate} 被占用，顺延中（第 ${i + 1}/${MAX_PORT_RETRIES + 1} 次）`);
      }
    }
    if (!port) {
      emit(STATUS.ERROR, `远程控制启动失败：端口 ${basePort}-${basePort + MAX_PORT_RETRIES} 均被占用（${String(lastErr && lastErr.code ? lastErr.code : lastErr)}），请设置 KHY_REMOTE_PORT 后重试`);
      throw new Error(detail);
    }

    server = http.createServer(handleRequest);
    const WebSocketServer = loadWs();
    wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', handleUpgrade);

    await new Promise((resolve, rejectFn) => {
      server.once('error', rejectFn);
      server.listen(port, bindHostOf(), resolve);
    });

    // TLS 失败只禁用 HTTPS，HTTP 9413 继续服务；原因写进 status 供面板/手机诊断。
    tlsError = initialTlsError;
    tlsEnabled = false;
    tlsPort = 0;
    if (tlsOpts) await startTls();

    // 空闲清扫：只按「多久没收到消息」判定，不设墙钟 kill（RUNTIME-003）。
    idleTimer = setInterval(() => {
      const now = Date.now();
      for (const client of wss?.clients || new Set()) {
        if (now - (client.__lastActivity || now) > SOCKET_IDLE_LIMIT_MS) {
          sendError(client, ERROR_CODE.EXPIRED, '手机侧 45 秒无心跳，已断开这个页面（SESSION_EXPIRED）：页面可能已关闭或网络中断。请重新扫码连接。');
          try {
            client.terminate();
          } catch {
            /* ignore */
          }
          if (client === browser) {
            cleanupTerminalSubscriptions('idle_timeout');
            browser = null;
            browserAuth = null;
          }
        }
      }
    }, HEARTBEAT_INTERVAL_MS);
    idleTimer.unref?.();

    await ensureCode();
    emit(STATUS.RUNNING, `等待手机连接 · ${pairUrl()}（配对码 ${code.expiresAt - Date.now() > 0 ? Math.round((code.expiresAt - Date.now()) / 60000) : 0} 分钟后过期）${tlsNote()}`);
    logger?.info?.(`[web-remote] 已监听 ${bindHostOf()}:${port}`);
    return { port, url: pairUrl(), status, tlsPort: tlsEnabled ? tlsPort : 0 };
  }

  async function stop() {
    if (idleTimer) clearInterval(idleTimer);
    idleTimer = null;
    cleanupTerminalSubscriptions('server_stop');
    dropBrowser(browser, ERROR_CODE.KICKED, '桌面端已关闭 Web 远程控制（KICKED）：远程控制服务已停止。请在桌面端重新开启后扫码。');
    terminalSubscriptions.clear();
    terminalBuffers.clear();
    terminalSessionGrants.clear();
    terminalDeviceGrants.clear();
    terminalWriteGrant = initialWriteGrant;
    browser = null;
    browserAuth = null;
    if (wss) {
      for (const c of wss.clients) {
        try {
          c.terminate();
        } catch {
          /* ignore */
        }
      }
      wss.close();
      wss = null;
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
      server = null;
    }
    if (tlsServer) {
      const closing = tlsServer;
      tlsServer = null;
      await new Promise((resolve) => closing.close(() => resolve()));
    }
    tlsEnabled = false;
    tlsPort = 0;
    port = 0;
    code = null;
    qrDataUrl = null;
    pairing.clear();
    emit(STATUS.IDLE, '等待连接。');
    logger?.info?.('[web-remote] 已停止');
  }

  return {
    start,
    stop,
    getStatus: () => ({
      status,
      detail,
      url: pairUrl(),
      port,
      bindHost: bindHostOf(),
      lanEnabled: bindHostOf() === '0.0.0.0',
      pairCode: code ? code.code : null,
      pairCodeExpiresAt: code ? code.expiresAt : null,
      qrDataUrl,
      phoneConnected: Boolean(browser),
      role: browserAuth ? browserAuth.role : null,
      forwardedEvents: forwarded,
      devices: pairing.listDevices(),
      pending: pairing.pendingRequests(),
      terminal: {
        available: typeof caps.subscribeSession === 'function',
        writeGranted: isTerminalWriteGranted(null),
        subscriptions: Array.from(terminalSubscriptions.keys()),
        bufferedSessions: Array.from(terminalBuffers.keys()),
        auditCount: terminalAuditRing.length,
        audit: terminalAuditRing.slice(-50),
      },
      ...tlsStatus(),
    }),
    /** 桌面端点了「同意」：发 token 并把当前等待中的 socket 升级为已连接。 */
    async approvePairing(pairingId, role, options = {}) {
      const r = await pairing.approve(pairingId, role === ROLE.OPERATOR ? ROLE.OPERATOR : ROLE.VIEWER);
      if (!r.ok) return r;
      if (options && typeof options.allowWrite === 'boolean' && r.device && r.device.deviceId) {
        terminalDeviceGrants.set(String(r.device.deviceId), options.allowWrite);
      }
      const target = browser;
      if (target) {
        browserAuth = { deviceId: r.device.deviceId, role: r.device.role, token: r.token };
        await replyBootstrap(target, true, r.token);
        emit(STATUS.ACTIVE, `手机已连接 · ${r.device.name}（${r.device.role}），已转发 ${forwarded} 条事件`);
      }
      return { ok: true, device: r.device, writeGranted: isTerminalWriteGranted(null) };
    },
    rejectPairing: (pairingId) => pairing.reject(pairingId),
    async revokeDevice(deviceId) {
      await pairing.revoke(deviceId);
      if (browserAuth && browserAuth.deviceId === String(deviceId)) {
        dropBrowser(browser, ERROR_CODE.KICKED, '桌面端已撤销这台设备的配对（KICKED）：旧 token 已作废。请在桌面端重新生成二维码后扫码。');
      }
      return { ok: true };
    },
    async refreshQr() {
      code = await pairing.rotate();
      qrDataUrl = await renderQrDataUrl(pairUrl());
      dropBrowser(browser, ERROR_CODE.KICKED, '桌面端刷新了二维码（KICKED）：旧配对码与 token 已失效。请重新扫码连接。');
      emit(STATUS.RUNNING, `等待手机连接 · ${pairUrl()}（新配对码已生成，旧链接同时作废）${tlsNote()}`);
      return { url: pairUrl(), qrDataUrl, code: code.code };
    },
    /** 桌面 main 把 host 的 ai.* 事件灌进来转发给手机。 */
    broadcastStream(event) {
      if (!browser) return false;
      seq += 1;
      forwarded += 1;
      return send(browser, { type: OUTBOUND.STREAM, seq, event });
    },
    broadcastControl(request) {
      if (!browser) return false;
      return send(browser, { type: OUTBOUND.CONTROL_REQUEST, ...request });
    },
    /** 把某个会话的终端输出灌进来：入环形缓冲（每会话 ≤500 条），并推给已订阅的手机。 */
    broadcastTerminalOutput(sessionId, payload) {
      const sid = String(sessionId || '').trim();
      if (!sid) return null;
      return ingestTerminalOutput(sid, payload, { send: true });
    },
    /** 把会话状态（subscribed/running/exited/...）送给已订阅该会话的手机。 */
    broadcastTerminalState(sessionId, state, meta) {
      const sid = sessionId ? String(sessionId).trim() : null;
      if (sid && !terminalSubscriptions.has(sid)) return false;
      const granted = isTerminalWriteGranted(sid);
      const extra = meta && typeof meta === 'object' ? meta : {};
      return sendTerminalState(sid, state, { writeGranted: granted, allowWrite: granted, ...extra });
    },
    /** 多路复用会话事件：仅转发给已订阅 sessionId 的手机。 */
    broadcastSessionEvent(sessionId, event) {
      const sid = String(sessionId || '').trim();
      if (!sid || !terminalSubscriptions.has(sid) || !browser) return false;
      return send(browser, { type: OUTBOUND.SESSION_EVENT, sessionId: sid, event });
    },
    /** 桌面端显式授权/撤销终端写入（allowWrite）；默认拒绝。 */
    grantTerminalWrite,
    setTerminalWriteGrant: grantTerminalWrite,
    revokeTerminalWrite(sessionId) {
      if (typeof sessionId === 'string' && sessionId.trim()) {
        terminalSessionGrants.set(sessionId.trim(), false);
        notifyTerminalGrant(sessionId.trim());
        return { ok: true, sessionId: sessionId.trim(), writeGranted: false };
      }
      terminalWriteGrant = false;
      terminalSessionGrants.clear();
      terminalDeviceGrants.clear();
      notifyTerminalGrant(null);
      return { ok: true, writeGranted: false };
    },
    terminalWriteGranted: (sessionId) => isTerminalWriteGranted(sessionId),
    getTerminalAudit: () => terminalAuditRing.map((entry) => ({ ...entry })),
    getTerminalBuffer(sessionId) {
      const buf = terminalBufferFor(sessionId, false);
      return buf ? buf.items.map((item) => ({ ...item })) : [];
    },
    paths: { PAGE_PATH, WS_PATH, HEALTH_PATH },
  };
}

module.exports = {
  createWebRemoteServer,
  renderQrDataUrl,
  MAX_PORT_RETRIES,
  PAGE_PATH,
  WS_PATH,
  HEALTH_PATH,
};
