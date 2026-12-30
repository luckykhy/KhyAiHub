'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const service = require('../../src/services/collaborationLedgerService');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-ledger-service-'));
  const previousHome = process.env.KHY_DATA_HOME;
  const previousProject = process.env.KHY_PROJECT_DATA_HOME;
  process.env.KHY_DATA_HOME = dir;
  process.env.KHY_PROJECT_DATA_HOME = dir;
  process.env.KHY_TEST_USE_REAL_DATA_HOME = '0';
  service.resetCollaborationRuntime();
  t.after(() => {
    service.resetCollaborationRuntime();
    if (previousHome === undefined) delete process.env.KHY_DATA_HOME; else process.env.KHY_DATA_HOME = previousHome;
    if (previousProject === undefined) delete process.env.KHY_PROJECT_DATA_HOME; else process.env.KHY_PROJECT_DATA_HOME = previousProject;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir };
}

test('ledger service 写入、验证、查询与撤销 grant', (t) => {
  const f = fixture(t);
  const runtime = service.getCollaborationRuntime({ stage: 'enforce' });
  const owner = { userId: 'u1', sessionId: 's1', runId: 'r1', taskId: 't1' };
  const request = { requestId: 'req-1', kind: 'approval', correlationId: { sessionId: 's1', turnId: 'turn-1', runId: 'r1', taskId: 't1' }, presentation: { summary: 'write' } };
  runtime.recorder.recordRequested(request, { tool: 'Write', target: 'a.js', argsDigest: 'a'.repeat(64), risk: 'low' }, owner);
  runtime.recorder.recordGrant('issued', { key: 'g1', scope: 'task', status: 'active', owner, binding: { tool: 'Write', target: 'a.js', taskId: 't1' } }, { requestId: 'req-1', correlationId: owner }, owner);
  assert.equal(service.verifyCollaborationLedger().ok, true);
  assert.equal(service.listCollaborationTimeline({ requestId: 'req-1' }).length, 2);
  assert.equal(service.listCollaborationGrants({ status: 'active' }).length, 1);
  assert.equal(service.listCollaborationGrants({ userId: 'u2' }).length, 0);
  assert.equal(service.revokeCollaborationGrant('g1', { userId: 'u2' }).reason, 'owner-mismatch');
  assert.equal(service.revokeCollaborationGrant('g1', owner).ok, true);
  assert.equal(service.listCollaborationGrants({ status: 'revoked' }).length, 1);
  assert.equal(service.verifyCollaborationLedger().ok, true);
});

test('legacy genesis dry-run 不写账本并报告缺失来源', (t) => {
  fixture(t);
  const result = service.dryRunLegacyCollaboration();
  assert.equal(result.report, 'source-missing');
  assert.equal(service.verifyCollaborationLedger().ledger.count, 0);
});

test('projection 可 JSONL 全量重建', (t) => {
  const f = fixture(t);
  const runtime = service.getCollaborationRuntime({ stage: 'observe' });
  runtime.recorder.recordRequested({ requestId: 'req-2', kind: 'approval', correlationId: { sessionId: 's2', turnId: 't2', runId: 'r2' }, presentation: { summary: 'read' } }, { tool: 'Read', target: 'a.js', argsDigest: 'b'.repeat(64), risk: 'low' }, { userId: 'u2', sessionId: 's2', runId: 'r2' });
  const rebuilt = service.rebuildCollaborationProjection();
  assert.equal(rebuilt.ok, true);
  assert.equal(service.listCollaborationTimeline({ requestId: 'req-2' }).length, 1);
});
