'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-relay-host-'));
test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

const relayHost = require('../../src/services/crossPlatform/relay/relayHost');
const { createRelayServer } = require('../../src/services/crossPlatform/relay/relayServer');
const { createRelayClient } = require('../../src/services/crossPlatform/relay/relayClient');
const wssMod = require('../../src/services/crossPlatform/ws/deviceLinkWss');
const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const { copyLocalPinnedCertFixture, writeTestCertFixture } = require('./deviceLinkCertFixture');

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

function httpRequest(port, method, pathname, { headers = {}, body } = {}) {
  return new Promise((resolve) => {
    const payload = body === undefined ? undefined : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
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

function newDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    deviceId: auth.deriveDeviceId(der),
    publicKeyB64: der.toString('base64'),
    privateKey,
  };
}

function signEc(device, payload) {
  return crypto.sign('sha256', Buffer.from(payload, 'utf8'), {
    key: device.privateKey,
    dsaEncoding: 'der',
  }).toString('base64');
}

async function waitFor(list, predicate, timeoutMs = 8000, label = 'condition') {
  const started = Date.now();
  for (;;) {
    const hit = list.find(predicate);
    if (hit) return hit;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`wait timeout for ${label}; seen=${JSON.stringify(list.slice(-10))}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('relayHost identity and config helpers are deterministic and fail closed', () => {
  assert.equal(relayHost.resolveRelayConfig({}), null);
  const config = relayHost.resolveRelayConfig({
    KHY_RELAY_URL: 'wss://relay.example:8795',
    KHY_RELAY_ROOM: 'room-a',
    KHY_RELAY_ADMIN_TOKEN: 'tok',
    KHY_RELAY_ALLOW_INSECURE: '1',
    KHY_RELAY_CERT_FINGERPRINT: 'AA:BB',
  });
  assert.equal(config.allowInsecure, true);
  assert.equal(config.certFingerprint, 'aabb');

  const file = path.join(TMP, 'identity.json');
  const first = relayHost.ensureRelayHostIdentity({ identityFile: file });
  const second = relayHost.ensureRelayHostIdentity({ identityFile: file });
  assert.equal(first.deviceId, second.deviceId);
  assert.match(first.deviceId, /^[a-f0-9]{16}$/);
  assert.equal(first.generated, true);
  assert.equal(second.generated, false);

  const payload = `${first.deviceId}|${Date.now()}`;
  const sig = relayHost.signRelayAuthPayload(first, payload);
  const publicKey = crypto.createPublicKey({ key: Buffer.from(first.publicKey, 'base64'), format: 'der', type: 'spki' });
  assert.equal(crypto.verify(null, Buffer.from(payload, 'utf8'), publicKey, Buffer.from(sig, 'base64')), true);

  const extras = relayHost.relayPairingExtras({
    KHY_RELAY_URL: 'wss://relay.example',
    KHY_RELAY_ROOM: 'room-a',
  }, { identityFile: file });
  assert.equal(extras.relayUrl, 'wss://relay.example');
  assert.equal(extras.relayRoom, 'room-a');
  assert.equal(extras.relayPeerDeviceId, first.deviceId);
});

test('startDeviceLinkHost auto-starts relay bridge from env and stops on close', async (t) => {
  const adminToken = 'relay-admin-host-hook';
  const relay = createRelayServer({ port: 0, host: '127.0.0.1', env: {}, adminToken });
  const relayInfo = await relay.ready;
  t.after(async () => { try { await relay.close(); } catch { /* best effort */ } });

  const host = require('../../src/services/crossPlatform/ws/deviceLinkHost');
  const originalStart = wssMod.startDeviceLinkServer;
  let attachedClient = null;
  let detachCalls = 0;
  wssMod.startDeviceLinkServer = () => ({
    ok: true,
    ready: Promise.resolve({ bound: true, wssPort: 8792, adminPort: 8793 }),
    getActiveClientCount: () => 0,
    getClientCount: () => 0,
    close() {},
    state: { devices: new Map() },
    getState() { return {}; },
    registry: { list: () => [] },
    attachRelayClient(client) {
      attachedClient = client;
      return () => { detachCalls += 1; };
    },
  });
  t.after(() => {
    wssMod.startDeviceLinkServer = originalStart;
    host.resetDeviceLinkHostForTest();
  });

  const env = {
    KHY_DEVICE_LINK_AUTOSTART: '1',
    KHY_DEVICE_LINK_DISCOVERY: '0',
    KHY_RELAY_URL: relayInfo.url,
    KHY_RELAY_ROOM: 'room-host-hook',
    KHY_RELAY_ADMIN_TOKEN: adminToken,
    KHY_RELAY_ALLOW_INSECURE: '1',
    KHY_RELAY_HOST_IDENTITY_FILE: path.join(TMP, 'host-hook-identity.json'),
  };
  const paths = {
    ok: true,
    source: 'test',
    dataDir: TMP,
    certDir: TMP,
    registryFile: path.join(TMP, 'host-hook-registry.json'),
    fingerprint: '',
    pin: '',
    pinMatch: false,
    generated: false,
    warnings: [],
  };
  const handle = host.startDeviceLinkHost({ env, paths, warn: () => {} });
  assert.ok(handle.relayBridge);
  const started = await handle.relayBridge.ready;
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.ok(attachedClient);
  assert.equal(attachedClient.deviceId, handle.relayBridge.identity.deviceId);
  handle.close();
  await waitFor([1], () => detachCalls > 0, 3000, 'relay detach').catch(() => {});
  assert.equal(detachCalls > 0, true);
});

test('relayHost rejects missing admin token without network', async () => {
  const result = await relayHost.postRelayRegister({
    url: 'ws://127.0.0.1:1',
    room: 'room-a',
    adminToken: '',
    allowInsecure: true,
  }, { deviceId: 'a'.repeat(16), publicKey: 'x', room: 'room-a' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'admin_token_missing');
});

test('PC device-link server attaches relay host and exchanges auth/ping/command end to end', { timeout: 60000 }, async (t) => {
  const fixture = copyLocalPinnedCertFixture() || writeTestCertFixture(path.join(TMP, 'cert'));
  t.after(() => { try { fs.rmSync(fixture, { recursive: true, force: true }); } catch { /* best effort */ } });

  const adminToken = 'relay-admin-token-test';
  const relay = createRelayServer({ port: 0, host: '127.0.0.1', env: {}, adminToken });
  const relayInfo = await relay.ready;
  t.after(async () => { try { await relay.close(); } catch { /* best effort */ } });

  const wssPort = await freePort();
  const adminPort = await freePort();
  const server = wssMod.startDeviceLinkServer({
    wssPort,
    adminPort,
    certDir: fixture,
    registryFile: path.join(TMP, 'device-keys.json'),
    maxDevices: 4,
    features: { clipboard: false },
  });
  t.after(() => { try { server.close(); } catch { /* best effort */ } });
  const ready = await server.ready;
  assert.ok(ready && Number(ready.wssPort) > 0, JSON.stringify(ready));
  assert.ok(Number(ready.adminPort) > 0);

  const phone = newDevice();
  const reg = await httpRequest(ready.adminPort, 'POST', wssMod.ADMIN_REGISTER_PATH, {
    headers: { 'content-type': 'application/json', 'x-khy-admin-token': server.adminToken },
    body: {
      deviceId: phone.deviceId,
      publicKey: phone.publicKeyB64,
      platform: 'android',
      deviceName: 'Relay Phone',
    },
  });
  assert.equal(reg.status, 200, reg.raw);

  const env = {
    KHY_RELAY_URL: relayInfo.url,
    KHY_RELAY_ROOM: 'room-e2e',
    KHY_RELAY_ADMIN_TOKEN: adminToken,
    KHY_RELAY_ALLOW_INSECURE: '1',
    KHY_RELAY_HOST_IDENTITY_FILE: path.join(TMP, 'host-identity.json'),
  };
  const bridge = relayHost.startRelayHost({ env, handle: server, registry: server.registry });
  assert.ok(bridge);
  t.after(async () => { try { await bridge.stop(); } catch { /* best effort */ } });
  const started = await bridge.ready;
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(bridge.attached, true);
  const hostId = bridge.identity.deviceId;
  assert.ok(bridge.registration.every((r) => r.ok), JSON.stringify(bridge.registration));

  const phoneClient = createRelayClient({
    url: relayInfo.url,
    deviceId: phone.deviceId,
    publicKey: phone.publicKeyB64,
    room: 'room-e2e',
    platform: 'android',
    deviceName: 'Relay Phone',
    allowInsecure: true,
    sign: (payload) => signEc(phone, payload),
  });
  const received = [];
  phoneClient.onDeliver((frame) => { received.push(frame); });
  await phoneClient.waitReady(8000);
  t.after(async () => { try { await phoneClient.close(); } catch { /* best effort */ } });

  const ts = Date.now();
  const authAck = await phoneClient.send(hostId, {
    type: 'auth',
    deviceId: phone.deviceId,
    publicKey: phone.publicKeyB64,
    ts,
    sig: signEc(phone, `${phone.deviceId}|${ts}`),
    platform: 'android',
    deviceName: 'Relay Phone',
    protocol: 2,
  }, { msgId: 'auth-1' });
  assert.equal(authAck.type, 'ack');
  const authOk = await waitFor(received, (f) => f.payload && f.payload.type === 'auth:ok', 8000, 'auth:ok');
  assert.equal(authOk.fromDeviceId, hostId);
  assert.equal(authOk.payload.type, 'auth:ok');

  await phoneClient.send(hostId, { type: 'ping', ts: Date.now() }, { msgId: 'ping-1' });
  const pong = await waitFor(received, (f) => f.payload && f.payload.type === 'pong', 8000, 'pong');
  assert.equal(pong.fromDeviceId, hostId);

  assert.equal(server.sendCommandTo(phone.deviceId, { command: 'test:echo', payload: { ok: 1 }, msgId: 'cmd-1' }), true);
  const command = await waitFor(
    received,
    (f) => f.payload && f.payload.type === 'command' && f.payload.msg_id === 'cmd-1',
    8000,
    'command',
  );
  assert.equal(command.fromDeviceId, hostId);
  assert.equal(command.payload.command, 'test:echo');
  const state = server.getState();
  assert.equal(state.devices.some((d) => d.deviceId === phone.deviceId), true);
});
