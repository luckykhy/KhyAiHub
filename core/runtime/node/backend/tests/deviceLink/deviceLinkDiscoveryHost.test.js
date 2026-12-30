'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-discovery-host-'));

const dataHome = require('../../src/utils/dataHome');
const host = require('../../src/services/crossPlatform/ws/deviceLinkHost');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const { copyLocalPinnedCertFixture, writeTestCertFixture, TEST_CERT_FINGERPRINT } = require('./deviceLinkCertFixture');
const { DEVICE_LINK_CERT_FINGERPRINT_PIN: PIN } = require('../../src/constants/serviceDefaults');

const ENV_KEYS = [
  'KHY_DEVICE_LINK_DATA_DIR', 'KHY_DEVICE_LINK_MIGRATE_FROM', 'KHY_DEVICE_LINK_LEGACY_DIR',
  'KHY_DEVICE_LINK_CERT_DIR', 'KHY_DEVICE_LINK_REGISTRY_FILE', 'KHY_DEVICE_LINK_ALLOW_NEW_CERT',
  'ALLOW_NEW_CERT', 'KHY_PROJECT_DATA_HOME', 'KHY_DATA_HOME', 'KHY_OS_ROOT',
  'KHY_PORTABLE_ROOT', 'KHYQUANT_PORTABLE_ROOT', 'KHY_DEVICE_LINK_AUTOSTART',
  'KHY_DEVICE_LINK_DISCOVERY', 'KHY_DEVICE_LINK_PORT', 'KHY_DEVICE_LINK_ADMIN_PORT',
  'KHY_DEVICE_LINK_MAX_DEVICES',
];

function snapshotEnv() {
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined;
  }
  return saved;
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  dataHome._resetStorageCaches();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = predicate();
    if (value) return value;
    await sleep(20);
  }
  return null;
}

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function freeUdpPort() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
  });
}

function httpJson(port, method, pathname, body, token) {
  return new Promise((resolve) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-khy-admin-token'] = token;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, timeout: 3000, headers }, (res) => {
      let raw = '';
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(raw); } catch { parsed = null; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', () => resolve({ status: 0, body: null }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null }); });
    req.end(payload);
  });
}

function startListener() {
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const messages = [];
    sock.on('message', (buf, rinfo) => {
      const text = buf.toString('utf8');
      let json = null;
      try { json = JSON.parse(text); } catch { /* keep raw */ }
      messages.push({ text, json, rinfo });
    });
    sock.once('error', reject);
    sock.bind(0, '127.0.0.1', () => {
      resolve({
        messages,
        port: sock.address().port,
        sendRaw(payload, port) {
          const buf = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8');
          sock.send(buf, 0, buf.length, port, '127.0.0.1');
        },
        close() {
          return new Promise((resolveClose) => {
            try { sock.close(() => resolveClose()); } catch { resolveClose(); }
          });
        },
      });
    });
  });
}

function makeCertFixture(name) {
  return writeTestCertFixture(path.join(TMP, name));
}

function fixturePaths(dir) {
  return {
    ok: true,
    source: 'env-data-dir',
    dataDir: dir,
    certDir: dir,
    registryFile: path.join(dir, 'device-keys.json'),
    fingerprint: TEST_CERT_FINGERPRINT,
    pin: PIN,
    pinMatch: true,
    pin_match: true,
    generated: false,
    warnings: [],
  };
}

