'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const contract = require('@khy/core/contracts');
const {
  createDeviceSensitiveDataService,
  sensitiveDataPolicy: policy,
} = require('../../src/services/crossPlatform/ws/deviceSensitiveDataService');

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
  const sent = [];
  const notes = [];
  const contextFrames = [];
  const service = createDeviceSensitiveDataService({
    enabled: options.enabled === true,
    now: clock.now,
    timeoutMs: options.timeoutMs || 1000,
    autoTimers: false,
    sendFrame: (deviceId, frame) => {
      sent.push({ deviceId, frame });
      if (options.sendOk === false) return false;
      return true;
    },
    note: (kind, detail) => notes.push({ kind, detail }),
  });
  const context = {
    deviceId: options.deviceId || 'dev-1',
    send: (frame) => {
      contextFrames.push(frame);
      return true;
    },
  };
  return { service, clock, sent, notes, context, contextFrames };
}

function queryFrameFor(sent, index = 0) {
  return sent[index].frame;
}

const ITEMS = {
  sms: [{ id: 1, address: '95588', body: '验证码 123456', sensitive: true, redacted: true }],
  contacts: [{ id: 2, display_name: 'Alice', number: '13800138000', sensitive: false }],
  calls: [{ id: 3, number: '13800138000', duration: 42, date: 1700000000000 }],
  calendar: [{ id: 4, title: '会议', dtstart: 1700000000000, calendar_name: '工作' }],
};

test('policy: limits/kinds/confirm mirror the Android and Dart mirrors', () => {
  assert.deepEqual(policy.KINDS, ['sms', 'contacts', 'calls', 'calendar']);
  assert.equal(policy.DEFAULT_ENABLED, false);
  assert.equal(policy.DEFAULT_LIMIT, 50);
  assert.equal(policy.MAX_LIMIT, 200);
  assert.equal(policy.permissionFor('sms'), 'android.permission.READ_SMS');
  assert.equal(policy.permissionFor('contacts'), 'android.permission.READ_CONTACTS');
  assert.equal(policy.permissionFor('calls'), 'android.permission.READ_CALL_LOG');
  assert.equal(policy.permissionFor('calendar'), 'android.permission.READ_CALENDAR');

  const ok = policy.validateQuery({ kind: 'sms' });
  assert.equal(ok.ok, true);
  assert.equal(ok.query.limit, 50);
  assert.equal(policy.validateQuery({ kind: 'sms', limit: 200 }).query.limit, 200);
  for (const bad of [0, 201, 1.5, 'abc']) {
    const result = policy.validateQuery({ kind: 'sms', limit: bad });
    assert.equal(result.ok, false, `limit=${bad}`);
    assert.equal(result.code, 'VALIDATION_ERROR');
    assert.equal(result.reason, 'limit_out_of_range');
  }
  assert.equal(policy.validateQuery({ kind: 'camera' }).code, 'DATA_KIND_UNSUPPORTED');
  assert.equal(policy.validateQuery({ kind: 'sms', since_ms: -1 }).reason, 'since_ms_invalid');
  assert.equal(policy.validateQuery({ kind: 'sms', search: 'a'.repeat(101) }).reason, 'search_too_long');
  assert.equal(policy.validateQuery({ kind: 'sms', package: 'com.bad pkg' }).reason, 'package_invalid');
  assert.equal(
    policy.validateQuery({ kind: 'sms', package: 'com.evil' }, { allowedPackages: ['com.ok'] }).reason,
    'package_not_allowed',
  );

  assert.equal(policy.validateClear('sms', true).ok, true);
  for (const bad of [undefined, false, 'true', 1]) {
    const result = policy.validateClear('sms', bad);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'confirm_required');
    assert.match(result.message, /不会删除系统短信/);
  }
  assert.equal(policy.validateClear('camera', true).code, 'DATA_KIND_UNSUPPORTED');
});

