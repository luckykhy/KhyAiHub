'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  normalizeScreenStart,
  adaptScreenProfile,
  createDeviceScreenStreamService,
} = require('../../src/services/crossPlatform/ws/deviceScreenStreamService');
const {
  FRAME_TYPES, BINARY_FRAME, encodeBinaryFrame, LIMITS,
} = require('@khy/core/contracts');

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('normalizeScreenStart clamps profiles to contract limits', () => {
  const mjpeg = normalizeScreenStart({ format: 'mjpeg', fps: 999, quality: 1, bitrate: 99999999, width: 3840, height: 2160 });
  assert.equal(mjpeg.format, 'mjpeg');
  assert.equal(mjpeg.fps, LIMITS.SCREEN_MAX_FPS);
  assert.equal(mjpeg.quality, LIMITS.SCREEN_MIN_QUALITY);
  assert.equal(mjpeg.bitrate, LIMITS.SCREEN_MAX_BITRATE);
  assert.ok(Math.max(mjpeg.width, mjpeg.height) <= LIMITS.SCREEN_MAX_LONG_SIDE);
  const h264 = normalizeScreenStart({ format: 'H264', fps: 99 });
  assert.equal(h264.format, 'h264');
  assert.equal(h264.fps, Math.min(LIMITS.SCREEN_MAX_FPS, LIMITS.SCREEN_H264_MAX_FPS));
  const fallback = normalizeScreenStart({});
  assert.equal(fallback.format, 'mjpeg');
  assert.equal(fallback.fps, LIMITS.SCREEN_DEFAULT_FPS);
  assert.equal(fallback.longSide, LIMITS.SCREEN_DEFAULT_LONG_SIDE);
});

test('adaptScreenProfile drops fps/quality under congestion and recovers when stable', () => {
  const base = normalizeScreenStart({ format: 'mjpeg', fps: 12, quality: 80 });
  const degraded = adaptScreenProfile(base, { dropped: 2, measuredFps: 20 });
  assert.ok(degraded.fps < base.fps);
  assert.ok(degraded.quality < base.quality);
  const recovered = adaptScreenProfile(degraded, { dropped: 0, measuredFps: 1, stable: true });
  assert.ok(recovered.fps > degraded.fps);
  assert.ok(recovered.quality > degraded.quality);
});

test('startSession sends screen:start and binary frames flow to subscribers + ack', async () => {
  const sent = [];
  const service = createDeviceScreenStreamService({
    now: () => 1_000_000,
    sendFrame: (deviceId, frame) => { sent.push({ deviceId, frame }); return true; },
  });
  const events = [];
  service.subscribe((e) => events.push(e));
  const res = service.startSession({ deviceId: 'dev1', format: 'mjpeg', fps: 10, viewerId: 'v1' });
  assert.equal(res.ok, true);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].frame.type, FRAME_TYPES.SCREEN_START);
  assert.equal(sent[0].frame.session_id, res.session.sessionId);
  assert.equal(sent[0].frame.fps, 10);

  const frame = encodeBinaryFrame(BINARY_FRAME.KINDS.SCREEN_MJPEG, 1, 123, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  assert.equal(service.handleBinaryFrame({ deviceId: 'dev1' }, frame), true);
  const frameEvent = events.find((e) => e.type === 'frame');
  assert.ok(frameEvent);
  assert.equal(frameEvent.kind, BINARY_FRAME.KINDS.SCREEN_MJPEG);
  assert.equal(frameEvent.seq, 1);
  assert.deepEqual([...frameEvent.payload], [0xff, 0xd8, 0xff, 0xd9]);
  // duplicate seq dropped
  assert.equal(service.handleBinaryFrame({ deviceId: 'dev1' }, frame), false);
  // 1s elapsed -> ack sent to phone
  service.close();
});

