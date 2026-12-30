'use strict';

const test = require('node:test');
const assert = require('node:assert');
const {
  validateRemoteInput,
  createDeviceRemoteControlService,
} = require('../../src/services/crossPlatform/ws/deviceRemoteControlService');
const { FRAME_TYPES } = require('@khy/core/contracts');

function makeService(extra = {}) {
  const sent = [];
  let nowMs = 100_000;
  const service = createDeviceRemoteControlService({
    enabled: true,
    now: () => nowMs,
    sendFrame: (deviceId, frame) => { sent.push({ deviceId, frame }); return true; },
    ...extra,
  });
  return {
    service,
    sent,
    advance(ms) { nowMs += ms; },
    setNow(v) { nowMs = v; },
  };
}

test('validateRemoteInput normalizes all supported kinds and rejects bad shapes', () => {
  assert.deepEqual(validateRemoteInput({ kind: 'tap', x: 0.5, y: 0.25 }).input, { kind: 'tap', x: 0.5, y: 0.25 });
  assert.equal(validateRemoteInput({ kind: 'tap', x: 1.5, y: 0.2 }).ok, false);
  assert.equal(validateRemoteInput({ kind: 'swipe', x: 0, y: 0, x2: 1, y2: 1 }).input.duration_ms, 300);
  assert.equal(validateRemoteInput({ kind: 'scroll', x: 0.5, y: 0.5, delta_y: 3 }).input.delta_y, 3);
  assert.equal(validateRemoteInput({ kind: 'text', text: '' }).ok, false);
  assert.equal(validateRemoteInput({ kind: 'text', text: 'hi' }).input.text, 'hi');
  assert.equal(validateRemoteInput({ kind: 'key', key: 'back' }).input.key, 'back');
  assert.equal(validateRemoteInput({ kind: 'key', key: 'rm_rf' }).ok, false);
  assert.equal(validateRemoteInput({ kind: 'wat' }).code, 'CONTROL_BAD_INPUT');
});

test('control start requires operator role and explicit enablement', () => {
  const disabled = makeService({ enabled: false });
  const r0 = disabled.service.startControl({ deviceId: 'd1', role: 'operator' });
  assert.equal(r0.ok, false);
  assert.equal(r0.code, 'CONTROL_DISABLED');
  const { service } = makeService();
  const viewer = service.startControl({ deviceId: 'd1', role: 'viewer' });
  assert.equal(viewer.ok, false);
  assert.equal(viewer.code, 'CONTROL_FORBIDDEN');
  const ok = service.startControl({ deviceId: 'd1', role: 'operator' });
  assert.equal(ok.ok, true);
  assert.equal(ok.session.role, 'operator');
});

test('start/stop send frames and state transitions track phone replies', () => {
  const { service, sent } = makeService();
  const started = service.startControl({ deviceId: 'd1', role: 'operator' });
  assert.equal(sent[0].frame.type, FRAME_TYPES.REMOTE_CONTROL_START);
  assert.equal(sent[0].frame.role, 'operator');
  service.handleFrame({ deviceId: 'd1' }, { type: FRAME_TYPES.REMOTE_CONTROL_STATE, session_id: started.session.sessionId, state: 'active' });
  assert.equal(service.getSummary().active, 1);
  const stopped = service.stopControl({ deviceId: 'd1', sessionId: started.session.sessionId });
  assert.equal(stopped.stopped, true);
  assert.equal(sent[1].frame.type, FRAME_TYPES.REMOTE_CONTROL_STOP);
});

test('submitInput forwards validated frames, rate-limits and audits without raw text', () => {
  const { service, sent, advance } = makeService({ maxPerSec: 3 });
  const started = service.startControl({ deviceId: 'd2', role: 'operator' });
  const sid = started.session.sessionId;
  service.handleFrame({ deviceId: 'd2' }, { type: FRAME_TYPES.REMOTE_CONTROL_STATE, session_id: sid, state: 'active' });
  const tap = service.submitInput({ deviceId: 'd2', sessionId: sid, role: 'operator', kind: 'tap', x: 0.2, y: 0.8 });
  assert.equal(tap.ok, true);
  assert.equal(sent.at(-1).frame.type, FRAME_TYPES.REMOTE_INPUT);
  assert.equal(sent.at(-1).frame.x, 0.2);
  service.submitInput({ deviceId: 'd2', sessionId: sid, role: 'operator', kind: 'tap', x: 0.3, y: 0.8 });
  service.submitInput({ deviceId: 'd2', sessionId: sid, role: 'operator', kind: 'tap', x: 0.4, y: 0.8 });
  const limited = service.submitInput({ deviceId: 'd2', sessionId: sid, role: 'operator', kind: 'tap', x: 0.5, y: 0.8 });
  assert.equal(limited.ok, false);
  assert.equal(limited.code, 'CONTROL_RATE_LIMITED');
  advance(1100);
  const text = service.submitInput({ deviceId: 'd2', sessionId: sid, role: 'operator', kind: 'text', text: 'hello secret' });
  assert.equal(text.ok, true);
  const audit = service.getAudit(100);
  const textEntry = audit.entries.find((e) => e.kind === 'text' && e.ok === true);
  assert.ok(textEntry);
  assert.equal(textEntry.textLength, 12);
  assert.ok(textEntry.textHash && textEntry.textHash.length === 16);
  assert.equal(JSON.stringify(audit.entries).includes('hello secret'), false, 'audit must not store raw text');
});

test('viewer role cannot submit input and disconnected device ends session', () => {
  const { service } = makeService();
  const started = service.startControl({ deviceId: 'd3', role: 'operator' });
  const sid = started.session.sessionId;
  const denied = service.submitInput({ deviceId: 'd3', sessionId: sid, role: 'viewer', kind: 'tap', x: 0.1, y: 0.1 });
  assert.equal(denied.code, 'CONTROL_FORBIDDEN');
  service.onDeviceDisconnected('d3');
  assert.equal(service.getSummary().active, 0);
});

test('admin routes start/input/audit and input ack error recorded', () => {
  const { service, sent } = makeService();
  const started = service.handleAdmin({ method: 'POST', pathname: '/control/start', body: { deviceId: 'd4', role: 'operator' } });
  assert.equal(started.status, 200);
  const sid = started.body.session.sessionId;
  service.handleFrame({ deviceId: 'd4' }, { type: FRAME_TYPES.REMOTE_CONTROL_STATE, session_id: sid, state: 'active' });
  const input = service.handleAdmin({ method: 'POST', pathname: '/control/input', body: { deviceId: 'd4', sessionId: sid, role: 'operator', kind: 'back' } });
  assert.equal(input.status, 200);
  assert.equal(sent.at(-1).frame.kind, 'back');
  const inputSeq = input.body.seq;
  service.handleFrame({ deviceId: 'd4' }, { type: FRAME_TYPES.REMOTE_INPUT_ACK, session_id: sid, seq: inputSeq, ok: false, code: 'CONTROL_BAD_INPUT' });
  const audit = service.handleAdmin({ method: 'GET', pathname: '/control/audit', searchParams: new URLSearchParams({ limit: '20' }) });
  assert.equal(audit.status, 200);
  assert.ok(audit.body.entries.some((e) => e.kind === 'remote:input:ack' && e.ok === false));
  assert.equal(service.handleAdmin({ method: 'GET', pathname: '/control/state', searchParams: new URLSearchParams({ deviceId: 'd4' }) }).body.activeSession.role, 'operator');
});
