'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-enroll-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const deviceLinkRuntime = require('../../src/utils/deviceLinkRuntime');
const { copyLocalPinnedCertFixture } = require('./deviceLinkCertFixture');
const testCert = require('../../src/webRemoteControl/__tests__/deviceLinkTestCert');

test.after(() => {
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

function isFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '0.0.0.0', () => srv.close(() => resolve(true)));
  });
}

async function findPortBlockOf3() {
  for (let i = 0; i < 40; i++) {
    const base = await freePort();
    if (base > 65533) continue;
    if (await isFree(base) && await isFree(base + 1) && await isFree(base + 2)) return base;
  }
  return null;
}

function makeDevice(ticket) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = der.toString('base64');
  const deviceId = auth.deriveDeviceId(der);
  const ts = Date.now();
  const ticketHash = crypto.createHash('sha256').update(ticket, 'utf8').digest('hex');
  const payload = `enroll|${deviceId}|${ts}|${ticketHash}`;
  const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), { key: privateKey, dsaEncoding: 'der' }).toString('base64');
  return {
    deviceId,
    publicKeyB64,
    ts,
    sig,
    authFrame() {
      const authTs = Date.now();
      const authSig = crypto
        .sign('sha256', Buffer.from(auth.payloadOf(deviceId, authTs), 'utf8'), { key: privateKey, dsaEncoding: 'der' })
        .toString('base64');
      return {
        type: 'auth', deviceId, publicKey: publicKeyB64, ts: authTs, sig: authSig, platform: 'android', deviceName: 'Enroll Phone',
      };
    },
  };
}

