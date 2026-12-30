'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const contract = require('@khy/core/contracts');
const svc = require('../../src/services/crossPlatform/ws/deviceNotificationMirrorService');
const featureRouter = require('../../src/services/crossPlatform/ws/deviceLinkFeatureRouter');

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
  const notes = [];
  const frames = [];
  const controls = [];
  const service = svc.createDeviceNotificationMirrorService({
    enabled: options.enabled !== false,
    now: clock.now,
    maxItems: options.maxItems,
    maxText: options.maxText,
    maxBatch: options.maxBatch,
    note: (kind, detail) => notes.push({ kind, detail }),
    sendControl: (deviceId, frame) => {
      controls.push({ deviceId, frame });
      if (options.controlSendOk === false) return false;
      return true;
    },
  });
  const context = {
    deviceId: options.deviceId || 'dev-aaaaaaaaaaaaaaaa',
    send: (frame) => {
      frames.push({ deviceId: options.deviceId || 'dev-aaaaaaaaaaaaaaaa', frame });
      return true;
    },
  };
  return {
    service,
    clock,
    notes,
    frames,
    controls,
    context,
    batchFrames: () => frames.map((f) => f.frame).filter((f) => f.type === contract.FRAME_TYPES.NOTIFICATION_LIST),
    errorFrames: () => frames.map((f) => f.frame).filter((f) => f.type === contract.FRAME_TYPES.ERROR),
  };
}

function listFrame(items, overrides = {}) {
  return {
    type: contract.FRAME_TYPES.NOTIFICATION_LIST,
    protocol: 2,
    msg_id: `phone-batch-${Math.random().toString(36).slice(2, 10)}`,
    direction: contract.DIRECTIONS.PHONE_TO_PC,
    items,
    ts: Date.now(),
    ...overrides,
  };
}

function call(service, context, msg) {
  return service.handleFrame(context, msg);
}

test('状态机：未上报 unknown、未授权 unauthorized、授权后空 empty、关闭 disabled、补发 replaying', () => {
  const h = makeHarness();

  const fresh = h.service.getSummary();
  assert.equal(fresh.status, 'unknown');
  assert.equal(fresh.authorized, null);
  assert.match(fresh.notice, /尚未收到手机端通知镜像状态/);
  assert.equal(fresh.count, 0);

  h.service.updateState({ authorized: false, enabled: true, listener_connected: false });
  const unauthorized = h.service.getSummary();
  assert.equal(unauthorized.status, 'unauthorized');
  assert.equal(unauthorized.authorized, false);
  assert.equal(unauthorized.enabled, true);
  assert.match(unauthorized.notice, /未授权/);
  assert.doesNotMatch(unauthorized.notice, /没有通知/);

  h.service.updateState({ authorized: true, enabled: true, listener_connected: true });
  const empty = h.service.getSummary();
  assert.equal(empty.status, 'empty');
  assert.equal(empty.authorized, true);
  assert.equal(empty.count, 0);
  assert.match(empty.notice, /当前没有通知/);
  assert.doesNotMatch(empty.notice, /未授权/);

  h.service.updateState({ enabled: false });
  const disabled = h.service.getSummary();
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.enabled, false);
  assert.match(disabled.notice, /通知镜像已关闭/);

  h.service.updateState({
    enabled: true,
    authorized: true,
    listener_connected: true,
    replaying: true,
  });
  const replaying = h.service.getSummary();
  assert.equal(replaying.status, 'replaying');
  assert.equal(replaying.replaying, true);
  assert.match(replaying.notice, /延迟可能\s*>1s/);
  assert.match(replaying.replayNote, /延迟可能\s*>1s/);

  // snake_case / camelCase / 嵌套 state 三种形态都认；已上报状态不能被空帧清掉。
  h.service.updateState({ state: { enabled: true, authorized: true, listener_connected: true, whitelist_count: 3, block_sensitive: true, blocked_count: 2, seq: 9 } });
  const flat = h.service.getSummary();
  assert.equal(flat.status, 'empty');
  assert.equal(flat.listenerConnected, true);
  assert.equal(flat.listener_connected, true);
  assert.equal(flat.whitelistCount, 3);
  assert.equal(flat.blockSensitive, true);
  assert.equal(flat.blockedCount, 2);
  assert.equal(flat.seq, 9);
  assert.equal(flat.replaying, false);
});