test('screen:ack keepalive is sent at most once per second and latest frame is readable', async () => {
  let t = 5_000_000;
  const sent = [];
  const service = createDeviceScreenStreamService({
    now: () => t,
    sendFrame: (deviceId, frame) => { sent.push(frame); return true; },
  });
  const events = [];
  service.subscribe((e) => events.push(e));
  const started = service.startSession({ deviceId: 'devA', viewerId: 'viewer-1' });
  assert.equal(started.ok, true);
  const f1 = encodeBinaryFrame(BINARY_FRAME.KINDS.SCREEN_MJPEG, 1, t, Buffer.from([1, 2, 3]));
  const f2 = encodeBinaryFrame(BINARY_FRAME.KINDS.SCREEN_MJPEG, 2, t + 10, Buffer.from([4, 5]));
  service.handleBinaryFrame({ deviceId: 'devA' }, f1);
  // There is a subscriber above, so first frame triggers one ack.
  const acks1 = sent.filter((x) => x.type === FRAME_TYPES.SCREEN_ACK).length;
  assert.equal(acks1, 1);
  t += 100;
  service.handleBinaryFrame({ deviceId: 'devA' }, f2);
  assert.equal(sent.filter((x) => x.type === FRAME_TYPES.SCREEN_ACK).length, 1, 'ack rate-limited to 1/s');
  const latest = service.latestFrame({ deviceId: 'devA' });
  assert.equal(latest.frame.seq, 2);
  assert.equal(latest.frame.kind, BINARY_FRAME.KINDS.SCREEN_MJPEG);
  assert.equal(latest.frame.data_b64, Buffer.from([4, 5]).toString('base64'));
  service.close();
});

test('screen:state terminal transitions end the session and notify viewers', () => {
  const sent = [];
  const service = createDeviceScreenStreamService({ sendFrame: (d, f) => { sent.push(f); return true; } });
  const events = [];
  service.subscribe((e) => events.push(e));
  const started = service.startSession({ deviceId: 'devB', viewerId: 'v' });
  const sid = started.session.sessionId;
  service.handleFrame({ deviceId: 'devB' }, { type: FRAME_TYPES.SCREEN_STATE, session_id: sid, state: 'started', format: 'mjpeg', width: 720, height: 1280, fps: 10 });
  assert.ok(events.some((e) => e.type === 'state' && e.state === 'streaming'));
  service.handleFrame({ deviceId: 'devB' }, { type: FRAME_TYPES.SCREEN_STATE, session_id: sid, state: 'background', code: 'SCREEN_UNAVAILABLE', message: '切后台停止采集' });
  assert.equal(service.getSession({ deviceId: 'devB' }).state, 'stopped');
  assert.ok(events.some((e) => e.type === 'state' && e.state === 'stopped'));
  // 没有观看者的 session 在移除 viewer 后 idle 超时自动 stop
});

test('removing the last viewer schedules stop after idle window', async () => {
  const sent = [];
  const service = createDeviceScreenStreamService({
    sendFrame: (d, f) => { sent.push(f); return true; },
    sessionIdleMs: 40,
  });
  const started = service.startSession({ deviceId: 'devC', viewerId: 'v1' });
  const sid = started.session.sessionId;
  service.handleFrame({ deviceId: 'devC' }, { type: FRAME_TYPES.SCREEN_STATE, session_id: sid, state: 'started' });
  service.removeViewer({ deviceId: 'devC', sessionId: sid, viewerId: 'v1' });
  await wait(90);
  assert.ok(sent.some((f) => f.type === FRAME_TYPES.SCREEN_STOP && f.reason === 'no_viewer'));
});

test('startSession returns actionable error when phone not connected or disabled', () => {
  const offline = createDeviceScreenStreamService({ sendFrame: () => false });
  const r = offline.startSession({ deviceId: 'ghost' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'DEVICE_NOT_CONNECTED');
  const disabled = createDeviceScreenStreamService({ enabled: false, sendFrame: () => true });
  const r2 = disabled.startSession({ deviceId: 'dev' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'SCREEN_UNAVAILABLE');
});

test('admin handler routes status/latest and JSON frame fallback decodes base64', () => {
  const sent = [];
  const service = createDeviceScreenStreamService({ sendFrame: (d, f) => { sent.push(f); return true; } });
  const started = service.startSession({ deviceId: 'devD', viewerId: 'v' });
  const sid = started.session.sessionId;
  const jpeg = Buffer.from([9, 8, 7]);
  service.handleFrame({ deviceId: 'devD' }, {
    type: FRAME_TYPES.SCREEN_FRAME, session_id: sid, seq: 1, format: 'mjpeg',
    data_b64: jpeg.toString('base64'), timestamp: 1000,
  });
  const latest = service.handleAdmin({ method: 'GET', pathname: '/screen/latest', searchParams: new URLSearchParams({ deviceId: 'devD' }) });
  assert.equal(latest.status, 200);
  assert.equal(latest.body.ok, true);
  assert.equal(service.handleAdmin({ method: 'GET', pathname: '/screen/status', searchParams: new URLSearchParams() }).body.count, 1);
  const startedRes = service.handleAdmin({ method: 'POST', pathname: '/screen/start', body: { deviceId: 'devD', format: 'mjpeg' } });
  assert.equal(startedRes.status, 200);
  service.close();
});
