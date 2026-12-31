'use strict';

/**
 * `mobile` command — show a terminal QR code that a phone can scan to open the
 * KHY web interface over the local network.
 *
 * The QR encodes a LAN URL (http://<lan-ipv4>:<port><path>), so a phone on the
 * same Wi-Fi can scan it and reach the management UI without typing the address.
 *
 * Usage:
 *   khy mobile                 → QR for http://<lan-ip>:<mgmt-port>/admin/ai-gateway
 *   khy mobile app             → pairing QR for the companion APK (backend API base)
 *   khy mobile app 3000        → pairing QR pinned to an explicit backend port
 *   khy mobile 5173            → QR for http://<lan-ip>:5173 (e.g. Vite dev server)
 *   khy mobile 192.168.1.9:8080
 *   khy mobile https://my.host/path
 *   khy mobile --path /         → override the default entry path
 *
 * 两种二维码不可混用：`khy mobile` 给的是浏览器打开的管理页（AI 管理服务端口），
 * `khy mobile app` 给的是随身 App 的配对载荷（后端 API 根地址）。App 扫前者会把
 * 管理页路径当成 API 根地址，所有请求都会 404。
 *
 * The phone must be on the SAME network, and the target server must bind to all
 * interfaces (0.0.0.0) — the AI management server does by default.
 */

const { MANIFEST_EXPORT_KEY } = require('../commandManifest');
const os = require('os');

const chalk = require('chalk');

const { printError, printInfo, printSuccess, printWarn } = require('../formatters');
// 端口真源在 constants/serviceDefaults.js（LAYOUT-008）：示例里的端口写死一份的话，
// 改端口后这段提示会静默过期。
const { AI_BACKEND_DEFAULT_PORT } = require('../../../../core/runtime/node/backend/src/constants/serviceDefaults');

const DEFAULT_ENTRY_PATH = '/admin/ai-gateway';

/**
 * Collect non-internal IPv4 addresses, ranked so the most likely LAN address
 * comes first: real private ranges on physical-looking interfaces beat virtual
 * adapters (docker/vEthernet/bridge/tailscale...).
 * @returns {{ best: string|null, candidates: Array<{name:string,address:string}> }}
 */
function getLanIPv4() {
  const ifaces = os.networkInterfaces();
  const candidates = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const item of list || []) {
      // Node <18 reports family 'IPv4'; Node >=18 may report numeric 4.
      const isV4 = item.family === 'IPv4' || item.family === 4;
      if (!isV4 || item.internal) {
        continue;
      }
      candidates.push({ name, address: item.address });
    }
  }
  const isPrivate = (ip) =>
    /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip);
  const isVirtual = (name) =>
    /^(docker|br-|veth|virbr|vmnet|vboxnet|tailscale|zt|utun|tun|tap|vEthernet|Loopback)/i.test(
      name
    );
  const score = (c) => (isPrivate(c.address) ? 2 : 0) + (isVirtual(c.name) ? 0 : 1);
  candidates.sort((a, b) => score(b) - score(a));
  return { best: candidates.length ? candidates[0].address : null, candidates };
}

/**
 * Resolve the target URL from positional tokens + options.
 * @param {string[]} tokens - command tokens (subCommand + args)
 * @param {object} options
 * @param {string} lanIp
 * @returns {string|null}
 */
function resolveTargetUrl(tokens, options, lanIp) {
  const path = options.path || DEFAULT_ENTRY_PATH;
  const arg = (tokens.find(Boolean) || '').trim();

  // 1) Full URL passed through verbatim.
  if (/^https?:\/\//i.test(arg)) {
    return arg;
  }

  // 2) host:port (e.g. 192.168.1.9:8080)
  if (/^[\w.-]+:\d{2,5}$/.test(arg)) {
    return `http://${arg}`;
  }

  if (!lanIp) {
    return null;
  }

  // 3) bare port → LAN ip + that port (no entry path; user targets a raw server)
  if (/^\d{2,5}$/.test(arg)) {
    return `http://${lanIp}:${arg}`;
  }

  // 4) default → management server port + entry path
  let port;
  // 端口真源在 constants/serviceDefaults.js（LAYOUT-008）；此处不再另写一份字面量。
  const { AI_BACKEND_DEFAULT_PORT } = require('../../../../core/runtime/node/backend/src/constants/serviceDefaults');
  try {
    const mgmt = require('../../../../core/runtime/node/backend/src/services/aiManagementServer');
    port =
      mgmt.isRunning && mgmt.isRunning() && mgmt.getPort
        ? mgmt.getPort()
        : parseInt(process.env.AI_MGMT_PORT, 10) || AI_BACKEND_DEFAULT_PORT;
  } catch {
    port = parseInt(process.env.AI_MGMT_PORT, 10) || AI_BACKEND_DEFAULT_PORT;
  }
  const normPath = path.startsWith('/') ? path : `/${path}`;
  return `http://${lanIp}:${port}${normPath}`;
}

