'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const contract = require('@khy/core/contracts');
const svc = require('../../src/services/crossPlatform/ws/deviceDesktopMirrorService');
const featureRouter = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x10, 0x20, 0x30, 0x40, 0xff, 0xd9]);

function makeClock(start = 1700000000000) {
  let current = start;
  return {
    now: () => current,
    advance(ms) {
      current += Number(ms) || 0;
      return current;
    },
  };
}

function makeHarness(options = {}) {
  const clock = options.clock || makeClock();
  const frames = [];
  const binaries = [];
  const contextFrames = [];
  const notes = [];
  const service = svc.createDeviceDesktopMirrorService({
    enabled: options.enabled === true,
    allowInput: options.allowInput === true,
    now: clock.now,
    note: (kind, detail) => notes.push({ kind, detail }),
    sendFrame: (deviceId, frame) => {
      frames.push({ deviceId, frame });
      return options.sendFrameOk !== false;
    },
    sendBinary: (deviceId, buffer) => {
      binaries.push({ deviceId, buffer });
      return options.sendBinaryOk !== false;
    },
    autoTimers: false,
    ...(options.service || {}),
  });
  const deviceId = options.deviceId || 'dev-aaaaaaaaaaaaaaaa';
  const context = {
    deviceId,
    send: (frame) => {
      contextFrames.push({ deviceId, frame });
      return true;
    },
  };
  return {
    service,
    clock,
    frames,
    binaries,
    contextFrames,
    notes,
    context,
    deviceId,
    call: (type, frame = {}, ctx = context) => service.handleFrame(ctx, { type, ...frame }),
    admin: (method, pathname, body = undefined, query = {}) => service.adminHandler({
      method,
      pathname,
      searchParams: new URLSearchParams(query),
      body,
    }),
  };
}

function startFrame(extra = {}) {
  return {
    type: contract.FRAME_TYPES.DESKTOP_START,
    session_id: 's1',
    msg_id: 'start-1',
    ...extra,
  };
}

function inputFrame(extra = {}) {
  return {
    type: contract.FRAME_TYPES.DESKTOP_INPUT,
    session_id: 's1',
    ...extra,
  };
}

test('disabled gate: default off rejects start/input on both phone frames and admin routes', () => {
  const h = makeHarness();
  // handleFrame start: unified error via context.send (sendFrame stub returns true here).
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1', msg_id: 'm1' });
  const errors = h.frames.map((f) => f.frame).filter((f) => f.type === contract.FRAME_TYPES.ERROR);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, contract.ERROR_CODES.DESKTOP_UNAVAILABLE);
  assert.equal(errors[0].reply_to, 'm1');
  assert.equal(h.service.getStatus().state, 'idle');
  assert.equal(h.service.getStatus().enabled, false);

  const start = h.admin('POST', '/desktop/start', { device_id: 'dev-a', session_id: 's1' });
  assert.equal(start.status, 403);
  assert.equal(start.body.ok, false);
  assert.equal(start.body.code, contract.ERROR_CODES.DESKTOP_UNAVAILABLE);
  assert.match(start.body.message, /未启用/);

  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'tap', x: 0.5, y: 0.5, seq: 1 }));
  const acks = h.frames.map((f) => f.frame).filter((f) => f.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK);
  assert.equal(acks.length, 1);
  assert.equal(acks[0].ok, false);
  assert.equal(acks[0].code, contract.ERROR_CODES.CONTROL_DISABLED);
  assert.equal(h.service.getStatus().sessions.length, 0);

  const frame = h.admin('POST', '/desktop/frame', { session_id: 's1', data_b64: JPEG.toString('base64') });
  assert.equal(frame.status, 403);
  assert.equal(frame.body.code, contract.ERROR_CODES.DESKTOP_UNAVAILABLE);
});

