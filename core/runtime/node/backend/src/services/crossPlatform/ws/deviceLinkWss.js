'use strict';

/**
 * deviceLinkWss.js — 设备出向链路（手机 → PC）的 WSS 服务端（产品常驻版）。
 *
 * 生命周期：server.js 启动早期 prepareSharedRegistry() 之后由 deviceLinkHost
 * 拉起（默认开，KHY_DEVICE_LINK_AUTOSTART=0 关）。本模块仍只提供
 * startDeviceLinkServer；谁决定常驻由 host/server 决定。
 *
 * 协议与 syncServer 逐字同形（设备只学会一种说话方式）：
 *   Client → Server: { type:'auth', deviceId, publicKey, ts, sig, platform, deviceName }
 *                     { type:'ping', ts }
 *                     { type:'enroll:request', deviceId, publicKey, ts, sig, ticket, msg_id }
 *                     { type:'session:join', sessionId }
 *   Server → Client: { type:'auth:ok', deviceId, userId, platforms, via, timestamp }
 *                     { type:'auth:error', error, code }
 *                     { type:'enroll:ok', deviceId, userId, protocol, reply_to? }
 *                     { type:'pong', timestamp }
 *                     { type:'error', protocol:2, msg_id, reply_to, code, message, ... }
 *                     { type:'session:joined', sessionId, participants }
 *                     { type:'command', command, payload, sessionId, msg_id }
 *
 * 鉴权只走设备签名这一条路（deviceSignatureAuth.verifyAuthFrame）：没有 token
 * 分支可回落。登记表必须与 REST/syncServer 共用 deviceSignatureAuth 的进程内
 * 单例（getRegistry）；只有测试显式传 registryFile/maxDevices 时才新建隔离实例。
 *
 * admin 口（只绑 127.0.0.1）不是授权边界：所有路由统一要求 loopback 来源、
 * Host 白名单、拒绝任何 Origin 头、`x-khy-admin-token`（每进程随机、写 runtime
 * 文件 0600）、JSON 接口 Content-Type=application/json（415），transfer push
 * 必须 application/octet-stream。失败不泄露细节。
 *
 * 重连竞态：设备记录绑定 ws 身份；close/error 只有在当前记录的 ws === 触发
 * 回调的 ws 时才删除；新 auth 替换旧 ws 时显式关闭旧连接且旧 close 不误删新。
 */

const https = require('https');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { WebSocketServer } = require('ws');
const {
  DeviceKeyRegistry, defaultDeviceKeyStateFile, getRegistry, ERR, parsePublicKey, MAX_SKEW_MS,
} = require('./deviceSignatureAuth');
const {
  FRAME_TYPES, DIRECTIONS, DEVICE_LINK_PROTOCOL_VERSION, ERROR_CODES, enrollSigningPayload,
} = require('@khy/core/contracts');
const deviceLinkFeatureRouter = require('./deviceLinkFeatureRouter');
const {
  createDeviceClipboardSyncService,
  registerClipboardHandlers,
} = require('./deviceClipboardSyncService');
const {
  createDeviceNotificationMirrorService,
  registerNotificationHandlers,
  notificationAdminHandlers,
} = require('./deviceNotificationMirrorService');
const {
  createDeviceLinkTransferPair,
} = require('./deviceFileTransferService');
const { createDeviceScreenStreamService } = require('./deviceScreenStreamService');
const { createDeviceRemoteControlService } = require('./deviceRemoteControlService');
const { createDeviceScreenViewerServer } = require('./deviceScreenViewerServer');
const { createDeviceSensitiveDataService } = require('./deviceSensitiveDataService');
const {
  createDeviceDesktopMirrorService,
  registerDesktopHandlers,
} = require('./deviceDesktopMirrorService');
const {
  isCurrentConnection, deleteIfCurrentConnection, replaceDeviceConnection,
} = require('./deviceLinkConnections');
const mobileStudioHost = require('../../domain/workspace/mobileStudioHost');
const mobileStudioBuildHost = require('../../domain/workspace/mobileStudioBuildHost');
const mobileStudioSessionHost = require('../../domain/workspace/mobileStudioSession');
const messageCenterDispatcher = require('./messageCenterDispatcher');
const messageCenterService = require('../../messageCenter/messageCenterService');
const { resolveOwnerPrincipal } = require('../../messageCenter/owner');
const { PROTOCOL_VERSION } = require('../protocol');
const deviceLinkRuntime = require('../../../utils/deviceLinkRuntime');
const {
  DEVICE_LINK_WSS_PORT, DEVICE_LINK_ADMIN_PORT, DEVICE_LINK_MAX_DEVICES,
  DEVICE_LINK_ADMIN_REGISTER_PATH, DEVICE_LINK_ADMIN_STATE_PATH,
  DEVICE_LINK_CERT_FINGERPRINT_PIN, PAIR_WINDOW_TTL,
  DISCOVERY_PORT, DISCOVERY_INTERVAL_MS, DISCOVERY_TTL_MS, DISCOVERY_PROTOCOL,
  MANIFEST_MAX_ENTRIES, MANIFEST_MAX_BYTES, MANIFEST_MAX_TOTAL_ENTRIES,
  NOTIFICATION_MAX_ITEMS, FILE_MAX_BYTES,
} = require('../../../constants/serviceDefaults');

const CERT_META_VERSION = 1;
// TLS 证书 10 年：指纹 pin 在 App 里，换证书等于让所有装机换链路配置。
const CERT_VALIDITY_DAYS = 3650;
const ADMIN_REGISTER_PATH = DEVICE_LINK_ADMIN_REGISTER_PATH;
const ADMIN_STATE_PATH = DEVICE_LINK_ADMIN_STATE_PATH;
const ENROLL_OK_TYPE = FRAME_TYPES.ENROLL_OK;

const FILE_FRAME_HANDLER_TYPES = Object.freeze([
  FRAME_TYPES.FILE_MANIFEST,
  FRAME_TYPES.FILE_MANIFEST_ACK,
  FRAME_TYPES.FILE_OFFER,
  FRAME_TYPES.FILE_ACCEPT,
  FRAME_TYPES.FILE_REJECT,
  FRAME_TYPES.FILE_CHUNK,
  FRAME_TYPES.FILE_ACK,
  FRAME_TYPES.FILE_COMPLETE,
  FRAME_TYPES.FILE_DONE,
  FRAME_TYPES.FILE_CANCEL,
]);

function resolveTransferDataDir(opts) {
  if (opts && opts.transferDataDir) return path.resolve(String(opts.transferDataDir));
  try {
    return require('../../../utils/dataHome').getProjectDataDir('bridge', 'file-transfer');
  } catch {
    return path.join(os.tmpdir(), 'khy-device-link-transfers');
  }
}

/** admin /transfer/manifest 同时兼容嵌套 {manifest:{...}} 与扁平两种请求体。 */
function _normalizeTransferManifestPayload(body) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const manifest = b.manifest && typeof b.manifest === 'object' && !Array.isArray(b.manifest)
    ? b.manifest
    : b;
  const deviceId = String(b.deviceId || manifest.deviceId || '').trim();
  const jobId = String(b.jobId || b.job_id || manifest.jobId || manifest.job_id || '').trim();
  const manifestId = String(b.manifest_id || manifest.manifest_id || manifest.manifestId || jobId || '').trim();
  const entries = Array.isArray(manifest.entries) ? manifest.entries : null;
  const page = manifest.page !== undefined ? manifest.page : b.page;
  const pageCount = manifest.page_count !== undefined
    ? manifest.page_count
    : (b.page_count !== undefined ? b.page_count : b.pageCount);
  const direction = manifest.direction || b.direction || DIRECTIONS.PC_TO_PHONE;
  const totalEntries = manifest.total_entries !== undefined
    ? manifest.total_entries
    : (b.total_entries !== undefined ? b.total_entries : (entries ? entries.length : undefined));
  const totalBytes = manifest.total_bytes !== undefined
    ? manifest.total_bytes
    : (b.total_bytes !== undefined
      ? b.total_bytes
      : (entries ? entries.reduce((sum, e) => sum + (Number(e && e.size) || 0), 0) : undefined));
  const final = manifest.final !== undefined ? manifest.final : b.final;
  return {
    deviceId,
    jobId: jobId || manifestId,
    manifestId,
    direction,
    page,
    page_count: pageCount,
    total_entries: totalEntries,
    total_bytes: totalBytes,
    entries,
    final,
  };
}

/** 把 /transfer/push 的 octet-stream 流式写入 outbox 临时文件，边写边算 sha256。 */
function _readUploadToFile(req, tempPath, maxBytes) {
  return new Promise((resolve) => {
    let settled = false;
    let received = 0;
    let failed = false;
    const hash = crypto.createHash('sha256');
    let out;
    try {
      fs.mkdirSync(path.dirname(tempPath), { recursive: true });
      out = fs.createWriteStream(tempPath, { flags: 'wx' });
    } catch (err) {
      resolve({ ok: false, code: 'write_failed', error: String((err && err.message) || err) });
      return;
    }
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const fail = (code) => {
      if (failed) return;
      failed = true;
      try { out.destroy(); } catch { /* gone */ }
      try { req.destroy(); } catch { /* gone */ }
      try { fs.unlinkSync(tempPath); } catch { /* gone */ }
      finish({ ok: false, code });
    };
    req.on('aborted', () => fail('request_aborted'));
    req.on('error', () => fail('request_error'));
    req.on('data', (chunk) => {
      if (failed) return;
      received += chunk.length;
      if (received > maxBytes) {
        fail('body_too_large');
        return;
      }
      hash.update(chunk);
      if (!out.write(chunk)) {
        try { req.pause(); } catch { /* closed */ }
        out.once('drain', () => {
          if (failed) return;
          try { req.resume(); } catch { /* closed */ }
        });
      }
    });
    req.on('end', () => {
      if (failed) return;
      out.end(() => {
        if (failed) return;
        finish({ ok: true, bytes: received, sha256: hash.digest('hex') });
      });
    });
    out.on('error', () => fail('write_failed'));
  });
}

/**
 * 找 keytool。顺序：KHY_KEYTOOL 显式指定 → JAVA_HOME → PATH（where/command -v）。
 * 不写任何绝对路径字面量——JDK 的落点每台机器都不同。
 */
function findKeytool() {
  const exe = process.platform === 'win32' ? 'keytool.exe' : 'keytool';
  const candidates = [];
  if (process.env.KHY_KEYTOOL) candidates.push(process.env.KHY_KEYTOOL);
  if (process.env.JAVA_HOME) candidates.push(path.join(process.env.JAVA_HOME, 'bin', exe));
  for (const c of candidates) {
    try {
      execFileSync(c, ['-help'], { stdio: 'ignore', timeout: 15000, windowsHide: true });
      return c;
    } catch (e) {
      if (e && e.code === 'ENOENT') continue;
      return c;
    }
  }
  try {
    const probe = process.platform === 'win32'
      ? execFileSync('where.exe', ['keytool'], { timeout: 15000, windowsHide: true, encoding: 'utf8' })
      : execFileSync('command', ['-v', 'keytool'], { timeout: 15000, windowsHide: true, shell: true, encoding: 'utf8' });
    const first = String(probe).split(/\r?\n/).find((l) => l.trim().length > 0);
    if (first) return first.trim();
  } catch {
    /* fall through */
  }
  throw new Error('keytool 未找到：设置 KHY_KEYTOOL 或 JAVA_HOME，或把 JDK 的 bin 加入 PATH');
}

/** Node 的 X509Certificate.fingerprint256 是冒号分隔大写 hex；pin 侧统一成小写无冒号。 */
function normalizeFingerprint(fp) {
  return String(fp || '').replace(/:/g, '').toLowerCase();
}

