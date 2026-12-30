'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const assert = require('node:assert');
const test = require('node:test');
const { createRelayServer } = require('./relayServer');
const { createRelayClient } = require('./relayClient');
const p = require('./relayProtocol');

const TEST_TOKEN = 'relay-client-test-admin-token';

function makeDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    privateKey,
    publicKeyB64: der.toString('base64'),
    deviceId: p.deriveDeviceId(der),
  };
}

function signFor(dev) {
  return (payload) => crypto.sign(null, Buffer.from(payload, 'utf8'), dev.privateKey).toString('base64');
}

function waitUntil(check, timeoutMs = 2000, intervalMs = 15) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const tick = () => {
      let ok = false;
      try { ok = check(); } catch { ok = false; }
      if (ok) {
        resolve();
        return;
      }
      if (Date.now() - started >= timeoutMs) {
        reject(new Error(`waitUntil timeout after ${timeoutMs}ms`));
        return;
      }
      setTimeout(tick, intervalMs);
    };
    tick();
  });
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

function enrollHttp(port, dev, room, token = TEST_TOKEN) {
  return new Promise((resolve) => {
    const body = JSON.stringify({ deviceId: dev.deviceId, publicKey: dev.publicKeyB64, room, platform: 'test' });
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/relay/register',
        method: 'POST',
        timeout: 3000,
        headers: { 'content-type': 'application/json', 'x-khy-admin-token': token },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch { parsed = null; }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null, error: 'timeout' }); });
    req.on('error', (err) => resolve({ status: 0, body: null, error: String(err && err.message) }));
    req.end(body);
  });
}

async function createHarness(t, options = {}) {
  const clients = [];
  const server = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    env: {},
    adminToken: TEST_TOKEN,
    limits: options.limits || {},
  });
  const info = await server.ready;
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await server.close();
  });
  const harness = {
    server,
    info,
    url: info.url,
    clients,
    track(client) {
      clients.push(client);
      return client;
    },
    async enroll(dev, room) {
      const res = await enrollHttp(info.port, dev, room);
      assert.strictEqual(res.status, 200, JSON.stringify(res.body));
      return res.body;
    },
    makeClient(dev, room, extra = {}) {
      const client = createRelayClient({
        url: info.url,
        allowInsecure: true,
        deviceId: dev.deviceId,
        publicKey: dev.publicKeyB64,
        room,
        sign: signFor(dev),
        reconnectBaseMs: 30,
        reconnectMaxMs: 120,
        sendAckTimeoutMs: 3000,
        ...extra,
      });
      return harness.track(client);
    },
    async waitSummary(predicate, timeoutMs = 2000) {
      let last = null;
      await waitUntil(() => {
        last = server.getSummary();
        return predicate(last);
      }, timeoutMs);
      return last;
    },
  };
  return harness;
}