test('session start/stop state machine: phone and admin start, one active per device, bounded max sessions', () => {
  const h = makeHarness({ enabled: true, service: { maxSessions: 2 } });

  // Phone-initiated start: params clamped to contract caps, desktop:start + state sent.
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1', fps: 99, quality: 12, max_width: 4000, msg_id: 'start-phone' });
  const startFrames = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_START);
  assert.equal(startFrames.length, 1);
  assert.equal(startFrames[0].deviceId, h.deviceId);
  assert.equal(startFrames[0].frame.session_id, 's1');
  assert.equal(startFrames[0].frame.fps, contract.LIMITS.DESKTOP_MAX_FPS);
  assert.equal(startFrames[0].frame.quality, 30);
  assert.equal(startFrames[0].frame.max_width, contract.LIMITS.DESKTOP_MAX_LONG_SIDE);
  const pendingState = h.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STATE && f.frame.state === 'pending');
  assert.ok(pendingState);
  assert.equal(pendingState.frame.reason, 'awaiting_desktop');

  let status = h.admin('GET', '/desktop/status');
  assert.equal(status.status, 200);
  assert.equal(status.body.ok, true);
  assert.equal(status.body.state, 'pending');
  assert.equal(status.body.reason, 'awaiting_desktop');
  assert.equal(status.body.activeCount, 1);
  assert.equal(status.body.session.session_id, 's1');
  assert.equal(status.body.sessions.length, 1);

  // Same session id is idempotent; a different session id on the same device is busy.
  const again = h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  assert.equal(again, true);
  assert.equal(h.service.getStatus().sessions.length, 1);
  assert.equal(h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_START).length, 1);

  const conflict = h.admin('POST', '/desktop/start', { device_id: h.deviceId, session_id: 's-other' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, contract.ERROR_CODES.SCREEN_BUSY);

  // Admin start for a second device succeeds (bounded by maxSessions=2).
  const second = h.admin('POST', '/desktop/start', { device_id: 'dev-bbbbbbbbbbbbbbbb', session_id: 's2', fps: 7 });
  assert.equal(second.status, 200);
  assert.equal(second.body.ok, true);
  assert.equal(second.body.session.session_id, 's2');
  const s2Start = h.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_START && f.deviceId === 'dev-bbbbbbbbbbbbbbbb');
  assert.ok(s2Start);
  assert.equal(s2Start.frame.session_id, 's2');
  assert.equal(s2Start.frame.fps, 7);

  // Third device hits the max-session bound.
  const third = h.admin('POST', '/desktop/start', { device_id: 'dev-cccccccccccccccc', session_id: 's3' });
  assert.equal(third.status, 429);
  assert.equal(third.body.code, contract.ERROR_CODES.SCREEN_BUSY);

  // Phone stop ends session and sends desktop:stop + stopped state.
  const stop = h.call(contract.FRAME_TYPES.DESKTOP_STOP, { session_id: 's1', reason: 'phone_stop', msg_id: 'stop-1' });
  assert.equal(stop, true);
  const stopFrame = h.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STOP && f.frame.session_id === 's1');
  assert.ok(stopFrame);
  assert.equal(stopFrame.deviceId, h.deviceId);
  assert.equal(stopFrame.frame.reason, 'phone_stop');
  const stoppedState = h.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STATE && f.frame.state === 'stopped');
  assert.ok(stoppedState);
  assert.equal(stoppedState.frame.reason, 'phone_stop');

  status = h.admin('GET', '/desktop/status');
  assert.equal(status.body.activeCount, 1);
  assert.equal(status.body.sessions.find((s) => s.session_id === 's1').state, 'stopped');

  // After stop, same device may start again (admin path).
  const restart = h.admin('POST', '/desktop/start', { device_id: h.deviceId, session_id: 's1b', allow_input: true });
  assert.equal(restart.status, 200);
  assert.equal(restart.body.ok, true);
  assert.equal(restart.body.session.allow_input, true);
});

