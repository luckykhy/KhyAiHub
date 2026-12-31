'use strict';

const crypto = require('node:crypto');
const http = require('node:http');
const assert = require('node:assert');
const test = require('node:test');
const { WebSocket } = require('ws');
const { createRelayServer } = require('./relayServer');
const p = require('./relayProtocol');

const TEST_TOKEN = 'relay-test-admin-token-do-not-use-in-production';
let tsSeed = 0;

function nextTs(offsetMs = 0) {
  tsSeed += 1;
  return Date.now() + offsetMs + tsSeed;
}

function makeDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    privateKey,
    publicKeyB64: der.toString('base64'),
    deviceId: p.deriveDeviceId(der),
  };
}

function authFrame(dev, room, options = {}) {
  const ts = options.ts !== undefined ? options.ts : nextTs();
  const payload = options.badSig
    ? `${dev.deviceId}|${ts + 1}`
    : `${dev.deviceId}|${ts}`;
  let sig = crypto.sign(null, Buffer.from(payload, 'utf8'), dev.privateKey).toString('base64');
  if (options.tamperSig) {
    const bytes = Buffer.from(sig, 'base64');
    bytes[0] ^= 0xff;
    sig = bytes.toString('base64');
  }
  return {
    type: 'auth',
    protocol: p.RELAY_PROTOCOL_VERSION,
    deviceId: dev.deviceId,
    publicKey: dev.publicKeyB64,
    room,
    ts,
    sig,
    platform: 'test',
    deviceName: 'relay-test-device',
    ...(options.extra || {}),
  };
}

class RawClient {
  constructor(ws) {
    this.ws = ws;
    this.frames = [];
    this.waiters = [];
    this.opened = false;
    this.closeInfo = null;
    this.waitClosePromise = null;
    ws.on('message', (data) => {
      let frame;
      try {
        frame = JSON.parse(data.toString('utf8'));
      } catch {
        return;
      }
      for (let i = 0; i < this.waiters.length; i += 1) {
        const waiter = this.waiters[i];
        if (!waiter.predicate(frame)) continue;
        this.waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
        return;
      }
      this.frames.push(frame);
    });
    ws.on('close', (code) => {
      this.closeInfo = { code, at: Date.now() };
      for (const waiter of this.waiters.splice(0)) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`socket closed (${code}) while waiting for ${waiter.label}; buffered=${JSON.stringify(this.frames)}`));
      }
      if (this.resolveClose) this.resolveClose(this.closeInfo);
    });
    ws.on('error', (err) => {
      if (!this.opened) {
        if (this.rejectOpen) this.rejectOpen(err);
      }
    });
  }

  static connect(url, timeoutMs = 3000) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const client = new RawClient(ws);
      const timer = setTimeout(() => {
        try { ws.terminate(); } catch { /* gone */ }
        reject(new Error(`connect timeout: ${url}`));
      }, timeoutMs);
      client.rejectOpen = (err) => {
        clearTimeout(timer);
        reject(err);
      };
      ws.once('open', () => {
        clearTimeout(timer);
        client.opened = true;
        resolve(client);
      });
    });
  }

  send(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  nextFrame(predicate = () => true, timeoutMs = 2000) {
    const index = this.frames.findIndex(predicate);
    if (index >= 0) return Promise.resolve(this.frames.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        label: 'frame',
        resolve,
        reject,
        timer: setTimeout(() => {
          const i = this.waiters.indexOf(waiter);
          if (i >= 0) this.waiters.splice(i, 1);
          reject(new Error(`timeout waiting for frame; buffered=${JSON.stringify(this.frames)}`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  waitClose(timeoutMs = 2000) {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    if (!this.waitClosePromise) {
      this.waitClosePromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout waiting for close')), timeoutMs);
        this.resolveClose = (info) => { clearTimeout(timer); resolve(info); };
      });
    }
    return this.waitClosePromise;
  }

  async close() {
    try {
      if (this.ws.readyState === WebSocket.OPEN) this.ws.close(1000, 'test done');
      else if (this.ws.readyState === WebSocket.CONNECTING) this.ws.terminate();
    } catch { /* gone */ }
    try {
      await this.waitClose(300);
    } catch {
      try { this.ws.terminate(); } catch { /* gone */ }
    }
  }
}

function httpJson(port, method, pathname, { body, token, contentType = 'application/json', rawBody } = {}) {
  return new Promise((resolve) => {
    const payload = rawBody !== undefined ? rawBody : (body === undefined ? '' : JSON.stringify(body));
    const headers = {};
    if (contentType) headers['content-type'] = contentType;
    if (token) headers['x-khy-admin-token'] = token;
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method, timeout: 3000, headers },
      (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(text); } catch { parsed = null; }
          resolve({ status: res.statusCode, body: parsed, raw: text });
        });
      },
    );
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null, error: 'timeout' }); });
    req.on('error', (err) => resolve({ status: 0, body: null, error: String(err && err.message) }));
    req.end(payload);
  });
}

