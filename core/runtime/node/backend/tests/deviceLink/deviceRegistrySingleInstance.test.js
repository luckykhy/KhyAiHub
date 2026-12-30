'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-reg-single-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
process.env.KHY_DEVICE_LINK_MAX_DEVICES = '10';
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const { copyLocalPinnedCertFixture } = require('./deviceLinkCertFixture');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');

test.after(() => {
  auth.setRegistry(null);
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function waitListening(server) {
  if (server.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
}

function hasKeytool() {
  try { wssMod.findKeytool(); return true; } catch { return false; }
}

function newDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = der.toString('base64');
  const deviceId = auth.deriveDeviceId(der);
  return {
    deviceId,
    publicKeyB64,
    sign(ts) {
      return crypto
        .sign('sha256', Buffer.from(auth.payloadOf(deviceId, ts), 'utf8'), { key: privateKey, dsaEncoding: 'der' })
        .toString('base64');
    },
  };
}

function httpJson(port, method, pathname, body, token) {
  return new Promise((resolve) => {
    const payload = body === undefined ? '' : JSON.stringify(body);
    const headers = { 'content-type': 'application/json' };
    if (token) headers['x-khy-admin-token'] = token;
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method, timeout: 5000, headers }, (res) => {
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

function authOverWss(port, dev) {
  const WebSocket = require('ws');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${port}`, { rejectUnauthorized: false });
    const timer = setTimeout(() => { try { ws.terminate(); } catch { /* gone */ } reject(new Error('auth timeout')); }, 8000);
    ws.on('open', () => {
      const ts = Date.now();
      ws.send(JSON.stringify({
        type: 'auth', deviceId: dev.deviceId, publicKey: dev.publicKeyB64, ts, sig: dev.sign(ts),
        platform: 'android', deviceName: 'Pixel',
      }));
    });
    ws.on('message', (buf) => {
      let msg = null;
      try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
      if (!msg || (msg.type !== 'auth:ok' && msg.type !== 'auth:error')) return;
      clearTimeout(timer);
      try { ws.close(); } catch { /* gone */ }
      resolve(msg);
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
}

test('源码接缝：syncServer 不再顶层捕获 deviceKeys；routes 逐 handler 动态 getRegistry；wss 默认共享实例', () => {
  const syncSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/services/crossPlatform/ws/syncServer.js'), 'utf8');
  assert.doesNotMatch(syncSrc, /const\s+deviceKeys\s*=\s*getDeviceKeyRegistry\(\)/);
  assert.match(syncSrc, /getDeviceKeyRegistry\(\)\.verifyAuthFrame\(/);

  const routesSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/routes/crossPlatform.js'), 'utf8');
  assert.match(routesSrc, /getDeviceKeyRegistry\(\)\.enroll\(/);
  assert.match(routesSrc, /getDeviceKeyRegistry\(\)\.forget\(/);

  const wssSrc = fs.readFileSync(path.join(BACKEND_ROOT, 'src/services/crossPlatform/ws/deviceLinkWss.js'), 'utf8');
  assert.match(wssSrc, /getRegistry\(\)/);
  assert.match(wssSrc, /opts\.registryFile\s*\|\|\s*explicitMax/);
});

test('共享登记表单实例：REST/admin/WSS 互见、并发登记不互相覆盖、重启加载保留', { timeout: 180000 }, async (t) => {
  let certDir = copyLocalPinnedCertFixture();
  if (!certDir) {
    if (!hasKeytool()) {
      t.skip('本机没有 keytool（JDK）也没有 legacy 证书夹具，起不了 TLS');
      return;
    }
    certDir = path.join(TMP, 'cert');
  } else {
    t.after(() => { try { fs.rmSync(certDir, { recursive: true, force: true }); } catch { /* noop */ } });
  }
  auth.setRegistry(null);
  const wssPort = await freePort();
  const adminPort = await freePort();
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir,
  });
  t.after(() => {
    try { server.close(); } catch { /* noop */ }
    auth.setRegistry(null);
  });
  await waitListening(server.tlsServer);
  await waitListening(server.admin);
  await server.ready;
  assert.strictEqual(server.registry, auth.getRegistry(), 'wss 默认必须用共享单例');

  // 1) REST 同款 getRegistry().enroll → admin /state 可见、WSS auth:ok 通过
  const a = newDevice();
  const enrolled = auth.getRegistry().enroll({
    deviceId: a.deviceId, publicKey: a.publicKeyB64, userId: 0, platform: 'android', deviceName: 'A',
  });
  assert.equal(enrolled.ok, true, JSON.stringify(enrolled));
  const stateA = await httpJson(adminPort, 'GET', '/state', undefined, server.adminToken);
  assert.equal(stateA.status, 200);
  assert.ok(stateA.body.registry.devices.some((d) => d.deviceId === a.deviceId), '/state 应看到直接登记的设备');
  assert.equal(stateA.body.registry.devices.find((d) => d.deviceId === a.deviceId).userId, '0');
  const keyA = await authOverWss(server.actualPorts.wssPort, a);
  assert.equal(keyA.type, 'auth:ok', JSON.stringify(keyA));

  // 2) 反向：admin POST /devices/register（缺省 userId）→ REST getRegistry().list() 可见
  const b = newDevice();
  const regB = await httpJson(adminPort, 'POST', wssMod.ADMIN_REGISTER_PATH, {
    deviceId: b.deviceId, publicKey: b.publicKeyB64, platform: 'android',
  }, server.adminToken);
  assert.equal(regB.status, 200, JSON.stringify(regB.body));
  assert.ok(auth.getRegistry().list().some((r) => r.deviceId === b.deviceId));
  assert.equal(auth.getRegistry().lookup(b.deviceId).userId, '0');

  // 3) 并发登记（admin handler 与直接 getRegistry 混跑）不互相覆盖，落盘包含全部
  const concurrent = [newDevice(), newDevice(), newDevice(), newDevice(), newDevice()];
  const results = await Promise.all([
    httpJson(adminPort, 'POST', wssMod.ADMIN_REGISTER_PATH, {
      deviceId: concurrent[0].deviceId, publicKey: concurrent[0].publicKeyB64, platform: 'android',
    }, server.adminToken),
    Promise.resolve(auth.getRegistry().enroll({
      deviceId: concurrent[1].deviceId, publicKey: concurrent[1].publicKeyB64, userId: 0, platform: 'android',
    })),
    httpJson(adminPort, 'POST', wssMod.ADMIN_REGISTER_PATH, {
      deviceId: concurrent[2].deviceId, publicKey: concurrent[2].publicKeyB64, platform: 'android',
    }, server.adminToken),
    Promise.resolve(auth.getRegistry().enroll({
      deviceId: concurrent[3].deviceId, publicKey: concurrent[3].publicKeyB64, userId: 0, platform: 'android',
    })),
    httpJson(adminPort, 'POST', wssMod.ADMIN_REGISTER_PATH, {
      deviceId: concurrent[4].deviceId, publicKey: concurrent[4].publicKeyB64, platform: 'android',
    }, server.adminToken),
  ]);
  assert.equal(results[0].status, 200, JSON.stringify(results[0].body));
  assert.equal(results[1].ok, true, JSON.stringify(results[1]));
  assert.equal(results[2].status, 200, JSON.stringify(results[2].body));
  assert.equal(results[3].ok, true, JSON.stringify(results[3]));
  assert.equal(results[4].status, 200, JSON.stringify(results[4].body));

  const expected = [a.deviceId, b.deviceId, ...concurrent.map((d) => d.deviceId)];
  const listed = auth.getRegistry().list().map((r) => r.deviceId);
  for (const id of expected) assert.ok(listed.includes(id), `内存登记表缺 ${id}`);
  const stateAll = await httpJson(adminPort, 'GET', '/state', undefined, server.adminToken);
  const stateIds = stateAll.body.registry.devices.map((d) => d.deviceId);
  for (const id of expected) assert.ok(stateIds.includes(id), `/state 缺 ${id}`);

  const registryFile = auth.defaultDeviceKeyStateFile();
  assert.ok(fs.existsSync(registryFile), `登记表应落盘 ${registryFile}`);
  const onDisk = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const diskIds = onDisk.devices.map((d) => d.deviceId);
  for (const id of expected) assert.ok(diskIds.includes(id), `落盘缺 ${id}`);

  // 4) 模拟重启：单例归零后从同一文件恢复全部设备
  server.close();
  auth.setRegistry(null);
  const reloaded = auth.getRegistry();
  const reloadedIds = reloaded.list().map((r) => r.deviceId);
  for (const id of expected) assert.ok(reloadedIds.includes(id), `重启后漏 ${id}`);
  assert.equal(reloaded.lookup(a.deviceId).userId, '0');
});