/**
 * 解析后端 HTTP 服务实际监听的端口。
 *
 * 优先读运行时文件（server.js 启动后落盘的真实端口），因为端口被占用时后端会
 * 自动顺延，配置值并不可信。文件缺失（后端没起 / 旧版本）时回退到配置端口。
 * @returns {{ port: number, source: string }}
 */
function resolveBackendPort() {
  try {
    const runtime = require('../../../../core/runtime/node/backend/src/utils/backendRuntime').readBackendRuntime();
    if (runtime && runtime.apiPort) {
      // runtime 文件是退出时清的；进程被强杀/崩溃会留下旧 pid。别把陈旧的
      // 顺延端口当成还活着的后端——手机扫码后会连到一个已经没人听的地址。
      let alive = true;
      if (Number(runtime.pid) > 0) {
        try {
          process.kill(Number(runtime.pid), 0);
        } catch (err) {
          alive = err && err.code !== 'ESRCH';
        }
      }
      if (alive) return { port: runtime.apiPort, source: 'runtime' };
    }
  } catch {
    // 回退到配置端口
  }
  const { BACKEND_PORT } = require('../../../../core/runtime/node/backend/src/constants/serviceDefaults');
  return { port: BACKEND_PORT, source: 'config' };
}

/**
 * 构造随身 App 的配对载荷。
 *
 * 用 JSON 而不是裸 URL：裸 URL 会被手机相机识别成网页链接、诱导用户在浏览器里
 * 打开；JSON 只有 App 的扫码器会解析，语义上就是「配置数据」而非「可访问网页」。
 *
 * 可选字段（向后兼容：不传时仍是单键 {"apiBaseUrl"}）：
 *   enrollTicket / certFingerprint / wssPort — 由出向链路 admin /pair/window +
 *   runtime 文件提供；旧版伞端解析器只读 apiBaseUrl，不认识的键忽略。
 * @param {string} lanIp
 * @param {number} port
 * @param {object} [extras]
 * @returns {{ payload: string, apiBaseUrl: string, payloadData: object }}
 */
function buildPairingPayload(lanIp, port, extras = {}) {
  const apiBaseUrl = `http://${lanIp}:${port}`;
  const payloadData = { apiBaseUrl };
  const x = extras && typeof extras === 'object' ? extras : {};
  if (x.enrollTicket !== undefined && x.enrollTicket !== null && String(x.enrollTicket).trim()) {
    payloadData.enrollTicket = String(x.enrollTicket).trim();
  }
  if (x.certFingerprint !== undefined && x.certFingerprint !== null && String(x.certFingerprint).trim()) {
    payloadData.certFingerprint = String(x.certFingerprint).replace(/:/g, '').trim().toLowerCase();
  }
  const wssPort = Number(x.wssPort);
  if (Number.isFinite(wssPort) && wssPort > 0 && wssPort <= 65535) {
    payloadData.wssPort = Math.floor(wssPort);
  }
  // F-09 optional cross-network relay fields: only emitted when configured
  // (self-hosted deployment); never a token or shared room secret.
  if (x.relayUrl !== undefined && x.relayUrl !== null && String(x.relayUrl).trim()) {
    payloadData.relayUrl = String(x.relayUrl).trim();
  }
  if (x.relayRoom !== undefined && x.relayRoom !== null && String(x.relayRoom).trim()) {
    payloadData.relayRoom = String(x.relayRoom).trim();
  }
  if (x.relayPeerDeviceId !== undefined && x.relayPeerDeviceId !== null && String(x.relayPeerDeviceId).trim()) {
    payloadData.relayPeerDeviceId = String(x.relayPeerDeviceId).trim();
  }
  if (x.relayCertFingerprint !== undefined && x.relayCertFingerprint !== null && String(x.relayCertFingerprint).trim()) {
    payloadData.relayCertFingerprint = String(x.relayCertFingerprint).replace(/:/g, '').trim().toLowerCase();
  }
  return { payload: JSON.stringify(payloadData), apiBaseUrl, payloadData };
}

