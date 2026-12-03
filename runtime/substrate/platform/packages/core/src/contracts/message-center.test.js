'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const contract = require('./message-center');
const contracts = require('./index');

test('message center contract is exported from the public contracts entry', () => {
  assert.equal(contracts.MESSAGE_CENTER_PROTOCOL_VERSION, 2);
  assert.equal(contracts.MessageCenterClientTypes.SEND, 'message:center:send');
});

test('message center frame builders include protocol and timestamp', () => {
  const frame = contract.messageCenterSendMessage({
    sessionId: 'sess-1',
    clientMessageId: 'client-1',
    body: 'hello',
  });
  assert.equal(frame.type, 'message:center:send');
  assert.equal(frame.protocol, 2);
  assert.equal(typeof frame.timestamp, 'number');
  assert.equal(frame.sessionId, 'sess-1');
  assert.equal(frame.clientMessageId, 'client-1');
});

test('message center type guards reject legacy and malformed frames', () => {
  assert.equal(contract.isMessageCenterClientMessage({ type: 'message:center:send' }), true);
  assert.equal(contract.isMessageCenterServerMessage({ type: 'message:center:event' }), true);
  assert.equal(contract.isMessageCenterClientMessage({ type: 'message:send' }), false);
  assert.equal(contract.isMessageCenterServerMessage(null), false);
});

test('message center defaults match the approved product policy', () => {
  assert.deepEqual(contract.DEFAULT_NOTIFICATION_KINDS, [
    'user',
    'agent',
    'mention',
    'completion',
    'error',
  ]);
  assert.equal(contract.MESSAGE_CENTER_RETENTION.messagesMs, 90 * 24 * 60 * 60 * 1000);
  assert.equal(contract.MESSAGE_CENTER_RETENTION.inactiveSessionsMs, 180 * 24 * 60 * 60 * 1000);
  assert.equal(contract.MESSAGE_CENTER_RETENTION.notificationsMs, 30 * 24 * 60 * 60 * 1000);
  assert.equal(contract.MESSAGE_CENTER_LIMITS.maxPage, 200);
});
