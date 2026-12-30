'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-reconnect-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const {
  isCurrentConnection, deleteIfCurrentConnection, replaceDeviceConnection,
} = require('../../src/services/crossPlatform/ws/deviceLinkConnections');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const { copyLocalPinnedCertFixture } = require('./deviceLinkCertFixture');

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('纯状态机：新 auth 替换旧 ws 后，旧 close/error 晚到不删新记录；旧连接被显式 close 一次', () => {
  const devices = new Map();
  let oldClosed = 0;
  let oldCloseCallback = null;
  const oldWs = {
    close(code, reason) {
      oldClosed += 1;
      // 最坏时序：fake ws 的 close 同步触发回调
      if (oldCloseCallback) oldCloseCallback(code, reason);
    },
  };
  const newWs = { close() {} };
  const oldRecord = { ws: oldWs, connectionId: 'c1', userId: '0' };
  oldCloseCallback = () => {
    const removed = deleteIfCurrentConnection(devices, 'dev-1', oldWs);
    assert.equal(removed, false, '旧 close 回调不得删除新记录');
  };
  devices.set('dev-1', oldRecord);

  const newRecord = { ws: newWs, connectionId: 'c2', userId: '0' };
  const r = replaceDeviceConnection(devices, 'dev-1', newRecord, {
    closeCode: 1008,
    closeReason: 'replaced by newer connection',
  });
  assert.equal(r.replaced, true);
  assert.equal(oldClosed, 1);
  assert.equal(devices.get('dev-1'), newRecord);
  assert.equal(isCurrentConnection(devices, 'dev-1', newWs), true);
  assert.equal(isCurrentConnection(devices, 'dev-1', oldWs), false);
  assert.equal(deleteIfCurrentConnection(devices, 'dev-1', oldWs), false);
  assert.equal(devices.get('dev-1'), newRecord, '旧 error 晚到也不删新连接');

  // 新连接自身关闭时才删除
  assert.equal(deleteIfCurrentConnection(devices, 'dev-1', newWs), true);
  assert.equal(devices.size, 0);
  assert.equal(deleteIfCurrentConnection(devices, 'dev-1', newWs), false);
});

test('同 ws 重复 auth 不算替换、不关闭自身', () => {
  const devices = new Map();
  let closes = 0;
  const ws = { close() { closes += 1; } };
  replaceDeviceConnection(devices, 'dev-2', { ws, connectionId: 'c1' });
  const r = replaceDeviceConnection(devices, 'dev-2', { ws, connectionId: 'c2' });
  assert.equal(r.replaced, false);
  assert.equal(closes, 0);
  assert.equal(devices.get('dev-2').connectionId, 'c2');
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
  try {
    wssMod.findKeytool();
    return true;
  } catch {
    return false;
  }
}

function newDevice(deviceId, publicKey, sign) {
  return { deviceId, publicKey, sign };
}

function makeKeyDevice() {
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

function openAuthedWs(wssPort, dev) {
  const WebSocket = require('ws');
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`wss://127.0.0.1:${wssPort}`, { rejectUnauthorized: false });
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
      if (!msg) return;
      if (msg.type === 'auth:ok') { clearTimeout(timer); resolve({ ws, msg }); }
      else if (msg.type === 'auth:error') { clearTimeout(timer); reject(new Error(JSON.stringify(msg))); }
    });
    ws.on('error', (err) => { clearTimeout(timer); reject(err); });
  });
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

test('真服务：旧 socket 延迟 close 晚于新 auth 后 state.devices 仍指向新 ws，新连接 ping/command 正常', { timeout: 180000 }, async (t) => {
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
  const wssPort = await freePort();
  const adminPort = await freePort();
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir,
    registryFile: path.join(TMP, 'registry.json'),
    maxDevices: 2,
  });
  t.after(() => {
    try { server.close(); } catch { /* noop */ }
  });
  await waitListening(server.tlsServer);
  await waitListening(server.admin);
  await server.ready;

  const dev = makeKeyDevice();
  const reg = await httpJson(adminPort, 'POST', wssMod.ADMIN_REGISTER_PATH, {
    deviceId: dev.deviceId, publicKey: dev.publicKeyB64, platform: 'android',
  }, server.adminToken);
  assert.equal(reg.status, 200, JSON.stringify(reg.body));

  const first = await openAuthedWs(server.actualPorts.wssPort, dev);
  const firstClosed = new Promise((resolve) => first.ws.once('close', (code) => resolve(code)));
  assert.equal(server.state.devices.size, 1);

  // 新连接 auth 替换旧连接：旧 ws 被显式 close（1008），旧 close 晚到不能删新记录。
  const second = await openAuthedWs(server.actualPorts.wssPort, dev);
  const oldCloseCode = await Promise.race([
    firstClosed,
    new Promise((resolve) => setTimeout(() => resolve('timeout'), 3000)),
  ]);
  assert.equal(oldCloseCode, 1008);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(server.state.devices.size, 1, '旧 close 晚到不得把新连接删掉');
  assert.equal(server.state.devices.has(dev.deviceId), true);
  assert.equal(server.state.events.some((e) => e.kind === 'close'), false, '旧 close 不应写删除 note');

  // 新连接 ping 正常
  const pong = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('pong timeout')), 4000);
    second.ws.on('message', (buf) => {
      let msg = null;
      try { msg = JSON.parse(buf.toString('utf8')); } catch { return; }
      if (msg && msg.type === 'pong') { clearTimeout(timer); resolve(msg); }
      if (msg && msg.type === 'command') {
        // 命令帧留给下面的断言消费
        second.ws._lastCommand = msg;
      }
    });
    second.ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
  });
  assert.equal(pong.type, 'pong');

  const cmd = await httpJson(adminPort, 'POST', '/command', {
    command: 'notify', deviceId: dev.deviceId, payload: { text: 'hi' },
  }, server.adminToken);
  assert.equal(cmd.status, 200);
  assert.equal(cmd.body.sent, 1);
  await new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (second.ws._lastCommand) return resolve(second.ws._lastCommand);
      if (Date.now() - start > 3000) return reject(new Error('command timeout'));
      setTimeout(tick, 20);
    };
    tick();
  });
  assert.equal(second.ws._lastCommand.command, 'notify');
  assert.equal(second.ws._lastCommand.payload.text, 'hi');

  second.ws.close();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(server.state.devices.has(dev.deviceId), false, '当前连接关闭时才删除记录');
});
