'use strict';

// Co-located unit test for amooInvokeContract.js.
//
// Pins guide §12.2/§12.11/§16.3–§16.4: request validation, canonical params
// hashing, response normalization, HTTP status mapping, HMAC approval tickets
// (one-time, params-bound, short TTL) and the in-memory approval broker + audit.

const test = require('node:test').test;
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const contract = require('./amooInvokeContract');

test('buildInvokeRequest fills defaults and keeps a caller-supplied id (idempotency key)', () => {
  const req = contract.buildInvokeRequest({
    id: 'req-demo-001',
    capability: 'device.system.torch',
    params: { state: 'on' },
    context: { session_id: 'sess-1' },
  });
  assert.equal(req.id, 'req-demo-001');
  assert.equal(req.capability, 'device.system.torch');
  assert.deepEqual(req.params, { state: 'on' });
  assert.deepEqual(req.context, { session_id: 'sess-1' });
  assert.equal(req.options.timeout_ms, 15000);
  assert.equal(req.options.dry_run, false);
  assert.equal(req.options.require_confirm, false);
  assert.equal(req.options.confirmed, false);
  assert.equal(req.options.stream, false);
  assert.equal(Object.isFrozen(req), true);
  assert.equal(Object.isFrozen(req.options), true);
});

test('buildInvokeRequest generates an id when absent and validates input', () => {
  const req = contract.buildInvokeRequest({ capability: 'geo.weather.current', params: { days: 3 } });
  assert.match(req.id, /^req-[a-z0-9]+-[0-9a-f]{8}$/);
  assert.equal(req.options.timeout_ms, 15000);

  assert.throws(
    () => contract.buildInvokeRequest({ capability: 'not a capability', params: {} }),
    (err) => err instanceof contract.ContractError && err.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () => contract.buildInvokeRequest({ capability: 'doc.docx', params: [] }),
    (err) => err instanceof contract.ContractError && err.code === 'INVALID_REQUEST',
  );
  assert.throws(
    () => contract.buildInvokeRequest({ capability: 'doc.docx', params: {}, options: { timeout_ms: -1 } }),
    (err) => err instanceof contract.ContractError && err.code === 'INVALID_REQUEST',
  );
});

test('canonical JSON is key-order independent and paramsHash is stable', () => {
  const a = { b: 2, a: { y: 1, x: [1, { d: 4, c: 3 }] } };
  const b = { a: { x: [1, { c: 3, d: 4 }], y: 1 }, b: 2 };
  assert.equal(contract.canonicalJson(a), contract.canonicalJson(b));
  assert.equal(contract.paramsHash(a), contract.paramsHash(b));
  assert.notEqual(contract.paramsHash(a), contract.paramsHash({ a: a.a, b: 3 }));
  assert.equal(contract.paramsHash(undefined), contract.paramsHash({}));
  assert.throws(
    () => contract.canonicalJson({ bad: Number.NaN }),
    (err) => err instanceof contract.ContractError && err.code === 'INVALID_REQUEST',
  );
});