function freshProject(name) {
  const root = path.join(TMP, name);
  const projectHome = path.join(root, 'project');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(projectHome, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  return { projectHome, dataDir };
}

test.after(() => {
  auth.setRegistry(null);
  host.resetDeviceLinkHostForTest();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('host 启动即开局域网发现：admin /state 摘要 running/port/protocol/TTL 不含 token；公告→probe→close 停止', { timeout: 120000 }, async (t) => {
  const certDir = copyLocalPinnedCertFixture();
  if (!certDir) { t.skip('本机无 pinned 证书夹具'); return; }
  const saved = snapshotEnv();
  const { projectHome, dataDir } = freshProject('real-host');
  const listener = await startListener();
  t.after(async () => {
    host.resetDeviceLinkHostForTest();
    auth.setRegistry(null);
    restoreEnv(saved);
    await listener.close();
    try { fs.rmSync(certDir, { recursive: true, force: true }); } catch { /* noop */ }
  });

  const wssPort = await freeTcpPort();
  const adminPort = await freeTcpPort();
  const discoveryPort = await freeUdpPort();
  process.env.KHY_DEVICE_LINK_DATA_DIR = certDir;
  process.env.KHY_PROJECT_DATA_HOME = projectHome;
  process.env.KHY_DATA_HOME = dataDir;
  process.env.KHY_DEVICE_LINK_PORT = String(wssPort);
  process.env.KHY_DEVICE_LINK_ADMIN_PORT = String(adminPort);
  delete process.env.KHY_DEVICE_LINK_AUTOSTART;
  delete process.env.KHY_DEVICE_LINK_DISCOVERY;
  dataHome._resetStorageCaches();
  auth.setRegistry(null);
  host.resetDeviceLinkHostForTest();

  const handle = host.startDeviceLinkHost({
    env: process.env,
    apiPort: 3000,
    warn: () => {},
    discoveryOptions: {
      port: discoveryPort,
      bindAddress: '127.0.0.1',
      intervalMs: 60,
      interfaces: {
        eth0: [{ family: 'IPv4', address: '192.168.60.10', netmask: '255.255.255.0', internal: false }],
      },
      broadcastTargets: [{ address: '127.0.0.1', port: listener.port, ip: '192.168.60.10' }],
    },
  });
  t.after(() => { try { handle.close(); } catch { /* noop */ } });
  assert.equal(handle.ok, true, JSON.stringify({ code: handle.code, message: handle.message }));
  const ports = await handle.ready;
  assert.equal(ports.bound, true);

  const svc = await waitFor(() => handle.discovery, 3000);
  assert.ok(svc, 'host 应在 WSS ready 后启动发现服务');
  const discoveryReady = await svc.ready;
  assert.equal(discoveryReady.ok, true, JSON.stringify(discoveryReady));

  const announce = await waitFor(
    () => listener.messages.find((m) => m.json && m.json.type === 'khy:discovery' && !m.json.nonce),
    3000,
  );
  assert.ok(announce, JSON.stringify(listener.messages));
  assert.equal(announce.json.apiBaseUrl, 'http://192.168.60.10:3000');
  assert.equal(announce.json.wssEndpoint, `wss://192.168.60.10:${handle.actualPorts.wssPort}`);
  assert.equal(announce.json.deviceLinkUrl, `wss://192.168.60.10:${handle.actualPorts.wssPort}`);
  assert.equal(announce.json.wssPort, handle.actualPorts.wssPort);
  assert.equal(announce.json.protocol, 1);
  assert.equal(announce.json.deviceLinkProtocol, 2);
  assert.equal(announce.json.ttlMs, 6000);
  assert.equal(announce.json.certFingerprint, String(handle.cert.fingerprint).toLowerCase());
  assert.ok(announce.json.publicKey.length > 0);
  assert.ok(announce.json.publicKeyB64.length > 0);
  assert.equal(announce.json.publicKey, announce.json.publicKeyB64);
  assert.equal(/token|ticket/i.test(announce.text), false);

  const st = await httpJson(adminPort, 'GET', '/state', undefined, handle.adminToken);
  assert.equal(st.status, 200, JSON.stringify(st.body));
  assert.equal(st.body.discovery.enabled, true);
  assert.equal(st.body.discovery.running, true);
  assert.equal(st.body.discovery.port, discoveryPort);
  assert.equal(st.body.discovery.protocol, 1);
  assert.equal(st.body.discovery.ttlMs, 6000);
  assert.equal(st.body.discovery.intervalMs, 60);
  assert.ok(st.body.discovery.announcements >= 1);
  assert.equal(st.body.features.discovery, true);
  assert.equal(JSON.stringify(st.body).includes(handle.adminToken), false, '/state 不得泄漏 adminToken');
  assert.equal(/token/i.test(JSON.stringify(st.body.discovery)), false);

  // probe 应回答实际端口与实际指纹（手机点发现后要保存这个 wss 目标）
  listener.sendRaw({ type: 'khy:discovery:probe', protocol: 1, nonce: 'host-n1' }, discoveryPort);
  const reply = await waitFor(() => listener.messages.find((m) => m.json && m.json.nonce === 'host-n1'), 3000);
  assert.ok(reply, JSON.stringify(listener.messages.slice(-5)));
  assert.equal(reply.json.wssPort, handle.actualPorts.wssPort);
  assert.equal(reply.json.ttlMs, 6000);
  assert.equal(reply.json.certFingerprint, String(handle.cert.fingerprint).toLowerCase());
  assert.equal(handle.getDiscoverySummary().probesAnswered, 1);

  handle.close();
  assert.equal(handle.getDiscoverySummary().running, false);
  assert.equal(host.getDiscoverySummary().running, false);
  await sleep(80);
  const settled = listener.messages.length;
  await sleep(220);
  assert.equal(listener.messages.length, settled, 'host close 后必须停止广播');
  const afterClose = await httpJson(adminPort, 'GET', '/state', undefined, handle.adminToken);
  assert.equal(afterClose.status, 0, 'host close 后 admin 口不再可达');
});

test('KHY_DEVICE_LINK_DISCOVERY=0 时 host 不启动发现（admin 摘要 enabled=false）；默认开', () => {
  assert.equal(host.resolveDeviceLinkFeatures({}).discovery, true);
  assert.equal(host.resolveDeviceLinkFeatures({ KHY_DEVICE_LINK_DISCOVERY: '0' }).discovery, false);

  const fixture = makeCertFixture('discovery-off');
  const { projectHome, dataDir } = freshProject('discovery-off-proj');
  const saved = snapshotEnv();
  const originalStart = wssMod.startDeviceLinkServer;
  const calls = [];
  wssMod.startDeviceLinkServer = (opts) => {
    calls.push(opts);
    const fake = {
      ok: true,
      closeCalls: 0,
      ready: Promise.resolve({ bound: true, wssPort: 8792, adminPort: 8793 }),
      getActiveClientCount: () => 0,
      getClientCount: () => 0,
      close() { this.closeCalls += 1; },
      state: { devices: new Map() },
    };
    return fake;
  };
  try {
    process.env.KHY_DEVICE_LINK_DATA_DIR = fixture;
    process.env.KHY_PROJECT_DATA_HOME = projectHome;
    process.env.KHY_DATA_HOME = dataDir;
    process.env.KHY_DEVICE_LINK_DISCOVERY = '0';
    delete process.env.KHY_DEVICE_LINK_AUTOSTART;
    delete process.env.KHY_DEVICE_LINK_PORT;
    delete process.env.KHY_DEVICE_LINK_ADMIN_PORT;
    delete process.env.KHY_DEVICE_LINK_MAX_DEVICES;
    delete process.env.KHY_DEVICE_LINK_CERT_DIR;
    delete process.env.KHY_DEVICE_LINK_REGISTRY_FILE;
    delete process.env.KHY_DEVICE_LINK_MIGRATE_FROM;
    delete process.env.KHY_DEVICE_LINK_LEGACY_DIR;
    delete process.env.KHY_DEVICE_LINK_ALLOW_NEW_CERT;
    delete process.env.ALLOW_NEW_CERT;
    delete process.env.KHY_OS_ROOT;
    delete process.env.KHY_PORTABLE_ROOT;
    delete process.env.KHYQUANT_PORTABLE_ROOT;
    dataHome._resetStorageCaches();
    auth.setRegistry(null);
    host.resetDeviceLinkHostForTest();

    const handle = host.startDeviceLinkHost({ env: process.env, paths: fixturePaths(fixture) });
    assert.equal(handle.ok, true, JSON.stringify(handle));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].features.discovery, false);
    assert.equal(handle.discovery, null);
    assert.equal(handle.getDiscoverySummary().running, false);
    assert.equal(host.getDiscoverySummary().running, false);
    handle.close();
  } finally {
    wssMod.startDeviceLinkServer = originalStart;
    host.resetDeviceLinkHostForTest();
    auth.setRegistry(null);
    restoreEnv(saved);
  }
});