test('批次摄入：收到即入队、bad items 跳过、同 id 去重更新、正文按上限裁剪并回 ack', () => {
  const h = makeHarness({ maxText: 40 });
  h.service.updateState({ authorized: true, enabled: true, listener_connected: true });
  const longBody = 'B'.repeat(64);
  const msg = listFrame([
    { id: 'n1', key: 'key-n1', packageName: 'com.example.chat', appName: '聊天', title: '标题一', body: '第一条消息', timestamp: 1000 },
    null,
    'not-an-object',
    { foo: 'bar' },
    { id: 'n2', packageName: 'com.example.mail', title: '邮件', body: longBody, timestamp: 2000 },
    { id: 'n1', key: 'key-n1', title: '标题一-更新', body: '更新后的正文', timestamp: 3000 },
  ], { msg_id: 'batch-1', seq: 7 });

  const result = call(h.service, h.context, msg);
  assert.equal(result.ok, true);
  assert.equal(result.added, 2);
  assert.equal(result.duplicates, 1);
  assert.equal(result.skipped, 3);
  assert.equal(result.count, 2);
  assert.equal(result.unread, 2);
  assert.equal(result.truncated, 1);

  // 收到即更新：调用返回前内存已经能读到。
  const listed = h.service.getNotifications({ limit: 10 });
  assert.equal(listed.count, 2);
  assert.equal(listed.notifications.length, 2);
  const n1 = listed.notifications.find((n) => n.id === 'n1');
  assert.equal(n1.title, '标题一-更新');
  assert.equal(n1.body, '更新后的正文');
  assert.equal(n1.status, 'unread');
  const n2 = listed.notifications.find((n) => n.id === 'n2');
  assert.equal(n2.body.length, 40);
  assert.equal(n2.truncated, true);
  assert.equal(n2.updatedAt, h.clock.now());

  // ack：同类型 notification:list + ack 字段，带 reply_to/ack_seq，方向 pc2phone。
  assert.equal(h.batchFrames().length, 1);
  const ack = h.batchFrames()[0];
  assert.equal(ack.ack, true);
  assert.equal(ack.reply_to, 'batch-1');
  assert.equal(ack.ack_for, 'batch-1');
  assert.equal(ack.seq, 7);
  assert.equal(ack.ack_seq, 7);
  assert.equal(ack.direction, contract.DIRECTIONS.PC_TO_PHONE);
  assert.equal(ack.added, 2);
  assert.equal(ack.duplicates, 1);
  assert.equal(ack.skipped, 3);
  assert.equal(ack.count, 2);
  assert.equal(ack.unread, 2);
  assert.equal(typeof ack.msg_id, 'string');
  assert.ok(ack.msg_id.length > 0);

  // 重发同 id 不会重复入队；已读状态不被补发重新点亮。
  const read = h.service.readNotifications({ id: 'n1' });
  assert.equal(read.updated, 1);
  const again = call(h.service, h.context, listFrame([
    { id: 'n1', key: 'key-n1', title: '标题一-再更新', body: '补发正文', timestamp: 3000, status: 'unread' },
  ], { msg_id: 'batch-2' }));
  assert.equal(again.added, 0);
  assert.equal(again.duplicates, 1);
  const after = h.service.getNotifications({ limit: 10 }).notifications.find((n) => n.id === 'n1');
  assert.equal(after.status, 'read');
  assert.equal(after.body, '补发正文');
  assert.equal(after.title, '标题一-再更新');
  assert.equal(h.service.getNotifications({ limit: 10 }).count, 2);
});

test('state-only 帧（无 items）合法：更新手机状态并回 ack，不产生空条目', () => {
  const h = makeHarness();
  const msg = listFrame(undefined, {
    msg_id: 'state-only-1',
    state: {
      enabled: true, authorized: true, listener_connected: true,
      whitelist_count: 0, block_sensitive: true, blocked_count: 1, seq: 3,
    },
  });
  delete msg.items;
  const result = call(h.service, h.context, msg);
  assert.equal(result.ok, true);
  assert.equal(result.added, 0);
  const summary = h.service.getSummary();
  assert.equal(summary.status, 'empty');
  assert.equal(summary.listenerConnected, true);
  assert.equal(summary.blockSensitive, true);
  assert.equal(summary.blockedCount, 1);
  assert.equal(summary.seq, 3);
  assert.equal(summary.count, 0);
  assert.equal(h.batchFrames().length, 1);
  assert.equal(h.batchFrames()[0].ack, true);
});