test('relay client: auth/register, send/deliver/ack roundtrip and msg_id dedupe', async (t) => {
  const h = await createHarness(t);
  const alice = makeDevice();
  const bob = makeDevice();
  await h.enroll(alice, 'room-a');
  await h.enroll(bob, 'room-a');

  const aliceStates = [];
  const a = h.makeClient(alice, 'room-a', { onState: (s) => aliceStates.push(s) });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const delivered = [];
  const b = h.makeClient(bob, 'room-a');
  b.onDeliver(async (frame) => {
    delivered.push(frame);
    await gate;
  });
  await Promise.all([a.waitReady(3000), b.waitReady(3000)]);
  assert.strictEqual(a.state, 'ready');
  assert.strictEqual(a.authed, true);
  assert.strictEqual(a.registered, true);
  assert.ok(aliceStates.some((s) => s.state === 'authenticating'));
  assert.ok(aliceStates.some((s) => s.state === 'registering'));
  assert.ok(aliceStates.some((s) => s.state === 'ready'));

  const first = await a.send(bob.deviceId, { kind: 'text', body: 'hello relay' }, { msg_id: 'dup-1' });
  assert.strictEqual(first.type, 'ack');
  assert.strictEqual(first.seq, 1);
  assert.strictEqual(first.status, 'delivered');
  assert.strictEqual(first.toDeviceId, bob.deviceId);
  await waitUntil(() => delivered.length === 1);
  assert.strictEqual(delivered[0].fromDeviceId, alice.deviceId);
  assert.strictEqual(delivered[0].toDeviceId, bob.deviceId);
  assert.strictEqual(delivered[0].room, 'room-a');
  assert.deepStrictEqual(delivered[0].payload, { kind: 'text', body: 'hello relay' });

  // Retry the same msg_id while bob is still holding the first delivery: the
  // relay forwards a duplicate, but the client handler runs only once and acks
  // both copies so the queue drains.
  const retry = await a.send(bob.deviceId, { kind: 'text', body: 'ignored retry' }, { msg_id: 'dup-1' });
  assert.strictEqual(retry.deduped, true);
  assert.strictEqual(retry.seq, 1);
  assert.strictEqual(retry.status, 'delivered');
  release();
  const after = await h.waitSummary((s) => s.queues.pendingMessages === 0 && s.messages.acked >= 1);
  assert.strictEqual(after.messages.accepted, 1);
  assert.strictEqual(after.messages.deduped, 1);
  assert.strictEqual(delivered.length, 1, 'duplicate delivery must not call onDeliver twice');

  const second = await a.send(bob.deviceId, { kind: 'text', body: 'second' }, { msg_id: 'rt-2' });
  assert.strictEqual(second.seq, 2);
  await waitUntil(() => delivered.length === 2);
  assert.strictEqual(delivered[1].seq, 2);
  assert.deepStrictEqual(delivered[1].payload, { kind: 'text', body: 'second' });
  const drained = await h.waitSummary((s) => s.queues.pendingMessages === 0 && s.messages.acked >= 2);
  assert.strictEqual(drained.messages.acked, 2);
});

test('relay client: offline target messages replay in seq order on connect', async (t) => {
  const h = await createHarness(t);
  const alice = makeDevice();
  const bob = makeDevice();
  await h.enroll(alice, 'room-a');
  await h.enroll(bob, 'room-a');
  const a = h.makeClient(alice, 'room-a');
  await a.waitReady(3000);

  const payloads = [{ n: 1 }, { n: 2 }, { n: 3 }];
  const acks = [];
  for (let i = 0; i < payloads.length; i += 1) {
    acks.push(await a.send(bob.deviceId, payloads[i], { msg_id: `q-${i + 1}` }));
  }
  assert.deepStrictEqual(acks.map((x) => x.seq), [1, 2, 3]);
  assert.deepStrictEqual(acks.map((x) => x.status), ['queued', 'queued', 'queued']);
  let summary = await h.waitSummary((s) => s.queues.pendingMessages === 3);
  assert.strictEqual(summary.devices.find((d) => d.deviceId === bob.deviceId).pending, 3);

  const delivered = [];
  const b = h.makeClient(bob, 'room-a', { onDeliver: (frame) => { delivered.push(frame); } });
  await b.waitReady(3000);
  await waitUntil(() => delivered.length === 3);
  assert.deepStrictEqual(delivered.map((f) => f.seq), [1, 2, 3]);
  assert.deepStrictEqual(delivered.map((f) => f.msg_id), ['q-1', 'q-2', 'q-3']);
  assert.deepStrictEqual(delivered.map((f) => f.payload), payloads);
  summary = await h.waitSummary((s) => s.queues.pendingMessages === 0 && s.messages.acked === 3);
  assert.strictEqual(summary.messages.replayed, 3);
});