async function createHarness(t, options = {}) {
  const clients = [];
  const logs = [];
  const server = createRelayServer({
    port: 0,
    host: '127.0.0.1',
    env: {},
    adminToken: options.adminToken !== undefined ? options.adminToken : TEST_TOKEN,
    limits: options.limits || {},
    devices: options.devices,
    log: options.captureLogs === false ? undefined : (entry) => logs.push(entry),
  });
  const info = await server.ready;
  t.after(async () => {
    for (const client of clients) {
      try { await client.close(); } catch { /* best effort */ }
    }
    await server.close();
  });
  const harness = {
    server,
    info,
    port: info.port,
    url: info.url,
    token: server.adminToken,
    logs,
    clients,
    track(client) {
      clients.push(client);
      return client;
    },
    async enroll(dev, room, token = harness.token) {
      return httpJson(harness.port, 'POST', '/relay/register', {
        token,
        body: { deviceId: dev.deviceId, publicKey: dev.publicKeyB64, room, platform: 'test' },
      });
    },
    async enrollOk(dev, room) {
      const r = await harness.enroll(dev, room);
      assert.strictEqual(r.status, 200, JSON.stringify(r.body));
      assert.strictEqual(r.body.ok, true);
      return r.body;
    },
    async connectRaw() {
      const client = await RawClient.connect(harness.url);
      harness.track(client);
      return client;
    },
    async auth(client, dev, room, options = {}) {
      client.send(authFrame(dev, room, options));
      return client.nextFrame((f) => f.type === 'auth:ok' || f.type === 'auth:error');
    },
    async connectAuthed(dev, room, options = {}) {
      const client = await harness.connectRaw();
      const auth = await harness.auth(client, dev, room, options);
      assert.strictEqual(auth.type, 'auth:ok', JSON.stringify(auth));
      if (options.register === false) return { client, auth, register: null };
      client.send({ type: 'register', protocol: 1, room, deviceId: dev.deviceId });
      const register = await client.nextFrame((f) => f.type === 'register:ok' || f.type === 'error');
      assert.strictEqual(register.type, 'register:ok', JSON.stringify(register));
      return { client, auth, register };
    },
    async barrier(client) {
      client.send({ type: 'ping', ts: Date.now() });
      return client.nextFrame((f) => f.type === 'pong');
    },
    summary() {
      return server.getSummary();
    },
  };
  return harness;
}

