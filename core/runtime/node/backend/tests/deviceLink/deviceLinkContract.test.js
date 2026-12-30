'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const contract = require('@khy/core/contracts');
const defaults = require('../../src/constants/serviceDefaults');
const auth = require('../../src/services/crossPlatform/ws/deviceSignatureAuth');
const featureRouter = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');

const REPO_ROOT = path.resolve(__dirname, '../../../../../..');
const MOBILE_FIXTURE = path.join(
  REPO_ROOT,
  'delivery', 'channel', 'mobile', 'khy-os-client-app',
  'android', 'app', 'src', 'test', 'resources', 'device_identity_enroll_fixture.json',
);
const MOBILE_JVM_TEST = path.join(
  REPO_ROOT,
  'delivery', 'channel', 'mobile', 'khy-os-client-app',
  'android', 'app', 'src', 'test', 'java', 'com', 'khyos', 'khy_os_client', 'bridge',
  'DeviceIdentityEnrollPayloadTest.java',
);

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

test('帧类型与错误码：只有 enroll:ok，契约/字段表/帧类型表里都没有 enroll:error', () => {
  assert.equal(contract.FRAME_TYPES.ENROLL_OK, 'enroll:ok');
  assert.equal(contract.FRAME_TYPES.ENROLL_REQUEST, 'enroll:request');
  assert.equal(contract.FRAME_TYPES.ERROR, 'error');
  const everyType = [
    ...Object.keys(contract.FRAME_TYPES),
    ...Object.values(contract.FRAME_TYPES),
    ...Object.keys(contract.FIELD_TABLE),
  ].map((v) => String(v).toLowerCase());
  assert.equal(everyType.some((v) => v.includes('enroll:error')), false);
  assert.equal(Object.prototype.hasOwnProperty.call(contract.FIELD_TABLE, 'enroll:error'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(contract.ERROR_CODES, 'ENROLL_ERROR'), false);

  const requiredCodes = [
    'INVALID_JSON', 'VALIDATION_ERROR', 'INTERNAL', 'FEATURE_UNSUPPORTED', 'INVALID_STATE',
    'PAIR_WINDOW_CLOSED', 'PAIR_TICKET_INVALID', 'PAIR_TICKET_EXPIRED', 'SIGNATURE_INVALID',
    'ENCODING_MISMATCH', 'DEVICE_ID_MISMATCH', 'KEY_CONFLICT', 'SLOTS_FULL',
    'TRANSFER_FORBIDDEN', 'MANIFEST_TOO_LARGE', 'FILE_MANIFEST_PAGE_INVALID',
  ];
  for (const code of requiredCodes) {
    assert.equal(typeof contract.ERROR_CODES[code], 'string', `缺错误码 ${code}`);
    assert.equal(contract.ERROR_CODES[code], code);
  }
  assert.equal(contract.ERROR_CODES.INVALID_STATE, 'INVALID_STATE');
});

test('字段表与统一 error：error 带 msg_id/reply_to；enroll:ok 字段与协议一致', () => {
  assert.equal(contract.DEVICE_LINK_PROTOCOL_VERSION, 2);
  assert.deepEqual(contract.FIELD_TABLE.error.required, ['code', 'message']);
  assert.ok(contract.FIELD_TABLE.error.optional.includes('msg_id'));
  assert.ok(contract.FIELD_TABLE.error.optional.includes('reply_to'));
  assert.ok(contract.FIELD_TABLE['enroll:ok'].optional.includes('reply_to'));
  assert.ok(contract.FIELD_TABLE['enroll:ok'].optional.includes('msg_id'));
  assert.ok(contract.FIELD_TABLE['enroll:ok'].required.includes('userId'));
  assert.ok(contract.FIELD_TABLE['enroll:ok'].required.includes('registeredAt'));
  assert.ok(contract.FIELD_TABLE['enroll:ok'].required.includes('alreadyEnrolled'));
  assert.ok(contract.FIELD_TABLE['enroll:request'].required.includes('ticket'));
  assert.deepEqual(contract.IDEMPOTENCY, { KEY_FIELD: 'msg_id', CAPACITY: 4096, TTL_MS: 600000 });

  const frame = featureRouter.errorFrame({ msg_id: 'enroll-7' }, contract.ERROR_CODES.PAIR_TICKET_INVALID, '配对票据无效：请重新扫码');
  assert.equal(frame.type, 'error');
  assert.notEqual(frame.type, 'enroll:error');
  assert.equal(frame.protocol, contract.DEVICE_LINK_PROTOCOL_VERSION);
  assert.equal(frame.reply_to, 'enroll-7');
  assert.equal(typeof frame.msg_id, 'string');
  assert.ok(frame.msg_id.length > 0);
  assert.equal(frame.code, 'PAIR_TICKET_INVALID');
  assert.ok(frame.message.length > 0);
  assert.equal(typeof frame.timestamp, 'number');
});

test('上限/端口/发现字段与 serviceDefaults 对齐；公告白名单无 token/ticket', () => {
  assert.equal(contract.LIMITS.DISCOVERY_PORT, defaults.DISCOVERY_PORT);
  assert.equal(contract.LIMITS.DISCOVERY_PORT, 8794);
  assert.equal(contract.LIMITS.DISCOVERY_INTERVAL_MS, defaults.DISCOVERY_INTERVAL_MS);
  assert.equal(contract.LIMITS.DISCOVERY_TTL_MS, defaults.DISCOVERY_TTL_MS);
  assert.equal(contract.LIMITS.DISCOVERY_PROTOCOL, defaults.DISCOVERY_PROTOCOL);
  assert.equal(contract.LIMITS.PAIR_WINDOW_TTL_MS, defaults.PAIR_WINDOW_TTL);
  assert.equal(contract.LIMITS.REMOTE_HTTP_PORT, 9413);
  assert.equal(contract.LIMITS.REMOTE_TLS_PORT, defaults.REMOTE_TLS_DEFAULT_PORT);
  assert.equal(contract.LIMITS.MANIFEST_MAX_ENTRIES, defaults.MANIFEST_MAX_ENTRIES);
  assert.equal(contract.LIMITS.MANIFEST_MAX_BYTES, defaults.MANIFEST_MAX_BYTES);
  assert.equal(contract.LIMITS.MANIFEST_MAX_TOTAL_ENTRIES, defaults.MANIFEST_MAX_TOTAL_ENTRIES);
  assert.equal(contract.LIMITS.NOTIFICATION_MAX_ITEMS, defaults.NOTIFICATION_MAX_ITEMS);
  assert.equal(contract.LIMITS.NOTIFICATION_TEXT_MAX, defaults.NOTIFICATION_TEXT);
  assert.equal(defaults.DEVICE_LINK_DISCOVERY.PORT, 8794);

  const fields = contract.DISCOVERY_ANNOUNCEMENT_FIELDS;
  for (const required of ['apiBaseUrl', 'deviceLinkUrl', 'wssEndpoint', 'wssPort', 'certFingerprint', 'publicKey', 'publicKeyB64', 'protocol', 'deviceLinkProtocol', 'ttlMs']) {
    assert.ok(fields.includes(required), `公告白名单缺 ${required}`);
  }
  assert.equal(fields.some((f) => /token|ticket/i.test(f)), false);
  assert.equal(contract.DISCOVERY_TYPES.ANNOUNCEMENT, 'khy:discovery');
  assert.equal(contract.DISCOVERY_TYPES.PROBE, 'khy:discovery:probe');
});

test('enrollSigningPayload 向量：enroll|deviceId|ts|sha256hex(ticket)（大写哈希归一）', () => {
  const v = contract.ENROLL_SIGNING_VECTORS;
  const ticket = 'KHY-PAIR-2026-12-23-ABCD1234';
  const hash = sha256Hex(ticket);
  assert.equal(v.ticket, ticket);
  assert.equal(hash, v.ticketSha256Hex);
  assert.equal(hash, '0f42892f3ee583b4b5e8b72be0aa4d083551ea8f36197e899881df6e593fdf85');
  const payload = contract.enrollSigningPayload(v.deviceId, v.ts, hash);
  assert.equal(payload, v.payload);
  assert.equal(payload, `enroll|d8e32686bbefd39f|1766500000000|${hash}`);
  assert.equal(contract.enrollSigningPayload(v.deviceId, v.ts, hash.toUpperCase()), payload);
  assert.equal(payload.includes(ticket), false);
  assert.equal(payload.split('|').length, 4);
});

test('Node fixture 验签：与手机 Dart/Java 共用的 device_identity_enroll_fixture.json 一致', (t) => {
  if (!fs.existsSync(MOBILE_FIXTURE)) {
    t.skip('手机侧 fixture 尚未落地；跳过跨端向量校验');
    return;
  }
  if (fs.existsSync(MOBILE_JVM_TEST)) {
    const java = fs.readFileSync(MOBILE_JVM_TEST, 'utf8');
    assert.match(java, /enrollSigningPayload/);
    assert.match(java, /device_identity_enroll_fixture\.json/);
  }
  const fixture = JSON.parse(fs.readFileSync(MOBILE_FIXTURE, 'utf8'));
  assert.equal(sha256Hex(fixture.ticket), fixture.sha256HexTicket);
  assert.equal(
    contract.enrollSigningPayload(fixture.deviceId, fixture.ts, fixture.sha256HexTicket),
    fixture.payload,
  );
  assert.equal(fixture.payload.includes(fixture.ticket), false);

  const der = Buffer.from(fixture.publicKeySpkiBase64, 'base64');
  assert.equal(auth.deriveDeviceId(der), fixture.deviceId, 'deviceId = sha256(spkiDer)[0..8] hex');
  const key = crypto.createPublicKey({ key: der, format: 'der', type: 'spki' });
  const signature = Buffer.from(fixture.signatureBase64, 'base64');
  assert.equal(
    crypto.verify('sha256', Buffer.from(fixture.payload, 'utf8'), { key, dsaEncoding: 'der' }, signature),
    true,
    'Node 生成的 ECDSA P-256 DER 签名必须验过契约载荷',
  );
  assert.equal(
    crypto.verify(
      'sha256',
      Buffer.from(`enroll|0000000000000000|${fixture.ts}|${fixture.sha256HexTicket}`, 'utf8'),
      { key, dsaEncoding: 'der' },
      signature,
    ),
    false,
  );
});

test('两方向 file 向量：sender/receiver 角色、方向字段与帧类型一致', () => {
  const vectors = contract.FILE_FLOW_VECTORS;
  assert.deepEqual(Object.keys(vectors).sort(), ['pc2phone', 'phone2pc']);
  const types = new Set(Object.values(contract.FRAME_TYPES));
  for (const role of Object.values(contract.FILE_FRAME_ROLES)) {
    assert.ok(role === 'sender' || role === 'receiver');
  }
  for (const [name, vector] of Object.entries(vectors)) {
    assert.ok(contract.DIRECTIONS.PHONE_TO_PC === 'phone2pc');
    assert.ok(contract.DIRECTIONS.PC_TO_PHONE === 'pc2phone');
    assert.equal(vector.direction, name === 'phone2pc' ? 'phone2pc' : 'pc2phone');
    assert.equal(vector.manifest.type, contract.FRAME_TYPES.FILE_MANIFEST);
    assert.equal(vector.chunk.type, contract.FRAME_TYPES.FILE_CHUNK);
    assert.equal(vector.manifest.direction, vector.direction);
    assert.equal(vector.chunk.direction, vector.direction);
    assert.equal(vector.manifest.page, 1);
    assert.equal(vector.manifest.page_count, 1);
    assert.equal(vector.manifest.total_bytes, 5);
    assert.equal(vector.chunk.data_b64, 'aGVsbG8=');
    assert.equal(Buffer.from(vector.chunk.data_b64, 'base64').toString('utf8'), 'hello');
    for (const frameName of [...vector.senderFrames, ...vector.receiverFrames]) {
      assert.ok(types.has(frameName), `未知 file 帧类型 ${frameName}`);
    }
    for (const frameName of vector.senderFrames) {
      assert.equal(contract.FILE_FRAME_ROLES[frameName], 'sender');
    }
    for (const frameName of vector.receiverFrames) {
      assert.equal(contract.FILE_FRAME_ROLES[frameName], 'receiver');
    }
    assert.equal(contract.FILE_FRAME_ROLES['file:manifest'], 'sender');
    assert.equal(contract.FILE_FRAME_ROLES['file:chunk'], 'sender');
    assert.equal(contract.FILE_FRAME_ROLES['file:manifest:ack'], 'receiver');
    assert.equal(contract.FILE_FRAME_ROLES['file:accept'], 'receiver');
    assert.equal(contract.FILE_FRAME_ROLES['file:reject'], 'receiver');
    assert.equal(contract.FILE_FRAME_ROLES['file:ack'], 'receiver');
    assert.equal(contract.FILE_FRAME_ROLES['file:done'], 'receiver');
  }
  assert.notEqual(vectors.phone2pc.manifest.msg_id, vectors.pc2phone.manifest.msg_id);
  assert.notEqual(vectors.phone2pc.manifest.entries[0].path, vectors.pc2phone.manifest.entries[0].path);
});

test('normalizeClipboardText：CRLF/CR 归一 LF 并去掉末尾一个 LF', () => {
  assert.equal(contract.normalizeClipboardText('a\r\nb\r\n'), 'a\nb');
  assert.equal(contract.normalizeClipboardText('a\rb\r'), 'a\nb');
  assert.equal(contract.normalizeClipboardText('a\n\n'), 'a\n');
  assert.equal(contract.normalizeClipboardText('a\n'), 'a');
  assert.equal(contract.normalizeClipboardText(''), '');
  assert.equal(contract.normalizeClipboardText('中文\r\n第二行\n'), '中文\n第二行');
});