test('frame forwarding: binary KHYB kind 4, seq monotonic, JSON desktop:state metadata, size cap', () => {
  const maxBytes = contract.LIMITS.DESKTOP_MAX_FRAME_BYTES;
  const h = makeHarness({ enabled: true });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });

  // Base64 JSON frame -> binary KHYB kind 4 + metadata state.
  const first = h.admin('POST', '/desktop/frame', {
    session_id: 's1',
    seq: 1,
    data_b64: JPEG.toString('base64'),
    width: 640,
    height: 360,
    format: 'jpeg',
    timestamp: 1234567,
  });
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  assert.equal(first.body.seq, 1);
  assert.equal(first.body.delivered, true);
  assert.equal(first.body.state, 'active');
  assert.equal(h.binaries.length, 1);
  assert.equal(h.binaries[0].deviceId, h.deviceId);
  const parsed = contract.parseBinaryFrame(h.binaries[0].buffer);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.kind, contract.BINARY_FRAME.KINDS.DESKTOP_JPEG);
  assert.equal(parsed.kind, 4);
  assert.equal(parsed.seq, 1);
  assert.equal(parsed.ts32, 1234567);
  assert.deepEqual(Buffer.from(parsed.payload), JPEG);
  assert.equal(h.binaries[0].buffer.toString('ascii', 0, 4), 'KHYB');

  const activeState = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STATE && f.frame.state === 'active').pop();
  assert.ok(activeState);
  assert.equal(activeState.deviceId, h.deviceId);
  assert.equal(activeState.frame.seq, 1);
  assert.equal(activeState.frame.width, 640);
  assert.equal(activeState.frame.height, 360);
  assert.equal(activeState.frame.format, 'jpeg');
  assert.equal(activeState.frame.bytes, JPEG.length);
  assert.equal(activeState.frame.reason, 'streaming');

  let status = h.admin('GET', '/desktop/status');
  assert.equal(status.body.state, 'active');
  assert.equal(status.body.session.seq, 1);
  assert.equal(status.body.session.width, 640);
  assert.equal(status.body.session.height, 360);
  assert.equal(status.body.session.frames, 1);

  // Stale seq is rejected without forwarding.
  const stale = h.admin('POST', '/desktop/frame', { session_id: 's1', seq: 1, data_b64: JPEG.toString('base64') });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, contract.ERROR_CODES.INVALID_STATE);
  assert.equal(h.binaries.length, 1);

  // Monotonic jump and auto-increment when seq is omitted.
  const jump = h.admin('POST', '/desktop/frame', { session_id: 's1', seq: 3, data_b64: JPEG.toString('base64') });
  assert.equal(jump.status, 200);
  assert.equal(jump.body.seq, 3);
  const auto = h.admin('POST', '/desktop/frame', { session_id: 's1', data_b64: JPEG.toString('base64') });
  assert.equal(auto.status, 200);
  assert.equal(auto.body.seq, 4);
  const seqs = h.binaries.map((b) => contract.parseBinaryFrame(b.buffer).seq);
  assert.deepEqual(seqs, [1, 3, 4]);

  // Raw binary body with query params is also accepted.
  const binaryBody = h.admin('POST', '/desktop/frame', JPEG, { session_id: 's1', seq: '5', width: '800', height: '600' });
  assert.equal(binaryBody.status, 200);
  assert.equal(binaryBody.body.seq, 5);
  assert.equal(h.binaries.length, 4);
  assert.deepEqual(Buffer.from(contract.parseBinaryFrame(h.binaries[3].buffer).payload), JPEG);

  // Size cap: base64 body and raw binary body both rejected at > DESKTOP_MAX_FRAME_BYTES.
  const tooBig = Buffer.alloc(maxBytes + 1, 0x41);
  const bigB64 = h.admin('POST', '/desktop/frame', { session_id: 's1', seq: 6, data_b64: tooBig.toString('base64') });
  assert.equal(bigB64.status, 413);
  assert.equal(bigB64.body.code, contract.ERROR_CODES.SCREEN_FRAME_TOO_LARGE);
  assert.equal(bigB64.body.limit, maxBytes);
  assert.equal(h.binaries.length, 4);
  const bigBinary = h.admin('POST', '/desktop/frame', tooBig, { session_id: 's1', seq: '7' });
  assert.equal(bigBinary.status, 413);
  assert.equal(bigBinary.body.code, contract.ERROR_CODES.SCREEN_FRAME_TOO_LARGE);
  assert.equal(h.binaries.length, 4);

  // Malformed base64 / empty frame do not forward and do not throw.
  const badB64 = h.admin('POST', '/desktop/frame', { session_id: 's1', seq: 8, data_b64: '@@@not-base64@@@' });
  assert.equal(badB64.status, 400);
  const empty = h.admin('POST', '/desktop/frame', { session_id: 's1', seq: 8, data_b64: '' });
  assert.equal(empty.status, 400);
  const unknown = h.admin('POST', '/desktop/frame', { session_id: 'nope', data_b64: JPEG.toString('base64') });
  assert.equal(unknown.status, 404);

  // Binary send failure falls back to the existing JSON desktop:frame contract.
  const h2 = makeHarness({ enabled: true, sendBinaryOk: false });
  h2.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  const failed = h2.admin('POST', '/desktop/frame', { session_id: 's1', seq: 1, data_b64: JPEG.toString('base64') });
  assert.equal(failed.status, 200);
  assert.equal(failed.body.delivered, true);
  assert.equal(h2.service.getStatus().stats.binaryFailures, 1);
  assert.equal(h2.service.getStatus().stats.jsonFallbackSent, 1);
  const fallback = h2.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_FRAME);
  assert.ok(fallback, 'binary failure must emit a JSON desktop:frame');
  assert.equal(fallback.frame.data_b64, JPEG.toString('base64'));
  assert.equal(fallback.frame.seq, 1);
  assert.ok(h2.frames.some((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STATE && f.frame.seq === 1));
});