/**
 * 生成（或复用）自签证书。幂等：cert/meta 都在 → 直接返回。
 * @param {{dir: string, force?: boolean}} opts dir 下落 device-link.p12 /
 *        device-link-cert.pem / device-link-cert-meta.json
 */
function ensureDeviceLinkCert({ dir, force = false } = {}) {
  if (!dir) throw new Error('证书目录不能为空');
  fs.mkdirSync(dir, { recursive: true });
  const p12Path = path.join(dir, 'device-link.p12');
  const pemPath = path.join(dir, 'device-link-cert.pem');
  const metaPath = path.join(dir, 'device-link-cert-meta.json');

  if (!force && fs.existsSync(p12Path) && fs.existsSync(pemPath) && fs.existsSync(metaPath)) {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const fp = normalizeFingerprint(new crypto.X509Certificate(fs.readFileSync(pemPath)).fingerprint256);
    if (fp !== meta.fingerprint) {
      meta.fingerprint = fp;
      fs.writeFileSync(metaPath, JSON.stringify({ ...meta, fingerprint: fp }, null, 2), 'utf8');
    }
    return { p12Path, pemPath, metaPath, fingerprint: fp, generated: false, passphrase: meta.passphrase };
  }

  const keytool = findKeytool();
  const passphrase = crypto.randomBytes(18).toString('base64url');
  const dname = 'CN=khy-os-device-link, O=KhyOS, C=CN';
  execFileSync(keytool, [
    '-genkeypair', '-alias', 'device-link',
    '-keyalg', 'RSA', '-keysize', '2048',
    '-validity', String(CERT_VALIDITY_DAYS),
    '-storetype', 'PKCS12',
    '-keystore', p12Path, '-storepass', passphrase,
    '-dname', dname,
  ], { stdio: 'ignore', timeout: 60000, windowsHide: true });
  execFileSync(keytool, [
    '-exportcert', '-rfc', '-alias', 'device-link',
    '-keystore', p12Path, '-storepass', passphrase, '-file', pemPath,
  ], { stdio: 'ignore', timeout: 30000, windowsHide: true });

  const fingerprint = normalizeFingerprint(new crypto.X509Certificate(fs.readFileSync(pemPath)).fingerprint256);
  const meta = {
    v: CERT_META_VERSION,
    fingerprint,
    passphrase,
    dname,
    validityDays: CERT_VALIDITY_DAYS,
    createdAt: new Date().toISOString(),
  };
  fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf8');
  return { p12Path, pemPath, metaPath, fingerprint, generated: true, passphrase };
}

function _now() { return Date.now(); }

function _sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

function _timingSafeEqualHex(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  try { return crypto.timingSafeEqual(left, right); } catch { return false; }
}

function _isLoopbackAddress(addr) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1';
}

function _mediaType(req) {
  return String((req.headers && req.headers['content-type']) || '').split(';')[0].trim().toLowerCase();
}

function _ownerKey(value) {
  if (value === null || value === undefined || value === '') return null;
  try {
    return resolveOwnerPrincipal({ ok: true, user: { id: value } });
  } catch {
    return String(value);
  }
}

function _ownerMatches(a, b) {
  const ka = _ownerKey(a);
  const kb = _ownerKey(b);
  if (ka && kb && ka === kb) return true;
  return String(a === null || a === undefined ? '' : a) === String(b === null || b === undefined ? '' : b);
}

function _readBody(req, maxBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        done({ ok: false, tooLarge: true });
        try { req.destroy(); } catch { /* already gone */ }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => done({ ok: true, buffer: Buffer.concat(chunks) }));
    req.on('error', (err) => done({ ok: false, error: String((err && err.message) || err) }));
  });
}

function _parseJsonBody(raw) {
  const text = raw && raw.toString ? raw.toString('utf8') : '';
  if (!text.trim()) return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, error: 'Invalid JSON' };
  }
}