test('normalizeResponse yields one shape for ok / error / malformed', () => {
  const ok = contract.normalizeResponse({
    id: 'r1',
    ok: true,
    result: { torch: 'on' },
    meta: { provider: 'amoo', latency_ms: 118 },
  });
  assert.deepEqual(ok, {
    id: 'r1',
    ok: true,
    result: { torch: 'on' },
    error: null,
    meta: { provider: 'amoo', latency_ms: 118 },
  });

  const denied = contract.normalizeResponse({
    id: 'r2',
    ok: false,
    error: { code: 'PERMISSION_DENIED', message: '缺少相机权限', hint: '请在系统设置中授予相机权限' },
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.code, 'PERMISSION_DENIED');
  assert.equal(denied.error.retryable, false);
  assert.equal(denied.error.hint, '请在系统设置中授予相机权限');

  const unknown = contract.normalizeResponse({ id: 'r3', ok: false, error: { code: 'WAT', message: 'boom' } });
  assert.equal(unknown.error.code, 'UPSTREAM_ERROR');
  assert.equal(unknown.error.upstreamCode, 'WAT');
  assert.equal(unknown.error.retryable, true);

  const garbage = contract.normalizeResponse('nope');
  assert.equal(garbage.ok, false);
  assert.equal(garbage.error.code, 'UPSTREAM_ERROR');
});

test('mapHttpStatus maps the guide error table onto unified codes', () => {
  assert.equal(contract.mapHttpStatus(200, { ok: true, id: 'r', result: 1 }).ok, true);
  assert.equal(contract.mapHttpStatus(200, { plain: true }).result.plain, true);
  assert.equal(contract.mapHttpStatus(400, {}).error.code, 'INVALID_REQUEST');
  assert.equal(contract.mapHttpStatus(401, {}).error.code, 'PERMISSION_DENIED');
  assert.equal(contract.mapHttpStatus(403, {}).error.code, 'PERMISSION_DENIED');
  assert.equal(contract.mapHttpStatus(409, {}).error.code, 'CONFIRM_REQUIRED');
  assert.equal(contract.mapHttpStatus(429, {}).error.code, 'RATE_LIMITED');
  assert.equal(contract.mapHttpStatus(503, {}).error.code, 'UNAVAILABLE');
  assert.equal(contract.mapHttpStatus(500, {}).error.code, 'UPSTREAM_ERROR');
  assert.equal(contract.mapHttpStatus(500, {}).error.retryable, true);
  const bodyHint = contract.mapHttpStatus(409, {
    ok: false,
    error: { code: 'CONFIRM_REQUIRED', message: '需用户确认', hint: '打车去虹桥站' },
  });
  assert.equal(bodyHint.error.code, 'CONFIRM_REQUIRED');
  assert.equal(bodyHint.error.hint, '打车去虹桥站');
});

test('approval ticket binds requestId + capability + params hash + expiry', () => {
  const secret = 'unit-test-secret';
  const now = 1_000_000;
  const ticket = contract.createApprovalTicket({
    secret,
    requestId: 'req-1',
    capability: 'svc.ride.hail',
    params: { to: '虹桥站', from: '公司' },
    ttlMs: 120000,
    now,
    tokenId: 'tok-1',
  });
  assert.equal(ticket.tokenId, 'tok-1');
  assert.equal(ticket.expiresAt, now + 120000);
  assert.match(ticket.token, /^tok-1\.[A-Za-z0-9_-]+$/);
  assert.equal(Object.isFrozen(ticket), true);

  // same params, different key order → still valid
  const valid = contract.verifyApprovalTicket(ticket, {
    secret,
    requestId: 'req-1',
    capability: 'svc.ride.hail',
    params: { from: '公司', to: '虹桥站' },
    now: now + 119999,
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.tokenId, 'tok-1');

  // expiry
  assert.equal(
    contract.verifyApprovalTicket(ticket, {
      secret, requestId: 'req-1', capability: 'svc.ride.hail', params: { to: '虹桥站', from: '公司' }, now: now + 120001,
    }).code,
    'TOKEN_EXPIRED',
  );
  // params tampered
  assert.equal(
    contract.verifyApprovalTicket(ticket, {
      secret, requestId: 'req-1', capability: 'svc.ride.hail', params: { to: '机场', from: '公司' }, now: now + 1,
    }).code,
    'PARAMS_MISMATCH',
  );
  // capability / request mismatch
  assert.equal(
    contract.verifyApprovalTicket(ticket, {
      secret, requestId: 'req-2', capability: 'svc.ride.hail', params: { to: '虹桥站', from: '公司' }, now: now + 1,
    }).code,
    'REQUEST_MISMATCH',
  );
  assert.equal(
    contract.verifyApprovalTicket(ticket, {
      secret, requestId: 'req-1', capability: 'svc.travel.ctrip', params: { to: '虹桥站', from: '公司' }, now: now + 1,
    }).code,
    'CAPABILITY_MISMATCH',
  );
  // tampered token / wrong secret / garbage never throw
  assert.equal(
    contract.verifyApprovalTicket({ ...ticket, token: `${ticket.token.slice(0, -1)}x` }, {
      secret, requestId: 'req-1', capability: 'svc.ride.hail', params: { to: '虹桥站', from: '公司' }, now: now + 1,
    }).code,
    'TOKEN_INVALID',
  );
  assert.equal(
    contract.verifyApprovalTicket(ticket, {
      secret: 'other-secret', requestId: 'req-1', capability: 'svc.ride.hail', params: { to: '虹桥站', from: '公司' }, now: now + 1,
    }).code,
    'TOKEN_INVALID',
  );
  assert.equal(contract.verifyApprovalTicket(null, null).code, 'TOKEN_INVALID');
});

test('approval broker enforces pending → approved → consumed and replay rejection', () => {
  let now = 2_000_000;
  const broker = contract.createApprovalBroker({
    secret: 'broker-secret',
    ttlMs: 120000,
    now: () => now,
    tokenIdFactory: () => 'tok-b1',
  });
  const created = broker.request({
    requestId: 'req-b1',
    capability: 'svc.ride.hail',
    params: { to: '虹桥站' },
    preview: '打车去虹桥站',
    risk: 'high',
  });
  assert.equal(created.ok, true);
  assert.equal(created.record.state, 'pending');
  assert.equal(broker.get('req-b1').paramsHash, contract.paramsHash({ to: '虹桥站' }));

  const approved = broker.approve('req-b1');
  assert.equal(approved.ok, true);
  assert.ok(approved.token.startsWith('tok-b1.'));
  assert.equal(broker.get('req-b1').state, 'approved');

  // duplicate request id rejected
  const dup = broker.request({ requestId: 'req-b1', capability: 'svc.ride.hail', params: {} });
  assert.equal(dup.ok, false);

  const consumed = broker.consume({
    requestId: 'req-b1',
    capability: 'svc.ride.hail',
    params: { to: '虹桥站' },
    token: approved.token,
  });
  assert.equal(consumed.ok, true);
  assert.equal(consumed.tokenId, 'tok-b1');
  assert.equal(broker.get('req-b1').state, 'consumed');

  const replay = broker.consume({
    requestId: 'req-b1',
    capability: 'svc.ride.hail',
    params: { to: '虹桥站' },
    token: approved.token,
  });
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'TOKEN_REPLAYED');

  const decisions = broker.listAudit().map((a) => a.decision);
  assert.deepEqual(decisions, ['approved', 'consumed']);
  assert.equal(broker.listAudit()[0].tokenId, 'tok-b1');
});

test('approval broker rejects tampered params, deny and expiry', () => {
  let now = 3_000_000;
  const broker = contract.createApprovalBroker({
    secret: 'broker-secret-2',
    ttlMs: 1000,
    now: () => now,
    tokenIdFactory: () => 'tok-x',
  });

  // tampered params after approval
  broker.request({ requestId: 'req-t', capability: 'svc.alipay.deal', params: { amount: 10 }, risk: 'high' });
  const tokenT = broker.approve('req-t').token;
  const tampered = broker.consume({
    requestId: 'req-t',
    capability: 'svc.alipay.deal',
    params: { amount: 9999 },
    token: tokenT,
  });
  assert.equal(tampered.ok, false);
  assert.equal(tampered.code, 'PARAMS_MISMATCH');
  assert.equal(broker.get('req-t').state, 'approved');

  // deny
  broker.request({ requestId: 'req-d', capability: 'svc.ride.hail', params: {} });
  assert.deepEqual(broker.deny('req-d'), { ok: true });
  assert.equal(broker.get('req-d').state, 'denied');
  assert.equal(broker.consume({ requestId: 'req-d', token: 'tok-x.whatever' }).code, 'TOKEN_INVALID');

  // expiry
  broker.request({ requestId: 'req-e', capability: 'svc.ride.hail', params: {} });
  now += 1001;
  const expiredApprove = broker.approve('req-e');
  assert.equal(expiredApprove.ok, false);
  assert.equal(expiredApprove.code, 'TOKEN_EXPIRED');
  assert.equal(broker.get('req-e').state, 'expired');

  const decisions = broker.listAudit().map((a) => a.decision);
  assert.ok(decisions.includes('approved'));
  assert.ok(decisions.includes('denied'));
  assert.ok(decisions.includes('expired'));
});

test('broker accepts a Buffer secret and never leaks it in records', () => {
  const secret = crypto.randomBytes(32);
  const broker = contract.createApprovalBroker({ secret, now: () => 12345 });
  const res = broker.request({ requestId: 'req-buf', capability: 'device.system.torch', params: {} });
  assert.equal(res.ok, true);
  const view = JSON.stringify(broker.get('req-buf'));
  assert.equal(view.includes(secret.toString('hex')), false);
  assert.equal(view.includes(secret.toString('base64')), false);
});