test('default off: service returns FEATURE_UNSUPPORTED and sends no frames', async () => {
  const h = makeHarness({ enabled: false });
  assert.equal(h.service.getSummary().enabled, false);
  assert.equal(h.service.getSummary().defaultEnabled, false);

  const query = await h.service.query('dev-1', { kind: 'sms' });
  assert.equal(query.ok, false);
  assert.equal(query.code, 'FEATURE_UNSUPPORTED');
  assert.match(query.message, /KHY_DEVICE_LINK_SENSITIVE_DATA=1/);
  assert.equal(h.sent.length, 0);

  const clear = await h.service.clear('dev-1', 'sms', true);
  assert.equal(clear.ok, false);
  assert.equal(clear.code, 'FEATURE_UNSUPPORTED');
  assert.equal(h.sent.length, 0);

  const state = await h.service.getState('dev-1', 'sms');
  assert.equal(state.ok, false);
  assert.equal(state.code, 'FEATURE_UNSUPPORTED');
  assert.equal(h.sent.length, 0);

  const admin = await h.service.adminHandler({
    method: 'POST',
    pathname: '/data/query',
    searchParams: new URLSearchParams(),
    body: { deviceId: 'dev-1', kind: 'sms' },
  });
  assert.equal(admin.status, 403);
  assert.equal(admin.body.code, 'FEATURE_UNSUPPORTED');

  // Phone replies while the PC feature is off get an explicit error frame.
  const handled = h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_RESULT,
    query_id: 'q-off',
    kind: 'sms',
    items: [],
    total: 0,
    permission: 'granted',
  });
  assert.equal(handled.ok, false);
  assert.equal(handled.code, 'FEATURE_UNSUPPORTED');
  assert.equal(h.contextFrames.length, 1);
  assert.equal(h.contextFrames[0].type, contract.FRAME_TYPES.ERROR);
  assert.equal(h.contextFrames[0].code, 'FEATURE_UNSUPPORTED');
});

test('frame roundtrip for all four kinds: data:query -> data:result', async () => {
  const h = makeHarness({ enabled: true });
  for (const kind of ['sms', 'contacts', 'calls', 'calendar']) {
    const pending = h.service.query('dev-1', { kind, limit: 3 });
    const frame = queryFrameFor(h.sent, h.sent.length - 1);
    assert.equal(frame.type, contract.FRAME_TYPES.DATA_QUERY);
    assert.equal(frame.protocol, contract.DEVICE_LINK_PROTOCOL_VERSION);
    assert.equal(frame.kind, kind);
    assert.equal(frame.limit, 3);
    assert.equal(frame.direction, contract.DIRECTIONS.PC_TO_PHONE);
    assert.equal(frame.source, 'pc');
    assert.equal(typeof frame.query_id, 'string');
    assert.ok(frame.query_id.length > 0);

    const resultFrame = {
      type: contract.FRAME_TYPES.DATA_RESULT,
      protocol: contract.DEVICE_LINK_PROTOCOL_VERSION,
      msg_id: `res-${kind}`,
      query_id: frame.query_id,
      kind,
      items: ITEMS[kind],
      total: 1,
      truncated: false,
      permission: 'granted',
      permission_granted: true,
    };
    const handled = h.service.handleFrame(h.context, resultFrame);
    assert.equal(handled.ok, true);
    assert.equal(handled.query_id, frame.query_id);
    assert.equal(handled.kind, kind);
    assert.deepEqual(handled.items, ITEMS[kind]);
    assert.equal(handled.total, 1);
    assert.equal(handled.truncated, false);
    assert.equal(handled.permission, 'granted');

    const result = await pending;
    assert.equal(result.ok, true);
    assert.equal(result.query_id, frame.query_id);
    assert.equal(result.kind, kind);
    assert.deepEqual(result.items, ITEMS[kind]);
    assert.equal(result.total, 1);
    assert.equal(result.truncated, false);
    assert.equal(result.permission, 'granted');
  }
  assert.equal(h.service.getSummary().stats.queriesSent, 4);
  assert.equal(h.service.getSummary().stats.resultsOk, 4);
  assert.equal(h.service.getSummary().pendingQueries, 0);
  assert.equal(h.service.getSummary().pending.total, 0);
});

test('permission denied error is surfaced and clears pending query', async () => {
  const h = makeHarness({ enabled: true });
  const pending = h.service.query('dev-1', { kind: 'contacts' });
  const frame = queryFrameFor(h.sent);
  const reply = {
    type: contract.FRAME_TYPES.DATA_RESULT,
    msg_id: 'r-denied',
    query_id: frame.query_id,
    kind: 'contacts',
    items: [],
    total: 0,
    truncated: false,
    permission: 'denied',
    permission_granted: false,
    code: 'DATA_PERMISSION_DENIED',
    message: '读取联系人失败：未授予 android.permission.READ_CONTACTS 权限（permission_denied）；'
      + '请在手机权限中心点击「授权」或到系统设置开启该权限后重试',
  };
  const handled = h.service.handleFrame(h.context, reply);
  assert.equal(handled.ok, false);
  assert.equal(handled.code, 'DATA_PERMISSION_DENIED');
  assert.equal(handled.permission, 'denied');
  assert.deepEqual(handled.items, []);

  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.code, 'DATA_PERMISSION_DENIED');
  assert.equal(result.kind, 'contacts');
  assert.match(result.message, /READ_CONTACTS/);
  assert.equal(h.service.getSummary().pendingQueries, 0);
  assert.equal(h.service.getSummary().stats.permissionDenied, 1);
  assert.equal(h.service.getSummary().stats.resultErrors, 1);
});