test('pre-auth enroll：配对窗口票据 → enroll:ok → 同 socket auth:ok；错/复用票据走统一 error(reply_to) 并 close', { timeout: 120000 }, async (t) => {
  const certDir = copyLocalPinnedCertFixture();
  if (!certDir) {
    let hasKeytool = false;
    try { wssMod.findKeytool(); hasKeytool = true; } catch { /* no */ }
    t.skip(hasKeytool ? '本用例需要 pinned 证书夹具（legacy 快照）' : '本机无 keytool 且无 legacy 证书夹具，起不了 TLS');
    return;
  }
  t.after(() => { try { fs.rmSync(certDir, { recursive: true, force: true }); } catch { /* noop */ } });
  const wssPort = await freePort();
  const adminPort = await freePort();
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir,
    registryFile: path.join(TMP, 'registry.json'),
    maxDevices: 4,
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  await waitListening(server.tlsServer);
  await waitListening(server.admin);
  await server.ready;
  assert.match(server.adminToken, /^[0-9a-f]{48}$/);

  const win = await httpJson(adminPort, 'POST', '/pair/window', {}, server.adminToken);
  assert.equal(win.status, 200, JSON.stringify(win.body));
  assert.ok(win.body.ticket && win.body.expiresAt > Date.now());
  const ticket = win.body.ticket;

  const WebSocket = require('ws');
  const ws = new WebSocket(`wss://127.0.0.1:${server.actualPorts.wssPort}`, { rejectUnauthorized: false });
  t.after(() => { try { ws.terminate(); } catch { /* gone */ } });
  const messages = [];
  ws.on('message', (buf) => {
    try { messages.push(JSON.parse(buf.toString('utf8'))); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const dev = makeDevice(ticket);
  ws.send(JSON.stringify({ type: 'ping', ts: Date.now() }));
  ws.send(JSON.stringify({
    type: 'enroll:request',
    protocol: 2,
    msg_id: 'enroll-1',
    timestamp: Date.now(),
    ticket,
    deviceId: dev.deviceId,
    publicKey: dev.publicKeyB64,
    ts: dev.ts,
    sig: dev.sig,
    platform: 'android',
    deviceName: 'Enroll Phone',
  }));
  const waitMsg = (predicate, timeoutMs = 5000) => new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const hit = messages.find(predicate);
      if (hit) return resolve(hit);
      if (Date.now() - start > timeoutMs) return reject(new Error(`wait timeout; seen=${JSON.stringify(messages)}`));
      setTimeout(tick, 20);
    };
    tick();
  });
  const { reply_to, ...enrollOk } = await waitMsg((m) => m.type === 'enroll:ok');
  assert.equal(reply_to, 'enroll-1');
  assert.equal(enrollOk.deviceId, dev.deviceId);
  assert.equal(server.registry.lookup(dev.deviceId).userId, '0');

  // 同 socket 继续 auth → auth:ok
  ws.send(JSON.stringify(dev.authFrame()));
  const authOk = await waitMsg((m) => m.type === 'auth:ok' || m.type === 'auth:error');
  assert.equal(authOk.type, 'auth:ok', JSON.stringify(authOk));
  assert.equal(authOk.userId, '0');
  assert.equal(server.state.devices.has(dev.deviceId), true);

  // 复用同一票据：统一 error（无 enroll:error），reply_to 匹配，连接被关，不发 auth:ok
  const ws2 = new WebSocket(`wss://127.0.0.1:${server.actualPorts.wssPort}`, { rejectUnauthorized: false });
  t.after(() => { try { ws2.terminate(); } catch { /* gone */ } });
  const msgs2 = [];
  ws2.on('message', (buf) => {
    try { msgs2.push(JSON.parse(buf.toString('utf8'))); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => { ws2.once('open', resolve); ws2.once('error', reject); });
  const dev2 = makeDevice(ticket);
  ws2.send(JSON.stringify({
    type: 'enroll:request', msg_id: 'enroll-reuse', ticket,
    deviceId: dev2.deviceId, publicKey: dev2.publicKeyB64, ts: dev2.ts, sig: dev2.sig,
  }));
  const err = await new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const hit = msgs2.find((m) => m.type === 'error');
      if (hit) return resolve(hit);
      if (Date.now() - start > 5000) return reject(new Error('no error frame'));
      setTimeout(tick, 20);
    };
    tick();
  });
  assert.equal(err.code, 'PAIR_WINDOW_CLOSED');
  assert.equal(err.reply_to, 'enroll-reuse');
  assert.equal(msgs2.some((m) => m.type === 'enroll:error'), false);
  assert.equal(msgs2.some((m) => m.type === 'auth:ok'), false);

  // 新窗口但票据错误：PAIR_TICKET_INVALID
  const win2 = await httpJson(adminPort, 'POST', '/pair/window', {}, server.adminToken);
  assert.equal(win2.status, 200);
  const ws3 = new WebSocket(`wss://127.0.0.1:${server.actualPorts.wssPort}`, { rejectUnauthorized: false });
  t.after(() => { try { ws3.terminate(); } catch { /* gone */ } });
  const msgs3 = [];
  ws3.on('message', (buf) => {
    try { msgs3.push(JSON.parse(buf.toString('utf8'))); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => { ws3.once('open', resolve); ws3.once('error', reject); });
  const dev3 = makeDevice('wrong-ticket');
  ws3.send(JSON.stringify({
    type: 'enroll:request', msg_id: 'enroll-bad', ticket: 'wrong-ticket',
    deviceId: dev3.deviceId, publicKey: dev3.publicKeyB64, ts: dev3.ts, sig: dev3.sig,
  }));
  const err3 = await new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      const hit = msgs3.find((m) => m.type === 'error');
      if (hit) return resolve(hit);
      if (Date.now() - start > 5000) return reject(new Error('no error frame 3'));
      setTimeout(tick, 20);
    };
    tick();
  });
  assert.equal(err3.code, 'PAIR_TICKET_INVALID');
  assert.equal(err3.reply_to, 'enroll-bad');
});