/**
 * 向本机 admin 口申请一次性配对票据（POST /pair/window，带 runtime token）。
 * fail-soft：出向链路未运行/无 token/超时一律返回 null，二维码仍生成（不带票据）。
 * @param {{timeoutMs?: number, env?: object}} [opts]
 * @returns {Promise<{ticket: string, expiresAt: number, ttlMs: number}|null>}
 */
async function requestPairingTicket(opts = {}) {
  const http = require('http');
  let conn = null;
  let runtime = null;
  try {
    const deviceLinkRuntime = require('../../../../core/runtime/node/backend/src/utils/deviceLinkRuntime');
    conn = deviceLinkRuntime.readAdminConnection(opts.env || process.env);
    runtime = conn.runtime;
  } catch {
    return null;
  }
  if (!conn || !conn.adminToken) return null;
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 1500;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (v) => { if (!settled) { settled = true; resolve(v); } };
    let req;
    try {
      req = http.request({
        host: '127.0.0.1',
        port: conn.adminPort,
        path: '/pair/window',
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'content-type': 'application/json',
          'content-length': 2,
          'x-khy-admin-token': conn.adminToken,
        },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += String(c); });
        res.on('end', () => {
          if (res.statusCode !== 200) return finish(null);
          try {
            const parsed = JSON.parse(raw);
            if (parsed && parsed.ok === true && parsed.ticket) {
              finish({ ticket: String(parsed.ticket), expiresAt: parsed.expiresAt, ttlMs: parsed.ttlMs });
            } else {
              finish(null);
            }
          } catch {
            finish(null);
          }
        });
      });
    } catch {
      finish(null);
      return;
    }
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* gone */ }
      finish(null);
    });
    req.on('error', () => finish(null));
    try { req.end('{}'); } catch { finish(null); }
  });
}

function isPidAlive(pid) {
  const value = Number(pid);
  if (!Number.isFinite(value) || value <= 0) return false;
  try {
    process.kill(value, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

/** Probe the authenticated local admin surface without consuming a pairing ticket. */
function probeDeviceLinkAdmin(runtime, timeoutMs = 800) {
  const port = Number(runtime && runtime.adminPort);
  const token = String(runtime && runtime.adminToken || '');
  if (!Number.isFinite(port) || port <= 0 || !token) return Promise.resolve(false);
  const http = require('http');
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => { if (!settled) { settled = true; resolve(ok); } };
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: '/cert',
      method: 'GET',
      timeout: timeoutMs,
      headers: { 'x-khy-admin-token': token },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += String(chunk); });
      res.on('end', () => {
        if (res.statusCode !== 200) return finish(false);
        try {
          const parsed = JSON.parse(raw);
          finish(Boolean(parsed && parsed.ok === true));
        } catch {
          finish(false);
        }
      });
    });
    req.once('timeout', () => { req.destroy(); finish(false); });
    req.once('error', () => finish(false));
    req.end();
  });
}

