'use strict';

/**
 * deviceDiscoveryService.js — PC 侧局域网发现广播（UDP 8794，固定端口，无 env 覆盖）。
 *
 * 手机在同 Wi-Fi 下靠两件事找到电脑：
 *   1. 周期广播 `khy:discovery` 公告（1s 一次，TTL 6000ms 由手机侧过期移除）；
 *   2. 手机发 `khy:discovery:probe` 秒回单播公告，冷启动不必等下一拍。
 *
 * 安全边界：公告只给「地址 + 指纹 + 公钥 + 协议版本」，任何 token/票据
 * （admin token、enrollTicket）都不进广播——发现只负责找到主机，登记仍走
 * 二维码一次性票据 + 设备签名 + 证书 pin。
 *
 * 失败全软化：socket 绑定/发送错误只记录在摘要里，不抛、不影响出向链路。
 * 只在私网 IPv4 且非虚拟网卡接口上发（多网卡时每个网段各自广播 + 有限广播）。
 */

const dgram = require('dgram');
const os = require('os');

const {
  DISCOVERY_PORT, DISCOVERY_INTERVAL_MS, DISCOVERY_TTL_MS, DISCOVERY_PROTOCOL,
} = require('../../../constants/serviceDefaults');
const {
  DEVICE_LINK_PROTOCOL_VERSION, DISCOVERY_TYPES,
} = require('@khy/core/contracts');

const ANNOUNCE_TYPE = DISCOVERY_TYPES.ANNOUNCEMENT;
const PROBE_TYPE = DISCOVERY_TYPES.PROBE;
const PROBE_TYPES = new Set([
  PROBE_TYPE,
  'khy:probe',
  'khy:discover',
  'discovery:probe',
  'discover:probe',
  'khy:discovery.probe',
  'khy.discovery.probe',
]);
const PROBE_TEXT = new Set(['khy:discovery:probe', 'khy:probe', 'khy-discover']);

// 与手机侧/既有 mobile.js 的 getLanIPv4 同口径：虚拟网卡不广播，免得发进
// docker/vEthernet/tailscale 这类永远到不了手机的网段。
const VIRTUAL_IFACE_RE = /^(docker|br-|veth|virbr|vmnet|vboxnet|tailscale|zt|utun|tun|tap|vEthernet|Loopback|lo\d*|awdl|llw)/i;
const MAX_DATAGRAM_BYTES = 8192;

function _now() { return Date.now(); }

function resolveDiscoveryConfig() {
  // 函数签名故意不接 env：8794 与节奏是协议常量，任何环境变量都不参与。
  return Object.freeze({
    port: DISCOVERY_PORT,
    intervalMs: DISCOVERY_INTERVAL_MS,
    ttlMs: DISCOVERY_TTL_MS,
    protocol: DISCOVERY_PROTOCOL,
  });
}

function normalizeFingerprint(fp) {
  return String(fp || '').replace(/:/g, '').trim().toLowerCase();
}