test('auth rejection: bad signature, unenrolled key, wrong room, stale ts, replay, token fallback', async (t) => {
  const h = await createHarness(t);
  const dev = makeDevice();
  const stranger = makeDevice();
  await h.enrollOk(dev, 'room-a');

  const bad = await h.connectRaw();
  const badAuth = await h.auth(bad, dev, 'room-a', { badSig: true });
  assert.strictEqual(badAuth.type, 'auth:error');
  assert.strictEqual(badAuth.code, 'payload_mismatch');
  const badClose = await bad.waitClose();
  assert.strictEqual(badClose.code, 1008);

  const tampered = await h.connectRaw();
  const tamperedAuth = await h.auth(tampered, dev, 'room-a', { tamperSig: true });
  assert.strictEqual(tamperedAuth.type, 'auth:error');
  assert.strictEqual(tamperedAuth.code, 'payload_mismatch');

  const unknown = await h.connectRaw();
  const unknownAuth = await h.auth(unknown, stranger, 'room-a');
  assert.strictEqual(unknownAuth.type, 'auth:error');
  assert.strictEqual(unknownAuth.code, 'device_not_enrolled');

  const wrongRoom = await h.connectRaw();
  const wrongRoomAuth = await h.auth(wrongRoom, dev, 'room-b');
  assert.strictEqual(wrongRoomAuth.type, 'auth:error');
  assert.strictEqual(wrongRoomAuth.code, 'room_mismatch');

  const stale = await h.connectRaw();
  const staleAuth = await h.auth(stale, dev, 'room-a', { ts: Date.now() - 10 * 60 * 1000 });
  assert.strictEqual(staleAuth.type, 'auth:error');
  assert.strictEqual(staleAuth.code, 'clock_skew');

  const tokenAttempt = await h.connectRaw();
  const tokenAuth = await h.auth(tokenAttempt, dev, 'room-a', { extra: { token: 'room-shared-secret' } });
  assert.strictEqual(tokenAuth.type, 'auth:error');
  assert.strictEqual(tokenAuth.code, 'token_auth_disabled');

  const replayTs = nextTs(1000);
  const legit = await h.connectRaw();
  const legitAuth = await h.auth(legit, dev, 'room-a', { ts: replayTs });
  assert.strictEqual(legitAuth.type, 'auth:ok');
  const replay = await h.connectRaw();
  const replayAuth = await h.auth(replay, dev, 'room-a', { ts: replayTs });
  assert.strictEqual(replayAuth.type, 'auth:error');
  assert.strictEqual(replayAuth.code, 'nonce_replay');
  // A failed attempt must not evict the still-valid connection.
  await h.barrier(legit);
  assert.strictEqual(h.summary().auth.success, 1);
  assert.ok(h.summary().auth.failures >= 6);
});

test('room isolation: directed send only reaches a target in the same enrolled room', async (t) => {
  const h = await createHarness(t);
  const alice = makeDevice();
  const bob = makeDevice();
  const carol = makeDevice();
  await h.enrollOk(alice, 'room-a');
  await h.enrollOk(bob, 'room-a');
  await h.enrollOk(carol, 'room-b');
  const a = (await h.connectAuthed(alice, 'room-a')).client;
  const b = (await h.connectAuthed(bob, 'room-a')).client;
  const c = (await h.connectAuthed(carol, 'room-b')).client;

  a.send({ type: 'send', room: 'room-a', toDeviceId: carol.deviceId, msg_id: 'iso-1', payload: { text: 'cross room' } });
  const rejectCross = await a.nextFrame((f) => f.type === 'error');
  assert.strictEqual(rejectCross.code, 'TARGET_NOT_FOUND');
  assert.strictEqual(rejectCross.reply_to, 'iso-1');
  await assert.rejects(c.nextFrame((f) => f.type === 'deliver', 200));
  await assert.rejects(b.nextFrame((f) => f.type === 'deliver', 100));

  c.send({ type: 'send', room: 'room-b', toDeviceId: bob.deviceId, msg_id: 'iso-2', payload: { text: 'back' } });
  const rejectBack = await c.nextFrame((f) => f.type === 'error');
  assert.strictEqual(rejectBack.code, 'TARGET_NOT_FOUND');
  await assert.rejects(b.nextFrame((f) => f.type === 'deliver', 150));

  a.send({ type: 'send', room: 'room-b', toDeviceId: bob.deviceId, msg_id: 'iso-3', payload: { text: 'wrong room field' } });
  const rejectRoom = await a.nextFrame((f) => f.type === 'error');
  assert.strictEqual(rejectRoom.code, 'ROOM_MISMATCH');

  const attacker = makeDevice();
  await h.enrollOk(attacker, 'room-b');
  const raw = await h.connectRaw();
  const auth = await h.auth(raw, attacker, 'room-b');
  assert.strictEqual(auth.type, 'auth:ok');
  raw.send({ type: 'register', protocol: 1, room: 'room-a', deviceId: attacker.deviceId });
  const registerErr = await raw.nextFrame((f) => f.type === 'error');
  assert.strictEqual(registerErr.code, 'ROOM_MISMATCH');
  await raw.waitClose();

  const summary = h.summary();
  const carolState = summary.devices.find((d) => d.deviceId === carol.deviceId);
  assert.strictEqual(carolState.pending, 0, 'cross-room send must not touch the other room queue');
  assert.strictEqual(summary.queues.pendingMessages, 0);
  const roomA = summary.rooms.find((r) => r.room === 'room-a');
  const roomB = summary.rooms.find((r) => r.room === 'room-b');
  assert.strictEqual(roomA.devices, 2);
  assert.strictEqual(roomB.devices, 2);
  assert.ok(c.ws.readyState === WebSocket.OPEN);
});

