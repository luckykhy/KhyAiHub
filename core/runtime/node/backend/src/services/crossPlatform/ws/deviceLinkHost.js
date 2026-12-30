'use strict';

/**
 * deviceLinkHost.js — 出向链路常驻宿主：路径解析、共享登记表准备、启动/停止。
 *
 * server.js 启动链在 require syncServer 之前调 prepareSharedRegistry()，随后按
 * KHY_DEVICE_LINK_AUTOSTART（默认开）拉起 startDeviceLinkHost()。所有失败都
 * fail-soft：cert_missing / cert_pin_mismatch / registry_cert_split 只回报，
 * 绝不让主进程起不来；手机端此时如实离线而不是被半残服务误导。
 */

const {
  DeviceKeyRegistry, setRegistry, getRegistry,
} = require('./deviceSignatureAuth');
const discoveryService = require('./deviceDiscoveryService');
const {
  resolveDeviceLinkPaths,
  legacyDeviceLinkDir,
  certFingerprintOf,
  DEVICE_LINK_CERT_FINGERPRINT_PIN,
} = require('./deviceLinkPaths');
const {
  DEVICE_LINK_WSS_PORT, DEVICE_LINK_ADMIN_PORT, DEVICE_LINK_MAX_DEVICES, BACKEND_PORT,
} = require('../../../constants/serviceDefaults');

let _current = null;
let _lastFailure = null;

function _parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  return !/^(?:0|false|off|no)$/i.test(String(value).trim());
}

function isDeviceLinkAutostartEnabled(env = process.env) {
  return _parseBool(env && env.KHY_DEVICE_LINK_AUTOSTART, true);
}

function _envPort(raw, fallback) {
  const n = parseInt(String(raw === undefined || raw === null ? '' : raw), 10);
  return Number.isFinite(n) && n > 0 && n <= 65535 ? n : fallback;
}