test('error state: admin stop with state=error reports error with explicit reason and allows restart', () => {
  const h = makeHarness({ enabled: true });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  const res = h.admin('POST', '/desktop/stop', {
    session_id: 's1',
    state: 'error',
    reason: 'capture_failed',
    code: contract.ERROR_CODES.DESKTOP_UNAVAILABLE,
    message: '桌面采集失败：请检查显示器与录屏权限',
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.stopped, true);
  assert.equal(res.body.session.state, 'error');
  assert.equal(res.body.session.reason, 'capture_failed');

  const stateFrame = h.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STATE && f.frame.state === 'error');
  assert.ok(stateFrame);
  assert.equal(stateFrame.frame.reason, 'capture_failed');
  assert.equal(stateFrame.frame.code, contract.ERROR_CODES.DESKTOP_UNAVAILABLE);
  const stopFrame = h.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STOP);
  assert.ok(stopFrame);
  assert.equal(stopFrame.frame.reason, 'capture_failed');

  const status = h.admin('GET', '/desktop/status');
  assert.equal(status.body.state, 'error');
  assert.equal(status.body.reason, 'capture_failed');

  const frame = h.admin('POST', '/desktop/frame', { session_id: 's1', data_b64: JPEG.toString('base64') });
  assert.equal(frame.status, 409);
  assert.equal(frame.body.code, contract.ERROR_CODES.INVALID_STATE);

  const restart = h.admin('POST', '/desktop/start', { device_id: h.deviceId, session_id: 's2' });
  assert.equal(restart.status, 200);
  assert.equal(restart.body.ok, true);
});

test('input gates: allowInput off, viewer role, session allow_input false, and missing session rejection', () => {
  // allowInput default off (service-level confirmation missing).
  const disabled = makeHarness({ enabled: true, allowInput: false });
  disabled.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  disabled.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'tap', x: 0.5, y: 0.5, seq: 1 }));
  let ack = disabled.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, false);
  assert.equal(ack.frame.code, contract.ERROR_CODES.CONTROL_FORBIDDEN);
  assert.equal(disabled.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' }).body.count, 0);

  // allowInput on but session role viewer -> forbidden; session allow_input false -> forbidden.
  const h = makeHarness({ enabled: true, allowInput: true });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 'sv', role: 'viewer', msg_id: 'start-v' });
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ session_id: 'sv', kind: 'tap', x: 0.2, y: 0.2, seq: 1 }));
  ack = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, false);
  assert.equal(ack.frame.code, contract.ERROR_CODES.CONTROL_FORBIDDEN);
  assert.match(ack.frame.message, /operator/);

  // Phone sends allow_input:false despite option allowInput:true -> denied.
  const h2 = makeHarness({ enabled: true, allowInput: true, deviceId: 'dev-other' });
  h2.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 'sn', role: 'operator', allow_input: false });
  h2.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ session_id: 'sn', kind: 'tap', x: 0.2, y: 0.2, seq: 1 }));
  ack = h2.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, false);
  assert.equal(ack.frame.code, contract.ERROR_CODES.CONTROL_FORBIDDEN);

  // Missing session -> NOT_FOUND ack; cross-device session -> FORBIDDEN ack.
  const h3 = makeHarness({ enabled: true, allowInput: true });
  h3.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ session_id: 'missing', kind: 'tap', x: 0.5, y: 0.5, seq: 1 }));
  ack = h3.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, false);
  assert.equal(ack.frame.code, contract.ERROR_CODES.NOT_FOUND);

  h3.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 'sd' }, h3.context);
  const otherContext = { deviceId: 'dev-intruder', send: () => true };
  h3.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ session_id: 'sd', kind: 'tap', x: 0.5, y: 0.5, seq: 1 }), otherContext);
  ack = h3.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, false);
  assert.equal(ack.frame.code, contract.ERROR_CODES.CONTROL_FORBIDDEN);
  assert.equal(h3.admin('GET', '/desktop/inputs', undefined, { session_id: 'sd' }).body.count, 0);

  // A stale/unknown session id on the same device must not touch the active session.
  h3.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ session_id: 'stale-old', kind: 'tap', x: 0.5, y: 0.5, seq: 1 }));
  ack = h3.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, false);
  assert.equal(ack.frame.code, contract.ERROR_CODES.NOT_FOUND);
  assert.equal(h3.admin('GET', '/desktop/inputs', undefined, { session_id: 'sd' }).body.count, 0);
});