test('directed roundtrip: send -> deliver -> ack with directed fields and no replay after ack', async (t) => {
  const h = await createHarness(t);
  const alice = makeDevice();
  const bob = makeDevice();
  await h.enrollOk(alice, 'room-a');
  await h.enrollOk(bob, 'room-a');
  const a = (await h.connectAuthed(alice, 'room-a')).client;
  const b = (await h.connectAuthed(bob, 'room-a')).client;

  const payload = { kind: 'text', body: '你好，跨网中转' };
  a.send({
    type: 'send',
    room: 'room-a',
    toDeviceId: bob.deviceId,
    msg_id: 'rt-1',
    payload,
  });
  const ack = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'rt-1');
  assert.strictEqual(ack.seq, 1);
  assert.strictEqual(ack.status, 'delivered');
  assert.strictEqual(ack.room, 'room-a');
  assert.strictEqual(ack.fromDeviceId, alice.deviceId);
  assert.strictEqual(ack.toDeviceId, bob.deviceId);

  const deliver = await b.nextFrame((f) => f.type === 'deliver' && f.msg_id === 'rt-1');
  assert.strictEqual(deliver.seq, 1);
  assert.strictEqual(deliver.room, 'room-a');
  assert.strictEqual(deliver.deviceId, bob.deviceId);
  assert.strictEqual(deliver.fromDeviceId, alice.deviceId);
  assert.strictEqual(deliver.toDeviceId, bob.deviceId);
  assert.deepStrictEqual(deliver.payload, payload);

  b.send({ type: 'ack', msg_id: 'rt-1', seq: 1, room: 'room-a', deviceId: bob.deviceId });
  await h.barrier(b);
  let summary = h.summary();
  assert.strictEqual(summary.queues.pendingMessages, 0);
  assert.strictEqual(summary.messages.accepted, 1);
  assert.strictEqual(summary.messages.acked, 1);
  assert.strictEqual(summary.messages.forwarded, 1);

  await b.close();
  const again = await h.connectAuthed(bob, 'room-a');
  assert.strictEqual(again.register.pending, 0);
  await assert.rejects(again.client.nextFrame((f) => f.type === 'deliver', 200), 'acked message must not replay');
  summary = h.summary();
  assert.strictEqual(summary.messages.replayed, 0);
});

