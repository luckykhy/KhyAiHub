'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const service = require('../../../src/services/messageCenter/messageCenterService');

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mc-service-'));
  file = path.join(dir, 'message-center.db');
  process.env.KHY_MESSAGE_CENTER_DB = file;
  service._resetForTest();
});

afterEach(() => {
  service._resetForTest();
  delete process.env.KHY_MESSAGE_CENTER_DB;
  fs.rmSync(dir, { recursive: true, force: true });
});

function createSession(owner = 'user-a', identity = 'cli-1') {
  return service.resolveSession({
    ownerUserId: owner,
    identityKind: 'cli_session',
    identityValue: identity,
    descriptor: { title: `Session ${identity}`, sourceKind: 'cli' },
    createIfMissing: true,
  });
}

test('canonical sessions and aliases are owner scoped', () => {
  const session = createSession();
  expect(session.source_kind).toBe('cli');
  expect(createSession().session_id).toBe(session.session_id);
  expect(() => service.getSession('user-b', session.session_id)).toThrow('会话不存在');
});

test('messages use monotonic sequence and idempotent client ids', () => {
  const session = createSession();
  const first = service.sendMessage({
    ownerUserId: 'user-a',
    sessionId: session.session_id,
    kind: 'agent',
    senderKind: 'agent',
    senderName: 'Worker',
    body: 'hello',
    clientMessageId: 'client-1',
    originDeviceId: 'device-1',
  });
  const retry = service.sendMessage({
    ownerUserId: 'user-a',
    sessionId: session.session_id,
    kind: 'agent',
    senderKind: 'agent',
    senderName: 'Worker',
    body: 'hello',
    clientMessageId: 'client-1',
    originDeviceId: 'device-1',
  });
  expect(retry.deduped).toBe(true);
  expect(retry.message.message_id).toBe(first.message.message_id);
  expect(() => service.sendMessage({
    ownerUserId: 'user-a',
    sessionId: session.session_id,
    kind: 'agent',
    senderKind: 'agent',
    senderName: 'Worker',
    body: 'different',
    clientMessageId: 'client-1',
    originDeviceId: 'device-1',
  })).toThrow('不同内容');
  const second = service.sendMessage({
    ownerUserId: 'user-a',
    sessionId: session.session_id,
    kind: 'user',
    senderKind: 'user',
    senderName: 'User',
    body: 'reply',
  });
  expect(second.message.seq).toBe(2);
  expect(service.listMessages('user-a', session.session_id).map((m) => m.seq)).toEqual([1, 2]);
});

test('read cursors only move forward and drive unread counts', () => {
  const session = createSession();
  service.sendMessage({ ownerUserId: 'user-a', sessionId: session.session_id, kind: 'agent', senderName: 'A', body: 'one' });
  service.sendMessage({ ownerUserId: 'user-a', sessionId: session.session_id, kind: 'agent', senderName: 'A', body: 'two' });
  expect(service.listSessions('user-a')[0].unreadCount).toBe(2);
  expect(service.markRead('user-a', session.session_id, 2).state.last_read_seq).toBe(2);
  expect(service.markRead('user-a', session.session_id, 1).changed).toBe(false);
  expect(service.listSessions('user-a')[0].unreadCount).toBe(0);
});

test('replay is durable, deduplicated by cursor, and acknowledges monotonically', () => {
  const session = createSession();
  service.sendMessage({ ownerUserId: 'user-a', sessionId: session.session_id, kind: 'agent', senderName: 'A', body: 'one' });
  const first = service.replay('user-a', 'device-1');
  expect(first.events.length).toBeGreaterThan(0);
  expect(first.resetRequired).toBe(false);
  const lastSeq = first.events[first.events.length - 1].event_seq;
  service.acknowledge('user-a', 'device-1', lastSeq);
  service.acknowledge('user-a', 'device-1', 1);
  expect(service.replay('user-a', 'device-1').events).toHaveLength(0);
  expect(session.session_id).toBeTruthy();
});

test('notifications follow default policy and preferences reject stale revisions', () => {
  const session = createSession();
  service.sendMessage({ ownerUserId: 'user-a', sessionId: session.session_id, kind: 'system', senderName: 'System', body: 'quiet' });
  expect(service.listNotifications('user-a')).toHaveLength(0);
  service.sendMessage({ ownerUserId: 'user-a', sessionId: session.session_id, kind: 'error', senderName: 'Worker', body: 'failed' });
  const notifications = service.listNotifications('user-a');
  expect(notifications).toHaveLength(1);
  expect(service.updateNotification('user-a', notifications[0].notification_id, { status: 'read' }).status).toBe('read');
  const first = service.updatePreferences('user-a', { scopeType: 'global', scopeId: '*', enabled: false });
  expect(() => service.updatePreferences('user-a', { scopeType: 'global', scopeId: '*', enabled: true, expectedVersion: first.version - 1 }))
    .toThrow('其它设备');
});

test('runtime consumption is session scoped and rejects stale generations', () => {
  const sessionA = createSession('user-a', 'cli-a');
  const sessionB = createSession('user-a', 'cli-b');
  service.sendMessage({ ownerUserId: 'user-a', sessionId: sessionA.session_id, kind: 'agent', senderName: 'A', body: 'for-a' });
  service.sendMessage({ ownerUserId: 'user-a', sessionId: sessionB.session_id, kind: 'agent', senderName: 'B', body: 'for-b' });
  const claimed = service.claimRuntime('user-a', sessionA.session_id, 'runtime-a');
  const consumed = service.consumeMessages({
    ownerUserId: 'user-a',
    sessionId: sessionA.session_id,
    runtimeId: 'runtime-a',
    runtimeGeneration: claimed.runtime_generation,
    turnId: 'turn-1',
  });
  expect(consumed.messages.map((m) => m.body_text)).toEqual(['for-a']);
  expect(() => service.consumeMessages({
    ownerUserId: 'user-a',
    sessionId: sessionA.session_id,
    runtimeId: 'runtime-a',
    runtimeGeneration: claimed.runtime_generation - 1,
    turnId: 'turn-2',
  })).toThrow('租约');
  service.completeConsumption({
    ownerUserId: 'user-a',
    sessionId: sessionA.session_id,
    runtimeGeneration: claimed.runtime_generation,
    turnId: 'turn-1',
  });
  expect(service.consumeMessages({
    ownerUserId: 'user-a',
    sessionId: sessionA.session_id,
    runtimeId: 'runtime-a',
    runtimeGeneration: claimed.runtime_generation,
    turnId: 'turn-2',
  }).messages).toHaveLength(0);
});