test('input validation: kinds, normalized coords, text cap, key, scroll deltas; rejections never queue', () => {
  const h = makeHarness({ enabled: true, allowInput: true });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });

  const bad = [
    { kind: 'drag', seq: 1 },
    { kind: 'tap', x: 0.5, seq: 2 },
    { kind: 'tap', x: 1.5, y: 0.5, seq: 3 },
    { kind: 'move', x: -0.1, y: 0.5, seq: 4 },
    { kind: 'down', x: 'abc', y: 0.5, seq: 5 },
    { kind: 'click', x: 0.5, y: 0.5, button: 'side', seq: 6 },
    { kind: 'scroll', x: 0.5, y: 0.5, x2: 2, seq: 7 },
    { kind: 'text', text: '', seq: 8 },
    { kind: 'text', text: 'x'.repeat(contract.LIMITS.DESKTOP_MAX_TEXT + 1), seq: 9 },
    { kind: 'text', text: 'bad\u0000text', seq: 10 },
    { kind: 'key', key: '', seq: 11 },
    { kind: 'key', key: 'k'.repeat(65), seq: 12 },
    { kind: 'tap', x: 0.5, y: 0.5, seq: -1 },
  ];
  for (const raw of bad) {
    h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame(raw));
  }
  const acks = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK);
  assert.equal(acks.length, bad.length);
  for (const ack of acks) {
    assert.equal(ack.frame.ok, false, JSON.stringify(ack.frame));
    assert.equal(ack.frame.code, contract.ERROR_CODES.CONTROL_BAD_INPUT);
  }
  const listed = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' });
  assert.equal(listed.body.count, 0);
  assert.equal(h.service.getStatus().stats.inputsQueued, 0);
  assert.equal(h.service.getStatus().stats.inputsRejected, bad.length);

  // Valid boundary values: text exactly 2048 chars and valid coordinate endpoints.
  const maxText = '中'.repeat(contract.LIMITS.DESKTOP_MAX_TEXT);
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'text', text: maxText, seq: 20 }));
  let ack = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, true);
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'tap', x: 0, y: 1, seq: 21 }));
  ack = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, true);
  const listed2 = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' });
  assert.equal(listed2.body.count, 2);
  assert.equal(listed2.body.inputs[0].text.length, contract.LIMITS.DESKTOP_MAX_TEXT);
  assert.equal(listed2.body.inputs[1].x, 0);
  assert.equal(listed2.body.inputs[1].y, 1);
});

test('input queue + acks: seq ordering, after_seq filtering, desktop ack sends desktop:input:ack, audit has no raw text', () => {
  const h = makeHarness({ enabled: true, allowInput: true });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });

  const sends = [
    { kind: 'tap', x: 0.25, y: 0.75, seq: 1 },
    { kind: 'key', key: 'Enter', seq: 2 },
    { kind: 'text', text: '秘密文本 hello', seq: 3 },
    { kind: 'scroll', x: 0.5, y: 0.5, delta_y: -3, seq: 4 },
    { kind: 'back', seq: 5 },
    { kind: 'home', seq: 6 },
  ];
  for (const raw of sends) {
    h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame(raw));
  }
  const queuedAcks = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK && f.frame.queued === true);
  assert.equal(queuedAcks.length, sends.length);
  assert.deepEqual(queuedAcks.map((a) => a.frame.seq), [1, 2, 3, 4, 5, 6]);
  for (const a of queuedAcks) {
    assert.equal(a.frame.ok, true);
    assert.equal(a.frame.state, 'queued');
    assert.equal(a.deviceId, h.deviceId);
  }

  // Duplicate/old seq is rejected and never re-queued.
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'tap', x: 0.1, y: 0.1, seq: 2 }));
  let ack = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(ack.frame.ok, false);
  assert.equal(ack.frame.code, contract.ERROR_CODES.INVALID_STATE);

  const all = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' });
  assert.equal(all.status, 200);
  assert.equal(all.body.count, 6);
  assert.deepEqual(all.body.inputs.map((i) => i.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(all.body.inputs[1].key, 'enter');
  assert.equal(all.body.inputs[2].text, '秘密文本 hello');
  assert.equal(all.body.inputs[3].delta_y, -3);
  assert.equal(all.body.pending, 6);
  assert.equal(h.service.getStatus().session.last_input_seq, 6);

  const after3 = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1', after_seq: '3' });
  assert.deepEqual(after3.body.inputs.map((i) => i.seq), [4, 5, 6]);
  const limited = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1', after_seq: '0', limit: '2' });
  assert.deepEqual(limited.body.inputs.map((i) => i.seq), [1, 2]);

  // Desktop ack seq 2 -> applied ack to phone, removed from queue.
  const ack2 = h.admin('POST', '/desktop/input-ack', { session_id: 's1', seq: 2, ok: true });
  assert.equal(ack2.status, 200);
  assert.equal(ack2.body.ok, true);
  assert.equal(ack2.body.acked, true);
  const applied = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK && f.frame.state === 'applied').pop();
  assert.ok(applied);
  assert.equal(applied.frame.seq, 2);
  assert.equal(applied.frame.ok, true);
  assert.equal(applied.deviceId, h.deviceId);

  // Ack seq 3 failed -> failed ack; seq 5 before 4 still leaves queue sorted.
  const ack3 = h.admin('POST', '/desktop/input-ack', {
    session_id: 's1', seq: 3, ok: false, code: 'inject_failed', message: '键鼠注入失败：请确认桌面会话未锁屏',
  });
  assert.equal(ack3.body.acked, true);
  const failed = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK && f.frame.state === 'failed').pop();
  assert.ok(failed);
  assert.equal(failed.frame.seq, 3);
  assert.equal(failed.frame.ok, false);
  assert.equal(failed.frame.code, 'inject_failed');
  const ack5 = h.admin('POST', '/desktop/input-ack', { session_id: 's1', seq: 5, ok: true });
  assert.equal(ack5.body.acked, true);
  const remaining = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1', after_seq: '0' });
  assert.deepEqual(remaining.body.inputs.map((i) => i.seq), [6]);

  // Re-acking an already removed seq is idempotent (no duplicate phone ack).
  const acksBefore = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).length;
  const again = h.admin('POST', '/desktop/input-ack', { session_id: 's1', seq: 2, ok: true });
  assert.equal(again.status, 200);
  assert.equal(again.body.acked, false);
  assert.equal(h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).length, acksBefore);

  // Audit ring stores metadata/hash only, never the raw text.
  const audit = h.service.getAudit(100);
  assert.ok(audit.entries.some((e) => e.kind === 'text' && e.textLength === '秘密文本 hello'.length && e.textHash));
  assert.equal(JSON.stringify(audit).includes('秘密文本'), false);
  assert.equal(JSON.stringify(h.notes).includes('秘密文本'), false);
});

