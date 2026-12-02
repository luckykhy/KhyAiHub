'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCollaborationLedgerHttp } = require('../../src/services/collaborationLedgerHttp');
const service = require('../../src/services/collaborationLedgerService');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-ledger-http-'));
  const previous = { home: process.env.KHY_DATA_HOME, project: process.env.KHY_PROJECT_DATA_HOME, real: process.env.KHY_TEST_USE_REAL_DATA_HOME };
  process.env.KHY_DATA_HOME = dir;
  process.env.KHY_PROJECT_DATA_HOME = dir;
  process.env.KHY_TEST_USE_REAL_DATA_HOME = '0';
  service.resetCollaborationRuntime();
  t.after(() => {
    service.resetCollaborationRuntime();
    for (const [key, value] of [['KHY_DATA_HOME', previous.home], ['KHY_PROJECT_DATA_HOME', previous.project], ['KHY_TEST_USE_REAL_DATA_HOME', previous.real]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const http = createCollaborationLedgerHttp({ parseBody: async () => ({ confirm: true }) });
  return { dir, http };
}

function request(method, authContext = { user: { id: 'u1', role: 'user' } }) {
  return { method, authContext };
}

test('ledger HTTP 要求时间线范围并按用户过滤 grant', async (t) => {
  const { http } = fixture(t);
  const missingScope = await http.handle(request('GET'), {}, '/api/ai/collaboration/timeline', new URLSearchParams());
  assert.equal(missingScope.status, 400);
  const grants = await http.handle(request('GET'), {}, '/api/ai/collaboration/grants', new URLSearchParams());
  assert.equal(grants.status, 200);
  assert.deepEqual(grants.body.data, []);
});

test('ledger HTTP 的撤销必须带确认且验证 owner', async (t) => {
  const { http } = fixture(t);
  const runtime = service.getCollaborationRuntime({ stage: 'enforce' });
  const owner = { userId: 'u1', sessionId: 's1', runId: 'r1' };
  runtime.recorder.recordGrant('issued', { key: 'g-http', scope: 'task', status: 'active', owner, binding: { tool: 'Write', target: 'a.js', taskId: 't1' } }, { requestId: 'req-http' }, owner);
  const denied = await http.handle(request('POST', { user: { id: 'u2', role: 'user' } }), {}, '/api/ai/collaboration/grants/g-http/revoke');
  assert.equal(denied.status, 409);
  assert.equal(denied.body.reason, 'owner-mismatch');
  const allowed = await http.handle(request('POST'), {}, '/api/ai/collaboration/grants/g-http/revoke');
  assert.equal(allowed.status, 200);
  assert.equal(allowed.body.success, true);
});

test('ledger HTTP 暴露 verify、rebuild 与 genesis dry-run', async (t) => {
  const { http } = fixture(t);
  for (const pathname of [
    '/api/ai/collaboration/verify',
    '/api/ai/collaboration/projection/rebuild',
    '/api/ai/collaboration/genesis/dry-run',
  ]) {
    const result = await http.handle(request('POST'), {}, pathname);
    assert.equal(result.status, 200, pathname);
    assert.equal(result.body.success, true, pathname);
  }
});