test('relay client: reconnects with backoff and fresh auth ts when relay comes up later', async (t) => {
  const dev = makeDevice();
  const port = await freePort();
  const states = [];
  const payloads = [];
  const signer = (payload) => {
    payloads.push(payload);
    return signFor(dev)(payload);
  };
  let server = null;
  const client = createRelayClient({
    url: `ws://127.0.0.1:${port}`,
    allowInsecure: true,
    deviceId: dev.deviceId,
    publicKey: dev.publicKeyB64,
    room: 'room-r',
    sign: signer,
    reconnectBaseMs: 25,
    reconnectMaxMs: 100,
    connectTimeoutMs: 500,
    authTimeoutMs: 1000,
    onState: (s) => states.push(s),
  });
  t.after(async () => {
    await client.close();
    if (server) await server.close();
  });

  await waitUntil(() => states.some((s) => s.state === 'reconnecting'), 3000);
  server = createRelayServer({
    port,
    host: '127.0.0.1',
    env: {},
    adminToken: TEST_TOKEN,
    devices: [{ deviceId: dev.deviceId, publicKey: dev.publicKeyB64, room: 'room-r', platform: 'test' }],
  });
  await server.ready;
  const firstReady = await client.waitReady(4000);
  assert.strictEqual(firstReady.state, 'ready');
  assert.strictEqual(client.state, 'ready');
  assert.ok(client.reconnectCount >= 1);
  assert.ok(payloads.length >= 1);
  const seenStates = states.length;

  // Drop the relay and bring it back: the next connection must sign a new ts
  // (a reused ts would be rejected as nonce_replay by the registry).
  await server.close();
  server = null;
  await waitUntil(() => states.slice(seenStates).some((s) => s.state === 'reconnecting'), 3000);
  server = createRelayServer({
    port,
    host: '127.0.0.1',
    env: {},
    adminToken: TEST_TOKEN,
    devices: [{ deviceId: dev.deviceId, publicKey: dev.publicKeyB64, room: 'room-r', platform: 'test' }],
  });
  await server.ready;
  const secondReady = await client.waitReady(4000);
  assert.strictEqual(secondReady.state, 'ready');
  assert.ok(payloads.length >= 2, 'each reconnect must sign a fresh payload');
  assert.strictEqual(new Set(payloads).size, payloads.length, 'auth payloads must be unique');
  for (const payload of payloads) {
    assert.ok(payload.startsWith(`${dev.deviceId}|`), payload);
  }
  const summary = server.getSummary();
  assert.strictEqual(summary.devices.find((d) => d.deviceId === dev.deviceId).online, true);
});

test('relay client: bad signature is rejected and does not spin reconnects', async (t) => {
  const h = await createHarness(t);
  const dev = makeDevice();
  await h.enroll(dev, 'room-a');
  const states = [];
  const errors = [];
  const client = h.makeClient(dev, 'room-a', {
    sign: (payload) => crypto.sign(null, Buffer.from(`${payload}|tampered`, 'utf8'), dev.privateKey).toString('base64'),
    onState: (s) => states.push(s),
    onError: (e) => errors.push(e),
  });
  await assert.rejects(client.waitReady(2000), (err) => err.code === 'AUTH_REJECTED' && err.authCode === 'payload_mismatch');
  await waitUntil(() => client.state === 'rejected');
  const snap = client.getState();
  assert.strictEqual(snap.authCode, 'payload_mismatch');
  assert.strictEqual(snap.state, 'rejected');
  assert.ok(errors.some((e) => e.code === 'AUTH_REJECTED'));
  assert.ok(states.some((s) => s.state === 'rejected'));
  await new Promise((r) => setTimeout(r, 150));
  assert.strictEqual(client.reconnectCount, 0, 'auth rejection must not be retried in a loop');
  assert.strictEqual(client.state, 'rejected');

  const stranger = makeDevice();
  const unknown = h.makeClient(stranger, 'room-a');
  await assert.rejects(unknown.waitReady(2000), (err) => err.code === 'AUTH_REJECTED' && err.authCode === 'device_not_enrolled');
  assert.strictEqual(unknown.state, 'rejected');
});

test('relay client: refuses plaintext ws unless allowInsecure and validates required options', () => {
  const dev = makeDevice();
  const base = {
    deviceId: dev.deviceId,
    publicKey: dev.publicKeyB64,
    room: 'room-a',
    sign: signFor(dev),
    autoConnect: false,
  };
  assert.throws(
    () => createRelayClient({ ...base, url: 'ws://127.0.0.1:8795' }),
    /allowInsecure/,
  );
  const secure = createRelayClient({ ...base, url: 'wss://relay.invalid:8795' });
  assert.strictEqual(secure.state, 'idle');
  assert.throws(() => createRelayClient({ ...base, url: 'wss://relay.invalid:8795', sign: undefined }), /签名回调/);
  assert.throws(() => createRelayClient({ ...base, url: 'wss://relay.invalid:8795', room: '' }), /room/);
  assert.throws(() => createRelayClient({ ...base, url: '' }), /endpoint/);
  assert.throws(() => createRelayClient({ ...base, url: 'http://relay.invalid' }), /ws:\/\/ 或 wss:\/\//);
});