test('bad items / 批次上限：非数组或超 15 条回统一 error，不入队不丢已有队列', () => {
  const h = makeHarness({ maxBatch: 3 });
  h.service.updateState({ authorized: true, enabled: true, listener_connected: true });
  call(h.service, h.context, listFrame([{ id: 'keep', title: '保留', body: '保留正文' }], { msg_id: 'keep-1' }));

  const tooMany = call(h.service, h.context, listFrame([
    { id: 'a1', title: 't1', body: 'b1' },
    { id: 'a2', title: 't2', body: 'b2' },
    { id: 'a3', title: 't3', body: 'b3' },
    { id: 'a4', title: 't4', body: 'b4' },
  ], { msg_id: 'too-many' }));
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'VALIDATION_ERROR');
  assert.equal(tooMany.reason, 'batch_too_large');
  assert.equal(h.service.getSummary().count, 1);
  const err = h.errorFrames().find((f) => f.reply_to === 'too-many');
  assert.ok(err, '必须回统一 error 帧');
  assert.equal(err.type, 'error');
  assert.equal(err.code, 'VALIDATION_ERROR');
  assert.match(err.message, /上限 3 条/);

  const notArray = call(h.service, h.context, listFrame('oops', { msg_id: 'not-array' }));
  assert.equal(notArray.ok, false);
  assert.equal(notArray.reason, 'items_not_array');
  const err2 = h.errorFrames().find((f) => f.reply_to === 'not-array');
  assert.ok(err2);
  assert.equal(err2.code, 'VALIDATION_ERROR');
  assert.equal(h.service.getSummary().count, 1, '失败批次不得污染已有队列');

  // 单条坏数据不拖垮整批：仍然成功并计入 skipped。
  const partial = call(h.service, h.context, listFrame([
    { id: 'good', title: '好条目', body: '正文' },
    { bad: true },
  ], { msg_id: 'partial-1' }));
  assert.equal(partial.ok, true);
  assert.equal(partial.added, 1);
  assert.equal(partial.skipped, 1);
  assert.equal(h.service.getSummary().count, 2);
});

test('功能关闭：notification:list 回 FEATURE_UNSUPPORTED，摘要显式 feature_disabled', () => {
  const h = makeHarness({ enabled: false });
  const result = call(h.service, h.context, listFrame([{ id: 'n1', title: 't', body: 'b' }], { msg_id: 'off-1' }));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'FEATURE_UNSUPPORTED');
  assert.equal(h.service.getSummary().status, 'feature_disabled');
  assert.equal(h.service.getSummary().featureEnabled, false);
  const err = h.errorFrames().find((f) => f.reply_to === 'off-1');
  assert.ok(err);
  assert.equal(err.code, 'FEATURE_UNSUPPORTED');
  assert.equal(h.service.getSummary().count, 0);
});

test('环形 200：超限丢最旧、倒序返回、摘要与日志绝不含通知正文', () => {
  const h = makeHarness();
  h.service.updateState({ authorized: true, enabled: true, listener_connected: true });
  const items = [];
  for (let i = 1; i <= 205; i += 1) {
    items.push({
      id: `n${i}`,
      packageName: 'com.secret.app',
      title: `TITLE-SECRET-${i}`,
      body: `BODY-SECRET-${i}`,
      timestamp: 1000 + i,
    });
  }
  const added = h.service.addNotifications(items, { source: 'local' });
  assert.equal(added, 205);
  const summary = h.service.getSummary();
  assert.equal(summary.count, 200);
  assert.equal(summary.unread, 200);
  assert.equal(summary.stats.evicted, 5);
  assert.equal(summary.notifications, undefined, '摘要不得携带通知列表');

  const listed = h.service.getNotifications({ limit: 500 });
  assert.equal(listed.count, 200);
  assert.equal(listed.notifications.length, 200);
  assert.equal(listed.notifications[0].id, 'n205', '最新条目在最前');
  assert.equal(listed.notifications[199].id, 'n6', 'n1..n5 被环形淘汰');
  assert.equal(listed.notifications.some((n) => n.id === 'n1'), false);

  const onlyUnread = h.service.getNotifications({ limit: 10, unread: true });
  assert.equal(onlyUnread.notifications.length, 10);

  const summaryJson = JSON.stringify(summary);
  const notesJson = JSON.stringify(h.notes);
  for (const text of ['TITLE-SECRET', 'BODY-SECRET', 'com.secret.app']) {
    assert.equal(summaryJson.includes(text), false, `摘要不得包含正文/标题/包名：${text}`);
    assert.equal(notesJson.includes(text), false, `日志 note 不得包含正文/标题/包名：${text}`);
  }
});