function isPrivateLanIPv4(addr) {
  const ip = String(addr || '').trim();
  return /^10\./.test(ip)
    || /^192\.168\./.test(ip)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function _isLoopbackIPv4(addr) {
  return /^127\./.test(String(addr || '').trim());
}

function _ipv4ToInt(ip) {
  const parts = String(ip || '').split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function _intToIpv4(value) {
  const n = value >>> 0;
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function broadcastAddressFor(ip, netmask) {
  const i = _ipv4ToInt(ip);
  const m = _ipv4ToInt(netmask || '255.255.255.0');
  if (i === null || m === null) return '255.255.255.255';
  return _intToIpv4((i & m) | (~m & 0xffffffff));
}

function _ipInSameSubnet(ip, peerIp, netmask) {
  const a = _ipv4ToInt(ip);
  const b = _ipv4ToInt(peerIp);
  const m = _ipv4ToInt(netmask);
  if (a === null || b === null || m === null) return false;
  return (a & m) === (b & m);
}

/**
 * 过滤出可广播的接口（私网 IPv4、非内建/回环、非虚拟网卡名）。
 * @param {object|Array} interfaces os.networkInterfaces() 形状或其扁平数组
 */
function selectDiscoveryInterfaces(interfaces) {
  const mapping = Array.isArray(interfaces)
    ? { injected: interfaces }
    : (interfaces && typeof interfaces === 'object' ? interfaces : {});
  const out = [];
  for (const [name, list] of Object.entries(mapping)) {
    if (VIRTUAL_IFACE_RE.test(String(name || ''))) continue;
    for (const item of list || []) {
      if (!item) continue;
      const family = item.family === 'IPv4' || item.family === 4;
      if (!family || item.internal) continue;
      if (!isPrivateLanIPv4(item.address)) continue;
      const netmask = item.netmask || '255.255.255.0';
      out.push({
        name,
        address: item.address,
        netmask,
        broadcast: broadcastAddressFor(item.address, netmask),
      });
    }
  }
  return out;
}

function _primaryInterface(ifaces) {
  return ifaces.find((i) => i.address.startsWith('192.168.'))
    || ifaces.find((i) => i.address.startsWith('10.'))
    || ifaces.find((i) => /^172\.(1[6-9]|2\d|3[01])\./.test(i.address))
    || ifaces[0]
    || null;
}

/** 选一个和探测来源同网段的本地 IP；同网段没有则用主接口。 */
function pickAdvertisedIp(ifaces, peerAddress) {
  const peer = String(peerAddress || '').replace(/^::ffff:/, '');
  for (const iface of ifaces) {
    if (_ipInSameSubnet(iface.address, peer, iface.netmask)) return iface.address;
  }
  const primary = _primaryInterface(ifaces);
  return primary ? primary.address : '';
}

function buildAnnouncement({ ip, apiPort, wssPort, fingerprint, publicKeyB64, hostName, ttlMs, now, nonce, replyTo }) {
  const apiBaseUrl = `http://${ip}:${apiPort}`;
  const wssEndpoint = `wss://${ip}:${wssPort}`;
  const publicKey = String(publicKeyB64 || '');
  const packet = {
    service: 'khy-device-link',
    type: ANNOUNCE_TYPE,
    protocol: DISCOVERY_PROTOCOL,
    deviceLinkProtocol: DEVICE_LINK_PROTOCOL_VERSION,
    apiBaseUrl,
    deviceLinkUrl: wssEndpoint,
    wssEndpoint,
    wssPort: Number(wssPort),
    certFingerprint: normalizeFingerprint(fingerprint),
    publicKey,
    publicKeyB64: publicKey,
    hostName: String(hostName || ''),
    ttlMs: Number.isFinite(Number(ttlMs)) ? Number(ttlMs) : DISCOVERY_TTL_MS,
    ts: Number.isFinite(Number(now)) ? Number(now) : _now(),
  };
  if (nonce !== undefined && nonce !== null && String(nonce)) packet.nonce = String(nonce);
  if (replyTo !== undefined && replyTo !== null && String(replyTo)) packet.reply_to = String(replyTo);
  return packet;
}

function _hasSecretLikeKey(obj) {
  // 公告只允许白名单字段；任何含 token/ticket 的键都视为泄漏（手机也会拒收）。
  for (const key of Object.keys(obj || {})) {
    if (/token|ticket/i.test(key)) return true;
  }
  return false;
}

function _parseProbe(buf) {
  const text = buf.toString('utf8').trim();
  if (!text) return null;
  if (PROBE_TEXT.has(text)) return { probe: true, nonce: null, msg_id: null };
  let msg;
  try { msg = JSON.parse(text); } catch { return null; }
  if (!msg || typeof msg !== 'object') return null;
  const type = String(msg.type || '');
  const typeLooksLikeProbe = PROBE_TYPES.has(type) || /(?:^|[.:/-])probe$/i.test(type);
  if (!typeLooksLikeProbe && !(type === ANNOUNCE_TYPE && msg.probe === true)) return null;
  return {
    probe: true,
    nonce: msg.nonce !== undefined && msg.nonce !== null ? String(msg.nonce).slice(0, 128) : null,
    msg_id: msg.msg_id !== undefined && msg.msg_id !== null ? String(msg.msg_id).slice(0, 128) : null,
  };
}

/**
 * 启动局域网发现。任何失败都只体现在 getSummary().lastError / running，
 * 不抛给调用方（host 主链路不能被广播问题带崩）。
 *
 * @param {object} opts
 * @param {number} opts.wssPort 出向链路实际监听端口（必填）
 * @param {number} opts.apiPort 后端 HTTP 实际端口（必填）
 * @param {string} opts.fingerprint 证书指纹（sha256 hex）
 * @param {string} opts.publicKeyB64 证书公钥 SPKI base64
 * @param {object} [opts.interfaces] 覆盖 os.networkInterfaces()（测试/多网卡）
 * @param {number} [opts.port] 仅测试注入；产品固定 DISCOVERY_PORT
 * @param {number} [opts.intervalMs]
 * @param {Array|object} [opts.broadcastTargets] 仅测试注入的发送目标
 * @param {Function} [opts.createSocket]
 * @param {Function} [opts.note]
 */
function startDeviceDiscovery(opts = {}) {
  const cfg = resolveDiscoveryConfig();
  const explicitPort = opts.port !== undefined ? Number(opts.port) : cfg.port;
  const intervalMs = Number(opts.intervalMs) > 0 ? Math.floor(Number(opts.intervalMs)) : cfg.intervalMs;
  const ttlMs = Number(opts.ttlMs) > 0 ? Math.floor(Number(opts.ttlMs)) : cfg.ttlMs;
  const bindAddress = String(opts.bindAddress || '0.0.0.0');
  const wssPort = Number(opts.wssPort);
  const apiPort = Number(opts.apiPort);
  const fingerprint = normalizeFingerprint(opts.fingerprint);
  const publicKeyB64 = String(opts.publicKeyB64 || '');
  const hostName = String(opts.hostName || os.hostname() || '');

  let closed = false;
  let bound = false;
  let socket = null;
  let timer = null;
  let bindError = null;
  const state = {
    announcements: 0,
    probesAnswered: 0,
    sendErrors: 0,
    lastAnnounceAt: 0,
    lastProbeAt: 0,
    lastError: null,
    targets: [],
  };

  let resolveReady;
  const ready = new Promise((resolve) => { resolveReady = resolve; });
  let readySettled = false;
  function settleReady(value) {
    if (readySettled) return;
    readySettled = true;
    resolveReady(value);
  }

  function note(kind, detail) {
    try {
      if (typeof opts.note === 'function') opts.note(kind, detail || {});
    } catch { /* note must not break discovery */ }
  }

  function currentInterfaces() {
    if (opts.interfaces) return selectDiscoveryInterfaces(opts.interfaces);
    try { return selectDiscoveryInterfaces(os.networkInterfaces()); } catch { return []; }
  }

  function resolveTargets(ifaces) {
    if (Array.isArray(opts.broadcastTargets)) {
      const fallbackIp = _primaryInterface(ifaces) ? _primaryInterface(ifaces).address : '';
      return opts.broadcastTargets.map((t) => {
        if (typeof t === 'string') {
          return { ip: fallbackIp, address: t, port: explicitPort };
        }
        return {
          ip: t && t.ip ? String(t.ip) : fallbackIp,
          address: t && t.address ? String(t.address) : '255.255.255.255',
          port: t && Number(t.port) > 0 ? Number(t.port) : explicitPort,
        };
      }).filter((t) => Boolean(t.address));
    }
    const targets = [];
    for (const iface of ifaces) {
      targets.push({ ip: iface.address, address: iface.broadcast, port: explicitPort });
    }
    const primary = _primaryInterface(ifaces);
    if (primary) {
      targets.push({ ip: primary.address, address: '255.255.255.255', port: explicitPort });
    }
    return targets;
  }

  function sendPacket(targetAddress, port, packet) {
    if (!socket || closed || !bound) return false;
    if (_hasSecretLikeKey(packet)) return false;
    let buf;
    try {
      buf = Buffer.from(JSON.stringify(packet), 'utf8');
    } catch (err) {
      state.lastError = String((err && err.message) || err);
      return false;
    }
    if (buf.length > MAX_DATAGRAM_BYTES) {
      state.lastError = `公告超过 ${MAX_DATAGRAM_BYTES} 字节上限`;
      return false;
    }
    try {
      socket.send(buf, 0, buf.length, port, targetAddress, (err) => {
        if (err) {
          state.sendErrors += 1;
          state.lastError = String(err.message || err);
          note('send-error', { address: targetAddress, port, error: state.lastError });
        }
      });
      return true;
    } catch (err) {
      state.sendErrors += 1;
      state.lastError = String((err && err.message) || err);
      note('send-error', { address: targetAddress, port, error: state.lastError });
      return false;
    }
  }

  function announce(reason) {
    if (closed || !bound) return 0;
    const now = _now();
    const ifaces = currentInterfaces();
    const targets = resolveTargets(ifaces);
    let sent = 0;
    const targetAddrs = new Set();
    for (const target of targets) {
      if (!target.ip || !target.address) continue;
      const packet = buildAnnouncement({
        ip: target.ip,
        apiPort,
        wssPort,
        fingerprint,
        publicKeyB64,
        hostName,
        ttlMs,
        now,
      });
      if (sendPacket(target.address, target.port, packet)) {
        sent += 1;
        targetAddrs.add(target.address);
      }
    }
    if (sent > 0) {
      state.announcements += 1;
      state.lastAnnounceAt = now;
      state.targets = [...targetAddrs];
    }
    if (reason === 'bind') note('announce-start', { port: explicitPort, targets: state.targets.length });
    return sent;
  }

  function handleMessage(buf, rinfo) {
    if (closed) return;
    const peer = String((rinfo && rinfo.address) || '').replace(/^::ffff:/, '');
    if (!isPrivateLanIPv4(peer) && !_isLoopbackIPv4(peer)) return;
    const probe = _parseProbe(buf);
    if (!probe) return;
    const ifaces = currentInterfaces();
    const advertisedIp = pickAdvertisedIp(ifaces, peer) || (_isLoopbackIPv4(peer) ? '127.0.0.1' : '');
    if (!advertisedIp) {
      note('probe-no-interface', { from: peer });
      return;
    }
    const now = _now();
    const packet = buildAnnouncement({
      ip: advertisedIp,
      apiPort,
      wssPort,
      fingerprint,
      publicKeyB64,
      hostName,
      ttlMs,
      now,
      nonce: probe.nonce,
      replyTo: probe.msg_id,
    });
    const targetPort = rinfo && Number(rinfo.port) > 0 ? Number(rinfo.port) : explicitPort;
    if (sendPacket(peer, targetPort, packet)) {
      state.probesAnswered += 1;
      state.lastProbeAt = now;
      note('probe-answered', { from: peer, port: targetPort, nonce: probe.nonce });
    }
  }

  function fail(err, kind) {
    const message = String((err && err.message) || err || 'unknown discovery error');
    bindError = bindError || message;
    state.lastError = message;
    note(kind || 'error', { message, code: err && err.code });
    settleReady({ ok: false, bound: false, port: explicitPort, error: message });
  }

  try {
    if (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) {
      throw new Error(`发现端口非法：${explicitPort}`);
    }
    if (!Number.isFinite(wssPort) || wssPort <= 0 || !Number.isFinite(apiPort) || apiPort <= 0) {
      throw new Error('发现服务缺少有效的 wssPort/apiPort：无法生成可达端点');
    }
    if (!fingerprint || !publicKeyB64) {
      throw new Error('发现服务缺少证书指纹/公钥：公告会被手机 pin 校验拒绝');
    }
    const factory = typeof opts.createSocket === 'function'
      ? opts.createSocket
      : () => dgram.createSocket({ type: 'udp4', reuseAddr: true });
    socket = factory() || dgram.createSocket({ type: 'udp4', reuseAddr: true });
  } catch (err) {
    fail(err, 'discovery-init-failed');
    return _makeHandle();
  }

  socket.on('error', (err) => {
    fail(err, 'discovery-socket-error');
    if (timer) { clearInterval(timer); timer = null; }
    bound = false;
  });
  socket.on('message', (buf, rinfo) => {
    try { handleMessage(buf, rinfo); } catch (err) {
      fail(err, 'discovery-message-error');
    }
  });

  try {
    socket.bind({ port: explicitPort, address: bindAddress }, () => {
      if (closed) {
        try { socket.close(); } catch { /* already gone */ }
        return;
      }
      bound = true;
      bindError = null;
      try { if (typeof socket.setBroadcast === 'function') socket.setBroadcast(true); } catch { /* best effort */ }
      try { if (typeof socket.unref === 'function') socket.unref(); } catch { /* best effort */ }
      settleReady({ ok: true, bound: true, port: explicitPort, address: bindAddress });
      announce('bind');
      if (!closed && intervalMs > 0) {
        timer = setInterval(() => announce('interval'), intervalMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
    });
  } catch (err) {
    fail(err, 'discovery-bind-failed');
  }

  function _makeHandle() {
    function summary() {
      const running = bound && !closed;
      return {
        enabled: !closed && !bindError,
        running,
        port: explicitPort,
        protocol: DISCOVERY_PROTOCOL,
        intervalMs,
        ttlMs,
        announcements: state.announcements,
        probesAnswered: state.probesAnswered,
        sendErrors: state.sendErrors,
        targets: state.targets.slice(),
        lastAnnounceAt: state.lastAnnounceAt || null,
        lastProbeAt: state.lastProbeAt || null,
        lastError: state.lastError,
      };
    }
    return {
      ready,
      port: explicitPort,
      close() {
        if (closed) return;
        closed = true;
        if (timer) { clearInterval(timer); timer = null; }
        bound = false;
        try { if (socket && typeof socket.close === 'function') socket.close(); } catch { /* not bound / gone */ }
        socket = null;
        settleReady({ ok: false, code: 'closed', port: explicitPort });
      },
      announceNow() { return announce('manual'); },
      getSummary: summary,
      getState: summary,
    };
  }

  return _makeHandle();
}

module.exports = {
  ANNOUNCE_TYPE,
  PROBE_TYPE,
  PROBE_TYPES,
  resolveDiscoveryConfig,
  normalizeFingerprint,
  isPrivateLanIPv4,
  broadcastAddressFor,
  selectDiscoveryInterfaces,
  pickAdvertisedIp,
  buildAnnouncement,
  startDeviceDiscovery,
};
