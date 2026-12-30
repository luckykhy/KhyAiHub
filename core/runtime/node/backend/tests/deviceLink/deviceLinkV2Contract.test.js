'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  FRAME_TYPES, FIELD_TABLE, BINARY_FRAME, encodeBinaryFrame, parseBinaryFrame, ERROR_CODES, LIMITS,
} = require('@khy/core/contracts');

test('F-07..F-12 frame types are present in the shared contract table', () => {
  const expected = [
    'screen:start', 'screen:stop', 'screen:state', 'screen:frame', 'screen:ack',
    'remote:control:start', 'remote:control:stop', 'remote:control:state', 'remote:input', 'remote:input:ack',
    'terminal:subscribe', 'terminal:unsubscribe', 'terminal:output', 'terminal:state', 'terminal:input', 'terminal:interrupt',
    'desktop:start', 'desktop:stop', 'desktop:state', 'desktop:frame', 'desktop:input', 'desktop:input:ack',
    'data:query', 'data:result', 'data:clear', 'data:state',
  ];
  for (const type of expected) {
    assert.ok(Object.values(FRAME_TYPES).includes(type), `FRAME_TYPES missing ${type}`);
    assert.ok(FIELD_TABLE[type] && Array.isArray(FIELD_TABLE[type].required), `FIELD_TABLE missing ${type}`);
  }
  assert.ok(ERROR_CODES.SCREEN_UNAVAILABLE && ERROR_CODES.CONTROL_DISABLED && ERROR_CODES.DATA_PERMISSION_DENIED);
  assert.ok(LIMITS.SCREEN_DEFAULT_FPS === 10 && LIMITS.REMOTE_INPUT_MAX_PER_SEC === 60 && LIMITS.DESKTOP_DEFAULT_FPS === 5);
});

test('binary frame header round-trips kind/seq/timestamp/payload and rejects malformed input', () => {
  const payload = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
  const encoded = encodeBinaryFrame(BINARY_FRAME.KINDS.SCREEN_MJPEG, 42, 0x12345678, payload);
  assert.equal(encoded.length, BINARY_FRAME.HEADER_BYTES + payload.length);
  const parsed = parseBinaryFrame(encoded);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, BINARY_FRAME.KINDS.SCREEN_MJPEG);
  assert.equal(parsed.seq, 42);
  assert.equal(parsed.ts32, 0x12345678);
  assert.deepEqual([...parsed.payload], [...payload]);
  assert.equal(parseBinaryFrame(Buffer.from([1, 2, 3])).ok, false);
  const badMagic = Buffer.from(encoded);
  badMagic[0] = 0x58;
  assert.equal(parseBinaryFrame(badMagic).code, 'BINARY_FRAME_BAD_MAGIC');
  const badVer = Buffer.from(encoded);
  badVer[4] = 9;
  assert.equal(parseBinaryFrame(badVer).code, 'BINARY_FRAME_UNSUPPORTED_VERSION');
});