test('已读/清除：状态转换、计数、清除发 control 帧、ack 回执对回 pending', () => {
  const h = makeHarness();
  h.service.updateState({ authorized: true, enabled: true, listener_connected: true });
  call(h.service, h.context, listFrame([
    { id: 'a', key: 'key-a', title: 'A', body: '秘密正文A', timestamp: 1001 },
    { id: 'b', key: 'key-b', title: 'B', body: '秘密正文B', timestamp: 1002 },
    { id: 'c', key: 'key-c', title: 'C', body: '秘密正文C', timestamp: 1003 },
  ], { msg_id: 'm-1' }));

  const heart = h.service.readNotifications({ id: 'a' });
  assert.equal(heart.updated, 1);
  assert.equal(heart.unread, 2);
  assert.equal(h.service.readNotifications({ id: 'a' }).updated, 0);
  const allRead = h.service.readNotifications({ all: true });
  assert.equal(allRead.updated, 2);
  assert.equal(allRead.unread, 0);
  assert.equal(h.service.getNotifications({ unread: true }).notifications.length, 0);

  const dismissed = h.service.dismissNotifications({ id: 'b' });
  assert.equal(dismissed.updated, 1);
  assert.equal(dismissed.control.keys, 1);
  assert.equal(dismissed.control.sent, true);
  assert.equal(dismissed.control.deviceId, h.context.deviceId);
  assert.equal(h.controls.length, 1);
  const controlFrame = h.controls[0].frame;
  assert.equal(controlFrame.type, contract.FRAME_TYPES.NOTIFICATION_DISMISS);
  assert.equal(controlFrame.control, 'cancel');
  assert.equal(controlFrame.action, 'cancel');
  assert.deepEqual(controlFrame.keys, ['key-b']);
  assert.equal(controlFrame.direction, contract.DIRECTIONS.PC_TO_PHONE);
  assert.ok(controlFrame.msg_id);
  assert.equal(h.service.getSummary().control.pending, 1);
  assert.equal(h.service.getSummary().stats.controls, 1);

  // 手机 cancelNotification 后回 control ack：按 reply_to 对回 pending。
  const ackFrame = {
    type: contract.FRAME_TYPES.NOTIFICATION_LIST,
    msg_id: 'phone-control-ack-1',
    reply_to: controlFrame.msg_id,
    ack: true,
    control: 'ack',
    ok: true,
    result: { ok: true },
  };
  const acked = call(h.service, h.context, ackFrame);
  assert.equal(acked.ok, true);
  assert.equal(acked.matched, true);
  const afterAck = h.service.getSummary();
  assert.equal(afterAck.control.pending, 0);
  assert.equal(afterAck.stats.controlAcks, 1);
  assert.equal(afterAck.control.lastAck.matched, true);
  assert.equal(afterAck.control.lastAck.ok, true);
  assert.equal(afterAck.control.lastAck.keys, 1);

  // 失败回执同样记录，不抛错。
  const dismissedC = h.service.dismissNotifications({ id: 'c' });
  const failAck = call(h.service, h.context, {
    type: 'control:ack',
    msg_id: 'phone-control-ack-2',
    reply_to: dismissedC.control.msgId,
    ok: false,
    error: 'cancel_failed',
  });
  assert.equal(failAck.matched, true);
  assert.equal(failAck.acked, false);
  const afterFail = h.service.getSummary();
  assert.equal(afterFail.stats.controlAckFailures, 1);
  assert.equal(afterFail.control.lastAck.ok, false);
  assert.equal(afterFail.control.pending, 0);

  // 本机生成的通知（deviceId 为空）清除时不向手机发 control。
  h.service.addNotifications([{ id: 'local-1', title: '已接收文件', body: '本地正文', status: 'unread' }]);
  const beforeControls = h.controls.length;
  const localDismiss = h.service.dismissNotifications({ id: 'local-1' });
  assert.equal(localDismiss.updated, 1);
  assert.equal(localDismiss.controls.length, 0);
  assert.equal(h.controls.length, beforeControls);
  const listed = h.service.getNotifications({ limit: 10 });
  assert.equal(listed.notifications.find((n) => n.id === 'local-1').status, 'dismissed');
});

