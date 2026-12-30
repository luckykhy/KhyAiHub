'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');

const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const { DeviceKeyRegistry, deriveDeviceId } = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');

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

function newDevice() {
  const { publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return { deviceId: deriveDeviceId(der), publicKey: der.toString('base64') };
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
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(raw); } catch { json = null; }
        resolve({ status: res.statusCode, body: json, raw });
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null, raw: '' }); });
    req.on('error', (err) => resolve({ status: 0, body: null, raw: String(err && err.message) }));
    if (payload) req.write(payload);
    req.end();
  });
}

async function setupAdmin(overrides = {}) {
  const port = await freePort();
  const token = crypto.randomBytes(12).toString('hex');
  const registry = new DeviceKeyRegistry({ stateFile: null });
  const state = {
    transfers: new Map(),
    notifications: [],
    features: { pairWindow: false },
    reg: { reg_state: 'unregistered', last_reg_ms: null, registration_source: null },
    devices: new Map(),
    authFailures: 0,
  };
  const calls = {
    command: [],
    owner: [],
    pair: [],
    notif: [],
  };
  const cert = { fingerprint: 'f'.repeat(64), pemPath: '/tmp/device-link-cert.pem' };
  let commandResult = () => 1;
  const ctx = {
    adminPort: port,
    adminToken: token,
    cert,
    state,
    actualPorts: { wssPort: 8792, adminPort: port },
    registry: () => registry,
    getStatePayload: () => ({
      ok: true,
      wssPort: 8792,
      adminPort: port,
      fingerprint: cert.fingerprint,
      publicKeyB64: 'pub',
      pin: 'PIN',
      pinMatch: true,
      protocol: 2,
      registry: {
        used: registry.list().length,
        max: 8,
        devices: registry.list().map((r) => ({ deviceId: r.deviceId, userId: r.userId })),
      },
      reg: { ...state.reg },
      devices: [],
      link: { state: 'idle', auth: 'none', lastPongAt: null, pinMatch: true },
      features: { ...state.features },
      pairWindow: { open: false },
      transfers: [...state.transfers.values()].map(({ manifest, ...rest }) => rest),
      notifications: { count: state.notifications.length, unread: 0 },
      events: [],
      ...(overrides.statePayload || {}),
    }),
    handlers: {
      maxDevices: () => 8,
      noteRegistration: () => {},
      sendCommand: (m) => {
        calls.command.push(m);
        return commandResult(m);
      },
      pairWindowStatus: () => ({ open: false, reason: 'closed' }),
      openPairWindow: ({ ttlMs } = {}) => {
        calls.pair.push({ ttlMs });
        return { ticket: 'ticket-abc', expiresAt: 12345, ttlMs: 120000 };
      },
      broadcastToOwner: (owner, frame) => {
        calls.owner.push({ owner, frame });
        return 1;
      },
      broadcastCommand: (frame) => {
        calls.owner.push({ owner: null, frame });
        return 1;
      },
      addNotifications: (items) => {
        calls.notif.push({ action: 'add', items });
        for (const item of items) state.notifications.push({ id: item.id || 'n1', status: item.status || 'unread' });
        return items.length;
      },
      updateNotifications: (action, m) => {
        calls.notif.push({ action, m });
        return 1;
      },
      lostDeviceIds: new Set(),
    },
  };
  if (overrides.registry) ctx.registry = () => overrides.registry;
  const server = http.createServer(wssMod.createAdminRequestHandler(ctx));
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  return {
    port,
    token,
    registry,
    state,
    calls,
    ctx,
    setCommandResult: (fn) => { commandResult = fn; },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('admin 认证矩阵：无 token 401、错 Host 403、带 Origin 403、text/plain 415、正确 token 200', async (t) => {
  const admin = await setupAdmin();
  t.after(async () => { await admin.close(); });
  const json = { 'content-type': 'application/json' };

  const noToken = await request(admin.port, 'GET', wssMod.ADMIN_STATE_PATH);
  assert.equal(noToken.status, 401);

  const badHost = await request(admin.port, 'GET', wssMod.ADMIN_STATE_PATH, {
    headers: { host: 'evil.example', 'x-khy-admin-token': admin.token },
  });
  assert.equal(badHost.status, 403);

  const withOrigin = await request(admin.port, 'GET', wssMod.ADMIN_STATE_PATH, {
    headers: { origin: 'https://evil.example', 'x-khy-admin-token': admin.token },
  });
  assert.equal(withOrigin.status, 403);

  const textPlain = await request(admin.port, 'POST', '/command', {
    headers: { ...json, 'content-type': 'text/plain', 'x-khy-admin-token': admin.token },
    body: JSON.stringify({ command: 'ping' }),
  });
  assert.equal(textPlain.status, 415);

  const ok = await request(admin.port, 'GET', wssMod.ADMIN_STATE_PATH, {
    headers: { 'x-khy-admin-token': admin.token },
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ok, true);
  assert.equal(JSON.stringify(ok.body).includes(admin.token), false, '/state 不能返回 adminToken');

  const localhostOk = await request(admin.port, 'GET', wssMod.ADMIN_STATE_PATH, {
    headers: { host: `localhost:${admin.port}`, 'x-khy-admin-token': admin.token },
  });
  assert.equal(localhostOk.status, 200);
});

test('浏览器式 no-cors POST（Origin + text/plain）打 /command 与 /devices/register 被拒', async (t) => {
  const admin = await setupAdmin();
  t.after(async () => { await admin.close(); });
  for (const pathname of ['/command', wssMod.ADMIN_REGISTER_PATH]) {
    const res = await request(admin.port, 'POST', pathname, {
      headers: {
        origin: 'http://127.0.0.1:9999',
        'content-type': 'text/plain;charset=UTF-8',
        'x-khy-admin-token': admin.token,
      },
      body: '{}',
    });
    assert.ok([403, 415].includes(res.status), `${pathname} status=${res.status}`);
    assert.notEqual(res.status, 200);
  }
  assert.equal(admin.calls.command.length, 0);
});

test('register：缺省 userId=0，校验 deviceId 与 P-256 公钥派生一致，名额/拒绝走统一错误', async (t) => {
  const admin = await setupAdmin();
  t.after(async () => { await admin.close(); });
  const headers = { 'content-type': 'application/json', 'x-khy-admin-token': admin.token };
  const dev = newDevice();

  const ok = await request(admin.port, 'POST', wssMod.ADMIN_REGISTER_PATH, {
    headers,
    body: JSON.stringify({ deviceId: dev.deviceId, publicKey: dev.publicKey, platform: 'android' }),
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.ok, true);
  assert.equal(admin.registry.lookup(dev.deviceId).userId, '0');

  const mismatch = await request(admin.port, 'POST', wssMod.ADMIN_REGISTER_PATH, {
    headers,
    body: JSON.stringify({ deviceId: 'ffffffffffffffff', publicKey: dev.publicKey }),
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.body.code, 'device_id_mismatch');

  const badKey = await request(admin.port, 'POST', wssMod.ADMIN_REGISTER_PATH, {
    headers,
    body: JSON.stringify({ deviceId: dev.deviceId, publicKey: 'not-a-p256-key' }),
  });
  assert.equal(badKey.status, 400);

  const missingKey = await request(admin.port, 'POST', wssMod.ADMIN_REGISTER_PATH, {
    headers,
    body: JSON.stringify({ deviceId: dev.deviceId }),
  });
  assert.equal(missingKey.status, 400);
});

test('/command 定向/过滤/404；/pair/window、/remote-event、/transfer/*、/notifications* 路由可用', async (t) => {
  const admin = await setupAdmin();
  t.after(async () => { await admin.close(); });
  const headers = { 'content-type': 'application/json', 'x-khy-admin-token': admin.token };

  admin.setCommandResult(() => 1);
  const cmd = await request(admin.port, 'POST', '/command', {
    headers, body: JSON.stringify({ command: 'ls', userId: 0 }),
  });
  assert.equal(cmd.status, 200);
  assert.equal(cmd.body.sent, 1);
  assert.equal(admin.calls.command[0].command, 'ls');

  admin.setCommandResult(() => 0);
  const missing = await request(admin.port, 'POST', '/command', {
    headers, body: JSON.stringify({ command: 'ls', deviceId: '0011223344556677' }),
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.code, 'DEVICE_NOT_CONNECTED');

  const pair = await request(admin.port, 'POST', '/pair/window', {
    headers, body: JSON.stringify({}),
  });
  assert.equal(pair.status, 200);
  assert.equal(pair.body.ticket, 'ticket-abc');
  assert.equal(pair.body.ttlMs, 120000);

  const remote = await request(admin.port, 'POST', '/remote-event', {
    headers, body: JSON.stringify({ userId: 0, event: { kind: 'approval', id: 'a1' } }),
  });
  assert.equal(remote.status, 200);
  assert.equal(remote.body.sent, 1);
  assert.equal(admin.calls.owner[0].frame.command, 'remote:event');

  const manifest = await request(admin.port, 'POST', '/transfer/manifest', {
    headers, body: JSON.stringify({ jobId: 'j1', direction: 'phone2pc', manifest: { entries: [{ path: 'a' }] } }),
  });
  assert.equal(manifest.status, 200);
  assert.equal(manifest.body.jobId, 'j1');
  assert.equal(admin.state.transfers.has('j1'), true);

  const tooLarge = await request(admin.port, 'POST', '/transfer/manifest', {
    headers, body: JSON.stringify({ manifest: { entries: Array.from({ length: 501 }, (_, i) => ({ path: `f${i}` })) } }),
  });
  assert.equal(tooLarge.status, 400);
  assert.equal(tooLarge.body.code, 'MANIFEST_TOO_LARGE');

  const pushWrongType = await request(admin.port, 'POST', '/transfer/push?jobId=j1', {
    headers, body: 'abc',
  });
  assert.equal(pushWrongType.status, 415);

  const pushOk = await request(admin.port, 'POST', '/transfer/push?jobId=j1', {
    headers: { 'content-type': 'application/octet-stream', 'x-khy-admin-token': admin.token },
    body: Buffer.from('hello'),
  });
  assert.equal(pushOk.status, 200);
  assert.equal(pushOk.body.received, 5);
  assert.equal(admin.state.transfers.get('j1').status, 'received');

  const job = await request(admin.port, 'GET', '/transfer/job/j1', {
    headers: { 'x-khy-admin-token': admin.token },
  });
  assert.equal(job.status, 200);
  assert.equal(job.body.job.status, 'received');

  const notifPost = await request(admin.port, 'POST', '/notifications', {
    headers, body: JSON.stringify({ id: 'n1', title: 'hi', body: 'there' }),
  });
  assert.equal(notifPost.status, 200);
  assert.equal(notifPost.body.added, 1);
  const notifGet = await request(admin.port, 'GET', '/notifications', {
    headers: { 'x-khy-admin-token': admin.token },
  });
  assert.equal(notifGet.status, 200);
  assert.equal(notifGet.body.count, 1);
  const read = await request(admin.port, 'POST', '/notifications/read', {
    headers, body: JSON.stringify({ id: 'n1' }),
  });
  assert.equal(read.status, 200);
  assert.equal(read.body.updated, 1);

  const cert = await request(admin.port, 'GET', '/cert', {
    headers: { 'x-khy-admin-token': admin.token },
  });
  assert.equal(cert.status, 200);
  assert.equal(cert.body.fingerprint, admin.ctx.cert.fingerprint);
  assert.equal(JSON.stringify(cert.body).includes(admin.token), false);

  const unknown = await request(admin.port, 'GET', '/no-such-route', {
    headers: { 'x-khy-admin-token': admin.token },
  });
  assert.equal(unknown.status, 404);
});
