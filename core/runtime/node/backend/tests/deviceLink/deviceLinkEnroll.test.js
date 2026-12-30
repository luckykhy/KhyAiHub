'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-enroll-f02-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const { enrollSigningPayload } = require('@khy/core/contracts');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const featureRouter = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');
const { copyLocalPinnedCertFixture } = require('./deviceLinkCertFixture');

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sha256Hex(text) {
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

async function startServer(t, name, opts = {}) {
  const certDir = copyLocalPinnedCertFixture();
  if (!certDir) return null;
  t.after(() => { try { fs.rmSync(certDir, { recursive: true, force: true }); } catch { /* noop */ } });
  const wssPort = await freePort();
  const adminPort = await freePort();
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir,
    registryFile: path.join(TMP, `registry-${name}.json`),
    maxDevices: opts.maxDevices === undefined ? 4 : opts.maxDevices,
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  await waitListening(server.tlsServer);
  await waitListening(server.admin);
  await server.ready;
  return { server, adminPort, token: server.adminToken, wssPort: server.actualPorts.wssPort };
}

async function connect(s) {
  const WebSocket = require('ws');
  const ws = new WebSocket(`wss://127.0.0.1:${s.wssPort}`, { rejectUnauthorized: false });
  const messages = [];
  ws.on('message', (buf) => {
    try { messages.push(JSON.parse(buf.toString('utf8'))); } catch { /* ignore */ }
  });
  const closed = new Promise((resolve) => {
    ws.on('close', (code, reason) => resolve({ code, reason: String(reason || '') }));
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  return {
    ws,
    messages,
    closed,
    send(obj) { ws.send(JSON.stringify(obj)); },
    terminate() { try { ws.terminate(); } catch { /* gone */ } },
    async waitFor(predicate, timeoutMs = 5000) {
      const start = Date.now();
      while (Date.now() - start < timeoutMs) {
        const hit = messages.find(predicate);
        if (hit) return hit;
        await sleep(15);
      }
      throw new Error(`wait timeout; seen=${JSON.stringify(messages)}`);
    },
  };
}

async function openWindow(adminPort, token, body = {}) {
  const res = await httpJson(adminPort, 'POST', '/pair/window', body, token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  return res.body;
}

function makeDevice(ticket, opts = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = der.toString('base64');
  const deviceId = auth.deriveDeviceId(der);
  const ticketHash = sha256Hex(ticket);
  const ts = opts.ts !== undefined ? opts.ts : Date.now();
  const payload = typeof opts.signingPayload === 'function'
    ? opts.signingPayload(enrollSigningPayload(deviceId, ts, ticketHash), { ticket, ticketHash, deviceId, ts })
    : enrollSigningPayload(deviceId, ts, ticketHash);
  const sig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), { key: privateKey, dsaEncoding: 'der' }).toString('base64');
  return {
    deviceId,
    publicKeyB64,
    ts,
    sig,
    ticketHash,
    enrollFrame(t, overrides = {}) {
      // 票据换了就得用同一把私钥重签新的 enroll 载荷（不能复用旧票据的签名）。
      const fresh = t !== ticket;
      let frameTs = ts;
      let frameSig = sig;
      if (fresh) {
        frameTs = Date.now();
        const payload = enrollSigningPayload(deviceId, frameTs, sha256Hex(t));
        frameSig = crypto.sign('sha256', Buffer.from(payload, 'utf8'), { key: privateKey, dsaEncoding: 'der' }).toString('base64');
      }
      return {
        type: 'enroll:request',
        protocol: 2,
        msg_id: 'enroll-req',
        timestamp: Date.now(),
        ticket: t,
        deviceId,
        publicKey: publicKeyB64,
        ts: frameTs,
        sig: frameSig,
        platform: 'android',
        deviceName: opts.deviceName || 'Test Phone',
        ...overrides,
      };
    },
    authFrame() {
      const authTs = Date.now();
      const authSig = crypto.sign(
        'sha256',
        Buffer.from(auth.payloadOf(deviceId, authTs), 'utf8'),
        { key: privateKey, dsaEncoding: 'der' },
      ).toString('base64');
      return {
        type: 'auth',
        deviceId,
        publicKey: publicKeyB64,
        ts: authTs,
        sig: authSig,
        platform: 'android',
        deviceName: opts.deviceName || 'Test Phone',
      };
    },
  };
}

function assertUnifiedError(err, code, replyTo) {
  assert.equal(err.type, 'error', JSON.stringify(err));
  assert.equal(err.code, code);
  if (replyTo !== undefined) assert.equal(err.reply_to, replyTo);
  assert.equal(typeof err.msg_id, 'string');
  assert.ok(err.msg_id.length > 0);
  assert.ok(String(err.message || '').length > 0, '统一 error 必须带可读原因+下一步');
  assert.notEqual(err.type, 'enroll:error');
}

test('enroll 校验：窗口缺失/过期/错票/非 P-256/派生不符/签名/时钟偏差 → 统一 error(reply_to)+close(1008)，不进 auth', { timeout: 120000 }, async (t) => {
  const s = await startServer(t, 'validate', { maxDevices: 4 });
  if (!s) { t.skip('本机无 pinned 证书夹具'); return; }

  // admin /pair/window 受统一 adminToken 保护
  const noToken = await httpJson(s.adminPort, 'POST', '/pair/window', {}, undefined);
  assert.equal(noToken.status, 401);
  const badToken = await httpJson(s.adminPort, 'POST', '/pair/window', {}, 'deadbeef');
  assert.equal(badToken.status, 401);

  // 1) 窗口未开
  {
    const c = await connect(s);
    t.after(() => c.terminate());
    const dev = makeDevice('ticket-x');
    c.send({
      ...dev.enrollFrame('ticket-x', { msg_id: 'no-win' }),
    });
    const err = await c.waitFor((m) => m.type === 'error' || m.type === 'auth:ok');
    assertUnifiedError(err, 'PAIR_WINDOW_CLOSED', 'no-win');
    assert.equal(c.messages.some((m) => m.type === 'enroll:error'), false);
    const close = await c.closed;
    assert.equal(close.code, 1008);
  }

  // 2) 窗口过期（ttl 1ms）
  {
    await openWindow(s.adminPort, s.token, { ttlMs: 1 });
    await sleep(30);
    const dev = makeDevice('expired-ticket');
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(dev.enrollFrame('expired-ticket', { msg_id: 'expired-1' }));
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'PAIR_TICKET_EXPIRED', 'expired-1');
    assert.equal((await c.closed).code, 1008);
  }

  const win = await openWindow(s.adminPort, s.token);
  const ticket = win.ticket;
  assert.ok(ticket.length >= 16);

  // 3) 票据错误（哈希不匹配）——失败不消耗窗口
  {
    const wrong = makeDevice('wrong-ticket');
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(wrong.enrollFrame('wrong-ticket', { msg_id: 'wrong-1' }));
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'PAIR_TICKET_INVALID', 'wrong-1');
    assert.equal((await c.closed).code, 1008);
  }

  // 4) deviceId 与公钥派生值不一致
  {
    const dev = makeDevice(ticket);
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(dev.enrollFrame(ticket, { msg_id: 'mismatch-1', deviceId: '0000000000000000' }));
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'DEVICE_ID_MISMATCH', 'mismatch-1');
    assert.equal((await c.closed).code, 1008);
  }

  // 5) 非 P-256 公钥（RSA）
  {
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaDer = rsa.publicKey.export({ type: 'spki', format: 'der' });
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send({
      type: 'enroll:request',
      msg_id: 'rsa-1',
      ticket,
      deviceId: auth.deriveDeviceId(rsaDer),
      publicKey: rsaDer.toString('base64'),
      ts: Date.now(),
      sig: 'AAAA',
    });
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'KEY_CONFLICT', 'rsa-1');
    assert.equal((await c.closed).code, 1008);
  }

  // 6) 编码非法公钥
  {
    const dev = makeDevice(ticket);
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(dev.enrollFrame(ticket, { msg_id: 'badkey-1', publicKey: 'not-a-p256-key' }));
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'ENCODING_MISMATCH', 'badkey-1');
    assert.equal((await c.closed).code, 1008);
  }

  // 7) 签名覆盖的是明文 ticket 而不是 sha256(ticket)
  {
    const dev = makeDevice(ticket, {
      signingPayload: (payload, { ticketHash, ticket: raw }) => payload.replace(ticketHash, raw),
    });
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(dev.enrollFrame(ticket, { msg_id: 'sig-1' }));
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'SIGNATURE_INVALID', 'sig-1');
    assert.equal((await c.closed).code, 1008);
  }

  // 8) 时间戳超出 ±5 分钟
  {
    const stale = makeDevice(ticket, { ts: Date.now() - 10 * 60 * 1000 });
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(stale.enrollFrame(ticket, { msg_id: 'stale-1' }));
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'SIGNATURE_INVALID', 'stale-1');
    assert.equal((await c.closed).code, 1008);
  }

  // 失败都不消耗窗口；窗口仍然开启，登记表仍为空
  const status = await httpJson(s.adminPort, 'GET', '/pair/window', undefined, s.token);
  assert.equal(status.status, 200);
  assert.equal(status.body.open, true);
  assert.equal(s.server.registry.list().length, 0);
});