test('live delivery forwards immediately and never enters the offline queue', async (t) => {
  const h = await createHarness(t);
  const alice = makeDevice();
  const bob = makeDevice();
  await h.enrollOk(alice, 'room-a');
  await h.enrollOk(bob, 'room-a');
  const a = (await h.connectAuthed(alice, 'room-a')).client;

  a.send({
    type: 'send', room: 'room-a', toDeviceId: bob.deviceId, msg_id: 'live-offline',
    delivery: 'live', ttl_ms: 1500, payload: { type: 'desktop:frame', seq: 1 },
  });
  const dropped = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'live-offline');
  assert.strictEqual(dropped.status, 'dropped');
  assert.strictEqual(h.summary().queues.pendingMessages, 0);

  const b = (await h.connectAuthed(bob, 'room-a')).client;
  a.send({
    type: 'send', room: 'room-a', toDeviceId: bob.deviceId, msg_id: 'live-online',
    delivery: 'live', ttl_ms: 1500, payload: { type: 'desktop:frame', seq: 2 },
  });
  const delivered = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'live-online');
  assert.strictEqual(delivered.status, 'delivered');
  const frame = await b.nextFrame((f) => f.type === 'deliver' && f.msg_id === 'live-online');
  assert.deepStrictEqual(frame.payload, { type: 'desktop:frame', seq: 2 });
  assert.strictEqual(h.summary().queues.pendingMessages, 0);

  await b.close();
  const again = await h.connectAuthed(bob, 'room-a');
  assert.strictEqual(again.register.pending, 0);
  await assert.rejects(again.client.nextFrame((f) => f.type === 'deliver', 200), 'live frame must not replay');
});

test('offline queue replays in seq order with msg_id dedupe and bounded queue', async (t) => {
  const h = await createHarness(t, { limits: { maxQueueMessages: 3, maxQueueBytes: 4096 } });
  const alice = makeDevice();
  const dave = makeDevice();
  await h.enrollOk(alice, 'room-a');
  await h.enrollOk(dave, 'room-a');
  const a = (await h.connectAuthed(alice, 'room-a')).client;

  const first = { text: 'first' };
  const second = { text: 'second' };
  const third = { text: 'third' };
  a.send({ type: 'send', room: 'room-a', toDeviceId: dave.deviceId, msg_id: 'm-1', payload: first });
  a.send({ type: 'send', room: 'room-a', toDeviceId: dave.deviceId, msg_id: 'm-2', payload: second });
  a.send({ type: 'send', room: 'room-a', toDeviceId: dave.deviceId, msg_id: 'm-3', payload: third });
  const ack1 = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'm-1');
  const ack2 = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'm-2');
  const ack3 = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'm-3');
  assert.strictEqual(ack1.status, 'queued');
  assert.strictEqual(ack1.seq, 1);
  assert.strictEqual(ack2.status, 'queued');
  assert.strictEqual(ack2.seq, 2);
  assert.strictEqual(ack3.status, 'queued');
  assert.strictEqual(ack3.seq, 3);

  // Bounded queue: the fourth offline message is refused, not silently dropped.
  a.send({ type: 'send', room: 'room-a', toDeviceId: dave.deviceId, msg_id: 'm-4', payload: { text: 'fourth' } });
  const full = await a.nextFrame((f) => f.type === 'error' && f.reply_to === 'm-4');
  assert.strictEqual(full.code, 'QUEUE_FULL');
  assert.strictEqual(h.summary().queues.pendingMessages, 3);

  const daveConn = await h.connectRaw();
  const daveAuth = await h.auth(daveConn, dave, 'room-a');
  assert.strictEqual(daveAuth.type, 'auth:ok');
  daveConn.send({ type: 'register', protocol: 1, room: 'room-a', deviceId: dave.deviceId });
  const reg = await daveConn.nextFrame((f) => f.type === 'register:ok');
  assert.strictEqual(reg.pending, 3);
  assert.strictEqual(reg.seq, 3);

  const d1 = await daveConn.nextFrame((f) => f.type === 'deliver');
  const d2 = await daveConn.nextFrame((f) => f.type === 'deliver');
  const d3 = await daveConn.nextFrame((f) => f.type === 'deliver');
  assert.deepStrictEqual(d1.payload, first);
  assert.deepStrictEqual(d2.payload, second);
  assert.deepStrictEqual(d3.payload, third);
  assert.deepStrictEqual([d1.seq, d2.seq, d3.seq], [1, 2, 3]);
  assert.deepStrictEqual([d1.msg_id, d2.msg_id, d3.msg_id], ['m-1', 'm-2', 'm-3']);

  // Sender retry with the same msg_id must dedupe (no new seq, original payload).
  a.send({ type: 'send', room: 'room-a', toDeviceId: dave.deviceId, msg_id: 'm-2', payload: { text: 'retry-ignored' } });
  const dedupeAck = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'm-2');
  assert.strictEqual(dedupeAck.seq, 2);
  assert.strictEqual(dedupeAck.deduped, true);
  assert.strictEqual(dedupeAck.status, 'delivered');
  const d2dup = await daveConn.nextFrame((f) => f.type === 'deliver' && f.msg_id === 'm-2');
  assert.strictEqual(d2dup.seq, 2);
  assert.deepStrictEqual(d2dup.payload, second, 'retry must not mutate the queued payload');

  daveConn.send({ type: 'ack', msg_id: 'm-1', seq: 1, room: 'room-a' });
  daveConn.send({ type: 'ack', msg_id: 'm-2', seq: 2, room: 'room-a' });
  daveConn.send({ type: 'ack', msg_id: 'm-3', seq: 3, room: 'room-a' });
  await h.barrier(daveConn);
  const afterAck = h.summary();
  assert.strictEqual(afterAck.queues.pendingMessages, 0);
  assert.strictEqual(afterAck.messages.acked, 3);
  assert.strictEqual(afterAck.messages.deduped, 1);

  // After ack, a retry is answered from the ledger without delivering again.
  a.send({ type: 'send', room: 'room-a', toDeviceId: dave.deviceId, msg_id: 'm-2', payload: second });
  const ackedAgain = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'm-2');
  assert.strictEqual(ackedAgain.status, 'acked');
  assert.strictEqual(ackedAgain.deduped, true);
  await assert.rejects(daveConn.nextFrame((f) => f.type === 'deliver', 200));

  await daveConn.close();
  const reconnect = await h.connectAuthed(dave, 'room-a');
  assert.strictEqual(reconnect.register.pending, 0);
  await assert.rejects(reconnect.client.nextFrame((f) => f.type === 'deliver', 200));

  // Seq stays monotonic across offline/online cycles (refused m-4 consumed no seq).
  await reconnect.client.close();
  a.send({ type: 'send', room: 'room-a', toDeviceId: dave.deviceId, msg_id: 'm-5', payload: { text: 'fifth' } });
  const ack5 = await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'm-5');
  assert.strictEqual(ack5.seq, 4);
  assert.strictEqual(ack5.status, 'queued');
  const replayConn = await h.connectAuthed(dave, 'room-a');
  assert.strictEqual(replayConn.register.pending, 1);
  const d5 = await replayConn.client.nextFrame((f) => f.type === 'deliver');
  assert.strictEqual(d5.msg_id, 'm-5');
  assert.strictEqual(d5.seq, 4);
});