test('limit/kind/query_id validation happens before sending', async () => {
  const h = makeHarness({ enabled: true });
  const badLimit = await h.service.query('dev-1', { kind: 'sms', limit: 0 });
  assert.equal(badLimit.ok, false);
  assert.equal(badLimit.code, 'VALIDATION_ERROR');
  assert.match(badLimit.message, /1\.\.200/);
  assert.equal(h.sent.length, 0);

  const badLimitHigh = await h.service.query('dev-1', { kind: 'sms', limit: 201 });
  assert.equal(badLimitHigh.ok, false);
  assert.equal(badLimitHigh.code, 'VALIDATION_ERROR');
  assert.equal(h.sent.length, 0);

  const badKind = await h.service.query('dev-1', { kind: 'camera' });
  assert.equal(badKind.ok, false);
  assert.equal(badKind.code, 'DATA_KIND_UNSUPPORTED');
  assert.equal(h.sent.length, 0);

  const missingDevice = await h.service.query('', { kind: 'sms' });
  assert.equal(missingDevice.ok, false);
  assert.equal(missingDevice.reason, 'deviceId_missing');
  assert.equal(h.sent.length, 0);

  // Default limit 50 and max 200 are sent as-is.
  const pDefault = h.service.query('dev-1', { kind: 'calls' });
  assert.equal(queryFrameFor(h.sent, 0).limit, 50);
  h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_RESULT,
    msg_id: 'r-default',
    query_id: queryFrameFor(h.sent, 0).query_id,
    kind: 'calls',
    items: [],
    total: 0,
    permission: 'granted',
  });
  assert.equal((await pDefault).ok, true);

  const pMax = h.service.query('dev-1', { kind: 'calls', limit: 200, since_ms: 123, search: 'x', package: 'com.ok' });
  const maxFrame = queryFrameFor(h.sent, 1);
  assert.equal(maxFrame.limit, 200);
  assert.equal(maxFrame.since_ms, 123);
  assert.equal(maxFrame.search, 'x');
  assert.equal(maxFrame.package, 'com.ok');
  h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_RESULT,
    msg_id: 'r-max',
    query_id: maxFrame.query_id,
    kind: 'calls',
    items: [],
    total: 0,
    permission: 'granted',
  });
  assert.equal((await pMax).ok, true);

  // Invalid result responses resolve the waiting query with an error.
  const pBad = h.service.query('dev-1', { kind: 'sms' });
  const badFrame = queryFrameFor(h.sent, 2);
  const handledBad = h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_RESULT,
    msg_id: 'r-bad-items',
    query_id: badFrame.query_id,
    kind: 'sms',
    items: 'oops',
    total: 0,
    permission: 'granted',
  });
  assert.equal(handledBad.ok, false);
  assert.equal(handledBad.reason, 'items_not_array');
  assert.equal((await pBad).code, 'VALIDATION_ERROR');
});

