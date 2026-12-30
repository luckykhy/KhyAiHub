'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCollaborationLedgerHttp } = require('./collaborationLedgerHttp');

test('collaborationLedgerHttp requires a timeline scope and rejects unknown routes', async () => {
  const http = createCollaborationLedgerHttp();
  const req = { method: 'GET', authContext: { user: { id: 'u1', role: 'user' } } };
  assert.equal((await http.handle(req, {}, '/api/ai/collaboration/timeline')).status, 400);
  assert.equal((await http.handle(req, {}, '/api/ai/collaboration/missing')).status, 404);
});