test('control 回执：手机 control 请求回 ack+state；notification:read/dismiss 带 reply_to 当 ack 认领', () => {
  const h = makeHarness();
  h.service.updateState({ authorized: true, enabled: true, listener_connected: true, seq: 5 });
  const res = call(h.service, h.context, {
    type: 'control',
    msg_id: 'ctrl-req-1',
    action: 'state',
  });
  assert.equal(res.ok, true);
  assert.equal(res.control, 'ack');
  assert.equal(h.frames.length, 1);
  const ack = h.frames[0].frame;
  assert.equal(ack.type, contract.FRAME_TYPES.NOTIFICATION_LIST);
  assert.equal(ack.control, 'ack');
  assert.equal(ack.ack, true);
  assert.equal(ack.reply_to, 'ctrl-req-1');
  assert.equal(ack.ack_for, 'ctrl-req-1');
  assert.equal(ack.ok, true);
  assert.equal(ack.accepted, true);
  assert.equal(ack.state.enabled, true);
  assert.equal(ack.state.authorized, true);
  assert.equal(ack.state.listener_connected, true);
  assert.equal(ack.state.seq, 5);
  assert.equal(ack.count, 0);
  assert.equal(h.service.getSummary().stats.controlsReceived, 1);

  // 手机侧用 notification:read / notification:dismiss 携带 reply_to 回执也能对回。
  h.service.addNotifications([
    { id: 'd1', key: 'k1', title: 'T1', body: 'B1', deviceId: 'dev-aaaaaaaaaaaaaaaa', source: 'phone' },
    { id: 'd2', key: 'k2', title: 'T2', body: 'B2', deviceId: 'dev-aaaaaaaaaaaaaaaa', source: 'phone' },
  ]);
  const dis1 = h.service.dismissNotifications({ id: 'd1' });
  const ackViaDismiss = call(h.service, h.context, {
    type: contract.FRAME_TYPES.NOTIFICATION_DISMISS,
    msg_id: 'phone-dismiss-ack',
    reply_to: dis1.control.msgId,
    control: 'ack',
    ok: true,
  });
  assert.equal(ackViaDismiss.matched, true);
  assert.equal(h.service.getSummary().control.pending, 0);

  // 手机主动把某条标为已读：联动本地队列并回 ack；不触发 control。
  const beforeControls = h.controls.length;
  const phoneRead = call(h.service, h.context, {
    type: contract.FRAME_TYPES.NOTIFICATION_READ,
    msg_id: 'phone-read-1',
    ids: ['d2'],
  });
  assert.equal(phoneRead.ok, true);
  assert.equal(phoneRead.action, 'read');
  assert.equal(phoneRead.updated, 1);
  assert.equal(h.service.getNotifications({ limit: 10 }).notifications.find((n) => n.id === 'd2').status, 'read');
  assert.equal(h.controls.length, beforeControls);
  const readAck = h.frames[h.frames.length - 1].frame;
  assert.equal(readAck.type, contract.FRAME_TYPES.NOTIFICATION_LIST);
  assert.equal(readAck.ack, true);
  assert.equal(readAck.reply_to, 'phone-read-1');
  assert.equal(readAck.updated, 1);
});

test('寄存器：registerNotificationHandlers 挂上 notification:* 并在注销时只摘自己', () => {
  const h = makeHarness();
  const handlers = new Map();
  const fakeRouter = {
    registerHandler: (type, fn) => handlers.set(type, fn),
    unregisterHandler: (type) => handlers.delete(type),
    getHandler: (type) => handlers.get(type) || null,
  };
  const unregister = svc.registerNotificationHandlers(h.service, fakeRouter);
  for (const type of [
    contract.FRAME_TYPES.NOTIFICATION_LIST,
    contract.FRAME_TYPES.NOTIFICATION_READ,
    contract.FRAME_TYPES.NOTIFICATION_DISMISS,
  ]) {
    assert.equal(typeof handlers.get(type), 'function', `应注册 ${type}`);
  }
  assert.equal(fakeRouter.getHandler('notification:list') === featureRouter.getHandler('notification:list'), false);
  const handler = handlers.get(contract.FRAME_TYPES.NOTIFICATION_LIST);
  // 路由器 handler 是 fire-and-forget；调用后内存应已更新。
  handler(h.context, listFrame([{ id: 'via-router', title: '路由', body: '正文' }], { msg_id: 'router-1' }));
  assert.equal(h.service.getSummary().count, 1);
  unregister();
  assert.equal(handlers.size, 0);
});