test('clear requires explicit confirm; confirmed clear waits for state frame', async () => {
  const h = makeHarness({ enabled: true });
  const rejected = await h.service.clear('dev-1', 'sms', false);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'VALIDATION_ERROR');
  assert.equal(rejected.reason, 'confirm_required');
  assert.match(rejected.message, /confirm=true/);
  assert.equal(h.sent.length, 0);

  const adminRejected = await h.service.adminHandler({
    method: 'POST',
    pathname: '/data/clear',
    searchParams: new URLSearchParams(),
    body: { deviceId: 'dev-1', kind: 'sms' },
  });
  assert.equal(adminRejected.status, 400);
  assert.equal(adminRejected.body.reason, 'confirm_required');
  assert.equal(h.sent.length, 0);

  const pending = h.service.clear('dev-1', 'sms', true);
  const frame = queryFrameFor(h.sent);
  assert.equal(frame.type, contract.FRAME_TYPES.DATA_CLEAR);
  assert.equal(frame.kind, 'sms');
  assert.equal(frame.confirm, true);
  assert.equal(typeof frame.msg_id, 'string');

  h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_STATE,
    msg_id: 'state-clear-1',
    reply_to: frame.msg_id,
    kind: 'sms',
    permission: 'granted',
    permission_granted: true,
    enabled: true,
    item_count: 0,
    ok: true,
    cleared_count: 2,
    message: '已清除短信本机缓存：仅清理 App 本地缓存/镜像（2 项），未删除系统短信/联系人/通话记录/日历',
  });
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'sms');
  assert.equal(result.cleared, 2);
  assert.equal(result.state.permission, 'granted');
  assert.equal(h.service.getSummary().pendingClears, 0);
  assert.equal(h.service.getSummary().stats.clearsOk, 1);

  const failPending = h.service.clear('dev-1', 'contacts', true);
  const failFrame = queryFrameFor(h.sent, 1);
  h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_STATE,
    msg_id: 'state-clear-fail',
    reply_to: failFrame.msg_id,
    kind: 'contacts',
    permission: 'granted',
    permission_granted: true,
    enabled: true,
    item_count: 0,
    ok: false,
    code: 'DATA_CLEAR_FAILED',
    reason: 'io_error',
    message: '清除联系人本机缓存失败：缓存目录不可写（io_error）；请稍后重试',
  });
  const failed = await failPending;
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'DATA_CLEAR_FAILED');
  assert.equal(h.service.getSummary().stats.clearErrors, 1);
});

test('GET /data/state requests state and assembles all kinds', async () => {
  const h = makeHarness({ enabled: true });
  const handler = h.service.adminHandler;
  const pending = handler({
    method: 'GET',
    pathname: '/data/state',
    searchParams: new URLSearchParams({ deviceId: 'dev-1', kind: 'sms' }),
    body: undefined,
  });
  const frame = queryFrameFor(h.sent);
  assert.equal(frame.type, contract.FRAME_TYPES.DATA_STATE);
  assert.equal(frame.request, true);
  assert.equal(frame.kind, 'sms');
  h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_STATE,
    msg_id: 'state-sms',
    reply_to: frame.msg_id,
    kind: 'sms',
    permission: 'granted',
    permission_granted: true,
    enabled: true,
    item_count: 3,
  });
  const one = await pending;
  assert.equal(one.status, 200);
  assert.equal(one.body.ok, true);
  assert.equal(one.body.kinds.sms.permission, 'granted');
  assert.equal(one.body.kinds.sms.item_count, 3);

  const allPending = h.service.getState('dev-1');
  const allFrame = queryFrameFor(h.sent, 1);
  assert.equal(allFrame.type, contract.FRAME_TYPES.DATA_STATE);
  assert.equal(allFrame.kind, undefined);
  const kinds = ['sms', 'contacts', 'calls', 'calendar'];
  for (const [index, kind] of kinds.entries()) {
    h.service.handleFrame(h.context, {
      type: contract.FRAME_TYPES.DATA_STATE,
      msg_id: `state-${kind}`,
      reply_to: allFrame.msg_id,
      kind,
      permission: index === 0 ? 'granted' : 'denied',
      permission_granted: index === 0,
      enabled: index === 0,
      item_count: index,
    });
  }
  const all = await allPending;
  assert.equal(all.ok, true);
  assert.deepEqual(Object.keys(all.kinds).sort(), kinds.slice().sort());
  assert.equal(all.kinds.contacts.permission, 'denied');
  assert.equal(h.service.getSummary().pendingStates, 0);
});

test('pending query uses activity timeout and cleanup', async () => {
  const clock = makeClock();
  const h = makeHarness({ enabled: true, clock, timeoutMs: 1000 });
  const pending = h.service.query('dev-1', { kind: 'calls' });
  const frame = queryFrameFor(h.sent);

  clock.advance(800);
  // Any frame from the same device counts as activity and pushes the deadline.
  const touched = h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_STATE,
    msg_id: 'keepalive-state',
    kind: 'sms',
    permission: 'granted',
    permission_granted: true,
    enabled: true,
    item_count: 0,
  });
  assert.equal(touched.ok, true);

  clock.advance(800);
  assert.equal(h.service.sweepExpired(), 0);
  assert.equal(h.service.getSummary().pendingQueries, 1);

  clock.advance(300);
  assert.equal(h.service.sweepExpired(), 1);
  const result = await pending;
  assert.equal(result.ok, false);
  assert.equal(result.query_id, frame.query_id);
  assert.equal(result.code, 'INTERNAL');
  assert.equal(result.reason, 'timeout');
  assert.match(result.message, /timeout/);
  assert.equal(h.service.getSummary().pendingQueries, 0);
  assert.equal(h.service.getSummary().stats.timeouts, 1);

  // close() resolves every pending request and clears its timer/map.
  const second = h.service.query('dev-1', { kind: 'calendar' });
  h.service.close();
  const closed = await second;
  assert.equal(closed.ok, false);
  assert.equal(closed.reason, 'closed');
  assert.equal(h.service.getSummary().pending.total, 0);
});

