'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const service = require('../../../src/services/messageCenter/messageCenterService');
const { createMessageCenterProvider } = require('../../../../../../../terminal/src/cli/tui/messageCenterProvider');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('message center provider refreshes, marks read, and sends through the active session', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mc-provider-'));
  process.env.KHY_MESSAGE_CENTER_DB = path.join(dir, 'message-center.db');
  service._resetForTest();
  const provider = createMessageCenterProvider({ ownerUserId: 'user:7', deviceId: 'test-device', pollMs: 1000 });
  try {
    provider.start();
    const session = service.resolveSession({
      ownerUserId: 'user:7',
      identityKind: 'cli_session',
      identityValue: 'cli-1',
      createIfMissing: true,
    });
    service.sendMessage({
      ownerUserId: 'user:7',
      sessionId: session.session_id,
      kind: 'agent',
      senderName: 'Worker',
      body: 'hello',
    });
    await wait(50);
    assert.equal(provider.getSnapshot().unreadCount, 1);
    provider.openSession(session.session_id);
    assert.equal(provider.getSnapshot().unreadCount, 0);
    provider.sendMessage('reply');
    const messages = service.listMessages('user:7', session.session_id);
    assert.equal(messages.length, 2);
    assert.equal(messages[1].body_text, 'reply');
  } finally {
    provider.stop();
    service._resetForTest();
    delete process.env.KHY_MESSAGE_CENTER_DB;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