test('enroll 成功：空 state.devices 前置 → enroll:ok 字段完整 → 同 socket auth:ok；已鉴权 enroll:request 返 INVALID_STATE；已鉴权帧才走 router', { timeout: 120000 }, async (t) => {
  const s = await startServer(t, 'success', { maxDevices: 4 });
  if (!s) { t.skip('本机无 pinned 证书夹具'); return; }

  assert.equal(s.server.state.devices.size, 0, '初始不应有任何已连接设备');
  const win = await openWindow(s.adminPort, s.token);
  const c = await connect(s);
  t.after(() => c.terminate());

  // 未鉴权 ping 允许；随后仍可 enroll
  c.send({ type: 'ping', ts: Date.now() });
  await c.waitFor((m) => m.type === 'pong');

  const dev = makeDevice(win.ticket);
  c.send(dev.enrollFrame(win.ticket, { msg_id: 'enroll-ok-1' }));
  const ok = await c.waitFor((m) => m.type === 'enroll:ok' || m.type === 'error');
  assert.equal(ok.type, 'enroll:ok', JSON.stringify(ok));
  assert.equal(ok.protocol, 2);
  assert.equal(ok.reply_to, 'enroll-ok-1');
  assert.equal(typeof ok.msg_id, 'string');
  assert.ok(ok.msg_id.length > 0);
  assert.equal(ok.deviceId, dev.deviceId);
  assert.equal(ok.userId, '0');
  assert.equal(typeof ok.registeredAt, 'number');
  assert.ok(ok.registeredAt > 0);
  assert.equal(ok.alreadyEnrolled, false);
  assert.equal(c.messages.some((m) => m.type === 'enroll:error'), false);

  const row = s.server.registry.get(dev.deviceId);
  assert.equal(row.userId, '0');
  assert.equal(row.regSource, 'manual');
  assert.equal(s.server.registry.lookup(dev.deviceId).userId, '0');
  // enroll 只登记公钥，不把连接塞进 state.devices（要等 auth）
  assert.equal(s.server.state.devices.has(dev.deviceId), false);

  c.send(dev.authFrame());
  const authOk = await c.waitFor((m) => m.type === 'auth:ok' || m.type === 'auth:error');
  assert.equal(authOk.type, 'auth:ok', JSON.stringify(authOk));
  assert.equal(authOk.userId, '0');
  assert.equal(s.server.state.devices.has(dev.deviceId), true);
  assert.equal(s.server.state.devices.get(dev.deviceId).userId, '0');

  // 已鉴权再发 enroll:request → INVALID_STATE（统一 error，不关连接）
  c.send({
    type: 'enroll:request',
    msg_id: 'again-1',
    ticket: win.ticket,
    deviceId: dev.deviceId,
    publicKey: dev.publicKeyB64,
    ts: dev.ts,
    sig: dev.sig,
  });
  const invalid = await c.waitFor((m) => m.type === 'error' && m.reply_to === 'again-1');
  assertUnifiedError(invalid, 'INVALID_STATE', 'again-1');
  c.send({ type: 'ping', ts: Date.now() });
  await c.waitFor((m) => m.type === 'pong');
  assert.equal(c.ws.readyState, 1);

  // 已鉴权帧才走能力 router；未知类型返统一 error
  let routed = null;
  featureRouter.registerHandler('file:manifest', (context, msg) => {
    routed = { context, msg };
    context.send({ type: 'file:manifest:ack', protocol: 2, msg_id: 'ack-1', reply_to: msg.msg_id });
  });
  t.after(() => featureRouter.unregisterHandler('file:manifest'));
  c.send({ type: 'file:manifest', msg_id: 'fm-1', entries: [] });
  const ack = await c.waitFor((m) => (m.type === 'file:manifest:ack' || m.type === 'error') && m.reply_to === 'fm-1');
  assert.equal(ack.type, 'file:manifest:ack', JSON.stringify(ack));
  assert.equal(ack.reply_to, 'fm-1');
  assert.equal(routed.context.deviceId, dev.deviceId);
  assert.equal(routed.msg.msg_id, 'fm-1');

  c.send({ type: 'totally-unknown', msg_id: 'unk-1' });
  const unknown = await c.waitFor((m) => m.type === 'error' && m.reply_to === 'unk-1');
  assertUnifiedError(unknown, 'UNKNOWN_TYPE', 'unk-1');
});

