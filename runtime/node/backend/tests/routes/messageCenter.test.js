'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const service = require('../../src/services/messageCenter/messageCenterService');
const handler = require('../../src/services/aiManagementMessageCenter');

let dir;
let file;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-mc-route-'));
  file = path.join(dir, 'message-center.db');
  process.env.KHY_MESSAGE_CENTER_DB = file;
  service._resetForTest();
  handler.setMessageCenterDeps({
    sendJson: (res, status, payload) => { res.status = status; res.payload = payload; },
    parseBody: async (req) => req.body || {},
    authenticateRequest: async () => ({ ok: false }),
  });
});

afterEach(() => {
  service._resetForTest();
  delete process.env.KHY_MESSAGE_CENTER_DB;
  fs.rmSync(dir, { recursive: true, force: true });
});

function request(method, pathname, { userId = 7, body, query = {} } = {}) {
  const req = {
    method,
    authContext: userId == null ? null : { ok: true, user: { id: userId } },
    body,
  };
  const res = {};
  return handler.handleMessageCenterRequest(req, res, pathname, new URLSearchParams(query)).then(() => res);
}

test('message center routes require authentication', async () => {
  const res = await request('GET', '/api/message-center/sessions', { userId: null });
  expect(res.status).toBe(401);
  expect(res.payload.code).toBe('UNAUTHENTICATED');
});

test('owner can resolve, send, list, and read messages', async () => {
  const resolved = await request('POST', '/api/message-center/sessions/resolve', {
    body: { identityKind: 'cli_session', identityValue: 'cli-1', descriptor: { title: 'CLI' } },
  });
  expect(resolved.status).toBe(200);
  const sessionId = resolved.payload.data.session_id;

  const sent = await request('POST', `/api/message-center/sessions/${sessionId}/messages`, {
    body: { kind: 'agent', senderName: 'Worker', body: 'hello', clientMessageId: 'c1', originDeviceId: 'd1' },
  });
  expect(sent.status).toBe(201);
  expect(sent.payload.data.message.seq).toBe(1);

  const listed = await request('GET', `/api/message-center/sessions/${sessionId}/messages`);
  expect(listed.payload.data).toHaveLength(1);

  const read = await request('POST', `/api/message-center/sessions/${sessionId}/read`, { body: { throughSeq: 1 } });
  expect(read.payload.data.state.last_read_seq).toBe(1);
});

test('other users receive 404 and idempotency conflicts return 409', async () => {
  const resolved = await request('POST', '/api/message-center/sessions/resolve', {
    body: { identityKind: 'cli_session', identityValue: 'cli-1', descriptor: { title: 'CLI' } },
  });
  const sessionId = resolved.payload.data.session_id;
  await request('POST', `/api/message-center/sessions/${sessionId}/messages`, {
    body: { kind: 'agent', senderName: 'Worker', body: 'hello', clientMessageId: 'c1', originDeviceId: 'd1' },
  });
  const conflict = await request('POST', `/api/message-center/sessions/${sessionId}/messages`, {
    body: { kind: 'agent', senderName: 'Worker', body: 'changed', clientMessageId: 'c1', originDeviceId: 'd1' },
  });
  expect(conflict.status).toBe(409);
  expect(conflict.payload.code).toBe('IDEMPOTENCY_CONFLICT');

  const denied = await request('GET', `/api/message-center/sessions/${sessionId}`, { userId: 8 });
  expect(denied.status).toBe(404);
});