function _listenOnce(server, port, host) {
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

function createAdminRequestHandler(ctx) {
  const {
    adminPort, adminToken, cert, state, registry, actualPorts,
    getStatePayload, handlers,
  } = ctx;
  const deny = (res, code, error) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error }));
  };
  const json = (res, code, obj) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  const allowedHosts = new Set([`127.0.0.1:${adminPort}`, `localhost:${adminPort}`]);
  const contentOk = (req, res, kind) => {
    const mt = _mediaType(req);
    const wanted = kind === 'octet' ? 'application/octet-stream' : 'application/json';
    if (mt !== wanted) {
      deny(res, 415, 'unsupported_media_type');
      return false;
    }
    return true;
  };

  return async (req, res) => {
    try {
      if (!_isLoopbackAddress(req.socket && req.socket.remoteAddress)) {
        deny(res, 403, 'forbidden');
        return;
      }
      if (Object.prototype.hasOwnProperty.call(req.headers, 'origin')) {
        deny(res, 403, 'forbidden');
        return;
      }
      const host = String(req.headers.host || '').trim().toLowerCase();
      if (!allowedHosts.has(host)) {
        deny(res, 403, 'forbidden');
        return;
      }
      const presented = req.headers['x-khy-admin-token'];
      if (typeof presented !== 'string' || !_timingSafeEqualHex(presented, adminToken)) {
        deny(res, 401, 'unauthorized');
        return;
      }
      let url;
      try { url = new URL(req.url, 'http://127.0.0.1'); } catch { return deny(res, 400, 'bad_request'); }
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (pathname === ADMIN_STATE_PATH && method === 'GET') {
        return json(res, 200, getStatePayload());
      }
      if (pathname === '/cert' && method === 'GET') {
        return json(res, 200, {
          ok: true,
          fingerprint: cert.fingerprint,
          pemPath: cert.pemPath,
          pin: DEVICE_LINK_CERT_FINGERPRINT_PIN,
          pinMatch: getStatePayload().pinMatch,
          publicKeyB64: getStatePayload().publicKeyB64,
          wssPort: actualPorts ? actualPorts.wssPort : undefined,
          adminPort: actualPorts ? actualPorts.adminPort : undefined,
        });
      }
      if (pathname === ADMIN_REGISTER_PATH && method === 'POST') {
        if (!contentOk(req, res, 'json')) return;
        const body = await _readBody(req, 65536);
        if (!body.ok) return json(res, body.tooLarge ? 413 : 400, { ok: false, error: body.tooLarge ? 'body_too_large' : 'bad_body' });
        const parsed = _parseJsonBody(body.buffer);
        if (!parsed.ok) return json(res, 400, { ok: false, error: 'Invalid JSON' });
        const m = parsed.value || {};
        if (!String(m.deviceId || '').trim()) {
          return json(res, 400, { ok: false, code: 'DEVICE_ID_MISMATCH', error: 'deviceId 必填且必须等于公钥派生值' });
        }
        const reg = registry();
        const userId = m.userId === undefined || m.userId === null || m.userId === ''
          ? 0
          : m.userId;
        const r = reg.enroll({
          deviceId: m.deviceId,
          publicKey: m.publicKey,
          userId,
          platform: m.platform || 'android',
          deviceName: m.deviceName || '',
          source: m.source === 'auto' ? 'auto' : 'manual',
        });
        if (!r.ok) {
          const extra = r.code === ERR.SLOTS_FULL
            ? { used: reg.list().length, max: handlers.maxDevices() }
            : {};
          return json(res, 400, { ok: false, code: r.code, ...extra });
        }
        handlers.noteRegistration(r);
        return json(res, 200, {
          ok: true,
          deviceId: r.deviceId,
          alreadyEnrolled: r.alreadyEnrolled,
          regSource: r.regSource,
          registeredAt: r.registeredAt,
        });
      }
      if (pathname === '/command' && method === 'POST') {
        if (!contentOk(req, res, 'json')) return;
        const body = await _readBody(req, 1024 * 1024);
        if (!body.ok) return json(res, body.tooLarge ? 413 : 400, { ok: false, error: body.tooLarge ? 'body_too_large' : 'bad_body' });
        const parsed = _parseJsonBody(body.buffer);
        if (!parsed.ok) return json(res, 400, { ok: false, error: 'Invalid JSON' });
        const m = parsed.value || {};
        if (!m.command) return json(res, 400, { ok: false, error: 'command 不能为空' });
        const sent = handlers.sendCommand(m);
        const explicitTarget = m.targetDeviceId || m.deviceId;
        if (explicitTarget && sent === 0) {
          return json(res, 404, { ok: false, code: 'DEVICE_NOT_CONNECTED', error: '目标设备不在线', sent: 0 });
        }
        return json(res, 200, { ok: sent > 0, sent });
      }
      if (pathname === '/pair/window' && method === 'GET') {
        return json(res, 200, { ok: true, ...handlers.pairWindowStatus() });
      }
      if (pathname === '/pair/window' && method === 'POST') {
        if (!contentOk(req, res, 'json')) return;
        const body = await _readBody(req, 65536);
        if (!body.ok) return json(res, body.tooLarge ? 413 : 400, { ok: false, error: body.tooLarge ? 'body_too_large' : 'bad_body' });
        const parsed = _parseJsonBody(body.buffer);
        if (!parsed.ok) return json(res, 400, { ok: false, error: 'Invalid JSON' });
        const m = parsed.value || {};
        const opened = handlers.openPairWindow({ ttlMs: m.ttlMs });
        return json(res, 200, { ok: true, ...opened });
      }
      if (pathname === '/remote-event' && method === 'POST') {
        if (!contentOk(req, res, 'json')) return;
        const body = await _readBody(req, 1024 * 1024);
        if (!body.ok) return json(res, body.tooLarge ? 413 : 400, { ok: false, error: body.tooLarge ? 'body_too_large' : 'bad_body' });
        const parsed = _parseJsonBody(body.buffer);
        if (!parsed.ok) return json(res, 400, { ok: false, error: 'Invalid JSON' });
        const m = parsed.value || {};
        const event = m.event !== undefined ? m.event : (m.payload !== undefined ? m.payload : m);
        const owner = m.ownerUserId !== undefined ? m.ownerUserId : m.userId;
        const frame = {
          command: 'remote:event',
          payload: event,
          sessionId: m.sessionId || '',
          msgId: m.msg_id || m.msgId || '',
        };
        const sent = owner !== undefined && owner !== null && owner !== ''
          ? handlers.broadcastToOwner(owner, frame)
          : handlers.broadcastCommand(frame);
        return json(res, 200, { ok: true, sent });
      }
      const transferService = ctx.transferService
        && typeof ctx.transferService.submitManifestPage === 'function'
        ? ctx.transferService
        : null;
      if (pathname === '/transfer/manifest' && method === 'POST') {
        if (!contentOk(req, res, 'json')) return;
        if (transferService) {
          if (typeof transferService.cleanupExpired === 'function') transferService.cleanupExpired();
          // 读上限放宽到 16×256KB，确保过大的清单能拿到 400 MANIFEST_TOO_LARGE 而不是连接被掐断。
          const body = await _readBody(req, MANIFEST_MAX_BYTES * 16);
          if (!body.ok) {
            if (body.tooLarge) {
              return json(res, 400, { ok: false, code: 'MANIFEST_TOO_LARGE', error: '清单请求体超过分页上限（单页 JSON ≤256KB）' });
            }
            return json(res, 400, { ok: false, code: 'VALIDATION_ERROR', error: 'bad_body' });
          }
          if (body.buffer.length > MANIFEST_MAX_BYTES + 4096) {
            return json(res, 400, { ok: false, code: 'MANIFEST_TOO_LARGE', error: '清单请求体超过分页上限（单页 JSON ≤256KB）：请减小每页条目后重试' });
          }
          const parsed = _parseJsonBody(body.buffer);
          if (!parsed.ok) return json(res, 400, { ok: false, code: 'INVALID_JSON', error: 'Invalid JSON' });
          const result = transferService.submitManifestPage(_normalizeTransferManifestPayload(parsed.value));
          if (!result || result.ok !== true) {
            const status = Number(result && result.statusCode) || 400;
            return json(res, status, {
              ok: false,
              code: (result && result.code) || 'VALIDATION_ERROR',
              error: (result && result.message) || '清单接收失败',
              ...(result && result.details ? { details: result.details } : {}),
            });
          }
          return json(res, Number(result.statusCode) || 202, {
            ok: true,
            jobId: result.jobId,
            manifestId: result.manifestId,
            page: result.page,
            pageCount: result.pageCount,
            state: result.state,
            forwarded: result.forwarded === true,
            ...(result.duplicate ? { duplicate: true } : {}),
          });
        }
        const body = await _readBody(req, MANIFEST_MAX_BYTES + 65536);
        if (!body.ok) return json(res, body.tooLarge ? 413 : 400, { ok: false, error: body.tooLarge ? 'body_too_large' : 'bad_body' });
        const parsed = _parseJsonBody(body.buffer);
        if (!parsed.ok) return json(res, 400, { ok: false, error: 'Invalid JSON' });
        const m = parsed.value || {};
        const manifest = m.manifest && typeof m.manifest === 'object' ? m.manifest : m;
        const entries = Array.isArray(manifest.entries) ? manifest.entries : [];
        if (entries.length > MANIFEST_MAX_ENTRIES
          || Number(manifest.totalEntries || manifest.total_entries || entries.length) > MANIFEST_MAX_TOTAL_ENTRIES
          || body.buffer.length > MANIFEST_MAX_BYTES) {
          return json(res, 400, { ok: false, code: 'MANIFEST_TOO_LARGE', error: '清单超过分页/总量上限' });
        }
        const jobId = String(m.jobId || m.job_id || crypto.randomUUID());
        const job = {
          jobId,
          direction: m.direction || manifest.direction || '',
          entries: entries.length,
          bytes: Number(manifest.totalBytes || manifest.total_bytes || 0) || 0,
          status: 'manifest',
          createdAt: _now(),
          manifest,
        };
        state.transfers.set(jobId, job);
        if (state.transfers.size > 100) {
          const first = state.transfers.keys().next().value;
          if (first !== undefined) state.transfers.delete(first);
        }
        return json(res, 200, { ok: true, jobId, entries: job.entries });
      }
      if (pathname === '/transfer/push' && method === 'POST') {
        if (!contentOk(req, res, 'octet')) return;
        if (transferService) {
          const declaredRaw = req.headers['content-length'];
          const declared = /^\d+$/.test(String(declaredRaw === undefined ? '' : declaredRaw).trim())
            ? Number(declaredRaw)
            : NaN;
          if (!Number.isFinite(declared)) {
            return json(res, 400, { ok: false, code: 'content_length_required', error: '缺少合法的 Content-Length：请按清单条目大小上传并带上长度' });
          }
          const maxBytes = Number(transferService.maxFileBytes) > 0 ? Number(transferService.maxFileBytes) : FILE_MAX_BYTES;
          if (declared > maxBytes) {
            return json(res, 413, { ok: false, code: 'transfer_too_large', error: `上传大小 ${declared} 超过上限 ${maxBytes}：请压缩或分卷后重试` });
          }
          if (typeof transferService.cleanupExpired === 'function') transferService.cleanupExpired();
          const jobId = String(
            url.searchParams.get('jobId')
            || url.searchParams.get('job_id')
            || req.headers['x-khy-transfer-job']
            || '',
          ).trim();
          const entryPath = String(
            url.searchParams.get('path')
            || url.searchParams.get('entry')
            || req.headers['x-khy-transfer-path']
            || '',
          ).trim();
          if (!jobId) {
            return json(res, 400, { ok: false, code: 'VALIDATION_ERROR', error: 'jobId 必填：请在查询参数或 x-khy-transfer-job 指定任务号' });
          }
          const prepared = transferService.prepareEntryUpload(jobId, entryPath || null, declared);
          if (!prepared || prepared.ok !== true) {
            try { req.resume(); } catch { /* gone */ }
            const status = Number(prepared && prepared.statusCode) || 400;
            return json(res, status, {
              ok: false,
              code: (prepared && prepared.code) || 'VALIDATION_ERROR',
              error: (prepared && prepared.message) || '无法开始上传',
            });
          }
          const tempPath = prepared.tempPath
            || `${prepared.finalPath}.part-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
          const uploaded = await _readUploadToFile(req, tempPath, declared);
          if (!uploaded.ok) {
            if (uploaded.code === 'request_aborted' || uploaded.code === 'request_error') {
              try {
                if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ ok: false, code: 'upload_aborted', error: '上传中断：已清理临时文件，请重新上传该条目' }));
              } catch { /* socket gone */ }
              return;
            }
            return json(res, uploaded.code === 'body_too_large' ? 413 : 400, {
              ok: false,
              code: uploaded.code,
              error: uploaded.code === 'body_too_large'
                ? '上传体超过 Content-Length 或单文件上限：请检查文件大小后重试'
                : '写入 outbox 失败：请检查磁盘空间与数据目录权限',
            });
          }
          if (uploaded.bytes !== declared) {
            try { fs.unlinkSync(tempPath); } catch { /* already gone */ }
            return json(res, 400, {
              ok: false,
              code: 'content_length_mismatch',
              error: `实际接收 ${uploaded.bytes} 字节与 Content-Length ${declared} 不一致：请重新上传该条目`,
            });
          }
          const committed = transferService.commitEntryUpload(jobId, prepared.path, {
            tempPath,
            bytes: uploaded.bytes,
            sha256: uploaded.sha256,
          });
          if (!committed || committed.ok !== true) {
            const status = Number(committed && committed.statusCode) || 400;
            return json(res, status, {
              ok: false,
              code: (committed && committed.code) || 'VALIDATION_ERROR',
              error: (committed && committed.message) || '提交 outbox 失败',
            });
          }
          const job = typeof transferService.getJob === 'function' ? transferService.getJob(jobId) : null;
          return json(res, Number(committed.statusCode) || 200, {
            ok: true,
            jobId,
            path: committed.path,
            received: committed.received,
            sha256: committed.sha256,
            state: committed.state,
            entry: committed.entry,
            ...(job ? { job } : {}),
          });
        }
        const declared = Number(req.headers['content-length']);
        if (!Number.isFinite(declared) || declared < 0) {
          return json(res, 400, { ok: false, error: 'content_length_required' });
        }
        const maxBytes = Math.min(FILE_MAX_BYTES, 64 * 1024 * 1024);
        if (declared > maxBytes) return json(res, 413, { ok: false, error: 'transfer_too_large' });
        const body = await _readBody(req, maxBytes);
        if (!body.ok) return json(res, body.tooLarge ? 413 : 400, { ok: false, error: body.tooLarge ? 'body_too_large' : 'bad_body' });
        if (body.buffer.length !== declared) return json(res, 400, { ok: false, error: 'content_length_mismatch' });
        const jobId = String(url.searchParams.get('jobId') || req.headers['x-khy-transfer-job'] || '');
        if (jobId && state.transfers.has(jobId)) {
          const job = state.transfers.get(jobId);
          job.receivedBytes = body.buffer.length;
          job.status = 'received';
          job.updatedAt = _now();
        }
        return json(res, 200, { ok: true, received: body.buffer.length, jobId: jobId || null });
      }
      const jobMatch = /^\/transfer\/job\/([^/]+)$/.exec(pathname);
      if (jobMatch && method === 'GET') {
        if (transferService && typeof transferService.getJob === 'function') {
          if (typeof transferService.cleanupExpired === 'function') transferService.cleanupExpired();
          const job = transferService.getJob(decodeURIComponent(jobMatch[1]));
          if (!job) return json(res, 404, { ok: false, code: 'NOT_FOUND', error: '传输任务不存在或已过期：请重新上传清单' });
          return json(res, 200, { ok: true, job, ...job });
        }
        const job = state.transfers.get(decodeURIComponent(jobMatch[1]));
        if (!job) return json(res, 404, { ok: false, error: 'not_found' });
        const { manifest, ...summary } = job;
        return json(res, 200, { ok: true, job: summary });
      }
      const transferMatch = /^\/transfer\/([^/]+)$/.exec(pathname);
      if (transferMatch && method === 'GET') {
        if (transferService && typeof transferService.getTransfer === 'function') {
          if (typeof transferService.cleanupExpired === 'function') transferService.cleanupExpired();
          const summary = transferService.getTransfer(decodeURIComponent(transferMatch[1]));
          if (!summary) return json(res, 404, { ok: false, code: 'NOT_FOUND', error: '传输记录不存在或已过期' });
          return json(res, 200, { ok: true, transferId: decodeURIComponent(transferMatch[1]), transfer: summary, ...summary });
        }
        const job = state.transfers.get(decodeURIComponent(transferMatch[1]));
        if (!job) return json(res, 404, { ok: false, error: 'not_found' });
        return json(res, 200, { ok: true, jobId: job.jobId, status: job.status, bytes: job.bytes, entries: job.entries });
      }
      if (pathname === '/notifications' && method === 'GET') {
        if (typeof handlers.getNotifications === 'function') {
          const limitRaw = Number(url.searchParams.get('limit'));
          const payload = handlers.getNotifications({
            limit: Number.isFinite(limitRaw) ? limitRaw : undefined,
            unread: url.searchParams.get('unread') === '1',
            status: url.searchParams.get('status') || '',
          }) || {};
          return json(res, 200, { ok: true, ...payload });
        }
        const list = state.notifications.slice().reverse();
        const limitRaw = Number(url.searchParams.get('limit'));
        const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, NOTIFICATION_MAX_ITEMS) : NOTIFICATION_MAX_ITEMS;
        const onlyUnread = url.searchParams.get('unread') === '1';
        const notifications = (onlyUnread ? list.filter((n) => n.status === 'unread') : list).slice(0, limit);
        return json(res, 200, {
          ok: true,
          notifications,
          count: state.notifications.length,
          unread: state.notifications.filter((n) => n.status === 'unread').length,
        });
      }
      if (pathname === '/notifications' && method === 'POST') {
        if (!contentOk(req, res, 'json')) return;
        const body = await _readBody(req, 65536);
        if (!body.ok) return json(res, body.tooLarge ? 413 : 400, { ok: false, error: body.tooLarge ? 'body_too_large' : 'bad_body' });
        const parsed = _parseJsonBody(body.buffer);
        if (!parsed.ok) return json(res, 400, { ok: false, error: 'Invalid JSON' });
        const m = parsed.value || {};
        const items = Array.isArray(m.items) ? m.items : [m];
        const added = handlers.addNotifications(items);
        let count;
        if (typeof handlers.getNotifications === 'function') {
          const summary = handlers.getNotifications({ limit: 1 }) || {};
          count = summary.count;
        } else if (Array.isArray(state.notifications)) {
          count = state.notifications.length;
        }
        return json(res, 200, { ok: true, added, ...(count !== undefined ? { count } : {}) });
      }
      const notifById = /^\/notifications\/([^/]+)\/(read|dismiss)$/.exec(pathname);
      const notifAction = /^\/notifications\/(read|dismiss)$/.exec(pathname);
      if ((notifAction || notifById) && method === 'POST') {
        if (!contentOk(req, res, 'json')) return;
        const body = await _readBody(req, 65536);
        if (!body.ok) return json(res, body.tooLarge ? 413 : 400, { ok: false, error: body.tooLarge ? 'body_too_large' : 'bad_body' });
        const parsed = _parseJsonBody(body.buffer);
        if (!parsed.ok) return json(res, 400, { ok: false, error: 'Invalid JSON' });
        const m = { ...(parsed.value || {}) };
        const action = notifAction ? notifAction[1] : notifById[2];
        if (notifById) {
          m.id = m.id || decodeURIComponent(notifById[1]);
          m.ids = Array.isArray(m.ids) ? [...m.ids, decodeURIComponent(notifById[1])] : m.ids;
        }
        const specific = action === 'read' ? handlers.readNotifications : handlers.dismissNotifications;
        if (typeof specific === 'function') {
          const result = specific(m) || {};
          return json(res, 200, { ok: true, ...result });
        }
        const updated = handlers.updateNotifications(action, m);
        return json(res, 200, { ok: true, updated });
      }
      if (typeof handlers.handleExtraAdmin === 'function') {
        if (await handlers.handleExtraAdmin({ req, res, json, deny, contentOk, url, pathname, method })) return;
      }
      const deleteMatch = /^\/devices\/([0-9a-fA-F]{16})$/.exec(pathname);
      if (deleteMatch && method === 'DELETE') {
        const deviceId = deleteMatch[1].toLowerCase();
        const reg = registry();
        const removed = reg.forget(deviceId);
        if (removed) {
          handlers.lostDeviceIds.add(deviceId);
          if (reg.list().length === 0) state.reg.reg_state = 'unregistered';
        }
        return json(res, 200, { ok: true, removed, deviceId });
      }
      // 其余 /devices/<id> 或未知路由一律 404（不泄露路由表）
      return json(res, 404, { ok: false, error: 'not_found' });
    } catch {
      try {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'internal_error' }));
      } catch { /* socket gone */ }
    }
  };
}

function _configureAdmin(admin, ctx) {
  admin.on('request', createAdminRequestHandler(ctx));
}

/**
 * 起服务。返回句柄；进程生命周期归调用方（host/server）管。
 *
 * @param {{wssPort?: number, adminPort?: number, certDir?: string,
 *          registryFile?: string, maxDevices?: number, pinMatch?: boolean}} opts
 */
function startDeviceLinkServer(opts = {}) {
  const wssPort = Number(opts.wssPort) > 0 ? Math.floor(Number(opts.wssPort)) : DEVICE_LINK_WSS_PORT;
  const adminPort = Number(opts.adminPort) > 0 ? Math.floor(Number(opts.adminPort)) : DEVICE_LINK_ADMIN_PORT;
  const explicitMax = opts.maxDevices !== undefined;
  const maxDevices = Number(opts.maxDevices) > 0
    ? Math.floor(Number(opts.maxDevices))
    : (Number(opts.maxDevices) === 0 ? 0 : DEVICE_LINK_MAX_DEVICES);
  if (!opts.certDir) throw new Error('certDir 不能为空');
  const cert = ensureDeviceLinkCert({ dir: opts.certDir });

  // 默认注册表 = 仓库共享单例（与 REST/syncServer 同一实例、同一文件）；
  // 只有测试显式传 registryFile/maxDevices 才新建隔离实例。
  const customRegistry = (opts.registryFile || explicitMax)
    ? new DeviceKeyRegistry({
      stateFile: opts.registryFile || defaultDeviceKeyStateFile(),
      maxDevices,
    })
    : null;
  const activeRegistry = () => customRegistry || getRegistry();
  const registryMax = () => {
    if (customRegistry) return maxDevices;
    return Number(opts.maxDevices) > 0 ? Math.floor(Number(opts.maxDevices)) : DEVICE_LINK_MAX_DEVICES;
  };

  const adminToken = crypto.randomBytes(24).toString('hex');
  const actualPorts = { wssPort, adminPort };
  const defaultFeatures = {
    deviceLink: true,
    enroll: true,
    pairWindow: false,
    transfer: true,
    fileTransfer: true,
    clipboard: false,
    notifications: true,
    remoteEvent: true,
    discovery: false,
    screen: true,
    mobileStudio: true,
    control: false,
    sensitiveData: false,
    desktopMirror: false,
    desktopInput: false,
  };
  const state = {
    startedAt: _now(),
    connections: 0,
    auths: 0,
    authFailures: 0,
    pings: 0,
    pongs: 0,
    commands: 0,
    tlsHandshakes: 0,
    nonTlsRejected: 0,
    enrolls: 0,
    lastAuth: null,
    lastEnrollAt: 0,
    lastPongAt: 0,
    lastCommandAt: 0,
    devices: new Map(), // deviceId → { ws, connectionId, ... }
    events: [],
    reg: {
      reg_state: 'unregistered',
      last_reg_ms: null,
      registration_source: null,
    },
    pairWindow: null,
    transfers: new Map(),
    // 能力面（/state 可观测；不含任何 token）
    features: {
      ...defaultFeatures,
      ...(opts.features && typeof opts.features === 'object' ? opts.features : {}),
    },
    // 发现服务摘要由 host 在启动 UDP 广播后注入（provider，读时求值）。
    discoverySummary: null,
  };
  const lostDeviceIds = new Set();
  {
    const initial = activeRegistry().list();
    if (initial.length > 0) state.reg.reg_state = 'registered';
  }

  function note(kind, detail) {
    state.events.push({ ts: _now(), kind, detail: detail || {} });
    if (state.events.length > 200) state.events.shift();
  }

  function noteRegistration(result) {
    const isReRegister = result.alreadyEnrolled === false
      && (state.reg.reg_state === 'unregistered' || lostDeviceIds.has(result.deviceId));
    lostDeviceIds.delete(result.deviceId);
    state.reg.reg_state = isReRegister ? 're_registered' : 'registered';
    state.reg.last_reg_ms = Number.isFinite(result.registeredAt) ? result.registeredAt : _now();
    state.reg.registration_source = result.regSource === 'auto' ? 'auto' : 'manual';
  }

  function sendTo(ws, obj) {
    try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  function connectionContext(ws, deviceId) {
    const device = state.devices.get(deviceId);
    if (!device || device.ws !== ws) return null;
    return {
      userId: device.userId,
      deviceId,
      platform: device.platform,
      send: (message) => sendTo(ws, message),
      broadcast: (event, excludeDeviceId = null) => {
        let delivered = 0;
        for (const [otherId, other] of state.devices) {
          if (otherId === excludeDeviceId || !_ownerMatches(other.userId, device.userId)) continue;
          if (sendTo(other.ws, event)) delivered++;
        }
        return delivered;
      },
    };
  }

  function commandFrame(frame) {
    return {
      type: 'command',
      command: frame.command,
      payload: frame.payload !== undefined ? frame.payload : frame.command,
      sessionId: frame.sessionId || '',
      msg_id: frame.msgId || frame.msg_id || '',
    };
  }

  function sendCommandTo(deviceId, frame) {
    const id = String(deviceId || '');
    const dev = state.devices.get(id);
    if (!dev || dev.ws.readyState !== 1) return false;
    if (!sendTo(dev.ws, commandFrame(frame))) return false;
    state.commands += 1;
    state.lastCommandAt = _now();
    note('command', { deviceId: id, command: String(frame.command).slice(0, 120), msg_id: frame.msgId || frame.msg_id || '' });
    return true;
  }

  function broadcastToOwner(ownerUserId, frame) {
    let sent = 0;
    for (const [, dev] of state.devices) {
      if (!_ownerMatches(dev.userId, ownerUserId)) continue;
      if (dev.ws.readyState === 1 && sendTo(dev.ws, commandFrame(frame))) sent += 1;
    }
    if (sent > 0) {
      state.commands += sent;
      state.lastCommandAt = _now();
      note('command', { owner: String(ownerUserId), command: String(frame.command).slice(0, 120), msg_id: frame.msgId || frame.msg_id || '' });
    }
    return sent;
  }

  function sendCommand(frame) {
    const targetDeviceId = frame.targetDeviceId || frame.deviceId;
    const targetUserId = frame.targetUserId !== undefined ? frame.targetUserId : frame.userId;
    if (targetDeviceId) return sendCommandTo(targetDeviceId, frame) ? 1 : 0;
    let sent = 0;
    for (const [id, dev] of state.devices) {
      if (targetUserId !== undefined && targetUserId !== null && targetUserId !== ''
        && !_ownerMatches(dev.userId, targetUserId)) continue;
      if (frame.platform && dev.platform !== frame.platform) continue;
      if (dev.ws.readyState === 1 && sendTo(dev.ws, commandFrame(frame))) {
        sent++;
      }
    }
    if (sent > 0) {
      state.commands += sent;
      state.lastCommandAt = _now();
      note('command', { command: String(frame.command).slice(0, 120), msg_id: frame.msgId || frame.msg_id || '' });
    }
    return sent;
  }

  function pairWindowStatus() {
    const pw = state.pairWindow;
    if (!pw) return { open: false, reason: 'closed' };
    if (pw.consumed) return { open: false, reason: 'consumed' };
    if (_now() > pw.expiresAt) return { open: false, reason: 'expired', expiresAt: pw.expiresAt };
    return { open: true, expiresAt: pw.expiresAt, ttlMs: pw.ttlMs, remainingMs: Math.max(0, pw.expiresAt - _now()) };
  }

  function buildDiscoveryView() {
    let custom = null;
    const provider = state.discoverySummary;
    if (typeof provider === 'function') {
      try { custom = provider(); } catch { custom = null; }
    } else if (provider && typeof provider === 'object') {
      custom = provider;
    }
    const base = {
      enabled: state.features.discovery === true,
      running: false,
      port: DISCOVERY_PORT,
      protocol: DISCOVERY_PROTOCOL,
      intervalMs: DISCOVERY_INTERVAL_MS,
      ttlMs: DISCOVERY_TTL_MS,
    };
    return { ...base, ...(custom && typeof custom === 'object' ? custom : {}) };
  }

  function openPairWindow({ ttlMs } = {}) {
    const requested = Number(ttlMs);
    const ttl = Number.isFinite(requested) && requested > 0
      ? Math.min(Math.floor(requested), PAIR_WINDOW_TTL)
      : PAIR_WINDOW_TTL;
    const ticket = crypto.randomBytes(24).toString('base64url');
    state.pairWindow = {
      ticketHash: _sha256Hex(ticket),
      createdAt: _now(),
      expiresAt: _now() + ttl,
      ttlMs: ttl,
      consumed: false,
    };
    state.features.pairWindow = true;
    note('pair-window', { expiresAt: state.pairWindow.expiresAt, ttlMs: ttl });
    return { ticket, expiresAt: state.pairWindow.expiresAt, ttlMs: ttl };
  }

  // ── F-06 通知镜像：内存队列 + 状态机 + admin 读/已读/清除 ──────────
  // 手机端推送走 notification:list（ack 用同类型携带 ack 字段）；清除走
  // notification:dismiss control，手机 cancelNotification 结果经 ack 帧对回。
  // 本机系统通知（传输完成等）用 addNotifications，不经过手机批次上限。
  const notificationService = createDeviceNotificationMirrorService({
    enabled: state.features.notifications === true,
    note: (kind, detail) => note(kind, detail),
    sendControl: (deviceId, frame) => {
      const id = String(deviceId || '');
      if (!id) return false;
      const dev = state.devices.get(id);
      if (!dev || !dev.ws || dev.ws.readyState !== 1) return false;
      return sendTo(dev.ws, frame);
    },
  });
  const unregisterNotificationHandlers = registerNotificationHandlers(notificationService);
  const notificationHandlers = notificationAdminHandlers(notificationService);

  function addNotifications(items) {
    return notificationHandlers.addNotifications(items);
  }

  function updateNotifications(action, m) {
    return notificationHandlers.updateNotifications(action, m);
  }

  // ── TLS + WebSocket ────────────────────────────────────────────────
  const tlsServer = https.createServer({
    pfx: fs.readFileSync(cert.p12Path),
    passphrase: cert.passphrase,
  });

  tlsServer.on('tlsClientError', (err, tlsSocket) => {
    note('tls-error', { message: err && err.message });
    try { tlsSocket.destroy(); } catch { /* already gone */ }
  });
  tlsServer.on('error', (err) => {
    note('https-error', { message: err && err.message, code: err && err.code });
  });

  const wss = new WebSocketServer({ server: tlsServer, maxPayload: 1024 * 1024 });
  // ws 会把底层 server 的 'error' 重新 emit 到 wss 上；没有监听器时 Node 会把它
  // 当未捕获异常抛出——端口顺延时的 EADDRINUSE 必须在这里被接住。
  wss.on('error', (err) => {
    note('wss-error', { message: err && err.message, code: err && err.code });
  });
  const admin = http.createServer();
  admin.on('error', (err) => {
    note('admin-error', { message: err && err.message, code: err && err.code });
  });

  let connectionSeq = 0;

  // ── F-04 文件/目录传输：receiver(phone→pc) + sender(pc→phone) 同一对 ──
  const transferEnabled = () => state.features.transfer !== false && state.features.fileTransfer !== false;
  const transferPair = createDeviceLinkTransferPair({
    ...(opts.transferOptions && typeof opts.transferOptions === 'object' ? opts.transferOptions : {}),
    dataDir: resolveTransferDataDir(opts),
    sendFrame: (deviceId, frame) => {
      if (!transferEnabled()) return false;
      const dev = state.devices.get(String(deviceId || ''));
      if (!dev || !dev.ws || dev.ws.readyState !== 1) return false;
      return sendTo(dev.ws, frame);
    },
    isDeviceAllowed: (deviceId) => {
      if (!deviceId) return false;
      if (!transferEnabled()) return false;
      return true;
    },
    onComplete: (info) => {
      try {
        if (!info) return;
        note('transfer-complete', {
          kind: info.kind || 'item',
          ok: info.ok !== false,
          deviceId: info.deviceId,
          direction: info.direction,
          manifestId: info.manifestId || null,
          path: info.path || null,
          size: info.size || null,
          savedPath: info.savedPath || null,
          error: info.error ? info.error.code || info.error : null,
        });
        if (info.ok === false) return;
        if (info.kind !== 'manifest' && info.kind !== 'job') return;
        const incoming = info.direction === DIRECTIONS.PHONE_TO_PC;
        const count = Number(info.files || info.entries || 1) || 1;
        const bytes = info.bytes !== undefined ? Number(info.bytes) || 0 : Number(info.size) || 0;
        addNotifications([{
          id: `transfer-${info.kind}-${info.jobId || info.manifestId || Date.now()}`,
          title: incoming ? '已接收文件' : '已发送文件',
          body: `${incoming ? '手机 → 电脑' : '电脑 → 手机'}：${count} 个文件，${bytes} 字节${info.savedPath ? `，落盘 ${info.savedPath}` : ''}`,
          packageName: 'khy-os',
          status: 'unread',
          timestamp: _now(),
        }]);
      } catch { /* best effort notification */ }
    },
  });
  const transferFrameHandler = (context, msg) => {
    try {
      transferPair.handleFrame(context, msg);
    } catch (err) {
      try {
        context.send(deviceLinkFeatureRouter.errorFrame(
          msg,
          (err && err.code) || ERROR_CODES.INTERNAL,
          (err && err.message) || '文件传输处理失败',
        ));
      } catch { /* socket gone */ }
    }
  };
  for (const type of FILE_FRAME_HANDLER_TYPES) {
    deviceLinkFeatureRouter.registerHandler(type, transferFrameHandler);
  }

  // ── F-05 剪贴板双向同步（features.clipboard 默认 false；开关来自 env）──
  const clipboardOptions = opts.clipboardOptions && typeof opts.clipboardOptions === 'object'
    ? opts.clipboardOptions
    : {};
  const clipboardService = createDeviceClipboardSyncService({
    ...clipboardOptions,
    enabled: state.features.clipboard === true,
    io: opts.clipboardIo || clipboardOptions.io,
    note: (kind, detail) => note(kind, detail),
    getTargets: () => {
      const targets = [];
      for (const [id, dev] of state.devices) {
        if (!dev || !dev.ws || dev.ws.readyState !== 1) continue;
        targets.push({
          deviceId: id,
          send: (frame) => sendTo(dev.ws, frame),
        });
      }
      return targets;
    },
  });
  const unregisterClipboardHandlers = registerClipboardHandlers(clipboardService);

  // ── F-07 屏幕串流 / F-08 反向控制（PC 会话服务；接收手机上行帧）────────
  const screenService = createDeviceScreenStreamService({
    enabled: state.features.screen !== false,
    note: (kind, detail) => note(kind, detail),
    sendFrame: (deviceId, frame) => {
      if (state.features.screen === false) return false;
      const dev = state.devices.get(String(deviceId || ''));
      if (!dev || !dev.ws || dev.ws.readyState !== 1) return false;
      return sendTo(dev.ws, frame);
    },
  });
  const controlService = createDeviceRemoteControlService({
    enabled: state.features.control === true,
    note: (kind, detail) => note(kind, detail),
    sendFrame: (deviceId, frame) => {
      if (state.features.control !== true) return false;
      const dev = state.devices.get(String(deviceId || ''));
      if (!dev || !dev.ws || dev.ws.readyState !== 1) return false;
      return sendTo(dev.ws, frame);
    },
  });
  const EXTRA_FEATURE_TYPES = [
    FRAME_TYPES.SCREEN_START, FRAME_TYPES.SCREEN_STOP, FRAME_TYPES.SCREEN_STATE,
    FRAME_TYPES.SCREEN_FRAME, FRAME_TYPES.SCREEN_ACK,
    FRAME_TYPES.REMOTE_CONTROL_START, FRAME_TYPES.REMOTE_CONTROL_STOP, FRAME_TYPES.REMOTE_CONTROL_STATE,
    FRAME_TYPES.REMOTE_INPUT, FRAME_TYPES.REMOTE_INPUT_ACK,
  ];
  const extraFeatureFrameHandler = (context, msg) => {
    if (screenService.handleFrame(context, msg)) return;
    if (controlService.handleFrame(context, msg)) return;
  };
  for (const type of EXTRA_FEATURE_TYPES) {
    deviceLinkFeatureRouter.registerHandler(type, extraFeatureFrameHandler);
  }

  // ADR-0006 mobile project sync (dev:* control frames; file bytes stay on file:*)
  let mobileStudio = null;
  let mobileStudioBuild = null;
  let mobileStudioSession = null;
  let mobileStudioPullHandler = null;
  if (state.features.mobileStudio !== false) {
    try {
      const studioReceivedRoot = path.join(resolveTransferDataDir(opts), 'received');
      mobileStudio = mobileStudioHost.installMobileStudioHandlers(deviceLinkFeatureRouter, {
        projectsRoot: opts.mobileStudioProjectsRoot,
        receivedRoot: studioReceivedRoot,
        getSessionService: () => (mobileStudioSession ? mobileStudioSession.service : null),
      });
      if (mobileStudio && mobileStudio.host) {
        mobileStudioBuild = mobileStudioBuildHost.installMobileStudioBuildHandlers(deviceLinkFeatureRouter, {
          host: mobileStudio.host,
          getSessionService: () => (mobileStudioSession ? mobileStudioSession.service : null),
          deliverArtifact: async ({ context, projectId, jobId, artifactPath }) => {
            const transferPath = `sync-${projectId}/builds/${jobId}/${path.basename(artifactPath)}`;
            const sent = transferPair.sender.sendFiles(
              context.deviceId,
              [{ path: transferPath, localPath: artifactPath }],
              {}
            );
            if (!sent || !sent.ok) {
              throw new Error((sent && sent.message) || '发送构建产物失败');
            }
            return transferPath;
          },
        });
        mobileStudioSession = mobileStudioSessionHost.installSessionHandlers(deviceLinkFeatureRouter, {
          stateFile: path.join(mobileStudio.host.projectsRoot, '.state', 'sessions.json'),
        });
        mobileStudioPullHandler = (context, msg) => {
          try {
            const projectId = String(msg.project_id || '').trim();
            const projectDir = mobileStudio.host.projectDir(projectId);
            const rawPaths = Array.isArray(msg.paths) ? msg.paths : [];
            const files = [];
            for (const raw of rawPaths) {
              const rel = mobileStudioHost.normalizeRelativePath(raw);
              const localPath = path.join(projectDir, ...rel.split('/'));
              if (!fs.existsSync(localPath) || !fs.statSync(localPath).isFile()) {
                throw new mobileStudioHost.MobileStudioError('PROJECT_NOT_FOUND', `项目镜像缺少文件：${rel}`);
              }
              files.push({ path: `sync-${projectId}/${rel}`, localPath });
            }
            if (files.length === 0) {
              context.send({
                type: FRAME_TYPES.DEV_PROJECT_SYNC_PULL,
                project_id: projectId,
                ok: true,
                ...(msg.msg_id ? { reply_to: String(msg.msg_id) } : {}),
              });
              return;
            }
            const sent = transferPair.sender.sendFiles(context.deviceId, files, {});
            if (!sent || !sent.ok) {
              throw new mobileStudioHost.MobileStudioError(
                (sent && sent.code) || 'INTERNAL',
                (sent && sent.message) || 'PC 发送同步文件失败'
              );
            }
            context.send({
              type: FRAME_TYPES.DEV_PROJECT_SYNC_PULL,
              project_id: projectId,
              ok: true,
              ...(msg.msg_id ? { reply_to: String(msg.msg_id) } : {}),
            });
          } catch (err) {
            context.send(deviceLinkFeatureRouter.errorFrame(
              msg,
              (err && err.code) || 'INTERNAL',
              (err && err.message) || '拉取项目文件失败'
            ));
          }
        };
        deviceLinkFeatureRouter.registerHandler(
          FRAME_TYPES.DEV_PROJECT_SYNC_PULL,
          mobileStudioPullHandler
        );
      }
    } catch (err) {
      note('mobile-studio-init-failed', { message: err && err.message });
    }
  }

  // ── F-12 敏感数据（默认关） / F-11 桌面投屏到手机 ──────────────────
  const sensitiveService = createDeviceSensitiveDataService({
    enabled: state.features.sensitiveData === true,
    note: (kind, detail) => note(kind, detail),
    sendFrame: (deviceId, frame) => {
      if (state.features.sensitiveData !== true) return false;
      const dev = state.devices.get(String(deviceId || ''));
      if (!dev || !dev.ws || dev.ws.readyState !== 1) return false;
      return sendTo(dev.ws, frame);
    },
  });
  const unregisterSensitiveHandlers = typeof sensitiveService.registerHandlers === 'function'
    ? sensitiveService.registerHandlers(deviceLinkFeatureRouter)
    : () => {};
  const desktopService = createDeviceDesktopMirrorService({
    enabled: state.features.desktopMirror === true,
    allowInput: state.features.desktopInput === true,
    note: (kind, detail) => note(kind, detail),
    sendFrame: (deviceId, frame) => {
      if (state.features.desktopMirror !== true) return false;
      const dev = state.devices.get(String(deviceId || ''));
      if (!dev || !dev.ws || dev.ws.readyState !== 1) return false;
      return sendTo(dev.ws, frame);
    },
    sendBinary: (deviceId, buffer) => {
      if (state.features.desktopMirror !== true) return false;
      const dev = state.devices.get(String(deviceId || ''));
      if (!dev || !dev.ws || dev.ws.readyState !== 1) return false;
      if (dev.ws._khyTransport === 'relay') return false;
      try {
        dev.ws.send(buffer, { binary: true });
        return true;
      } catch {
        return false;
      }
    },
    getTransportHealth: (deviceId) => {
      const dev = state.devices.get(String(deviceId || ''));
      const ws = dev && dev.ws;
      return {
        transport: ws && ws._khyTransport === 'relay' ? 'relay' : 'lan',
        bufferedBytes: Math.max(0, Number(ws && (ws.bufferedAmount ?? ws._khyBufferedAmount)) || 0),
        binary: !ws || ws._khyTransport !== 'relay',
      };
    },
  });
  const unregisterDesktopHandlers = registerDesktopHandlers(deviceLinkFeatureRouter, desktopService);

  // F-07/F-08 PC 本机 Web 查看器（仅 host 产品入口显式打开；单测默认不起）。
  let viewerServer = null;
  if (opts.viewerServer === true) {
    try {
      viewerServer = createDeviceScreenViewerServer({
        port: Number(opts.viewerPort) > 0 ? Number(opts.viewerPort) : undefined,
        host: '127.0.0.1',
        screenService,
        controlService,
        getDevices: () => Array.from(state.devices.entries()).map(([id, d]) => ({
          deviceId: id, platform: d.platform, deviceName: d.deviceName,
        })),
        note: (kind, detail) => note(kind, detail),
      });
      viewerServer.ready.then((res) => {
        if (res && res.ok) {
          note('viewer-ready', { port: res.port });
          if (typeof opts.onViewerReady === 'function') { try { opts.onViewerReady(res); } catch { /* noop */ } }
        }
      }).catch(() => { /* fail-soft */ });
    } catch (err) {
      note('viewer-start-failed', { message: err && err.message });
      viewerServer = null;
    }
  }

  async function handleExtraAdminRequest(env) {
    const { req, res, json, contentOk, url, pathname, method } = env;
    let body = {};
    if (method === 'POST' || method === 'PUT') {
      if (!contentOk(req, res, 'json')) return true;
      const raw = await _readBody(req, 4 * 1024 * 1024);
      if (!raw.ok) {
        json(res, raw.tooLarge ? 413 : 400, { ok: false, error: raw.tooLarge ? 'body_too_large' : 'bad_body' });
        return true;
      }
      const parsed = _parseJsonBody(raw.buffer);
      if (!parsed.ok) {
        json(res, 400, { ok: false, error: 'Invalid JSON' });
        return true;
      }
      body = parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value) ? parsed.value : {};
    }
    const request = { method, pathname, searchParams: url.searchParams, body };
    const adminFns = [
      screenService.handleAdmin,
      controlService.handleAdmin,
      desktopService.adminHandler,
      // Terminal fallback: it answers 404 for anything that is not /data/*,
      // so it must run after every other feature admin handler.
      sensitiveService.adminHandler,
    ];
    for (const fn of adminFns) {
      if (typeof fn !== 'function') continue;
      const result = await fn.call(null, request);
      if (result) {
        json(res, Number(result.status) || 200, result.body !== undefined ? result.body : { ok: true });
        return true;
      }
    }
    if (pathname === '/viewer/status' && method === 'GET') {
      json(res, 200, { ok: true, viewer: viewerServer ? viewerServer.getSummary() : { enabled: false }, screen: screenService.getSummary(), control: controlService.getSummary() });
      return true;
    }
    return false;
  }

  function _authedDeviceFor(ws, localDeviceId) {
    if (!localDeviceId) return null;
    if (!isCurrentConnection(state.devices, localDeviceId, ws)) return null;
    return state.devices.get(localDeviceId);
  }

  function _failEnroll(ws, msg, code, message) {
    // 先封住本连接的后续帧：失败与客户端排队中的 auth 同一批到达时，绝不
    // 让 auth 在错误帧之后把 socket 推进成已鉴权。
    ws._khyEnrollFailed = true;
    sendTo(ws, deviceLinkFeatureRouter.errorFrame(msg, code, message));
    note('enroll-fail', { code, deviceId: msg && msg.deviceId });
    try { ws.close(1008, `Enroll failed: ${code}`); } catch { /* already gone */ }
  }

  function _handleEnrollRequest(ws, msg) {
    if (state.features.enroll === false) {
      return _failEnroll(ws, msg, ERROR_CODES.FEATURE_UNSUPPORTED, '当前版本未启用设备登记：请在电脑端更新后重试');
    }
    const pw = state.pairWindow;
    if (!pw) {
      return _failEnroll(ws, msg, ERROR_CODES.PAIR_WINDOW_CLOSED, '配对窗口未开启：请在电脑端重新生成配对二维码后重试');
    }
    if (pw.consumed) {
      return _failEnroll(ws, msg, ERROR_CODES.PAIR_WINDOW_CLOSED, '配对票据已使用：请重新生成二维码后再扫一次');
    }
    if (_now() > pw.expiresAt) {
      return _failEnroll(ws, msg, ERROR_CODES.PAIR_TICKET_EXPIRED, '配对票据已过期：请在电脑端重新生成二维码后重试');
    }

    const ticket = String(msg.ticket || '');
    if (!ticket || ticket.length > 4096) {
      return _failEnroll(ws, msg, ERROR_CODES.PAIR_TICKET_INVALID, '配对票据缺失或格式非法：请重新扫描电脑端二维码');
    }
    const ticketHash = _sha256Hex(ticket);
    if (!_timingSafeEqualHex(ticketHash, pw.ticketHash)) {
      return _failEnroll(ws, msg, ERROR_CODES.PAIR_TICKET_INVALID, '配对票据与当前窗口不匹配：请重新扫描最新二维码');
    }

    const parsed = parsePublicKey(msg.publicKey);
    if (!parsed.ok) {
      const code = parsed.code === ERR.KEY_MISMATCH ? ERROR_CODES.KEY_CONFLICT : ERROR_CODES.ENCODING_MISMATCH;
      return _failEnroll(ws, msg, code, '设备公钥不是合法的 P-256 SPKI：请在手机端重新生成设备身份后重试');
    }
    const claimed = String(msg.deviceId || '').trim();
    if (!claimed || claimed !== parsed.deviceId) {
      return _failEnroll(ws, msg, ERROR_CODES.DEVICE_ID_MISMATCH, 'deviceId 与公钥派生值不一致：请重新扫码（设备身份可能已变化）');
    }
    const ts = Number(msg.ts);
    if (!Number.isFinite(ts) || ts <= 0) {
      return _failEnroll(ws, msg, ERROR_CODES.SIGNATURE_INVALID, 'enroll 时间戳缺失或非法：请重新扫码');
    }
    if (Math.abs(_now() - ts) > MAX_SKEW_MS) {
      return _failEnroll(ws, msg, ERROR_CODES.SIGNATURE_INVALID, 'enroll 时间戳超出 ±5 分钟窗口：请校准手机时间后重新扫码');
    }
    let signatureOk = false;
    try {
      const signing = enrollSigningPayload(claimed, ts, ticketHash);
      const sig = Buffer.from(String(msg.sig || ''), 'base64');
      signatureOk = sig.length > 0 && crypto.verify(
        'sha256',
        Buffer.from(signing, 'utf8'),
        { key: parsed.key, dsaEncoding: 'der' },
        sig,
      );
    } catch {
      signatureOk = false;
    }
    if (!signatureOk) {
      return _failEnroll(ws, msg, ERROR_CODES.SIGNATURE_INVALID, 'enroll 签名校验失败：请重新扫码（签名需覆盖 enroll|deviceId|ts|sha256(ticket)）');
    }

    const reg = activeRegistry();
    const result = reg.enroll({
      deviceId: claimed,
      publicKey: msg.publicKey,
      userId: 0,
      platform: msg.platform || 'android',
      deviceName: msg.deviceName || '',
      source: 'manual',
    });
    if (!result.ok) {
      let code = String(result.code || ERROR_CODES.INTERNAL).toUpperCase();
      let message = '设备登记失败：请重新生成二维码后再扫一次';
      if (result.code === ERR.SLOTS_FULL) {
        code = ERROR_CODES.SLOTS_FULL;
        message = '设备名额已满：请先在电脑端移除不再使用的设备后重新扫码';
      } else if (result.code === ERR.KEY_CHANGED) {
        code = ERROR_CODES.KEY_CONFLICT;
        message = '设备公钥与原登记冲突：请先在电脑端移除旧登记后重新扫码';
      } else if (result.code === ERR.DEVICE_ID_MISMATCH) {
        code = ERROR_CODES.DEVICE_ID_MISMATCH;
        message = 'deviceId 与公钥派生值不一致：请重新扫码';
      }
      return _failEnroll(ws, msg, code, message);
    }
    pw.consumed = true;
    state.features.pairWindow = false;
    state.enrolls += 1;
    state.lastEnrollAt = _now();
    noteRegistration(result);
    note('enroll', { deviceId: result.deviceId, regSource: result.regSource });
    const registeredAt = Number.isFinite(result.registeredAt) ? result.registeredAt : _now();
    const frame = {
      type: ENROLL_OK_TYPE,
      protocol: DEVICE_LINK_PROTOCOL_VERSION,
      msg_id: `enroll-ok-${crypto.randomUUID()}`,
      deviceId: result.deviceId,
      userId: '0',
      registeredAt,
      alreadyEnrolled: result.alreadyEnrolled === true,
      timestamp: _now(),
    };
    if (msg.msg_id) frame.reply_to = String(msg.msg_id);
    sendTo(ws, frame);
  }

  function _handleAuth(ws, msg) {
    const verdict = activeRegistry().verifyAuthFrame({
      deviceId: msg.deviceId,
      publicKey: msg.publicKey,
      ts: msg.ts,
      sig: msg.sig,
    });
    if (!verdict.ok) {
      state.authFailures++;
      if (verdict.code === ERR.NOT_ENROLLED) {
        lostDeviceIds.add(String(msg.deviceId || '').toLowerCase());
        if (activeRegistry().list().length === 0) state.reg.reg_state = 'unregistered';
      }
      sendTo(ws, {
        type: 'auth:error',
        error: '设备签名校验失败',
        code: verdict.code,
        deviceId: msg.deviceId || '',
      });
      try { ws.close(1008, `Device auth failed: ${verdict.code}`); } catch { /* gone */ }
      note('auth-fail', { code: verdict.code, deviceId: msg.deviceId || '' });
      return null;
    }
    const deviceId = verdict.deviceId;
    const previous = state.devices.get(deviceId) || null;
    if (previous && previous.ws !== ws) {
      note('replace', { deviceId, previousConnectionId: previous.connectionId });
    }
    state.auths++;
    if (state.reg.reg_state === 'unregistered') state.reg.reg_state = 'registered';
    state.lastAuth = {
      deviceId,
      platform: verdict.platform,
      deviceName: verdict.deviceName,
      userId: verdict.userId,
      via: 'device-signature',
    };
    const sameSocket = previous && previous.ws === ws;
    const record = {
      ws,
      connectionId: `c${++connectionSeq}`,
      userId: verdict.userId,
      platform: verdict.platform || 'android',
      deviceName: verdict.deviceName || '',
      sessions: sameSocket && previous.sessions ? previous.sessions : new Set(),
      connectedAt: sameSocket ? previous.connectedAt : _now(),
      authedAt: _now(),
      lastPongAt: sameSocket && previous.lastPongAt ? previous.lastPongAt : 0,
    };
    // 先写新记录再显式关旧连接：旧 close 回调按 ws 身份判定删不到新记录。
    replaceDeviceConnection(state.devices, deviceId, record, {
      closeCode: 1008,
      closeReason: 'replaced by newer connection',
    });
    sendTo(ws, {
      type: 'auth:ok',
      deviceId,
      userId: verdict.userId,
      platforms: { android: 1 },
      via: 'device-signature',
      protocol: PROTOCOL_VERSION,
      timestamp: _now(),
    });
    try { clipboardService.onDeviceConnected(); } catch { /* best effort */ }
    if (Number(msg.protocol) >= 2) {
      try { messageCenterDispatcher.sendReplay(connectionContext(ws, deviceId)); } catch { /* REST replay remains available */ }
    }
    note('auth', state.lastAuth);
    return deviceId;
  }

  function _handlePing(ws, localDeviceId) {
    state.pings++;
    state.pongs++;
    const now = _now();
    state.lastPongAt = now;
    const cur = _authedDeviceFor(ws, localDeviceId);
    if (cur) cur.lastPongAt = now;
    sendTo(ws, { type: 'pong', timestamp: now });
  }

  wss.on('connection', (ws, req) => {
    const isTls = Boolean(req.socket && typeof req.socket.getCipher === 'function');
    if (!isTls) {
      state.nonTlsRejected++;
      try { ws.close(1008, 'plaintext upgrade rejected'); } catch { /* closed */ }
      return;
    }
    state.connections++;
    state.tlsHandshakes++;
    const cipher = req.socket.getCipher();
    note('connection', {
      from: req.socket.remoteAddress,
      transport: 'tls',
      cipher: cipher ? `${cipher.name}/${cipher.version}` : '',
    });
    if (typeof opts.onClientActivity === 'function') {
      try { opts.onClientActivity(); } catch { /* best-effort */ }
    }

    const conn = { deviceId: null };
    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
      const cur = _authedDeviceFor(ws, conn.deviceId);
      if (cur) cur.lastPongAt = _now();
    });

    ws.on('message', (buf, isBinary) => {
      _processClientFrame(ws, conn, buf, isBinary);
    });

    ws.on('close', () => {
      _releaseDeviceSocket(ws, conn.deviceId, true);
      // 旧连接晚到的 close：当前记录已指向新 ws，静默忽略，不写删除 note。
    });
    ws.on('error', () => {
      _releaseDeviceSocket(ws, conn.deviceId, false);
    });
  });

  function _releaseDeviceSocket(ws, deviceId, logClose) {
    if (!deviceId) return false;
    if (!deleteIfCurrentConnection(state.devices, deviceId, ws)) return false;
    if (logClose) note('close', { deviceId, left: state.devices.size });
    try { clipboardService.onDeviceDisconnected(); } catch { /* best effort */ }
    try { screenService.onDeviceDisconnected(deviceId); } catch { /* best effort */ }
    try { controlService.onDeviceDisconnected(deviceId); } catch { /* best effort */ }
    try { desktopService.onDeviceDisconnected(deviceId); } catch { /* best effort */ }
    return true;
  }

  // 直连 WSS 与 Relay 回退共用同一条帧处理路径：Relay 端用 fake ws 适配，
  // 使鉴权、路由、屏幕/控制/终端/桌面等业务无需感知底层链路。
  function _processClientFrame(ws, conn, buf, isBinary) {
    const deviceId = conn.deviceId;
    if (isBinary) {
      if (typeof opts.onClientActivity === 'function') {
        try { opts.onClientActivity(); } catch { /* best-effort */ }
      }
      const currentBinary = _authedDeviceFor(ws, deviceId);
      if (!currentBinary) {
        note('binary-unauth', { bytes: buf && buf.length });
        return;
      }
      try {
        if (!screenService.handleBinaryFrame(connectionContext(ws, deviceId), buf)) {
          note('binary-unhandled', { deviceId, bytes: buf && buf.length });
        }
      } catch (err) {
        note('binary-error', { deviceId, message: err && err.message });
      }
      return;
    }
    let msg;
    try { msg = JSON.parse(buf.toString('utf8')); } catch {
      sendTo(ws, deviceLinkFeatureRouter.errorFrame(null, 'INVALID_JSON', 'Invalid JSON'));
      return;
    }
    if (!msg || !msg.type) return;
    if (ws._khyEnrollFailed) return;
    if (typeof opts.onClientActivity === 'function') {
      try { opts.onClientActivity(); } catch { /* best-effort */ }
    }

    if (msg.type === 'ping') {
      _handlePing(ws, deviceId);
      return;
    }
    if (msg.type === 'auth') {
      const authedId = _handleAuth(ws, msg);
      if (authedId) conn.deviceId = authedId;
      return;
    }

    const current = _authedDeviceFor(ws, deviceId);
    if (!current) {
      // 未鉴权连接只有一条独立 pre-auth 分支（enroll:request，不查
      // state.devices、不套已鉴权归属校验）；其余帧一律关闭，不进 router。
      if (msg.type === FRAME_TYPES.ENROLL_REQUEST) {
        _handleEnrollRequest(ws, msg);
        return;
      }
      note('unauth-frame', { type: String(msg.type || '') });
      try { ws.close(1008, 'Not authenticated'); } catch { /* gone */ }
      return;
    }

    switch (msg.type) {
      case 'session:join': {
        const id = String(msg.sessionId || '');
        if (!id) return;
        const dev = state.devices.get(deviceId);
        if (!dev || dev.ws !== ws) return;
        if (Number(msg.protocol) >= 2) {
          try {
            const ownerUserId = resolveOwnerPrincipal({ ok: true, user: { id: dev.userId } });
            messageCenterService.getSession(ownerUserId, id);
          } catch {
            sendTo(ws, { type: 'session:error', sessionId: id, error: '无权访问该会话' });
            return;
          }
        }
        dev.sessions.add(id);
        sendTo(ws, { type: 'session:joined', sessionId: id, participants: [], protocol: PROTOCOL_VERSION });
        note('session-join', { deviceId, sessionId: id });
        return;
      }
      case 'session:leave': {
        const dev = state.devices.get(deviceId);
        if (dev && dev.ws === ws) dev.sessions.delete(String(msg.sessionId || ''));
        return;
      }
      case 'enroll:request': {
        // 已鉴权连接不再进 pre-auth enroll；统一报状态错误，不重复消耗票据。
        sendTo(ws, deviceLinkFeatureRouter.errorFrame(
          msg,
          ERROR_CODES.INVALID_STATE,
          '当前连接已鉴权：无需再发送 enroll:request，请直接使用已鉴权通道',
        ));
        return;
      }
      default: {
        const context = connectionContext(ws, deviceId);
        if (messageCenterDispatcher.handle(context, msg)) return;
        if (msg.type === FRAME_TYPES.ERROR) {
          // 错误帧不回错误：只让进行中的出站传输（hash/offset 失败）与剪贴板认领，无人认领则丢弃。
          try { transferPair.handleFrame(context, msg); } catch { /* drop */ }
          try { clipboardService.handleErrorFrame(context, msg); } catch { /* drop */ }
          return;
        }
        if (deviceLinkFeatureRouter.handle(context, msg)) return;
        // 控制回执不在 notification: 前缀内（contract 没有 control:ack 类型），
        // 在 router 之前给通知镜像一次认领机会，认不出仍按未知类型报错。
        if (msg.type === 'control' || msg.type === 'control:ack') {
          try {
            if (notificationService.handleFrame(context, msg) !== false) return;
          } catch { /* fall through to unknown-type error */ }
        }
        sendTo(ws, deviceLinkFeatureRouter.errorFrame(msg, 'UNKNOWN_TYPE', `Unknown message type: ${msg.type}`));
      }
    }
  }

  function attachRelayClient(relayClient) {
    if (!relayClient || typeof relayClient.onDeliver !== 'function') return () => {};
    const fakeByDevice = new Map();

    function detachFake(deviceId) {
      const entry = fakeByDevice.get(deviceId);
      if (!entry) return;
      fakeByDevice.delete(deviceId);
      entry.ws.readyState = 3;
      _releaseDeviceSocket(entry.ws, entry.conn.deviceId, true);
    }

    const offDeliver = relayClient.onDeliver((frame) => {
      if (!frame || typeof frame !== 'object') return;
      const fromId = String(frame.fromDeviceId || '').trim();
      if (!fromId) return;
      let entry = fakeByDevice.get(fromId);
      if (!entry) {
        const conn = { deviceId: null };
        const ws = {
          readyState: 1,
          _khyTransport: 'relay',
          _khyBufferedAmount: 0,
          send: (data) => {
            try {
              const parsed = typeof data === 'string' ? JSON.parse(data) : data;
              const type = String(parsed && parsed.type || '');
              const sessionId = String(parsed && (parsed.session_id || parsed.sessionId) || '');
              const live = type === 'desktop:frame'
                || type === 'desktop:frame:ack'
                || type === 'desktop:state'
                || type === 'desktop:input:ack'
                || (type === 'desktop:input' && parsed && parsed.kind === 'move' && parsed.mode === 'relative');
              const coalesceKey = live && sessionId
                ? `${type}:${sessionId}`
                : undefined;
              Promise.resolve(relayClient.send(fromId, parsed, live
                ? { delivery: 'live', ttl_ms: 1500, priority: 0, coalesce_key: coalesceKey, timeoutMs: 1500 }
                : { delivery: 'reliable', ttl_ms: 5000, priority: 9, timeoutMs: 3000 })).catch(() => {});
              return true;
            } catch { return false; }
          },
          close: () => { detachFake(fromId); },
          terminate: () => { detachFake(fromId); },
          ping: () => {},
          on: () => {},
        };
        entry = { ws, conn };
        fakeByDevice.set(fromId, entry);
      }
      let text;
      const payload = frame.payload;
      if (typeof payload === 'string') text = payload;
      else { try { text = JSON.stringify(payload); } catch { return; } }
      try {
        _processClientFrame(entry.ws, entry.conn, Buffer.from(text, 'utf8'), false);
      } catch (err) {
        note('relay-frame-error', { deviceId: fromId, message: err && err.message });
      }
    });
    const offState = typeof relayClient.onState === 'function'
      ? relayClient.onState((st) => {
          if (!st || st.state === 'ready') return;
          for (const id of [...fakeByDevice.keys()]) detachFake(id);
        })
      : () => {};
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      try { offDeliver(); } catch { /* noop */ }
      try { offState(); } catch { /* noop */ }
      for (const id of [...fakeByDevice.keys()]) detachFake(id);
    };
  }

  // 30s 心跳清扫（与 syncServer 同参数）：半开链路由 terminate 收尸。
  const sweeper = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      try { ws.ping(); } catch { /* dying socket */ }
    }
  }, 30000);
  if (typeof sweeper.unref === 'function') sweeper.unref();

  // ── 证书公钥（/state 可观测）──────────────────────────────────────
  let publicKeyB64 = '';
  try {
    const x509 = new crypto.X509Certificate(fs.readFileSync(cert.pemPath));
    publicKeyB64 = x509.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  } catch {
    publicKeyB64 = '';
  }
  // 证书实算指纹才是真值：传入 pinMatch 只能下调不能上调，否则重生成证书
  // 后仍对外报 pinMatch=true，手机按内置 pin 必然握手失败。
  const certMatchesPin = normalizeFingerprint(cert.fingerprint)
    === normalizeFingerprint(DEVICE_LINK_CERT_FINGERPRINT_PIN);
  const pinMatch = certMatchesPin && opts.pinMatch !== false;

  function _activeConnections() {
    let n = 0;
    for (const ws of wss.clients) {
      if (ws.readyState === 1 || ws.readyState === 0) n++;
    }
    return n;
  }

  function buildStateResponse() {
    try { transferPair.cleanupExpired(); } catch { /* best effort */ }
    const reg = activeRegistry();
    const devicesList = [...state.devices.entries()].map(([id, d]) => ({
      deviceId: id,
      platform: d.platform,
      deviceName: d.deviceName,
      userId: d.userId,
      sessions: [...d.sessions],
      connectedAt: d.connectedAt,
      authedAt: d.authedAt || null,
      lastPongAt: d.lastPongAt || null,
      auth: 'ok',
      connectionId: d.connectionId || null,
      transport: d.ws && d.ws._khyTransport === 'relay' ? 'relay' : 'lan',
      bufferedBytes: Math.max(0, Number(d.ws && (d.ws.bufferedAmount ?? d.ws._khyBufferedAmount)) || 0),
    }));
    const authedCount = devicesList.length;
    const activeCount = _activeConnections();
    const discoveryView = buildDiscoveryView();
    return {
      ok: true,
      wssPort: actualPorts.wssPort,
      adminPort: actualPorts.adminPort,
      fingerprint: cert.fingerprint,
      publicKeyB64,
      pin: DEVICE_LINK_CERT_FINGERPRINT_PIN,
      pinMatch,
      pin_match: pinMatch,
      protocol: PROTOCOL_VERSION,
      connections: state.connections,
      activeConnections: activeCount,
      tlsHandshakes: state.tlsHandshakes,
      nonTlsRejected: state.nonTlsRejected,
      auths: state.auths,
      authFailures: state.authFailures,
      pings: state.pings,
      pongs: state.pongs,
      commands: state.commands,
      enrolls: state.enrolls,
      lastAuth: state.lastAuth,
      lastPongAt: state.lastPongAt,
      lastCommandAt: state.lastCommandAt,
      lastEnrollAt: state.lastEnrollAt || null,
      registry: {
        used: reg.list().length,
        max: registryMax(),
        devices: reg.list().map((row) => ({
          deviceId: row.deviceId,
          regSource: row.regSource === 'auto' ? 'auto' : 'manual',
          registeredAt: Number.isFinite(row.registeredAt) ? row.registeredAt : (row.enrolledAt || null),
          userId: row.userId,
        })),
      },
      reg: { ...state.reg },
      devices: devicesList,
      link: {
        mode: 'wss',
        state: activeCount > 0 ? 'connected' : 'idle',
        auth: authedCount > 0 ? 'ok' : (state.authFailures > 0 ? 'error' : 'none'),
        lastPongAt: state.lastPongAt || null,
        lastPongAgeMs: state.lastPongAt ? Math.max(0, _now() - state.lastPongAt) : null,
        wssPort: actualPorts.wssPort,
        pin: DEVICE_LINK_CERT_FINGERPRINT_PIN,
        pinMatch,
        pin_match: pinMatch,
        fingerprint: cert.fingerprint,
        cert_fp: cert.fingerprint,
        cert_pin_sha256: DEVICE_LINK_CERT_FINGERPRINT_PIN,
        link_pin_match: pinMatch,
      },
      features: { ...state.features, discovery: discoveryView.enabled === true, pairWindow: pairWindowStatus().open },
      pairWindow: pairWindowStatus(),
      transfers: transferPair.listSummaries(),
      notifications: notificationService.getSummary(),
      clipboard: clipboardService.getSummary(),
      screen: screenService.getSummary(),
      control: controlService.getSummary(),
      sensitiveData: typeof sensitiveService.getSummary === 'function' ? sensitiveService.getSummary() : null,
      desktopMirror: typeof desktopService.getStatus === 'function' ? desktopService.getStatus() : null,
      viewer: viewerServer && typeof viewerServer.getSummary === 'function' ? viewerServer.getSummary() : { enabled: false },
      discovery: discoveryView,
      enroll: {
        count: state.enrolls,
        lastEnrollAt: state.lastEnrollAt || null,
        windowOpen: pairWindowStatus().open,
      },
      events: state.events.slice(-40),
    };
  }

  _configureAdmin(admin, {
    adminPort,
    adminToken,
    cert,
    state,
    registry: activeRegistry,
    actualPorts,
    getStatePayload: buildStateResponse,
    transferService: transferPair,
    handlers: {
      maxDevices: registryMax,
      noteRegistration,
      sendCommand,
      pairWindowStatus,
      openPairWindow,
      broadcastToOwner,
      broadcastCommand: (frame) => sendCommand(frame),
      getNotifications: notificationHandlers.getNotifications,
      readNotifications: notificationHandlers.readNotifications,
      dismissNotifications: notificationHandlers.dismissNotifications,
      addNotifications,
      updateNotifications,
      lostDeviceIds,
      handleExtraAdmin: handleExtraAdminRequest,
    },
  });

  // ── listen：WSS 端口候选顺延（跳过 admin 口与占用），admin 固定回环 fail-soft ──
  const skipPorts = new Set([adminPort]);
  let actualAdminPort = null;
  let lastWssError = null;
  const ready = (async () => {
    let bound = false;
    const maxAttempts = 20;
    for (let offset = 0; offset < maxAttempts; offset++) {
      const candidate = wssPort + offset;
      if (candidate > 65535) break;
      if (skipPorts.has(candidate)) continue;
      try {
        await _listenOnce(tlsServer, candidate, '0.0.0.0');
        actualPorts.wssPort = candidate;
        bound = true;
        break;
      } catch (err) {
        lastWssError = err;
        if (!err || !['EADDRINUSE', 'EACCES', 'EADDRNOTAVAIL'].includes(err.code)) {
          // 其他错误也不硬崩：继续下一个候选，最后统一上报。
        }
      }
    }
    let listenError = null;
    if (!bound) {
      // 未监听就没有可达端口：置空以免 /state、runtime 与发现广播拿配置端口冒充实际端点。
      actualPorts.wssPort = null;
      listenError = {
        code: 'wss_bind_failed',
        message: `出向链路 WSS 端口绑定失败（候选 ${wssPort}..${Math.min(wssPort + maxAttempts - 1, 65535)} 均失败）：${(lastWssError && lastWssError.message) || '无可用端口'}`,
      };
      note('wss-listen-failed', { message: lastWssError && lastWssError.message, code: lastWssError && lastWssError.code });
    }
    try {
      await _listenOnce(admin, adminPort, '127.0.0.1');
      actualAdminPort = adminPort;
    } catch (err) {
      // admin 口失败软化：链路 WSS 仍可用，只是本机状态查询不可达。
      actualAdminPort = null;
      actualPorts.adminPort = null;
      note('admin-listen-failed', { message: err && err.message, code: err && err.code });
    }
    try {
      deviceLinkRuntime.writeDeviceLinkRuntime({
        adminPort: actualAdminPort || adminPort,
        wssPort: actualPorts.wssPort,
        adminToken,
        fingerprint: cert.fingerprint,
        publicKeyB64,
        pinMatch,
        pid: process.pid,
        startedAt: new Date(state.startedAt).toISOString(),
      });
    } catch (err) {
      note('runtime-write-failed', { message: err && err.message });
    }
    return {
      ...actualPorts,
      bound,
      ...(bound ? {} : listenError),
    };
  })();

  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    clearInterval(sweeper);
    try { transferPair.close(); } catch { /* noop */ }
    for (const type of FILE_FRAME_HANDLER_TYPES) {
      try {
        if (typeof deviceLinkFeatureRouter.getHandler === 'function'
          && deviceLinkFeatureRouter.getHandler(type) === transferFrameHandler) {
          deviceLinkFeatureRouter.unregisterHandler(type);
        }
      } catch { /* noop */ }
    }
    try { unregisterClipboardHandlers(); } catch { /* noop */ }
    try { clipboardService.close(); } catch { /* noop */ }
    try { unregisterNotificationHandlers(); } catch { /* noop */ }
    try { notificationService.close(); } catch { /* noop */ }
    for (const type of EXTRA_FEATURE_TYPES) {
      try {
        if (typeof deviceLinkFeatureRouter.getHandler === 'function'
          && deviceLinkFeatureRouter.getHandler(type) === extraFeatureFrameHandler) {
          deviceLinkFeatureRouter.unregisterHandler(type);
        }
      } catch { /* noop */ }
    }
    try { screenService.close(); } catch { /* noop */ }
    try { controlService.close(); } catch { /* noop */ }
    try { if (mobileStudio && typeof mobileStudio.unregister === 'function') mobileStudio.unregister(); } catch { /* noop */ }
    try { if (mobileStudioBuild && typeof mobileStudioBuild.unregister === 'function') mobileStudioBuild.unregister(); } catch { /* noop */ }
    try { if (mobileStudioSession && typeof mobileStudioSession.unregister === 'function') mobileStudioSession.unregister(); } catch { /* noop */ }
    try {
      if (mobileStudioPullHandler) {
        deviceLinkFeatureRouter.unregisterHandler(FRAME_TYPES.DEV_PROJECT_SYNC_PULL);
      }
    } catch { /* noop */ }
    try { if (typeof unregisterSensitiveHandlers === 'function') unregisterSensitiveHandlers(); } catch { /* noop */ }
    try { sensitiveService.close(); } catch { /* noop */ }
    try { if (typeof unregisterDesktopHandlers === 'function') unregisterDesktopHandlers(); } catch { /* noop */ }
    try { desktopService.close(); } catch { /* noop */ }
    try { if (viewerServer) viewerServer.close(); } catch { /* noop */ }
    for (const ws of wss.clients) {
      try { ws.close(1001, 'Server shutting down'); } catch { /* gone */ }
    }
    try { wss.close(); } catch { /* noop */ }
    try { tlsServer.close(); } catch { /* noop */ }
    try { admin.close(); } catch { /* noop */ }
    try { deviceLinkRuntime.clearDeviceLinkRuntime(process.pid); } catch { /* best effort */ }
  }

  return {
    wss,
    tlsServer,
    admin,
    close,
    ready,
    state,
    cert,
    adminToken,
    actualPorts,
    get registry() { return activeRegistry(); },
    get endpoint() { return actualPorts.wssPort ? `wss://0.0.0.0:${actualPorts.wssPort}` : null; },
    sendCommand,
    sendCommandTo,
    broadcastToOwner,
    attachRelayClient,
    openPairWindow,
    pairWindowStatus,
    getClientCount: _activeConnections,
    getActiveClientCount: _activeConnections,
    getState: buildStateResponse,
    getClipboardService: () => clipboardService,
    getClipboardSummary: () => clipboardService.getSummary(),
    getNotificationService: () => notificationService,
    getNotificationSummary: () => notificationService.getSummary(),
    getScreenService: () => screenService,
    getScreenSummary: () => screenService.getSummary(),
    getRemoteControlService: () => controlService,
    getRemoteControlSummary: () => controlService.getSummary(),
    getSensitiveDataService: () => sensitiveService,
    getSensitiveDataSummary: () => (typeof sensitiveService.getSummary === 'function' ? sensitiveService.getSummary() : null),
    getDesktopMirrorService: () => desktopService,
    getDesktopMirrorStatus: () => (typeof desktopService.getStatus === 'function' ? desktopService.getStatus() : null),
    getViewerSummary: () => (viewerServer && typeof viewerServer.getSummary === 'function' ? viewerServer.getSummary() : { enabled: false }),
    setDiscoverySummary(provider) {
      state.discoverySummary = typeof provider === 'function' ? provider : null;
      if (provider && typeof provider === 'object') state.discoverySummary = () => provider;
    },
    getDiscoverySummary: buildDiscoveryView,
  };
}

/** PC 局域网 IP：设备要把出向链路连到这台机器，端点里得有真实 IP。 */
function lanIpForDevice(peerSubnet) {
  const ifs = os.networkInterfaces();
  const prefs = [];
  for (const [name, addrs] of Object.entries(ifs)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      prefs.push({ name, addr: a.address });
    }
  }
  if (peerSubnet) {
    const same = prefs.find((p) => p.addr.startsWith(`${peerSubnet}.`));
    if (same) return same.addr;
  }
  const lan = prefs.find((p) => p.addr.startsWith('192.168.'))
    || prefs.find((p) => p.addr.startsWith('10.'))
    || prefs.find((p) => /^172\.(1[6-9]|2\d|3[01])\./.test(p.addr))
    || prefs[0];
  return lan ? lan.addr : '';
}

module.exports = {
  ensureDeviceLinkCert,
  startDeviceLinkServer,
  createAdminRequestHandler,
  findKeytool,
  lanIpForDevice,
  normalizeFingerprint,
  ADMIN_REGISTER_PATH,
  ADMIN_STATE_PATH,
  DEVICE_LINK_WSS_PORT,
  DEVICE_LINK_ADMIN_PORT,
  DEVICE_LINK_MAX_DEVICES,
  DEVICE_LINK_CERT_FINGERPRINT_PIN,
};