test('单次票据/重放/名额满/失败后 close 不进入 auth/未鉴权其他帧 close(1008)/名额满时同设备幂等重登', { timeout: 120000 }, async (t) => {
  const s = await startServer(t, 'single-use', { maxDevices: 1 });
  if (!s) { t.skip('本机无 pinned 证书夹具'); return; }

  // 1) 首次成功（名额 1）
  const win1 = await openWindow(s.adminPort, s.token);
  const dev1 = makeDevice(win1.ticket);
  {
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(dev1.enrollFrame(win1.ticket, { msg_id: 'd1-ok' }));
    const ok = await c.waitFor((m) => m.type === 'enroll:ok' || m.type === 'error');
    assert.equal(ok.type, 'enroll:ok', JSON.stringify(ok));
    assert.equal(ok.alreadyEnrolled, false);
    assert.equal(s.server.registry.list().length, 1);
  }

  // 2) 复用同一张票据（单次）→ PAIR_WINDOW_CLOSED
  const dev2 = makeDevice(win1.ticket);
  {
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(dev2.enrollFrame(win1.ticket, { msg_id: 'reuse-1' }));
    const err = await c.waitFor((m) => m.type === 'error' || m.type === 'auth:ok');
    assertUnifiedError(err, 'PAIR_WINDOW_CLOSED', 'reuse-1');
    assert.equal(c.messages.some((m) => m.type === 'enroll:ok'), false);
    assert.equal((await c.closed).code, 1008);
  }

  // 3) 原样重放已成功的 enroll 帧 → 同样是 PAIR_WINDOW_CLOSED
  {
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send({ ...dev1.enrollFrame(win1.ticket, { msg_id: 'replay-1' }) });
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'PAIR_WINDOW_CLOSED', 'replay-1');
    assert.equal(c.messages.some((m) => m.type === 'enroll:ok'), false);
    assert.equal((await c.closed).code, 1008);
  }

  // 4) 名额满：新设备被 SLOTS_FULL 拒绝，既有登记不被顶掉
  const win2 = await openWindow(s.adminPort, s.token);
  const dev3 = makeDevice(win2.ticket);
  {
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(dev3.enrollFrame(win2.ticket, { msg_id: 'full-1' }));
    const err = await c.waitFor((m) => m.type === 'error' || m.type === 'enroll:ok');
    assertUnifiedError(err, 'SLOTS_FULL', 'full-1');
    assert.equal((await c.closed).code, 1008);
    const after = s.server.registry.list();
    assert.equal(after.length, 1);
    assert.equal(after[0].deviceId, dev1.deviceId);
  }

  // 5) enroll 失败立刻封连接：排队中的 auth 不得得到 auth:ok
  const win3 = await openWindow(s.adminPort, s.token);
  {
    const bad = makeDevice('bad-ticket');
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(bad.enrollFrame('bad-ticket', { msg_id: 'bad-1' }));
    c.send(dev1.authFrame());
    const err = await c.waitFor((m) => m.type === 'error');
    assertUnifiedError(err, 'PAIR_TICKET_INVALID', 'bad-1');
    assert.equal((await c.closed).code, 1008);
    await sleep(60);
    assert.equal(c.messages.some((m) => m.type === 'auth:ok' || m.type === 'auth:error'), false);
    assert.equal(c.messages.some((m) => m.type === 'enroll:ok'), false);
    assert.equal(s.server.state.devices.has(dev1.deviceId), false);
  }

  // 6) 未鉴权非 auth/ping/enroll:request 帧直接 close(1008)，不进 router
  {
    let routed = false;
    featureRouter.registerHandler('file:manifest', () => { routed = true; });
    t.after(() => featureRouter.unregisterHandler('file:manifest'));
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send({ type: 'file:manifest', msg_id: 'unauth-file-1', entries: [] });
    assert.equal((await c.closed).code, 1008);
    assert.equal(routed, false);
    assert.equal(c.messages.some((m) => m.type === 'file:manifest:ack'), false);
    assert.equal(s.server.state.devices.size, 0);

    const c2 = await connect(s);
    t.after(() => c2.terminate());
    c2.send({ type: 'session:join', sessionId: 's1', protocol: 2 });
    assert.equal((await c2.closed).code, 1008);
  }

  // 7) 名额满时既有设备凭新票据重登：幂等成功 alreadyEnrolled=true
  const win4 = await openWindow(s.adminPort, s.token);
  {
    const c = await connect(s);
    t.after(() => c.terminate());
    c.send(dev1.enrollFrame(win4.ticket, { msg_id: 'd1-again' }));
    const ok = await c.waitFor((m) => m.type === 'enroll:ok' || m.type === 'error');
    assert.equal(ok.type, 'enroll:ok', JSON.stringify(ok));
    assert.equal(ok.deviceId, dev1.deviceId);
    assert.equal(ok.alreadyEnrolled, true);
    assert.equal(s.server.registry.list().length, 1);
  }
});
