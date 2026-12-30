'use strict';

const crypto = require('node:crypto');
const assert = require('node:assert');
const test = require('node:test');
const p = require('./relayProtocol');

function edDevice() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  return {
    privateKey,
    publicKeyB64: der.toString('base64'),
    deviceId: p.deriveDeviceId(der),
  };
}

test('relay protocol constants and secrets', () => {
  assert.strictEqual(p.RELAY_DEFAULT_PORT, 8795);
  assert.strictEqual(p.RELAY_PROTOCOL_VERSION, 1);
  const expected = ['auth', 'auth:ok', 'auth:error', 'register', 'register:ok', 'send', 'deliver', 'ack', 'ping', 'pong', 'error'];
  assert.deepStrictEqual(Object.values(p.FRAME_TYPES).sort(), expected.sort());
  assert.ok(p.isValidRoom('room-a'));
  assert.ok(!p.isValidRoom(''));
  assert.ok(!p.isValidRoom('room with space'));
  assert.ok(p.isValidMsgId('m-1'));
  assert.ok(!p.isValidMsgId('bad\nid'));
});

test('Ed25519 device key derive and signature verification', () => {
  const dev = edDevice();
  const parsed = p.parseDevicePublicKey(dev.publicKeyB64);
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.alg, 'ed25519');
  assert.strictEqual(parsed.deviceId, dev.deviceId);
  assert.match(dev.deviceId, /^[0-9a-f]{16}$/);

  const ts = 1766500000000;
  const payload = p.authSigningPayload(dev.deviceId, ts);
  assert.strictEqual(payload, `${dev.deviceId}|${ts}`);
  const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), dev.privateKey).toString('base64');
  assert.strictEqual(p.verifyDeviceSignature(parsed, dev.deviceId, ts, sig), true);
  assert.strictEqual(p.verifyDeviceSignature(parsed, dev.deviceId, ts + 1, sig), false);
  const tampered = Buffer.from(sig, 'base64');
  tampered[0] ^= 0xff;
  assert.strictEqual(p.verifyDeviceSignature(parsed, dev.deviceId, ts, tampered.toString('base64')), false);
});

test('EC P-256 device keys remain compatible with device-link identity', () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const deviceId = p.deriveDeviceId(der);
  const parsed = p.parseDevicePublicKey(der.toString('base64'));
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.alg, 'ec-p256');
  const ts = Date.now();
  const sig = crypto
    .sign('sha256', Buffer.from(p.authSigningPayload(deviceId, ts), 'utf8'), { key: privateKey, dsaEncoding: 'der' })
    .toString('base64');
  assert.strictEqual(p.verifyDeviceSignature(parsed, deviceId, ts, sig), true);
});

test('auth frame validation rejects shared-token fallback and malformed frames', () => {
  const dev = edDevice();
  const base = {
    type: 'auth',
    deviceId: dev.deviceId,
    publicKey: dev.publicKeyB64,
    ts: Date.now(),
    sig: 'AAAA',
    room: 'room-a',
  };
  assert.strictEqual(p.validateAuthFrame(base).ok, true);
  const token = p.validateAuthFrame({ ...base, token: 'shared-room-token' });
  assert.strictEqual(token.ok, false);
  assert.strictEqual(token.code, 'token_auth_disabled');
  assert.strictEqual(p.validateAuthFrame({ ...base, protocol: 99 }).code, 'protocol_mismatch');
  assert.strictEqual(p.validateAuthFrame({ ...base, room: 'bad room' }).code, 'room_mismatch');
  assert.strictEqual(p.validateAuthFrame({ ...base, sig: '' }).ok, false);
});

test('register/send/ack validators carry the offline queue field contract', () => {
  const reg = p.validateRegisterFrame({ type: 'register', room: 'room-a', deviceId: 'a'.repeat(16) });
  assert.strictEqual(reg.ok, true);
  assert.strictEqual(reg.value.room, 'room-a');

  const payload = { kind: 'text', body: 'hello' };
  const send = p.validateSendFrame({
    type: 'send',
    room: 'room-a',
    toDeviceId: 'b'.repeat(16),
    msg_id: 'msg-1',
    payload,
  }, { maxMessageBytes: 1024 });
  assert.strictEqual(send.ok, true);
  assert.strictEqual(send.value.toDeviceId, 'b'.repeat(16));
  assert.strictEqual(send.value.payloadBytes, Buffer.byteLength(JSON.stringify(payload), 'utf8'));

  assert.strictEqual(
    p.validateSendFrame({ type: 'send', toDeviceId: 'b', msg_id: 'm', payload: { a: '1234567890' } }, { maxMessageBytes: 4 }).code,
    'PAYLOAD_TOO_LARGE',
  );
  assert.strictEqual(
    p.validateSendFrame({ type: 'send', toDeviceId: 'b', msg_id: 'm', payload: 1n }).code,
    'INVALID_FRAME',
  );
  assert.strictEqual(p.validateSendFrame({ type: 'send', toDeviceId: 'b', payload: {} }).code, 'INVALID_FRAME');

  const ack = p.validateAckFrame({ type: 'ack', msg_id: 'msg-1', seq: 3, room: 'room-a' });
  assert.strictEqual(ack.ok, true);
  assert.strictEqual(p.validateAckFrame({ type: 'ack', msg_id: 'msg-1', seq: 0 }).ok, false);

  const deliver = p.validateDeliverFrame({
    type: 'deliver',
    seq: 1,
    room: 'room-a',
    deviceId: 'b'.repeat(16),
    fromDeviceId: 'a'.repeat(16),
    toDeviceId: 'b'.repeat(16),
    msg_id: 'm-1',
    payload,
  });
  assert.strictEqual(deliver.ok, true);
  assert.strictEqual(deliver.value.seq, 1);
});

test('makeErrorFrame only keeps safe routing metadata', () => {
  const frame = p.makeErrorFrame('X', 'bad', {
    reply_to: 'm1',
    msg_id: 'm1',
    payload: { body: 'secret text' },
    text: 'secret text',
  });
  assert.strictEqual(frame.type, 'error');
  assert.strictEqual(frame.reply_to, 'm1');
  assert.strictEqual(frame.msg_id, 'm1');
  assert.strictEqual('payload' in frame, false);
  assert.strictEqual('text' in frame, false);
});