test('enrollment requires admin token; wrong token, URL token, wrong key and room lock are refused', async (t) => {
  const h = await createHarness(t);
  const dev = makeDevice();

  const noToken = await httpJson(h.port, 'POST', '/relay/register', {
    body: { deviceId: dev.deviceId, publicKey: dev.publicKeyB64, room: 'room-a' },
  });
  assert.strictEqual(noToken.status, 401);
  assert.strictEqual(noToken.body.ok, false);

  const badToken = await h.enroll(dev, 'room-a', 'wrong-admin-token');
  assert.strictEqual(badToken.status, 401);

  const urlToken = await httpJson(h.port, 'POST', `/relay/register?token=${encodeURIComponent(TEST_TOKEN)}`, {
    token: TEST_TOKEN,
    body: { deviceId: dev.deviceId, publicKey: dev.publicKeyB64, room: 'room-a' },
  });
  assert.strictEqual(urlToken.status, 400);
  assert.strictEqual(urlToken.body.code, 'token_in_url_forbidden');

  const wrongType = await httpJson(h.port, 'POST', '/relay/register', {
    token: TEST_TOKEN,
    contentType: 'text/plain',
    rawBody: 'hello',
  });
  assert.strictEqual(wrongType.status, 415);

  const mismatch = await h.enroll({ ...dev, deviceId: '0'.repeat(16) }, 'room-a');
  assert.strictEqual(mismatch.status, 400);
  assert.strictEqual(mismatch.body.code, 'device_id_mismatch');

  const enrolled = await h.enrollOk(dev, 'room-a');
  assert.strictEqual(enrolled.alreadyEnrolled, false);
  const again = await h.enrollOk(dev, 'room-a');
  assert.strictEqual(again.alreadyEnrolled, true);
  const moved = await h.enroll(dev, 'room-b');
  assert.strictEqual(moved.status, 400);
  assert.strictEqual(moved.body.code, 'room_mismatch');

  const summaryNoToken = await httpJson(h.port, 'GET', '/relay/summary', {});
  assert.strictEqual(summaryNoToken.status, 401);
  const summaryRes = await httpJson(h.port, 'GET', '/relay/summary', { token: TEST_TOKEN });
  assert.strictEqual(summaryRes.status, 200);
  assert.strictEqual(summaryRes.body.auth.success, 0);
  assert.strictEqual(summaryRes.raw.includes(TEST_TOKEN), false, 'summary must never leak admin token');
  assert.strictEqual(summaryRes.raw.includes(dev.publicKeyB64), false, 'summary must not expose enrolled keys');

  const health = await httpJson(h.port, 'GET', '/healthz', {});
  assert.strictEqual(health.status, 200);
  assert.strictEqual(health.body.protocol, 1);

  const authed = await h.connectAuthed(dev, 'room-a');
  assert.strictEqual(authed.register.room, 'room-a');
});