test('getSummary never retains item payloads', async () => {
  const h = makeHarness({ enabled: true });
  const secret = { id: 9, address: '95588', body: 'secret-body-123456', sensitive: true };
  const pending = h.service.query('dev-1', { kind: 'sms' });
  const frame = queryFrameFor(h.sent);
  h.service.handleFrame(h.context, {
    type: contract.FRAME_TYPES.DATA_RESULT,
    msg_id: 'r-secret',
    query_id: frame.query_id,
    kind: 'sms',
    items: [secret],
    total: 1,
    permission: 'granted',
  });
  const result = await pending;
  assert.equal(result.items[0].body, 'secret-body-123456');
  const summary = JSON.stringify(h.service.getSummary());
  assert.equal(summary.includes('secret-body-123456'), false);
  assert.equal(summary.includes('secret'), false);
  assert.equal(summary.includes('验证码'), false);
});

test('registerHandlers installs result/state handlers and unregisters them', async () => {
  const h = makeHarness({ enabled: true });
  function makeRouter() {
    const map = new Map();
    return {
      registerHandler(type, fn) { map.set(type, fn); return true; },
      getHandler(type) { return map.get(type) || null; },
      unregisterHandler(type) { return map.delete(type); },
      map,
    };
  }
  const router = makeRouter();
  const featureRouter = makeRouter();
  const unregister = h.service.registerHandlers(router, featureRouter);
  assert.equal(typeof router.getHandler(contract.FRAME_TYPES.DATA_RESULT), 'function');
  assert.equal(typeof featureRouter.getHandler(contract.FRAME_TYPES.DATA_RESULT), 'function');
  assert.equal(typeof featureRouter.getHandler(contract.FRAME_TYPES.DATA_STATE), 'function');

  const pending = h.service.query('dev-1', { kind: 'sms' });
  const frame = queryFrameFor(h.sent);
  const handler = featureRouter.getHandler(contract.FRAME_TYPES.DATA_RESULT);
  handler(h.context, {
    type: contract.FRAME_TYPES.DATA_RESULT,
    msg_id: 'r-router',
    query_id: frame.query_id,
    kind: 'sms',
    items: ITEMS.sms,
    total: 1,
    permission: 'granted',
  });
  assert.equal((await pending).ok, true);
  unregister();
  assert.equal(router.getHandler(contract.FRAME_TYPES.DATA_RESULT), null);
  assert.equal(featureRouter.getHandler(contract.FRAME_TYPES.DATA_RESULT), null);
  assert.equal(featureRouter.getHandler(contract.FRAME_TYPES.DATA_STATE), null);
});

test('adminHandler validates routes/methods/body', async () => {
  const h = makeHarness({ enabled: true });
  const wrongMethod = await h.service.adminHandler({
    method: 'GET',
    pathname: '/data/query',
    searchParams: new URLSearchParams(),
    body: undefined,
  });
  assert.equal(wrongMethod.status, 405);

  const unknown = await h.service.adminHandler({
    method: 'POST',
    pathname: '/data/unknown',
    searchParams: new URLSearchParams(),
    body: {},
  });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.code, 'NOT_FOUND');

  const badJson = await h.service.adminHandler({
    method: 'POST',
    pathname: '/data/query',
    searchParams: new URLSearchParams(),
    body: '{bad json',
  });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.body.code, 'INVALID_JSON');

  const missingDevice = await h.service.adminHandler({
    method: 'POST',
    pathname: '/data/query',
    searchParams: new URLSearchParams(),
    body: { kind: 'sms' },
  });
  assert.equal(missingDevice.status, 400);
  assert.equal(missingDevice.body.reason, 'deviceId_missing');
});
