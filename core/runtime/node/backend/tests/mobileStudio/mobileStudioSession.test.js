'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sessionMod = require('../../src/services/domain/workspace/mobileStudioSession');
const router = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');
const contract = require('@khy/core/contracts');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mobile-session-test-'));
}

test('single-writer lease, explicit handoff and expiry', () => {
  let now = 1000;
  const svc = sessionMod.createSessionLeaseService({ clock: () => now, ttlMs: 10000 });
  const a = svc.acquire({ sessionId: 'project:p1', holder: 'phone', projectId: 'p1' });
  assert.equal(a.holder, 'phone');
  assert.equal(a.projectId, 'p1');

  assert.throws(
    () => svc.acquire({ sessionId: 'project:p1', holder: 'pc' }),
    (err) => err.code === 'SESSION_LEASED'
  );

  const b = svc.handoff({ sessionId: 'project:p1', from: 'phone', to: 'pc' });
  assert.equal(b.holder, 'pc');
  assert.equal(b.handedOff, true);
  assert.notEqual(b.leaseId, a.leaseId);

  assert.throws(
    () => svc.handoff({ sessionId: 'project:p1', from: 'phone', to: 'phone' }),
    (err) => err.code === 'SESSION_LEASED'
  );

  now = 12000;
  assert.equal(svc.status('project:p1'), null);
  const c = svc.acquire({ sessionId: 'project:p1', holder: 'phone' });
  assert.equal(c.holder, 'phone');
});

test('PC-held lease blocks phone writes until explicit take-back', () => {
  const svc = sessionMod.createSessionLeaseService({ clock: () => 1000 });
  svc.acquire({ sessionId: 'project:p1', holder: 'phone', projectId: 'p1' });
  svc.handoff({ sessionId: 'project:p1', from: 'phone', to: 'pc' });
  assert.throws(
    () => sessionMod.assertPhoneWriteAllowed(svc, 'p1'),
    (err) => err.code === 'SESSION_LEASED'
  );
  svc.handoff({ sessionId: 'project:p1', from: 'pc', to: 'phone' });
  assert.doesNotThrow(() => sessionMod.assertPhoneWriteAllowed(svc, 'p1'));
  assert.doesNotThrow(() => sessionMod.assertPhoneWriteAllowed(null, 'p1'));
  assert.doesNotThrow(() => sessionMod.assertPhoneWriteAllowed(svc, 'other'));
});

test('lease survives restart when stateFile is set', () => {
  const root = tempDir();
  try {
    const file = path.join(root, 'sessions.json');
    const first = sessionMod.createSessionLeaseService({ stateFile: file, clock: () => 1000 });
    first.acquire({ sessionId: 's1', holder: 'phone' });
    const second = sessionMod.createSessionLeaseService({ stateFile: file, clock: () => 2000 });
    assert.equal(second.status('s1').holder, 'phone');
    assert.throws(
      () => second.acquire({ sessionId: 's1', holder: 'pc' }),
      (err) => err.code === 'SESSION_LEASED'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('dev:session lease and handoff frames via router', () => {
  router.resetForTest();
  try {
    const svc = sessionMod.createSessionLeaseService({ clock: () => 1000 });
    const installed = sessionMod.installSessionHandlers(router, { service: svc });
    const frames = [];
    const ctx = { deviceId: 'dev1', send: (f) => frames.push(f) };

    router.handle(ctx, {
      type: contract.FRAME_TYPES.DEV_SESSION_LEASE_REQUEST,
      msg_id: 'l1',
      session_id: 'project:p1',
      holder: 'phone',
      project_id: 'p1',
    });
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, contract.FRAME_TYPES.DEV_SESSION_LEASE_GRANT);
    assert.equal(frames[0].holder, 'phone');
    assert.equal(frames[0].reply_to, 'l1');
    assert.equal(frames[0].ok, true);

    frames.length = 0;
    router.handle(ctx, {
      type: contract.FRAME_TYPES.DEV_SESSION_HANDOFF,
      msg_id: 'h1',
      session_id: 'project:p1',
      from: 'phone',
      to: 'pc',
    });
    assert.equal(frames[0].type, contract.FRAME_TYPES.DEV_SESSION_HANDOFF);
    assert.equal(frames[0].holder, 'pc');
    assert.equal(frames[0].handed_off, true);

    frames.length = 0;
    router.handle(ctx, {
      type: contract.FRAME_TYPES.DEV_SESSION_LEASE_REQUEST,
      msg_id: 'l2',
      session_id: 'project:p1',
      holder: 'phone',
    });
    assert.equal(frames[0].type, 'error');
    assert.equal(frames[0].code, 'SESSION_LEASED');
    installed.unregister();
  } finally {
    router.resetForTest();
  }
});