test('config pre-enrollment still works when the admin endpoint is disabled', async (t) => {
  const dev = makeDevice();
  const h = await createHarness(t, {
    adminToken: null,
    devices: [{ deviceId: dev.deviceId, publicKey: dev.publicKeyB64, room: 'room-pre', platform: 'test' }],
  });
  const post = await httpJson(h.port, 'POST', '/relay/register', {
    token: 'anything',
    body: { deviceId: dev.deviceId, publicKey: dev.publicKeyB64, room: 'room-pre' },
  });
  assert.strictEqual(post.status, 403);
  assert.strictEqual(post.body.code, 'ADMIN_DISABLED');
  const authed = await h.connectAuthed(dev, 'room-pre');
  assert.strictEqual(authed.auth.room, 'room-pre');
});

test('logs are redacted: payload text never reaches the log sink', async (t) => {
  const h = await createHarness(t);
  const alice = makeDevice();
  const bob = makeDevice();
  await h.enrollOk(alice, 'room-a');
  await h.enrollOk(bob, 'room-a');
  const a = (await h.connectAuthed(alice, 'room-a')).client;
  const b = (await h.connectAuthed(bob, 'room-a')).client;
  const secret = 'TOP_SECRET_TEXT_BODY_987654';
  a.send({
    type: 'send',
    room: 'room-a',
    toDeviceId: bob.deviceId,
    msg_id: 'log-1',
    payload: { kind: 'text', body: secret, text: secret },
  });
  await a.nextFrame((f) => f.type === 'ack' && f.msg_id === 'log-1');
  const deliver = await b.nextFrame((f) => f.type === 'deliver' && f.msg_id === 'log-1');
  assert.strictEqual(deliver.payload.body, secret);
  const dump = JSON.stringify(h.logs);
  assert.strictEqual(dump.includes(secret), false, 'payload text must not be logged');
  assert.strictEqual(h.logs.some((entry) => Object.prototype.hasOwnProperty.call(entry, 'payload')), false);
  assert.strictEqual(dump.includes('log-1'), true, 'routing metadata like msg_id is still observable');
  assert.strictEqual(dump.includes(TEST_TOKEN), false, 'admin token must not be logged');
});

test('connection limit rejects extra sockets before auth', async (t) => {
  const h = await createHarness(t, { limits: { maxConnections: 1, maxConnectionsPerIp: 2 } });
  const first = await h.connectRaw();
  const second = await h.connectRaw();
  const closed = await second.waitClose();
  assert.strictEqual(closed.code, 1013);
  assert.strictEqual(first.closeInfo, null);
});