test('rate limit: >60 inputs per second rejected with CONTROL_RATE_LIMITED, resets after the window', () => {
  const clock = makeClock();
  const h = makeHarness({ enabled: true, allowInput: true, clock });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  for (let i = 1; i <= 60; i += 1) {
    h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'back', seq: i }));
  }
  let acks = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK);
  assert.equal(acks.filter((a) => a.frame.ok === true).length, 60);

  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'back', seq: 61 }));
  let last = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(last.frame.ok, false);
  assert.equal(last.frame.code, contract.ERROR_CODES.CONTROL_RATE_LIMITED);
  assert.equal(h.service.getStatus().stats.rateLimited, 1);
  assert.equal(h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' }).body.count, 60);

  clock.advance(1000);
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'back', seq: 61 }));
  last = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_INPUT_ACK).pop();
  assert.equal(last.frame.ok, true);
  assert.equal(h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' }).body.count, 61);
});

test('audit ring bounded at 500 entries and omits sensitive text', () => {
  const clock = makeClock();
  const h = makeHarness({ enabled: true, allowInput: true, clock });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  for (let i = 1; i <= 510; i += 1) {
    clock.advance(20);
    h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'back', seq: i }));
  }
  const audit = h.service.getAudit(1000);
  assert.ok(audit.total <= 500);
  assert.equal(audit.total, 500);
  assert.equal(audit.entries.length, 500);
  assert.equal(audit.entries[audit.entries.length - 1].kind, 'back');
  assert.equal(audit.entries[audit.entries.length - 1].seq, 510);
  // Oldest input entries evicted (start entry first, then early inputs).
  assert.equal(audit.entries.some((e) => e.seq === 1), false);
});

test('idle timeout: activity-aware stop after 30s without frames/inputs/polls; status does not reset timer', () => {
  const clock = makeClock();
  const h = makeHarness({ enabled: true, allowInput: true, clock, service: { idleStopMs: 30000 } });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });

  clock.advance(29000);
  assert.deepEqual(h.service.sweepIdle(), []);
  assert.equal(h.admin('GET', '/desktop/status').body.state, 'pending');
  // Status polls are not activity: past 30s since start it must stop.
  clock.advance(1500);
  assert.deepEqual(h.service.sweepIdle(), ['s1']);
  const idleStop = h.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STOP && f.frame.reason === 'idle_timeout');
  assert.ok(idleStop);
  const idleState = h.frames.find((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STATE && f.frame.state === 'stopped' && f.frame.reason === 'idle_timeout');
  assert.ok(idleState);
  assert.equal(h.admin('GET', '/desktop/status').body.state, 'stopped');
  assert.equal(h.admin('GET', '/desktop/status').body.reason, 'idle_timeout');
  assert.equal(h.service.getStatus().stats.idleStops, 1);

  // Frame activity resets the idle clock; inputs polling also counts as activity.
  const h2 = makeHarness({ enabled: true, allowInput: true, clock, deviceId: 'dev-frame', service: { idleStopMs: 30000 } });
  h2.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's2' });
  h2.admin('POST', '/desktop/frame', { session_id: 's2', seq: 1, data_b64: JPEG.toString('base64') });
  clock.advance(20000);
  h2.admin('POST', '/desktop/frame', { session_id: 's2', seq: 2, data_b64: JPEG.toString('base64') });
  clock.advance(20000);
  assert.deepEqual(h2.service.sweepIdle(), []);
  assert.equal(h2.admin('GET', '/desktop/status').body.state, 'active');
  // GET /desktop/inputs resets lastActivityAt.
  h2.admin('GET', '/desktop/inputs', undefined, { session_id: 's2' });
  clock.advance(20000);
  assert.deepEqual(h2.service.sweepIdle(), []);
  clock.advance(15000);
  assert.deepEqual(h2.service.sweepIdle(), ['s2']);

  // Phone input activity resets the idle clock too.
  const h3 = makeHarness({ enabled: true, allowInput: true, clock, deviceId: 'dev-input', service: { idleStopMs: 30000 } });
  h3.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's3' });
  clock.advance(20000);
  h3.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ session_id: 's3', kind: 'back', seq: 1 }));
  clock.advance(20000);
  assert.deepEqual(h3.service.sweepIdle(), []);
  clock.advance(11000);
  assert.deepEqual(h3.service.sweepIdle(), ['s3']);
});

