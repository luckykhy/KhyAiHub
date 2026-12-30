'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f05-integration-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const WebSocket = require('ws');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const featureRouter = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');
const contract = require('@khy/core/contracts');
const { copyLocalPinnedCertFixture } = require('./deviceLinkCertFixture');

function sha(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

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

function request(port, method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? undefined : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      timeout: 5000,
      headers: {
        ...(payload ? { 'content-length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { json = null; }
        resolve({ status: res.statusCode, body: json, raw });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null, raw: 'timeout' }); });
    req.on('error', (err) => resolve({ status: 0, body: null, raw: String((err && err.message) || err) }));
    if (payload) req.write(payload);
    req.end();
  });
}

function makeFakeIo(initialText = '') {
  const state = { clipboard: initialText, readCalls: 0, writes: [] };
  return {
    state,
    async read() {
      state.readCalls += 1;
      const text = state.clipboard;
      return { ok: true, text, empty: text.length === 0, nonText: false };
    },
    async write(text) {
      state.clipboard = text;
      state.writes.push(text);
      return { ok: true };
    },
  };
}

function newDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = der.toString('base64');
  const deviceId = auth.deriveDeviceId(der);
  return { deviceId, publicKeyB64, privateKey };
}

async function connectAuthedDevice(port, device, adminPort, token) {
  const reg = await request(adminPort, 'POST', wssMod.ADMIN_REGISTER_PATH, {
    headers: { 'content-type': 'application/json', 'x-khy-admin-token': token },
    body: JSON.stringify({
      deviceId: device.deviceId,
      publicKey: device.publicKeyB64,
      platform: 'android',
      deviceName: 'F05 Phone',
    }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  const ws = new WebSocket(`wss://127.0.0.1:${port}`, { rejectUnauthorized: false });
  const messages = [];
  ws.on('message', (buf) => {
    try { messages.push(JSON.parse(buf.toString('utf8'))); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  const ts = Date.now();
  const sig = crypto.sign('sha256', Buffer.from(auth.payloadOf(device.deviceId, ts), 'utf8'), {
    key: device.privateKey,
    dsaEncoding: 'der',
  }).toString('base64');
  ws.send(JSON.stringify({
    type: 'auth',
    deviceId: device.deviceId,
    publicKey: device.publicKeyB64,
    ts,
    sig,
    platform: 'android',
    deviceName: 'F05 Phone',
  }));
  await waitFor(messages, (m) => m.type === 'auth:ok', 8000);
  async function waitFor(list, predicate, timeoutMs = 8000) {
    const started = Date.now();
    for (;;) {
      const hit = list.find(predicate);
      if (hit) return hit;
      if (Date.now() - started > timeoutMs) throw new Error(`wait timeout; seen=${JSON.stringify(list.slice(-10))}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  return { ws, messages, waitFor: (predicate) => waitFor(messages, predicate) };
}

test.after(() => {
  try { featureRouter.resetForTest(); } catch { /* noop */ }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('WSS 集成：启用 features.clipboard 后 PC 复制经 WSS 下发，手机 update 写入+ack，admin /state 摘要无正文', { timeout: 60000 }, async (t) => {
  const fixture = copyLocalPinnedCertFixture();
  if (!fixture) {
    t.skip('本机无 pinned 证书夹具（works/data/khy/mobile-link），跳过真实 WSS 剪贴板集成用例');
    return;
  }
  t.after(() => { try { fs.rmSync(fixture, { recursive: true, force: true }); } catch { /* noop */ } });

  const wssPort = await freePort();
  const adminPort = await freePort();
  const fakeIo = makeFakeIo('初始剪贴板-不发送');
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir: fixture,
    registryFile: path.join(TMP, `registry-${Date.now()}.json`),
    maxDevices: 4,
    features: { clipboard: true },
    clipboardIo: fakeIo,
    clipboardOptions: { autoTimers: false },
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  const ready = await server.ready;
  assert.ok(ready && Number(ready.wssPort) > 0);
  if (!ready.adminPort) {
    t.skip('admin 端口未绑定，跳过 WSS 集成用例');
    return;
  }
  const port = ready.wssPort;
  const token = server.adminToken;
  const tokenHeaders = { 'x-khy-admin-token': token };

  const device = newDevice();
  const link = await connectAuthedDevice(port, device, ready.adminPort, token);
  t.after(() => { try { link.ws.terminate(); } catch { /* noop */ } });

  const state0 = await request(ready.adminPort, 'GET', wssMod.ADMIN_STATE_PATH, { headers: tokenHeaders });
  assert.equal(state0.status, 200, state0.raw);
  assert.equal(state0.body.clipboard.enabled, true);
  assert.equal(state0.body.features.clipboard, true);
  assert.equal(typeof state0.body.clipboard.stats, 'object');
  assert.equal(typeof state0.body.clipboard.echoCapacity, 'number');
  assert.equal(JSON.stringify(state0.body).includes(token), false, '/state 不能泄露 adminToken');
  assert.equal(JSON.stringify(state0.body.clipboard).includes('初始剪贴板'), false, '/state 不能泄露剪贴板正文');

  const clipboardService = server.getClipboardService();
  assert.equal(typeof clipboardService.pollOnce, 'function');

  // 基线不发送
  const baseline = await clipboardService.pollOnce();
  assert.equal(baseline.skipped, 'baseline');
  assert.equal(link.messages.some((m) => m.type === contract.FRAME_TYPES.CLIPBOARD_UPDATE), false);

  // PC 复制 → 经真实 WSS 下发 clipboard:update
  fakeIo.state.clipboard = 'PC 端复制\r\n换行\n';
  const poll = await clipboardService.pollOnce();
  assert.equal(poll.sent, 1, JSON.stringify(poll));
  const pcUpdate = await link.waitFor((m) => m.type === contract.FRAME_TYPES.CLIPBOARD_UPDATE);
  assert.equal(pcUpdate.text, 'PC 端复制\n换行');
  assert.equal(pcUpdate.digest, sha('PC 端复制\n换行'));
  assert.equal(pcUpdate.origin, 'pc');
  assert.equal(pcUpdate.source, 'pc');
  assert.equal(pcUpdate.direction, 'pc2phone');
  assert.equal(pcUpdate.chars, 'PC 端复制\n换行'.length);
  assert.equal(pcUpdate.ts, pcUpdate.timestamp);
  assert.equal(pcUpdate.protocol, 2);
  assert.ok(pcUpdate.msg_id);

  // 手机 update → PC 写入剪贴板并回 ack applied
  const phoneText = '手机端复制\r\n内容\n';
  const phoneNormalized = '手机端复制\n内容';
  link.ws.send(JSON.stringify({
    type: contract.FRAME_TYPES.CLIPBOARD_UPDATE,
    protocol: 2,
    msg_id: 'e2e-phone-1',
    text: phoneText,
    digest: sha(phoneNormalized),
    origin: 'phone',
    timestamp: Date.now(),
  }));
  const ack = await link.waitFor((m) => m.type === contract.FRAME_TYPES.CLIPBOARD_ACK && m.reply_to === 'e2e-phone-1');
  assert.equal(ack.status, 'applied');
  assert.equal(ack.applied, true);
  assert.equal(ack.source, 'pc');
  assert.equal(ack.direction, 'pc2phone');
  assert.equal(ack.digest, sha(phoneNormalized));
  assert.equal(fakeIo.state.clipboard, phoneNormalized);
  assert.deepEqual(fakeIo.state.writes, [phoneNormalized]);

  // 错误摘要 → 统一 error，且 /state 可见拒因、不含正文
  link.ws.send(JSON.stringify({
    type: contract.FRAME_TYPES.CLIPBOARD_UPDATE,
    protocol: 2,
    msg_id: 'e2e-phone-2',
    text: '错摘要正文',
    digest: '0'.repeat(64),
    origin: 'phone',
    timestamp: Date.now(),
  }));
  const err = await link.waitFor((m) => m.type === contract.FRAME_TYPES.ERROR && m.reply_to === 'e2e-phone-2');
  assert.equal(err.code, 'digest_mismatch');
  assert.match(err.message, /摘要不一致/);

  const state1 = await request(ready.adminPort, 'GET', wssMod.ADMIN_STATE_PATH, { headers: tokenHeaders });
  assert.equal(state1.status, 200);
  assert.equal(state1.body.clipboard.stats.sent, 1);
  assert.equal(state1.body.clipboard.stats.applied, 1);
  assert.equal(state1.body.clipboard.lastReject.code, 'digest_mismatch');
  assert.equal(state1.body.clipboard.lastReject.reason, 'digest_mismatch');
  assert.equal(state1.body.lastPongAt !== undefined, true);
  const stateJson = JSON.stringify(state1.body);
  for (const body of ['PC 端复制', '手机端复制', '错摘要正文']) {
    assert.equal(stateJson.includes(body), false, `/state 泄露剪贴板正文：${body}`);
  }
  assert.equal(stateJson.includes(token), false);

  // 关闭服务后 feature router 的 clipboard handler 注销
  server.close();
  assert.equal(featureRouter.getHandler(contract.FRAME_TYPES.CLIPBOARD_UPDATE), null);
  assert.equal(featureRouter.getHandler(contract.FRAME_TYPES.CLIPBOARD_ACK), null);
});

test('WSS 默认关闭：features.clipboard 缺省 false，/state 摘要 enabled=false，poll 不读剪贴板', { timeout: 60000 }, async (t) => {
  const fixture = copyLocalPinnedCertFixture();
  if (!fixture) {
    t.skip('本机无 pinned 证书夹具（works/data/khy/mobile-link），跳过默认关 WSS 用例');
    return;
  }
  t.after(() => { try { fs.rmSync(fixture, { recursive: true, force: true }); } catch { /* noop */ } });
  const wssPort = await freePort();
  const adminPort = await freePort();
  const fakeIo = makeFakeIo('默认关剪贴板');
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir: fixture,
    registryFile: path.join(TMP, `registry-off-${Date.now()}.json`),
    maxDevices: 4,
    clipboardIo: fakeIo,
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  const ready = await server.ready;
  assert.ok(ready && Number(ready.wssPort) > 0);
  if (!ready.adminPort) {
    t.skip('admin 端口未绑定，跳过默认关 WSS 用例');
    return;
  }
  const state = await request(ready.adminPort, 'GET', wssMod.ADMIN_STATE_PATH, {
    headers: { 'x-khy-admin-token': server.adminToken },
  });
  assert.equal(state.status, 200, state.raw);
  assert.equal(state.body.clipboard.enabled, false);
  assert.equal(state.body.features.clipboard, false);
  assert.equal(state.body.clipboard.stats.polls, 0);
  const poll = await server.getClipboardService().pollOnce();
  assert.equal(poll.ok, false);
  assert.equal(poll.reason, 'disabled');
  assert.equal(fakeIo.state.readCalls, 0, '默认关不得读取系统剪贴板');
});