test('端口顺延：WSS 起始端口被占则跳过 admin 端口向下一空闲顺延；admin 只绑 127.0.0.1', { timeout: 120000 }, async (t) => {
  const certDir = copyLocalPinnedCertFixture();
  if (!certDir) {
    t.skip('本机没有 legacy pinned 证书夹具；干净环境跳过 TLS 端口用例');
    return;
  }
  t.after(() => { try { fs.rmSync(certDir, { recursive: true, force: true }); } catch { /* noop */ } });
  // 动态端口段与并行用例/客户端共用，base+2 可能在挑选后瞬间被抢；抢走就换一块重试，
  // 真正的顺延缺陷会在每一轮都落错。
  let last = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const base = await findPortBlockOf3();
    assert.ok(base, '找不到连续 3 个空闲端口做顺延用例');
    const adminPort = base + 1;
    const occupied = net.createServer();
    await new Promise((resolve, reject) => {
      occupied.once('error', reject);
      // 模拟真实「端口被占用」：占用者通常绑通配地址（0.0.0.0）。
      occupied.listen(base, '0.0.0.0', resolve);
    });
    let server = null;
    try {
      server = wssMod.startDeviceLinkServer({
        wssPort: base,
        adminPort,
        certDir,
        registryFile: path.join(TMP, 'registry-port.json'),
        maxDevices: 2,
      });
      await server.ready;
      if (server.actualPorts.wssPort !== base + 2 || server.actualPorts.adminPort !== adminPort) {
        last = { base, wssPort: server.actualPorts.wssPort, adminPort: server.actualPorts.adminPort };
        continue;
      }
      assert.equal(server.actualPorts.wssPort, base + 2, '应跳过被占 base 与 admin 端口 base+1');
      assert.equal(server.actualPorts.adminPort, adminPort);
      assert.equal(server.admin.address().address, '127.0.0.1');
      assert.equal(server.admin.address().port, adminPort);
      const st = await httpJson(adminPort, 'GET', '/state', undefined, server.adminToken);
      assert.equal(st.status, 200);
      assert.equal(st.body.wssPort, base + 2);
      return;
    } finally {
      try { if (server) server.close(); } catch { /* noop */ }
      await new Promise((resolve) => occupied.close(resolve));
    }
  }
  assert.fail(`连续 5 次端口块被并行进程占用，未能验证顺延落点 base+2：${JSON.stringify(last)}`);
});

test('WSS pinMatch 以证书实算为准：传入 opts.pinMatch=true 但指纹不符时仍报 false', { timeout: 60000 }, async (t) => {
  const certDir = path.join(TMP, 'cert-pin-truth');
  testCert.writeFixture(certDir);
  assert.notEqual(testCert.FINGERPRINT, wssMod.DEVICE_LINK_CERT_FINGERPRINT_PIN);
  const wssPort = await freePort();
  const adminPort = await freePort();
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir,
    registryFile: path.join(TMP, 'registry-pin-truth.json'),
    maxDevices: 2,
    pinMatch: true,
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  const ready = await server.ready;
  assert.equal(ready.bound, true, JSON.stringify(ready));
  assert.ok(ready.adminPort > 0);
  const st = await httpJson(ready.adminPort, 'GET', wssMod.ADMIN_STATE_PATH, undefined, server.adminToken);
  assert.equal(st.status, 200, JSON.stringify(st.body));
  assert.equal(st.body.fingerprint, testCert.FINGERPRINT);
  assert.equal(st.body.pinMatch, false);
  assert.equal(st.body.pin_match, false);
  assert.equal(st.body.link.pinMatch, false);
  assert.equal(st.body.link.pin_match, false);
  const rt = deviceLinkRuntime.readDeviceLinkRuntime();
  assert.equal(rt.pinMatch, false);
});

test('WSS 全部候选端口不可用：不报假端口（actualPorts//state/runtime 均为 null），admin 仍可诊断', { timeout: 60000 }, async (t) => {
  const certDir = path.join(TMP, 'cert-bind-fail');
  testCert.writeFixture(certDir);
  let adminPort = await freePort();
  while (adminPort === 65535) adminPort = await freePort();
  const occupied = net.createServer();
  await new Promise((resolve) => {
    occupied.once('error', resolve);
    occupied.listen(65535, '0.0.0.0', resolve);
  });
  t.after(() => new Promise((resolve) => {
    try {
      if (occupied.listening) occupied.close(() => resolve());
      else resolve();
    } catch {
      resolve();
    }
  }));
  const server = wssMod.startDeviceLinkServer({
    wssPort: 65535,
    adminPort,
    certDir,
    registryFile: path.join(TMP, 'registry-bind-fail.json'),
    maxDevices: 2,
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  const ready = await server.ready;
  assert.equal(ready.bound, false, JSON.stringify(ready));
  assert.equal(ready.wssPort, null);
  assert.equal(ready.code, 'wss_bind_failed');
  assert.equal(server.actualPorts.wssPort, null);
  assert.equal(server.endpoint, null);
  assert.equal(ready.adminPort, adminPort);
  const st = await httpJson(ready.adminPort, 'GET', wssMod.ADMIN_STATE_PATH, undefined, server.adminToken);
  assert.equal(st.status, 200, JSON.stringify(st.body));
  assert.equal(st.body.wssPort, null);
  assert.equal(st.body.link.wssPort, null);
  const rt = deviceLinkRuntime.readDeviceLinkRuntime();
  assert.equal(rt.wssPort, null);
  assert.equal(rt.adminPort, ready.adminPort);
});
