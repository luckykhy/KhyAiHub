'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mobile-pair-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const deviceLinkRuntime = require('../../src/utils/deviceLinkRuntime');
const { buildPairingPayload, requestPairingTicket, probeDeviceLinkAdmin, waitForDeviceLinkRuntime } = require('../../../../../../terminal/src/cli/handlers/mobile');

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

test.after(() => {
  deviceLinkRuntime.clearDeviceLinkRuntime();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('配对准载荷：无扩展时仍是单键 {"apiBaseUrl"}；带票据/指纹/wssPort 时追加可选字段', () => {
  const base = buildPairingPayload('192.168.1.9', 3000);
  assert.equal(base.apiBaseUrl, 'http://192.168.1.9:3000');
  assert.deepEqual(Object.keys(JSON.parse(base.payload)), ['apiBaseUrl']);
  assert.equal(JSON.parse(base.payload).apiBaseUrl, base.apiBaseUrl);

  const ext = buildPairingPayload('192.168.1.9', 3000, {
    enrollTicket: 'ticket-123',
    certFingerprint: 'AA:BB:CC',
    wssPort: 8792,
  });
  const data = JSON.parse(ext.payload);
  assert.equal(data.apiBaseUrl, 'http://192.168.1.9:3000');
  assert.equal(data.enrollTicket, 'ticket-123');
  assert.equal(data.certFingerprint, 'aabbcc');
  assert.equal(data.wssPort, 8792);
  assert.ok(ext.apiBaseUrl.endsWith(':3000'));
  assert.equal(ext.payload.includes('adminToken'), false);
  assert.equal(ext.payload.includes('tok-'), false);

  const ignored = buildPairingPayload('192.168.1.9', 3000, { wssPort: 0, enrollTicket: '   ', certFingerprint: null });
  assert.deepEqual(JSON.parse(ignored.payload), { apiBaseUrl: 'http://192.168.1.9:3000' });
});

test('配对准载荷：F-09 relay 回退字段只在配置时下发，不携带任何密钥', () => {
  const { payload } = buildPairingPayload('192.168.1.9', 3000, {
    relayUrl: 'wss://relay.example:8795',
    relayRoom: 'room-home',
    relayPeerDeviceId: '0123456789abcdef',
    relayCertFingerprint: 'AA:BB',
  });
  const data = JSON.parse(payload);
  assert.equal(data.relayUrl, 'wss://relay.example:8795');
  assert.equal(data.relayRoom, 'room-home');
  assert.equal(data.relayPeerDeviceId, '0123456789abcdef');
  assert.equal(data.relayCertFingerprint, 'aabb');
  assert.equal(payload.includes('adminToken'), false);
  assert.equal(payload.includes('sharedToken'), false);
});

test('requestPairingTicket：带 runtime token POST /pair/window 取票据；admin 不在时 fail-soft 返回 null', async (t) => {
  const port = await freePort();
  let seen = null;
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen = { url: req.url, method: req.method, headers: req.headers, body: raw };
      if (req.headers['x-khy-admin-token'] !== 'tok-mobile-1') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ticket: 'ticket-abc', expiresAt: 123456, ttlMs: 120000 }));
    });
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  deviceLinkRuntime.writeDeviceLinkRuntime({
    adminPort: port,
    wssPort: 8792,
    adminToken: 'tok-mobile-1',
    fingerprint: 'f'.repeat(64),
    pinMatch: true,
    pid: process.pid,
  });
  const ticket = await requestPairingTicket({ timeoutMs: 1500, env: {} });
  assert.equal(ticket.ticket, 'ticket-abc');
  assert.equal(ticket.ttlMs, 120000);
  assert.equal(seen.url, '/pair/window');
  assert.equal(seen.method, 'POST');
  assert.equal(seen.headers['x-khy-admin-token'], 'tok-mobile-1');
  assert.equal(seen.headers['content-type'], 'application/json');
  assert.equal(seen.body, '{}');
});

test('requestPairingTicket：runtime 无 token / 端口不可达时返回 null（不抛）', async () => {
  deviceLinkRuntime.writeDeviceLinkRuntime({ adminPort: 1, wssPort: 8792, adminToken: '', pid: process.pid });
  const noToken = await requestPairingTicket({ timeoutMs: 300, env: {} });
  assert.equal(noToken, null);

  deviceLinkRuntime.writeDeviceLinkRuntime({ adminPort: 1, wssPort: 8792, adminToken: 'tok', pid: process.pid });
  const down = await requestPairingTicket({ timeoutMs: 300, env: {} });
  assert.equal(down, null);

  deviceLinkRuntime.clearDeviceLinkRuntime();
  const missing = await requestPairingTicket({ timeoutMs: 300, env: {} });
  assert.equal(missing, null);
});

test('probeDeviceLinkAdmin 只认本机 admin 的真实 /cert 回执', async (t) => {
  const port = await freePort();
  const server = http.createServer((req, res) => {
    if (req.url !== '/cert' || req.headers['x-khy-admin-token'] !== 'probe-token') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, fingerprint: 'f'.repeat(64) }));
  });
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));

  assert.equal(await probeDeviceLinkAdmin({ adminPort: port, adminToken: 'probe-token' }), true);
  assert.equal(await probeDeviceLinkAdmin({ adminPort: port, adminToken: 'wrong' }), false);
  assert.equal(await probeDeviceLinkAdmin({ adminPort: 1, adminToken: 'probe-token' }, 100), false);
});

test('waitForDeviceLinkRuntime 不信任 pid 已死的陈旧记录', async () => {
  deviceLinkRuntime.writeDeviceLinkRuntime({
    adminPort: 1,
    wssPort: 8792,
    adminToken: 'stale-token',
    fingerprint: 'f'.repeat(64),
    pinMatch: true,
    pid: 0,
  });
  assert.equal(await waitForDeviceLinkRuntime(20), null);
});