function _envMax(raw, fallback) {
  const n = parseInt(String(raw === undefined || raw === null ? '' : raw), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function _flag(raw, fallback) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  return !/^(?:0|false|off|no)$/i.test(String(raw).trim());
}

function resolveDeviceLinkFeatures(env = process.env) {
  return {
    deviceLink: true,
    enroll: _flag(env.KHY_DEVICE_LINK_ENROLL, true),
    pairWindow: false,
    transfer: _flag(
      env.KHY_DEVICE_LINK_TRANSFER !== undefined ? env.KHY_DEVICE_LINK_TRANSFER : env.KHY_DEVICE_LINK_FILE_TRANSFER,
      true,
    ),
    fileTransfer: _flag(
      env.KHY_DEVICE_LINK_TRANSFER !== undefined ? env.KHY_DEVICE_LINK_TRANSFER : env.KHY_DEVICE_LINK_FILE_TRANSFER,
      true,
    ),
    clipboard: _flag(env.KHY_DEVICE_LINK_CLIPBOARD, false),
    notifications: _flag(env.KHY_DEVICE_LINK_NOTIFICATIONS, true),
    remoteEvent: _flag(env.KHY_DEVICE_LINK_REMOTE_EVENT, true),
    // F-02：发现默认开（同网 3s 内可见），KHY_DEVICE_LINK_DISCOVERY=0 关广播；
    // 端口 8794 固定无 env（见 deviceDiscoveryService.resolveDiscoveryConfig）。
    discovery: _flag(env.KHY_DEVICE_LINK_DISCOVERY, true),
    // F-07 屏幕串流默认开（真正开采集仍需手机每会话确认 MediaProjection）；
    // F-08 反向控制默认关，必须显式 KHY_DEVICE_LINK_CONTROL=1 才允许 operator 输入。
    screen: _flag(env.KHY_DEVICE_LINK_SCREEN, true),
    control: _flag(env.KHY_DEVICE_LINK_CONTROL, false),
    // F-12 默认关（短信/联系人等敏感权限必须先由人在手机权限中心开启并显式 opt-in）。
    sensitiveData: _flag(env.KHY_DEVICE_LINK_SENSITIVE_DATA, false),
    // F-11 桌面投屏默认开；反向操控输入默认开但只对显式会话生效（会话停止/断链即停）。
    desktopMirror: _flag(env.KHY_DEVICE_LINK_DESKTOP_MIRROR, true),
    desktopInput: _flag(env.KHY_DEVICE_LINK_DESKTOP_INPUT, true),
  };
}

function assertPinnedFingerprint(fingerprint) {
  return String(fingerprint || '').replace(/:/g, '').toLowerCase()
    === String(DEVICE_LINK_CERT_FINGERPRINT_PIN || '').replace(/:/g, '').toLowerCase();
}

/**
 * 在 syncServer 加载前把共享登记表单例指向解析后的成对路径。
 * 先于 syncServer / routes / deviceLinkWss 任何一方拿 getRegistry() 调用。
 */
function prepareSharedRegistry(opts = {}) {
  const env = opts.env || process.env;
  if (opts.registry) {
    setRegistry(opts.registry);
    return opts.registry;
  }
  let paths = opts.paths;
  if (!paths) {
    try { paths = resolveDeviceLinkPaths(env); } catch { paths = null; }
  }
  if (!paths || !paths.registryFile) return null;
  const maxDevices = _envMax(env && env.KHY_DEVICE_LINK_MAX_DEVICES, DEVICE_LINK_MAX_DEVICES);
  const registry = new DeviceKeyRegistry({ stateFile: paths.registryFile, maxDevices });
  setRegistry(registry);
  return registry;
}

function _resolveApiPort(opts, env) {
  const explicit = parseInt(String(opts.apiPort === undefined ? '' : opts.apiPort), 10);
  if (Number.isFinite(explicit) && explicit > 0 && explicit <= 65535) return explicit;
  try {
    const rt = require('../../../utils/backendRuntime').readBackendRuntime();
    if (rt && Number.isFinite(Number(rt.apiPort)) && Number(rt.apiPort) > 0) return Number(rt.apiPort);
  } catch { /* fall back to configured port */ }
  return BACKEND_PORT;
}

function _failure(paths, code, message, guidance) {
  const result = {
    ok: false,
    code,
    message,
    guidance: guidance || '',
    pinMatch: false,
    pin_match: false,
    paths: paths || null,
    autostartEnabled: true,
    warnings: paths && Array.isArray(paths.warnings) ? paths.warnings : [],
    features: { deviceLink: false },
    discovery: null,
    ready: Promise.resolve({ ok: false, code }),
    close() {},
    getActiveClientCount() { return 0; },
    getClientCount() { return 0; },
    getDiscoverySummary() { return { enabled: false, running: false, port: null }; },
    sendCommandTo() { return false; },
    broadcastToOwner() { return 0; },
    getState() { return null; },
    actualPorts: { wssPort: null, adminPort: null },
  };
  _lastFailure = result;
  return result;
}

/**
 * 启动常驻宿主。返回的句柄兼容 deviceLinkWss 的句柄并附加 ok/paths/source/
 * pinMatch/features。不会抛。
 */
function startDeviceLinkHost(opts = {}) {
  const env = opts.env || process.env;
  const autostart = isDeviceLinkAutostartEnabled(env);
  if (!autostart && opts.force !== true) {
    return {
      ok: true,
      skipped: true,
      reason: 'autostart_disabled',
      autostartEnabled: false,
      pinMatch: false,
      features: { deviceLink: false },
      discovery: null,
      ready: Promise.resolve({ skipped: true }),
      close() {},
      getActiveClientCount() { return 0; },
      getClientCount() { return 0; },
      getDiscoverySummary() { return { enabled: false, running: false, port: null }; },
      sendCommandTo() { return false; },
      broadcastToOwner() { return 0; },
      actualPorts: { wssPort: null, adminPort: null },
    };
  }

  let paths;
  try {
    paths = opts.paths || resolveDeviceLinkPaths(env);
  } catch (err) {
    return _failure(null, 'path_resolution_failed', `出向链路路径解析失败：${(err && err.message) || err}`);
  }
  if (!paths || paths.ok !== true) {
    const code = (paths && paths.code) || 'cert_missing';
    const message = (paths && paths.message) || '出向链路证书/路径不可用';
    const guidance = (paths && paths.guidance) || '';
    if (opts.warn) { try { opts.warn(`${message}（${code}）`); } catch { /* noop */ } }
    return _failure(paths, code, message, guidance);
  }
  if (paths.pinMatch !== true && Array.isArray(paths.warnings) && paths.warnings.length && opts.warn) {
    for (const w of paths.warnings) { try { opts.warn(w); } catch { /* noop */ } }
  }

  try {
    prepareSharedRegistry({ env, paths });
    const wssPort = _envPort(env && env.KHY_DEVICE_LINK_PORT, DEVICE_LINK_WSS_PORT);
    const adminPort = _envPort(env && env.KHY_DEVICE_LINK_ADMIN_PORT, DEVICE_LINK_ADMIN_PORT);
    const features = resolveDeviceLinkFeatures(env);
    const coreOpts = {
      wssPort,
      adminPort,
      certDir: paths.certDir,
      pinMatch: paths.pinMatch,
      features,
      onClientActivity: opts.onClientActivity,
      // 不传 registryFile/maxDevices：走共享登记表单例（与 REST/syncServer 一致）。
    };
    if (opts.viewerServer === true) {
      coreOpts.viewerServer = true;
      const vp = _envPort(env && env.KHY_SCREEN_VIEWER_PORT, 0);
      if (vp > 0) coreOpts.viewerPort = vp;
      if (typeof opts.onViewerReady === 'function') coreOpts.onViewerReady = opts.onViewerReady;
    }
    const handle = require('./deviceLinkWss').startDeviceLinkServer(coreOpts);
    // 同步阶段只表示「已尝试拉起」；WSS 端口绑定结果在 ready 解析后回写 ok。
    handle.ok = true;
    handle.paths = paths;
    handle.source = paths.source;
    handle.pinMatch = paths.pinMatch;
    handle.pin_match = paths.pinMatch;
    handle.generatedCert = paths.generated === true;
    handle.warnings = paths.warnings || [];
    handle.autostartEnabled = autostart;
    handle.features = features;
    handle.discovery = null;
    let relayBridge = null;
    if (opts.relay !== false) {
      try {
        const relayHost = require('../relay/relayHost');
        if (relayHost.resolveRelayConfig(env)) {
          relayBridge = relayHost.startRelayHost({
            env,
            handle,
            registry: handle.registry,
            note: (kind, detail) => {
              if (!opts.warn) return;
              try {
                opts.warn(`Relay ${kind}：${JSON.stringify(detail || {})}`);
              } catch { /* noop */ }
            },
          });
          handle.relayBridge = relayBridge;
          if (relayBridge && relayBridge.ready && typeof relayBridge.ready.then === 'function') {
            relayBridge.ready.then((result) => {
              if (result && result.ok && handle.state) handle.relay = relayBridge.getState();
            }).catch(() => { /* fail-soft: direct WSS remains available */ });
          }
        }
      } catch (err) {
        if (opts.warn) {
          try { opts.warn(`Relay 回退启动失败：${(err && err.message) || err}`); } catch { /* noop */ }
        }
      }
    }
    let discoverySvc = null;
    let discoveryClosed = false;
    handle.getDiscoverySummary = () => (discoverySvc
      ? discoverySvc.getSummary()
      : { enabled: false, running: false, port: null });

    function markDiscoveryUnavailable(code, message) {
      const summary = () => ({ enabled: false, running: false, port: null, code, error: message });
      try {
        if (typeof handle.setDiscoverySummary === 'function') handle.setDiscoverySummary(summary);
        else if (handle.state && typeof handle.state === 'object') handle.state.discoverySummary = summary;
      } catch { /* best effort */ }
      if (opts.warn) { try { opts.warn(message); } catch { /* noop */ } }
    }

    let bindObserved = false;
    let bindOk = false;
    function observeBind(ports) {
      if (bindObserved) return bindOk;
      bindObserved = true;
      bindOk = Boolean(ports && ports.bound === true && Number(ports.wssPort) > 0);
      if (!bindOk) {
        handle.ok = false;
        handle.code = (ports && ports.code) || 'wss_bind_failed';
        handle.message = (ports && ports.message) || '出向链路 WSS 未能绑定可用端口';
        if (opts.warn) {
          try { opts.warn(`出向链路 WSS 未监听：${handle.message}`); } catch { /* noop */ }
        }
      }
      return bindOk;
    }

    function launchDiscovery() {
      if (discoveryClosed || opts.discovery === false || features.discovery !== true) return;
      if (!handle.ready || typeof handle.ready.then !== 'function') {
        return markDiscoveryUnavailable('discovery_unavailable', '局域网发现未启动：出向链路句柄缺少 ready 信号');
      }
      const launchForPorts = (ports) => {
        if (discoveryClosed) return;
        if (!observeBind(ports)) {
          return markDiscoveryUnavailable('discovery_no_wss_port', '局域网发现未启动：出向链路 WSS 未绑定有效端口');
        }
        const wssPort = Number(ports && ports.wssPort);
        if (!Number.isFinite(wssPort) || wssPort <= 0) {
          return markDiscoveryUnavailable('discovery_no_wss_port', '局域网发现未启动：出向链路 WSS 未绑定有效端口');
        }
        let fingerprint = paths.fingerprint || '';
        let publicKeyB64 = '';
        try {
          const st = typeof handle.getState === 'function' ? handle.getState() : null;
          if (st) {
            if (!fingerprint && st.fingerprint) fingerprint = st.fingerprint;
            publicKeyB64 = String(st.publicKeyB64 || '');
          }
        } catch { /* fall through to availability check */ }
        if ((!fingerprint || !publicKeyB64) && handle.cert && handle.cert.fingerprint) {
          fingerprint = fingerprint || handle.cert.fingerprint;
        }
        if (!fingerprint || !publicKeyB64) {
          return markDiscoveryUnavailable('discovery_unavailable', '局域网发现未启动：缺少证书指纹或公钥，手机无法 pin 校验');
        }
        const extra = opts.discoveryOptions && typeof opts.discoveryOptions === 'object'
          ? opts.discoveryOptions
          : {};
        let svc;
        try {
          svc = discoveryService.startDeviceDiscovery({
            ...extra,
            wssPort,
            apiPort: _resolveApiPort(opts, env),
            fingerprint,
            publicKeyB64,
            note: (kind, detail) => {
              if (!opts.warn) return;
              if (kind === 'send-error' || kind === 'discovery-socket-error' || kind === 'discovery-bind-failed' || kind === 'discovery-init-failed') {
                try {
                  opts.warn(`局域网发现异常（${kind}）：${(detail && detail.message) || (detail && detail.error) || ''}`);
                } catch { /* noop */ }
              }
            },
          });
        } catch (err) {
          return markDiscoveryUnavailable('discovery_start_failed', `局域网发现启动失败：${(err && err.message) || err}`);
        }
        if (discoveryClosed) {
          try { svc.close(); } catch { /* noop */ }
          return;
        }
        discoverySvc = svc;
        handle.discovery = svc;
        handle.getDiscoverySummary = () => svc.getSummary();
        try {
          if (typeof handle.setDiscoverySummary === 'function') handle.setDiscoverySummary(() => svc.getSummary());
          else if (handle.state && typeof handle.state === 'object') handle.state.discoverySummary = () => svc.getSummary();
        } catch { /* best effort */ }
        svc.ready.then((res) => {
          if ((!res || !res.ok) && opts.warn) {
            try { opts.warn(`局域网发现未监听 8794：${(res && res.error) || '绑定失败'}`); } catch { /* noop */ }
          }
        }).catch(() => { /* fail-soft */ });
      };
      try {
        handle.ready.then(launchForPorts).catch(() => {
          markDiscoveryUnavailable('discovery_unavailable', '局域网发现未启动：出向链路 ready 失败');
        });
      } catch {
        markDiscoveryUnavailable('discovery_unavailable', '局域网发现启动异常');
      }
    }

    const originalClose = handle.close.bind(handle);
    handle.close = () => {
      discoveryClosed = true;
      if (discoverySvc) {
        try { discoverySvc.close(); } catch { /* noop */ }
        discoverySvc = null;
      }
      handle.discovery = null;
      const bridge = relayBridge;
      relayBridge = null;
      handle.relayBridge = null;
      if (bridge && typeof bridge.stop === 'function') {
        try { Promise.resolve(bridge.stop()).catch(() => {}); } catch { /* noop */ }
      }
      try { originalClose(); } catch { /* noop */ }
      if (_current === handle) _current = null;
    };
    launchDiscovery();
    if (handle.ready && typeof handle.ready.then === 'function') {
      handle.ready.then((ports) => observeBind(ports)).catch(() => observeBind(null));
    } else {
      observeBind(null);
    }
    _current = handle;
    _lastFailure = null;
    return handle;
  } catch (err) {
    const msg = `出向链路启动失败：${(err && err.message) || err}`;
    if (opts.warn) { try { opts.warn(msg); } catch { /* noop */ } }
    return _failure(paths, 'start_failed', msg);
  }
}

function stopDeviceLinkHost() {
  const current = _current;
  _current = null;
  if (current && typeof current.close === 'function') {
    try { current.close(); } catch { /* noop */ }
    return true;
  }
  return false;
}

function getDeviceLinkHost() {
  return _current;
}

function getActiveClientCount() {
  if (!_current) return 0;
  try {
    if (typeof _current.getActiveClientCount === 'function') return Number(_current.getActiveClientCount()) || 0;
    if (typeof _current.getClientCount === 'function') return Number(_current.getClientCount()) || 0;
  } catch { /* noop */ }
  return 0;
}

function getDiscoverySummary() {
  if (!_current) return { enabled: false, running: false, port: null };
  try {
    if (typeof _current.getDiscoverySummary === 'function') return _current.getDiscoverySummary();
  } catch { /* noop */ }
  return { enabled: false, running: false, port: null };
}

function getLastFailure() {
  return _lastFailure;
}

function resetDeviceLinkHostForTest() {
  stopDeviceLinkHost();
  _lastFailure = null;
}

module.exports = {
  isDeviceLinkAutostartEnabled,
  prepareSharedRegistry,
  resolveDeviceLinkFeatures,
  startDeviceLinkHost,
  stopDeviceLinkHost,
  getDeviceLinkHost,
  getActiveClientCount,
  getDiscoverySummary,
  getLastFailure,
  assertPinnedFingerprint,
  resolveDeviceLinkPaths,
  legacyDeviceLinkDir,
  certFingerprintOf,
  getRegistry,
  resetDeviceLinkHostForTest,
};