test('relative touchpad input accepts deltas and coordinate-less clicks', () => {
  const h = makeHarness({ enabled: true, allowInput: true });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1', allow_input: true });
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({
    kind: 'move', mode: 'relative', source: 'touchpad', dx: 12, dy: -7, seq: 1,
  }));
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({
    kind: 'click', mode: 'relative', source: 'touchpad', button: 'right', seq: 2,
  }));
  const listed = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' });
  assert.equal(listed.body.count, 2);
  assert.equal(listed.body.inputs[0].mode, 'relative');
  assert.equal(listed.body.inputs[0].dx, 12);
  assert.equal(listed.body.inputs[0].dy, -7);
  assert.equal(listed.body.inputs[1].button, 'right');
});

test('frame ack updates render telemetry exposed in status', () => {
  const h = makeHarness({ enabled: true, allowInput: true });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  h.call(contract.FRAME_TYPES.DESKTOP_FRAME_ACK, {
    session_id: 's1',
    last_received_seq: 12,
    last_rendered_seq: 11,
    dropped: 1,
    rendered_fps: 14,
    input_rtt_ms: 63,
    transport: 'relay',
  });
  const session = h.service.getStatus().session;
  assert.equal(session.lastReceivedSeq, 12);
  assert.equal(session.lastRenderedSeq, 11);
  assert.equal(session.droppedFrames, 1);
  assert.equal(session.renderedFps, 14);
  assert.equal(session.inputRttMs, 63);
  assert.equal(session.transport, 'relay');
  assert.equal(h.service.getStatus().stats.frameAcks, 1);
});

test('desktop state metadata is throttled while media continues', () => {
  const clock = makeClock();
  const h = makeHarness({ enabled: true, clock });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  for (let seq = 1; seq <= 5; seq += 1) {
    const res = h.admin('POST', '/desktop/frame', {
      session_id: 's1', seq, data_b64: JPEG.toString('base64'), width: 1280, height: 720,
    });
    assert.equal(res.body.ok, true);
  }
  const stateFrames = h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STATE);
  assert.ok(stateFrames.length <= 2, `state frames should be throttled, got ${stateFrames.length}`);
  assert.equal(h.binaries.length, 5);
  clock.advance(contract.LIMITS.DESKTOP_STATE_INTERVAL_MS + 1);
  h.admin('POST', '/desktop/frame', {
    session_id: 's1', seq: 6, data_b64: JPEG.toString('base64'), width: 1280, height: 720,
  });
  assert.equal(h.frames.filter((f) => f.frame.type === contract.FRAME_TYPES.DESKTOP_STATE).length, stateFrames.length + 1);
});

test('backpressure drops media but never drops queued control input', () => {
  const h = makeHarness({
    enabled: true,
    allowInput: true,
    service: {
      getTransportHealth: () => ({ transport: 'relay', bufferedBytes: 1024 * 1024, binary: false }),
    },
  });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1', allow_input: true });
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'tap', x: 0.5, y: 0.5, seq: 1 }));
  const frame = h.admin('POST', '/desktop/frame', {
    session_id: 's1', seq: 1, data_b64: JPEG.toString('base64'), width: 1280, height: 720,
  });
  assert.equal(frame.body.ok, true);
  assert.equal(frame.body.dropped, true);
  assert.equal(frame.body.reason, 'control_pending');
  assert.equal(h.binaries.length, 0);
  assert.equal(h.service.getStatus().session.pendingInputs, 1);
  h.admin('POST', '/desktop/input-ack', { session_id: 's1', seq: 1, ok: true });
  const congested = h.admin('POST', '/desktop/frame', {
    session_id: 's1', seq: 1, data_b64: JPEG.toString('base64'), width: 1280, height: 720,
  });
  assert.equal(congested.body.dropped, true);
  assert.equal(congested.body.reason, 'backpressure');
  assert.equal(h.service.getStatus().stats.droppedFrames, 2);
});