async function waitForDeviceLinkRuntime(timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  let runtime = null;
  while (Date.now() <= deadline) {
    try {
      runtime = require('../../../../core/runtime/node/backend/src/utils/deviceLinkRuntime').readDeviceLinkRuntime();
    } catch {
      runtime = null;
    }
    if (runtime && isPidAlive(runtime.pid) && await probeDeviceLinkAdmin(runtime)) {
      return runtime;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

/**
 * Render a scannable QR code for a URL to the terminal.
 * @param {string} url
 * @returns {Promise<string>}
 */
async function renderQr(url) {
  let QRCode;
  try {
    QRCode = require('qrcode');
  } catch {
    throw new Error('qrcode 依赖缺失，请运行: npm install qrcode');
  }
  // `small: true` uses half-block characters for a compact, phone-scannable QR.
  return QRCode.toString(url, { type: 'terminal', small: true, errorCorrectionLevel: 'M' });
}

/**
 * Print guidance about how the phone will authenticate against the AI
 * management server, based on the currently configured auth mode. Skipped for
 * non-management targets (bare ports / custom URLs) where we can't reason about
 * the auth model.
 * @param {string} url
 */
function printAuthHint(url) {
  // Only the default management entry path carries the admin UI we gate.
  if (!url.includes(DEFAULT_ENTRY_PATH)) {
    return;
  }

  const hasToken = !!String(process.env.AI_MGMT_AUTH_TOKEN || '').trim();
  const hasJwt = !!String(process.env.JWT_SECRET || '').trim();
  const lanAllowed = /^(1|true|yes|on)$/i.test(String(process.env.AI_MGMT_ALLOW_LAN || '').trim());

  if (hasToken || hasJwt) {
    printInfo('该服务已启用鉴权：手机打开后需在登录页输入账号/Token 后访问。');
    return;
  }
  if (lanAllowed) {
    printInfo('已开启 AI_MGMT_ALLOW_LAN：同局域网手机可免登录直接访问（仅信任网络建议开启）。');
    return;
  }
  printWarn('当前未配置鉴权：手机（局域网 IP）默认会被拒绝（仅本机放行）。');
  printInfo('如需手机免登录访问，请设置环境变量后重启后端：AI_MGMT_ALLOW_LAN=true');
  printInfo('或为服务配置正式鉴权（AI_MGMT_AUTH_TOKEN / JWT_SECRET）后在手机登录页登录。');
}

function printNicHint(candidates) {
  if (candidates.length <= 1) {
    return;
  }
  const others = candidates
    .slice(1)
    .map((c) => `${c.address} (${c.name})`)
    .join(', ');
  printWarn(
    `检测到多个网卡，已选用 ${candidates[0].address} (${candidates[0].name})。其他候选：${others}`
  );
  printInfo('如选错网卡，可指定：khy mobile <主机:端口> 或 khy mobile <完整URL>');
}

/**
 * `khy mobile app` — 生成随身 App 的配对二维码。
 * @param {string[]} rest - `app` 之后的位置参数（可选的显式端口）
 * @param {string|null} lanIp
 * @param {Array<{name:string,address:string}>} candidates
 */
async function handlePairing(rest, lanIp, candidates) {
  if (!lanIp) {
    printError('未检测到局域网 IPv4 地址。请确认已连接 Wi-Fi/有线网络后重试。');
    return true;
  }

  const explicit = (rest.find(Boolean) || '').trim();
  let port;
  let source;
  if (/^\d{2,5}$/.test(explicit)) {
    port = parseInt(explicit, 10);
    source = 'explicit';
  } else {
    ({ port, source } = resolveBackendPort());
  }

  const extras = {};
  let runtime = await waitForDeviceLinkRuntime(0);
  if (!runtime) {
    try {
      // 与 server start 共用同一套 detached 启动/端口探测，避免在本 CLI 进程里
      // 拉起长驻 WSS 导致命令无法退出。
      await require('./service').handleServerStart({ port });
    } catch (err) {
      printWarn(`后端启动尝试失败：${err.message || err}`);
    }
    runtime = await waitForDeviceLinkRuntime(10000);
  }
  if (!runtime) {
    printError('设备链路未就绪，无法生成可支持手机投屏的配对二维码。');
    printInfo('请重启 KhyOS Desktop（或运行 khy doctor 检查证书与 8792 端口），然后重新执行 khy mobile app。');
    return true;
  }
  extras.certFingerprint = runtime.fingerprint;
  extras.wssPort = runtime.wssPort;
  let ticketInfo = null;
  try { ticketInfo = await requestPairingTicket(); } catch { ticketInfo = null; }
  if (ticketInfo && ticketInfo.ticket) extras.enrollTicket = ticketInfo.ticket;
  // F-09: self-hosted relay config from env opt-in (no secret in the QR).
  try {
    const relayHost = require('../../../../core/runtime/node/backend/src/services/crossPlatform/relay/relayHost');
    Object.assign(extras, relayHost.relayPairingExtras(process.env));
  } catch { /* fail-soft: LAN pairing still works without relay */ }

  const { payload, apiBaseUrl } = buildPairingPayload(lanIp, port, extras);

  let qr;
  try {
    qr = await renderQr(payload);
  } catch (err) {
    printError(err.message || String(err));
    return true;
  }

  console.log('');
  printSuccess('生成配对二维码 · Khy-OS Companion · 已就绪');
  console.log('');
  console.log(qr);
  console.log('  ' + chalk.cyan.underline(apiBaseUrl));
  console.log('');
  printInfo('在 App 的「连接后端」页点击扫码，对准上方二维码即可完成配对。');
  if (ticketInfo && ticketInfo.ticket) {
    const ttlSec = Number(ticketInfo.ttlMs) > 0 ? Math.round(Number(ticketInfo.ttlMs) / 1000) : 0;
    printInfo(`已附带一次性配对票据（${ttlSec ? `${ttlSec}s 内有效` : '短时有效'}）；出向链路在线，扫码可一步完成设备登记。`);
  } else if (runtime && runtime.fingerprint) {
    printInfo('出向链路在线但本次未取得配对票据：仍可配对基本地址，登记可在 App 内重试。');
  } else {
    printInfo('出向链路未运行：二维码仅含基本地址（先 khy server start 再重扫可附带 WSS 目标与登记票据）。');
  }
  if (source === 'runtime') {
    printInfo('后端端口取自运行时记录，即当前进程真实监听的端口。');
  } else if (source === 'explicit') {
    printInfo('后端端口取自命令行参数。');
  } else {
    printInfo(`后端端口取自配置默认值（${port}）；设备链路已就绪。`);
  }
  printInfo('请确保手机与本机处于同一 Wi-Fi / 局域网。');
  if (process.platform === 'win32') {
    printInfo(`若手机扫码后仍显示离线，请检查 Windows 防火墙：允许实际 Node 可执行文件的 TCP ${runtime.wssPort} 入站（仅局域网）。`);
  }
  printNicHint(candidates);
  return true;
}

/**
 * `mobile` command entry point.
 * @param {string} subCommand
 * @param {string[]} args
 * @param {object} options
 */
async function handleMobile(subCommand, args = [], options = {}) {
  const tokens = [subCommand, ...(args || [])].filter(Boolean);
  const { best: lanIp, candidates } = getLanIPv4();

  // `app` 子命令走配对载荷分支：App 要的是 API 根地址，不是浏览器管理页。
  if (String(tokens[0] || '').toLowerCase() === 'app') {
    return handlePairing(tokens.slice(1), lanIp, candidates);
  }

  const url = resolveTargetUrl(tokens, options, lanIp);
  if (!url) {
    printError('未检测到局域网 IPv4 地址。请确认已连接 Wi-Fi/有线网络，或显式指定：');
    // 三条示例是上面 printError 表头的缩进续行,不是独立通知:走 printInfo 会各吃一个
    // 「  i 」信息符(竖排三个 i),且参数前导空格会被挤到子弹之后、破坏嵌套。改走裸 console.log。
    console.log(`    khy mobile <端口>            例如 khy mobile ${AI_BACKEND_DEFAULT_PORT}`);
    console.log(`    khy mobile <主机:端口>       例如 khy mobile 192.168.1.9:${AI_BACKEND_DEFAULT_PORT}`);
    console.log(`    khy mobile <完整URL>         例如 khy mobile http://192.168.1.9:${AI_BACKEND_DEFAULT_PORT}`);
    return true;
  }

  let qr;
  try {
    qr = await renderQr(url);
  } catch (err) {
    printError(err.message || String(err));
    return true;
  }

  console.log('');
  printSuccess('手机扫码访问 KHY Web 界面');
  console.log('');
  console.log(qr);
  console.log('  ' + chalk.cyan.underline(url));
  console.log('');
  printInfo('请确保手机与本机处于同一 Wi-Fi / 局域网。');
  printInfo('目标服务需监听 0.0.0.0（AI 管理服务默认如此）；若未启动，先运行 khy app / 启动后端。');
  printAuthHint(url);
  printNicHint(candidates);
  return true;
}

module.exports = {
  handleMobile,
  getLanIPv4,
  resolveTargetUrl,
  renderQr,
  resolveBackendPort,
  buildPairingPayload,
  requestPairingTicket,
  isPidAlive,
  probeDeviceLinkAdmin,
  waitForDeviceLinkRuntime,
  handlePairing,
  [MANIFEST_EXPORT_KEY]: {
    name: 'mobile',
    description: '显示局域网地址二维码，手机打开 Web 界面',
    category: 'system',
    handler: async (parsed) => handleMobile(parsed.subCommand, parsed.args, parsed.options),
  },
};
