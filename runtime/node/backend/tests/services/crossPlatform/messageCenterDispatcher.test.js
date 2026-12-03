'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const service = require('../../../src/services/messageCenter/messageCenterService');
const dispatcher = require('../../../src/services/crossPlatform/ws/messageCenterDispatcher');
const { MessageCenterClientTypes } = require('@khy/core/contracts');

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mc-dispatch-'));
  file = path.join(dir, 'message-center.db');
  process.env.KHY_MESSAGE_CENTER_DB = file;
  service._resetForTest();
});

afterEach(() => {
  service._resetForTest();
  delete process.env.KHY_MESSAGE_CENTER_DB;
  fs.rmSync(dir, { recursive: true, force: true });
});

function context(userId = '7', deviceId = 'device-1') {
  const sent = [];
  const broadcasts = [];
  return {
    userId,
    deviceId,
    platform: 'web',
    sent,
    broadcasts,
    send: (message) => sent.push(message),
    broadcast: (event, exclude) => broadcasts.push({ event, exclude }),
  };
}

test('dispatcher commits, acknowledges, broadcasts, replays, and deduplicates', () => {
  const session = service.resolveSession({
    ownerUserId: 'user:7',
    identityKind: 'ai_conversation',
    identityValue: '42',
    descriptor: { title: 'Web', sourceKind: 'web' },
    createIfMissing: true,
  });
  const ctx = context();
  const frame = {
    type: MessageCenterClientTypes.SEND,
    protocol: 2,
    sessionId: session.session_id,
    kind: 'agent',
    senderName: 'Worker',
    body: 'hello',
    clientMessageId: 'client-1',
  };
  expect(dispatcher.handle(ctx, frame)).toBe(true);
  expect(ctx.sent[0].type).toBe('message:center:ack');
  expect(ctx.sent[0].message.seq).toBe(1);
  expect(ctx.broadcasts.length).toBeGreaterThan(0);

  dispatcher.handle(ctx, frame);
  expect(ctx.sent.filter((m) => m.type === 'message:center:ack').at(-1).deduped).toBe(true);

  dispatcher.handle(ctx, { type: MessageCenterClientTypes.REPLAY, protocol: 2 });
  expect(ctx.sent.at(-1).type).toBe('message:center:replay');
  expect(ctx.sent.at(-1).events.length).toBeGreaterThan(0);
});

test('dispatcher denies another user without leaking session existence', () => {
  const session = service.resolveSession({
    ownerUserId: 'user:7',
    identityKind: 'cli_session',
    identityValue: 'cli-1',
    createIfMissing: true,
  });
  const ctx = context('8');
  dispatcher.handle(ctx, {
    type: MessageCenterClientTypes.SEND,
    protocol: 2,
    sessionId: session.session_id,
    body: 'intrusion',
  });
  expect(ctx.sent.at(-1).type).toBe('message:center:error');
  expect(ctx.sent.at(-1).code).toBe('NOT_FOUND');
});