test('registerDesktopHandlers: registers desktop:* frame handlers, unregisters only its own, and admin unknown paths return null', () => {
  const h = makeHarness({ enabled: true, allowInput: true });
  const registered = new Map();
  const router = {
    registerHandler: (type, fn) => { registered.set(type, fn); return true; },
    unregisterHandler: (type) => registered.delete(type),
    getHandler: (type) => registered.get(type) || null,
  };
  const unregister = svc.registerDesktopHandlers(router, h.service);
  for (const type of [
    contract.FRAME_TYPES.DESKTOP_START,
    contract.FRAME_TYPES.DESKTOP_STOP,
    contract.FRAME_TYPES.DESKTOP_INPUT,
    contract.FRAME_TYPES.DESKTOP_STATE,
    contract.FRAME_TYPES.DESKTOP_FRAME_ACK,
    contract.FRAME_TYPES.DESKTOP_INPUT_ACK,
  ]) {
    assert.equal(typeof registered.get(type), 'function', `${type} 应已注册`);
  }
  registered.get(contract.FRAME_TYPES.DESKTOP_START)(h.context, startFrame({ session_id: 's1' }));
  assert.equal(h.service.getStatus().state, 'pending');

  // Alternate argument order (service, router) is accepted.
  const registered2 = new Map();
  const router2 = {
    registerHandler: (type, fn) => { registered2.set(type, fn); return true; },
    unregisterHandler: (type) => registered2.delete(type),
    getHandler: (type) => registered2.get(type) || null,
  };
  const unregister2 = svc.registerDesktopHandlers(h.service, router2);
  assert.equal(registered2.size, 6);
  unregister2();
  assert.equal(registered2.size, 0);

  unregister();
  assert.equal(registered.size, 0);

  // Unknown admin path/method returns null; malformed requests fail-soft.
  assert.equal(h.service.adminHandler({ method: 'GET', pathname: '/nope' }), null);
  assert.equal(h.service.adminHandler({ method: 'POST', pathname: '/desktop/start', body: '{not-json' }).status, 400);
  assert.equal(h.service.adminHandler({ method: 'GET', pathname: '/desktop/inputs' }).status, 400);
  assert.equal(h.service.adminHandler({ method: 'POST', pathname: '/desktop/input-ack', body: { session_id: 'missing', seq: 1 } }).status, 404);
  assert.doesNotThrow(() => h.service.handleFrame(null, null));
  assert.doesNotThrow(() => h.service.handleFrame(h.context, { type: contract.FRAME_TYPES.DESKTOP_START, session_id: 'bad\u0000id' }));
  const direct = svc.createDesktopAdminHandler(h.service);
  assert.equal(direct({ method: 'GET', pathname: '/desktop/status' }).status, 200);
});

test('device disconnect stops active session and clears queued inputs', () => {
  const h = makeHarness({ enabled: true, allowInput: true });
  h.call(contract.FRAME_TYPES.DESKTOP_START, { session_id: 's1' });
  h.call(contract.FRAME_TYPES.DESKTOP_INPUT, inputFrame({ kind: 'tap', x: 0.5, y: 0.5, seq: 1 }));
  assert.equal(h.service.onDeviceDisconnected(h.deviceId), 's1');
  const status = h.admin('GET', '/desktop/status');
  assert.equal(status.body.state, 'stopped');
  assert.equal(status.body.reason, 'device_disconnected');
  assert.equal(status.body.session.pending_inputs, 0);
  const inputs = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' });
  assert.equal(inputs.body.count, 0);
});

test('feature router integration: registered handler routes desktop:frame frames', () => {
  featureRouter.resetForTest();
  const h = makeHarness({ enabled: true, allowInput: true });
  const unregister = svc.registerDesktopHandlers(featureRouter, h.service);
  try {
    const handled = featureRouter.handle(h.context, { ...startFrame({ session_id: 's1' }), msg_id: 'msg-1' });
    assert.equal(handled, true);
    assert.equal(h.service.getStatus().state, 'pending');
    featureRouter.handle(h.context, { ...inputFrame({ kind: 'tap', x: 0.3, y: 0.7, seq: 2 }), msg_id: 'msg-2' });
    const inputs = h.admin('GET', '/desktop/inputs', undefined, { session_id: 's1' });
    assert.equal(inputs.body.count, 1);
    assert.equal(inputs.body.inputs[0].seq, 2);
  } finally {
    unregister();
    featureRouter.resetForTest();
  }
});
