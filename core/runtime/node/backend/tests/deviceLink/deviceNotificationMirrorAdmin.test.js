'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-f06-admin-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
if (typeof dataHome._resetStorageCaches === 'function') dataHome._resetStorageCaches();

const contract = require('@khy/core/contracts');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const authMod = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const {
  createDeviceNotificationMirrorService,
  notificationAdminHandlers,
} = require('../../src/services/crossPlatform/ws/deviceNotificationMirrorService');
const plan = require('../../src/services/domain/network/phone/phoneCliPlan');
const { copyLocalPinnedCertFixture } = require('./deviceLinkCertFixture');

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

function request(port, method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? null : (Buffer.isBuffer(body) ? body : Buffer.from(String(body)));
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: pathname,
      method,
      timeout: 8000,
      headers: {
        ...(payload ? { 'content-length': payload.length } : {}),
        ...headers,
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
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

async function setupAdmin(options = {}) {
  const port = await freePort();
  const token = crypto.randomBytes(24).toString('hex');
  const notes = [];
  const frames = [];
  const controls = [];
  const service = createDeviceNotificationMirrorService({
    enabled: options.enabled !== false,
    note: (kind, detail) => notes.push({ kind, detail }),
    sendControl: (deviceId, frame) => {
      controls.push({ deviceId, frame });
      return options.controlSendOk !== false;
    },
  });
  const context = {
    deviceId: 'dev-0011223344556677',
    send: (frame) => {
      frames.push(frame);
      return true;
    },
  };
  const ctx = {
    adminPort: port,
    adminToken: token,
    cert: { fingerprint: 'f'.repeat(64), pemPath: '/tmp/device-link-cert.pem' },
    state: { devices: new Map() },
    registry: () => ({ list: () => [] }),
    actualPorts: { wssPort: 18792, adminPort: port },
    getStatePayload: () => ({
      ok: true,
      wssPort: 18792,
      adminPort: port,
      features: { notifications: options.enabled !== false },
      notifications: service.getSummary(),
    }),
    handlers: {
      maxDevices: () => 8,
      ...notificationAdminHandlers(service),
      lostDeviceIds: new Set(),
    },
  };
  const rawHandler = wssMod.createAdminRequestHandler(ctx);
  const server = http.createServer(rawHandler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    port,
    token,
    service,
    context,
    notes,
    frames,
    controls,
    ctx,
    rawHandler,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function listFrame(items, extra = {}) {
  return {
    type: contract.FRAME_TYPES.NOTIFICATION_LIST,
    protocol: 2,
    msg_id: `admin-batch-${Math.random().toString(36).slice(2, 10)}`,
    direction: contract.DIRECTIONS.PHONE_TO_PC,
    items,
    ...extra,
  };
}

test('adminToken 必需 + loopback 限制 + 无 JWT 通过：JWT 不能替代 adminToken', async (t) => {
  const admin = await setupAdmin();
  t.after(async () => { await admin.close(); });
  const json = { 'content-type': 'application/json' };

  const noToken = await request(admin.port, 'GET', '/notifications');
  assert.equal(noToken.status, 401);

  // 带 JWT 但没有 adminToken：401，admin 通知路由不走 REST authMiddleware。
  const jwtOnly = await request(admin.port, 'GET', '/notifications', {
    headers: { authorization: 'Bearer fake.jwt.token' },
  });
  assert.equal(jwtOnly.status, 401);

  const badHost = await request(admin.port, 'GET', '/notifications', {
    headers: { host: 'evil.example', 'x-khy-admin-token': admin.token },
  });
  assert.equal(badHost.status, 403);

  const withOrigin = await request(admin.port, 'GET', '/notifications', {
    headers: { origin: 'http://127.0.0.1:9999', 'x-khy-admin-token': admin.token },
  });
  assert.equal(withOrigin.status, 403);

  const wrongType = await request(admin.port, 'POST', '/notifications/read', {
    headers: { 'content-type': 'text/plain', 'x-khy-admin-token': admin.token },
    body: JSON.stringify({ id: 'n1' }),
  });
  assert.equal(wrongType.status, 415);

  // 无 Authorization，仅 x-khy-admin-token：通过（无 JWT 通过）。
  const okGet = await request(admin.port, 'GET', '/notifications', {
    headers: { 'x-khy-admin-token': admin.token },
  });
  assert.equal(okGet.status, 200);
  assert.equal(okGet.body.ok, true);
  assert.equal(Array.isArray(okGet.body.notifications), true);
  assert.equal(JSON.stringify(okGet.body).includes(admin.token), false);

  const okRead = await request(admin.port, 'POST', '/notifications/read', {
    headers: { ...json, 'x-khy-admin-token': admin.token },
    body: JSON.stringify({ all: true }),
  });
  assert.equal(okRead.status, 200);
  assert.equal(okRead.body.ok, true);

  // 非 loopback 来源：即使 token/Host 都正确也拒绝（直接调 handler，绕过 socket）。
  const denied = await new Promise((resolve) => {
    const req = new EventEmitter();
    req.method = 'GET';
    req.url = '/notifications';
    req.headers = { host: `127.0.0.1:${admin.port}`, 'x-khy-admin-token': admin.token };
    req.socket = { remoteAddress: '10.0.0.8' };
    req.on('error', () => {});
    const res = {
      headersSent: false,
      statusCode: null,
      writeHead(code) { this.statusCode = code; return this; },
      end(payload) {
        let body = null;
        try { body = JSON.parse(String(payload || '')); } catch { body = null; }
        resolve({ status: this.statusCode, body });
      },
    };
    admin.rawHandler(req, res).catch(() => resolve({ status: 0, body: null }));
  });
  assert.equal(denied.status, 403);
  assert.equal(JSON.stringify(denied.body).includes(admin.token), false);
});

test('未授权态 vs 空 vs 关闭：GET /notifications 与 /state 摘要显式区分，不把未授权说成没有通知', async (t) => {
  const admin = await setupAdmin();
  t.after(async () => { await admin.close(); });
  const headers = { 'x-khy-admin-token': admin.token };

  const initial = await request(admin.port, 'GET', '/notifications', { headers });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.status, 'unknown');
  assert.equal(initial.body.authorized, null);

  admin.service.updateState({ authorized: false, enabled: true, listener_connected: false });
  const unauthorized = await request(admin.port, 'GET', '/notifications', { headers });
  assert.equal(unauthorized.body.status, 'unauthorized');
  assert.equal(unauthorized.body.authorized, false);
  assert.match(unauthorized.body.notice, /未授权/);
  assert.doesNotMatch(unauthorized.body.notice, /没有通知/);
  assert.equal(unauthorized.body.notifications.length, 0);

  admin.service.updateState({ authorized: true, enabled: true, listener_connected: true });
  const empty = await request(admin.port, 'GET', '/notifications', { headers });
  assert.equal(empty.body.status, 'empty');
  assert.equal(empty.body.authorized, true);
  assert.match(empty.body.notice, /当前没有通知/);
  assert.doesNotMatch(empty.body.notice, /未授权/);

  admin.service.updateState({ enabled: false });
  const disabled = await request(admin.port, 'GET', '/notifications', { headers });
  assert.equal(disabled.body.status, 'disabled');
  assert.equal(disabled.body.enabled, false);
  assert.match(disabled.body.notice, /已关闭/);

  // /state 摘要同样携带状态机字段，且不含 adminToken / 通知正文。
  const state = await request(admin.port, 'GET', wssMod.ADMIN_STATE_PATH, { headers });
  assert.equal(state.status, 200);
  assert.equal(state.body.notifications.enabled, false);
  assert.equal(typeof state.body.notifications.status, 'string');
  assert.equal(JSON.stringify(state.body).includes(admin.token), false);
});

test('通知批次经 service 入 admin：bad items 跳过、同 id 去重、环形 200、无正文日志与摘要', async (t) => {
  const admin = await setupAdmin();
  t.after(async () => { await admin.close(); });
  const headers = { 'x-khy-admin-token': admin.token };
  admin.service.updateState({ authorized: true, enabled: true, listener_connected: true });

  const result = admin.service.handleFrame(admin.context, listFrame([
    { id: 'n1', key: 'key-n1', packageName: 'com.secret.chat', title: 'SECRET-TITLE-1', body: 'SECRET-BODY-1', timestamp: 1001 },
    null,
    { nonsense: true },
    { id: 'n1', key: 'key-n1', title: 'SECRET-TITLE-1b', body: 'SECRET-BODY-1b', timestamp: 1002 },
    { id: 'n2', key: 'key-n2', title: 'SECRET-TITLE-2', body: 'SECRET-BODY-2', timestamp: 1003 },
  ], { msg_id: 'admin-batch-1', seq: 2 }));
  assert.equal(result.ok, true);
  assert.equal(result.added, 2);
  assert.equal(result.duplicates, 1);
  assert.equal(result.skipped, 2);

  const listed = await request(admin.port, 'GET', '/notifications', { headers });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.count, 2);
  assert.equal(listed.body.unread, 2);
  assert.equal(listed.body.notifications.length, 2);
  assert.equal(listed.body.notifications[0].id, 'n2', '新条目在前');
  assert.equal(listed.body.notifications[1].title, 'SECRET-TITLE-1b');

  const state = await request(admin.port, 'GET', wssMod.ADMIN_STATE_PATH, { headers });
  assert.equal(state.status, 200);
  assert.equal(state.body.notifications.count, 2);
  assert.equal(state.body.notifications.unread, 2);
  assert.equal(state.body.notifications.status, 'ok');
  for (const secret of ['SECRET-TITLE', 'SECRET-BODY', 'com.secret.chat']) {
    assert.equal(JSON.stringify(state.body).includes(secret), false, `/state 摘要不得含正文：${secret}`);
    assert.equal(JSON.stringify(admin.notes).includes(secret), false, `note 日志不得含正文：${secret}`);
  }

  // 环形 200：灌 205 条后 admin 只看到 200 条，最旧 5 条被淘汰。
  const many = [];
  for (let i = 1; i <= 205; i += 1) {
    many.push({ id: `ring-${i}`, title: `RING-TITLE-${i}`, body: `RING-BODY-${i}`, timestamp: 2000 + i });
  }
  admin.service.addNotifications(many);
  const capped = await request(admin.port, 'GET', '/notifications?limit=500', { headers });
  assert.equal(capped.status, 200);
  assert.equal(capped.body.count, 200);
  assert.equal(capped.body.notifications.length, 200);
  assert.equal(capped.body.notifications[0].id, 'ring-205');
  assert.equal(capped.body.notifications.some((n) => n.id === 'ring-1'), false);
  assert.equal(JSON.stringify(admin.notes).includes('RING-BODY'), false);
});

test('read/dismiss 路由：无 JWT 通过、计数更新、清除发 control 帧、ack 对回 pending', async (t) => {
  const admin = await setupAdmin();
  t.after(async () => { await admin.close(); });
  const headers = { 'content-type': 'application/json', 'x-khy-admin-token': admin.token };
  admin.service.updateState({ authorized: true, enabled: true, listener_connected: true });
  admin.service.handleFrame(admin.context, listFrame([
    { id: 'a', key: 'key-a', title: 'A-TITLE', body: 'A-BODY-SECRET', timestamp: 3001 },
    { id: 'b', key: 'key-b', title: 'B-TITLE', body: 'B-BODY-SECRET', timestamp: 3002 },
  ], { msg_id: 'admin-batch-2' }));

  const read = await request(admin.port, 'POST', '/notifications/read', {
    headers,
    body: JSON.stringify({ id: 'a' }),
  });
  assert.equal(read.status, 200);
  assert.equal(read.body.ok, true);
  assert.equal(read.body.updated, 1);
  assert.equal(read.body.unread, 1);
  assert.equal(read.body.matched, undefined);

  const unread = await request(admin.port, 'GET', '/notifications?unread=1', { headers: { 'x-khy-admin-token': admin.token } });
  assert.equal(unread.status, 200);
  assert.equal(unread.body.notifications.length, 1);
  assert.equal(unread.body.notifications[0].id, 'b');

  const dismiss = await request(admin.port, 'POST', '/notifications/dismiss', {
    headers,
    body: JSON.stringify({ ids: ['b'] }),
  });
  assert.equal(dismiss.status, 200);
  assert.equal(dismiss.body.updated, 1);
  assert.equal(dismiss.body.control.keys, 1);
  assert.equal(dismiss.body.control.sent, true);
  assert.equal(admin.controls.length, 1);
  const controlFrame = admin.controls[0].frame;
  assert.equal(controlFrame.type, contract.FRAME_TYPES.NOTIFICATION_DISMISS);
  assert.equal(controlFrame.control, 'cancel');
  assert.deepEqual(controlFrame.keys, ['key-b']);
  assert.equal(admin.controls[0].deviceId, admin.context.deviceId);

  // 手机回 control ack：matched 且 pending 清零，admin 摘要可见。
  const ackResult = admin.service.handleFrame(admin.context, {
    type: contract.FRAME_TYPES.NOTIFICATION_LIST,
    msg_id: 'phone-cancel-ack-1',
    reply_to: controlFrame.msg_id,
    ack: true,
    control: 'ack',
    ok: true,
    result: { ok: true },
  });
  assert.equal(ackResult.matched, true);
  const listed = await request(admin.port, 'GET', '/notifications', { headers: { 'x-khy-admin-token': admin.token } });
  assert.equal(listed.body.control.pending, 0);
  assert.equal(listed.body.control.lastAck.ok, true);
  assert.equal(listed.body.control.lastAck.matched, true);
  assert.equal(listed.body.stats.controlAcks, 1);

  // 兼容既有 /notifications/:id/read|dismiss 路由。
  admin.service.addNotifications([{ id: 'c', title: 'C', body: 'C-BODY' }]);
  const byId = await request(admin.port, 'POST', '/notifications/c/read', {
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(byId.status, 200);
  assert.equal(byId.body.updated, 1);

  // /notifications/dismiss 的 all:true 与 /notifications POST 本地新增可用。
  const localAdd = await request(admin.port, 'POST', '/notifications', {
    headers,
    body: JSON.stringify({ id: 'local-x', title: '本机通知', body: 'LOCAL-BODY' }),
  });
  assert.equal(localAdd.status, 200);
  assert.equal(localAdd.body.added, 1);
  const dismissAll = await request(admin.port, 'POST', '/notifications/dismiss', {
    headers,
    body: JSON.stringify({ all: true }),
  });
  assert.equal(dismissAll.status, 200);
  assert.ok(dismissAll.body.updated >= 1);
  // 本地通知没有 deviceId，不应向手机发 cancel control。
  assert.equal(admin.controls.some((c) => c.frame.type === contract.FRAME_TYPES.NOTIFICATION_DISMISS && c.deviceId === ''), false);

  for (const secret of ['A-BODY-SECRET', 'B-BODY-SECRET', 'LOCAL-BODY']) {
    assert.equal(JSON.stringify(admin.notes).includes(secret), false, `note 日志不得含正文：${secret}`);
  }
});

test('khy phone status 可选摘要：renderDeviceLinkText 渲染状态机且不泄露正文', () => {
  const base = {
    ok: true,
    reachable: true,
    wssPort: 18792,
    fingerprint: 'f'.repeat(64),
    pin: 'f'.repeat(64),
    pinMatch: true,
    auth: 'ok',
    state: 'connected',
    lastPongAt: 1700000000000,
    devices: [{ deviceId: 'dev-0011223344556677', platform: 'android' }],
    registry: { used: 1, max: 8, devices: [] },
    authFailures: 0,
  };
  const unauthorized = plan.renderDeviceLinkText({
    ...base,
    notifications: {
      status: 'unauthorized', enabled: true, authorized: false, count: 0, unread: 0,
      notice: '未授权：手机端尚未开启通知使用权',
    },
  });
  assert.match(unauthorized, /通知镜像：unauthorized（未授权）/);
  assert.match(unauthorized, /authorized=false/);
  assert.match(unauthorized, /未授权/);

  const replaying = plan.renderDeviceLinkText({
    ...base,
    notifications: {
      status: 'replaying', enabled: true, authorized: true, count: 3, unread: 2,
      notice: '手机端正在补发离线通知：补齐延迟可能>1s，请稍候',
    },
  });
  assert.match(replaying, /通知镜像：replaying（补发中，延迟可能>1s）/);
  assert.match(replaying, /已接收 3 条（未读 2 条）/);
  assert.match(replaying, /延迟可能>1s/);

  const disabled = plan.renderDeviceLinkText({
    ...base,
    notifications: { status: 'disabled', enabled: false, authorized: true, count: 0, unread: 0, notice: '通知镜像已关闭（enabled=false）' },
  });
  assert.match(disabled, /通知镜像：disabled（已关闭）/);
  assert.match(disabled, /enabled=false/);

  // 未上报 notifications 时不多渲染一行（可选摘要）。
  const without = plan.renderDeviceLinkText(base);
  assert.doesNotMatch(without, /通知镜像/);
});

test('真实 WSS ↔ admin 闭环：notification:list 入队回 ack、/notifications 可见、dismiss 发 control、control:ack 收回、状态机关闭/未授权', { timeout: 60000 }, async (t) => {
  const fixture = copyLocalPinnedCertFixture();
  if (!fixture) {
    t.skip('本机无 pinned 证书夹具，跳过真实 WSS 通知镜像闭环用例');
    return;
  }
  t.after(() => { try { fs.rmSync(fixture, { recursive: true, force: true }); } catch { /* noop */ } });
  const WebSocket = require('ws');
  const wssPort = await freePort();
  const adminPort = await freePort();
  const registryDir = path.join(TMP, `registry-${Date.now()}`);
  fs.mkdirSync(registryDir, { recursive: true });
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir: fixture,
    registryFile: path.join(registryDir, 'device-keys.json'),
    maxDevices: 4,
  });
  t.after(() => { try { server.close(); } catch { /* noop */ } });
  const ready = await server.ready;
  assert.ok(ready && Number(ready.wssPort) > 0);
  if (!ready.adminPort) {
    t.skip('admin 端口未绑定，跳过真实 WSS 通知镜像闭环用例');
    return;
  }
  const token = server.adminToken;
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const publicKeyB64 = der.toString('base64');
  const deviceId = authMod.deriveDeviceId(der);
  const reg = await request(adminPort, 'POST', '/devices/register', {
    headers: { 'content-type': 'application/json', 'x-khy-admin-token': token },
    body: JSON.stringify({ deviceId, publicKey: publicKeyB64, platform: 'android', deviceName: 'Notify Phone' }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));

  const ws = new WebSocket(`wss://127.0.0.1:${ready.wssPort}`, { rejectUnauthorized: false });
  const messages = [];
  ws.on('message', (buf) => {
    try { messages.push(JSON.parse(buf.toString('utf8'))); } catch { /* ignore */ }
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  t.after(() => { try { ws.terminate(); } catch { /* noop */ } });
  async function waitFor(predicate, timeoutMs = 8000) {
    const start = Date.now();
    for (;;) {
      const hit = messages.find(predicate);
      if (hit) return hit;
      if (Date.now() - start > timeoutMs) throw new Error(`WSS wait timeout; seen=${JSON.stringify(messages.slice(-10))}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  const send = (obj) => ws.send(JSON.stringify(obj));
  const ts = Date.now();
  const authSig = crypto.sign(
    'sha256',
    Buffer.from(authMod.payloadOf(deviceId, ts), 'utf8'),
    { key: privateKey, dsaEncoding: 'der' },
  ).toString('base64');
  send({
    type: 'auth',
    deviceId,
    publicKey: publicKeyB64,
    ts,
    sig: authSig,
    platform: 'android',
    deviceName: 'Notify Phone',
  });
  const authOk = await waitFor((m) => m.type === 'auth:ok');
  assert.equal(authOk.deviceId, deviceId);

  const adminHeaders = { 'content-type': 'application/json', 'x-khy-admin-token': token };
  const adminGet = { 'x-khy-admin-token': token };

  // 1) 手机推送通知批次：收到即入内存、同帧状态落库、回 ack。
  send(listFrame([
    { id: 'ws-n1', key: 'key-ws-n1', packageName: 'com.example.chat', appName: '聊天', title: 'WS-TITLE-1', body: 'WS-BODY-1', timestamp: 5001 },
    { id: 'ws-n2', key: 'key-ws-n2', packageName: 'com.example.mail', appName: '邮件', title: 'WS-TITLE-2', body: 'WS-BODY-2', timestamp: 5002 },
  ], {
    msg_id: 'ws-batch-1',
    seq: 4,
    state: { enabled: true, authorized: true, listener_connected: true, whitelist_count: 0, block_sensitive: true, blocked_count: 1 },
  }));
  const ack = await waitFor((m) => m.type === contract.FRAME_TYPES.NOTIFICATION_LIST && m.ack === true && m.reply_to === 'ws-batch-1');
  assert.equal(ack.ack_seq, 4);
  assert.equal(ack.added, 2);
  assert.equal(ack.count, 2);
  assert.equal(ack.unread, 2);
  assert.equal(ack.direction, contract.DIRECTIONS.PC_TO_PHONE);

  const listed = await request(adminPort, 'GET', '/notifications', { headers: adminGet });
  assert.equal(listed.status, 200);
  assert.equal(listed.body.status, 'ok');
  assert.equal(listed.body.count, 2);
  assert.equal(listed.body.unread, 2);
  assert.equal(listed.body.notifications[0].id, 'ws-n2');
  assert.equal(listed.body.blockSensitive, true);
  assert.equal(listed.body.blockedCount, 1);
  const stateRes = await request(adminPort, 'GET', wssMod.ADMIN_STATE_PATH, { headers: adminGet });
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.body.notifications.status, 'ok');
  assert.equal(stateRes.body.notifications.count, 2);
  assert.equal(stateRes.body.notifications.unread, 2);
  assert.equal(JSON.stringify(stateRes.body).includes('WS-BODY'), false, '/state 摘要不得包含通知正文');

  // 2) admin 标记已读。
  const read = await request(adminPort, 'POST', '/notifications/read', {
    headers: adminHeaders,
    body: JSON.stringify({ id: 'ws-n1' }),
  });
  assert.equal(read.status, 200);
  assert.equal(read.body.updated, 1);
  assert.equal(read.body.unread, 1);

  // 3) admin 清除 → WS 收到 notification:dismiss control（keys 带 key）→ 手机回 control:ack。
  const dismiss = await request(adminPort, 'POST', '/notifications/dismiss', {
    headers: adminHeaders,
    body: JSON.stringify({ id: 'ws-n2' }),
  });
  assert.equal(dismiss.status, 200);
  assert.equal(dismiss.body.updated, 1);
  const control = await waitFor((m) => m.type === contract.FRAME_TYPES.NOTIFICATION_DISMISS && m.control === 'cancel');
  assert.deepEqual(control.keys, ['key-ws-n2']);
  assert.ok(control.msg_id);
  send({
    type: 'control:ack',
    msg_id: 'ws-control-ack-1',
    reply_to: control.msg_id,
    ok: true,
    result: { ok: true },
  });
  let acked = null;
  for (let i = 0; i < 60; i += 1) {
    const cur = await request(adminPort, 'GET', '/notifications', { headers: adminGet });
    if (cur.body.control && cur.body.control.pending === 0 && cur.body.stats.controlAcks >= 1) {
      acked = cur.body;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(acked, 'control:ack 应经 WSS 收回并对回 pending');
  assert.equal(acked.control.lastAck.matched, true);
  assert.equal(acked.control.lastAck.ok, true);
  assert.equal(acked.notifications.find((n) => n.id === 'ws-n2').status, 'dismissed');

  // 4) 手机关闭镜像 → PC enabled=false（关闭即停）；未授权显式态。
  send(listFrame([], {
    msg_id: 'ws-state-2',
    state: { enabled: false, authorized: true, listener_connected: true },
  }));
  await waitFor((m) => m.type === contract.FRAME_TYPES.NOTIFICATION_LIST && m.ack === true && m.reply_to === 'ws-state-2');
  const disabled = await request(adminPort, 'GET', '/notifications', { headers: adminGet });
  assert.equal(disabled.body.status, 'disabled');
  assert.equal(disabled.body.enabled, false);

  send(listFrame([], {
    msg_id: 'ws-state-3',
    state: { enabled: true, authorized: false, listener_connected: false },
  }));
  await waitFor((m) => m.type === contract.FRAME_TYPES.NOTIFICATION_LIST && m.ack === true && m.reply_to === 'ws-state-3');
  const unauthorized = await request(adminPort, 'GET', '/notifications', { headers: adminGet });
  assert.equal(unauthorized.body.status, 'unauthorized');
  assert.equal(unauthorized.body.authorized, false);
  assert.match(unauthorized.body.notice, /未授权/);
});
