'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ApprovalBroker } = require('../../src/services/tool/loop/approvalBroker');
const { createCollaborationLedger } = require('../../src/services/tool/loop/collaborationLedger');
const { createCollaborationRecorder } = require('../../src/services/tool/loop/collaborationRecorder');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-broker-ledger-'));
  const ledger = createCollaborationLedger({ filePath: path.join(dir, 'events.jsonl'), now: () => 5000 });
  t.after(() => { try { ledger.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, ledger };
}

const owner = { userId: 'u1', sessionId: 's1', runId: 'r1', taskId: 't1' };
const binding = { tool: 'Write', target: 'a.js', argsDigest: 'a'.repeat(64), risk: 'low', irreversible: false, workspaceRoot: 'D:/repo', cwd: 'D:/repo', redlines: [], taskId: 't1', runId: 'r1', callId: 'c1' };
const request = { version: 1, requestId: 'req-1', kind: 'approval', correlationId: { sessionId: 's1', turnId: 'turn-1', runId: 'r1', taskId: 't1', callId: 'c1' }, subject: { tool: 'Write', target: 'a.js', argsDigest: 'a'.repeat(64), risk: 'low', irreversible: false, policyVersion: 'v1' }, presentation: { title: 'Confirm', summary: 'Write a.js' }, items: [] };

test('broker 生命周期写入 requested/resolved/grant issued/consumed/revoked', async (t) => {
  const f = fixture(t);
  const recorder = createCollaborationRecorder({ ledger: f.ledger, stage: 'enforce' });
  const broker = new ApprovalBroker({ codec: null, recorder });
  const pending = broker.runWithContext(owner, () => broker.register({ request, binding, owner }));
  broker.resolve('req-1', { behavior: 'allow', scope: 'task', argsDigest: binding.argsDigest }, owner);
  const result = await pending.promise;
  assert.equal(result.decision, 'allow');
  assert.equal(broker.runWithContext(owner, () => broker.redeem(binding, 'task', owner)).allowed, true);
  const grantKey = [...broker.grants.keys()][0];
  assert.equal(broker.revoke(grantKey, owner).ok, true);
  const types = f.ledger.replay().map((record) => record.type);
  assert.deepEqual(types, [
    'interaction.requested',
    'interaction.decision_recorded',
    'grant.issued',
    'interaction.resolved',
    'grant.consumed',
    'grant.revoked',
  ]);
});

test('enforce 下 grant issued 落账失败必须拒绝批准', async (t) => {
  const f = fixture(t);
  const recorder = createCollaborationRecorder({ ledger: f.ledger, stage: 'enforce' });
  recorder.recordGrant = () => ({ ok: false, reason: 'ledger-write-failed' });
  const broker = new ApprovalBroker({ codec: null, recorder });
  const pending = broker.runWithContext(owner, () => broker.register({ request, binding, owner }));
  broker.resolve('req-1', { behavior: 'allow', scope: 'once', argsDigest: binding.argsDigest }, owner);
  const result = await pending.promise;
  assert.equal(result.decision, 'deny');
  assert.equal(result.reasonCode, 'ledger-write-failed');
});

test('observe 下账本失败不改变 legacy 审批结果', async (t) => {
  const f = fixture(t);
  const recorder = createCollaborationRecorder({ ledger: f.ledger, stage: 'observe' });
  recorder.recordGrant = () => ({ ok: false, failSoft: true });
  const broker = new ApprovalBroker({ codec: null, recorder });
  const pending = broker.runWithContext(owner, () => broker.register({ request, binding, owner }));
  broker.resolve('req-1', { behavior: 'allow', scope: 'once', argsDigest: binding.argsDigest }, owner);
  const result = await pending.promise;
  assert.equal(result.decision, 'allow');
});

test('enforce 下 task/always grant 落账失败不得留下持久化授权', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-broker-no-orphan-'));
  const previous = process.env.KHY_DATA_HOME;
  process.env.KHY_DATA_HOME = tmp;
  t.after(() => {
    if (previous === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = previous;
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  });
  const f = fixture(t);
  const recorder = createCollaborationRecorder({ ledger: f.ledger, stage: 'enforce' });
  recorder.recordGrant = () => ({ ok: false, reason: 'ledger-write-failed' });
  const broker = new ApprovalBroker({ codec: null, recorder, persistAlways: true });

  for (const [index, scope] of ['task', 'always'].entries()) {
    const scopedBinding = { ...binding, target: `${scope}.js`, argsDigest: String(index + 1).repeat(64) };
    const scopedRequest = { ...request, requestId: `req-${scope}` };
    const pending = broker.runWithContext(owner, () => broker.register({ request: scopedRequest, binding: scopedBinding, owner }));
    broker.resolve(scopedRequest.requestId, { behavior: 'allow', scope, argsDigest: scopedBinding.argsDigest }, owner);
    const result = await pending.promise;
    assert.equal(result.decision, 'deny', scope);
    assert.equal(result.reasonCode, 'ledger-write-failed', scope);
  }

  assert.equal(broker.grants.size, 0);
  assert.deepEqual(require('../../src/services/tool/loop/collaborationGrantStore').load(), []);
  const restarted = new ApprovalBroker({ codec: null, persistAlways: true });
  assert.equal(restarted.runWithContext(owner, () => restarted.redeem(binding, 'task', owner)).allowed, false);
  assert.equal(restarted.runWithContext(owner, () => restarted.redeem(binding, 'always', owner)).allowed, false);
});

test('grant 已落账但持久化失败时写入 revoked 补偿并拒绝批准', async (t) => {
  const f = fixture(t);
  const recorder = createCollaborationRecorder({ ledger: f.ledger, stage: 'enforce' });
  const broker = new ApprovalBroker({ codec: null, recorder });
  broker.grantStore = {
    upsert: () => { throw new Error('disk full'); },
    load: () => [],
    revoke: () => {},
  };
  const pending = broker.runWithContext(owner, () => broker.register({ request, binding, owner }));
  broker.resolve('req-1', { behavior: 'allow', scope: 'task', argsDigest: binding.argsDigest }, owner);
  const result = await pending.promise;
  assert.equal(result.decision, 'deny');
  assert.equal(result.reasonCode, 'ledger-write-failed');
  assert.equal(broker.grants.size, 0);
  const types = f.ledger.replay().map((record) => record.type);
  assert.ok(types.includes('grant.issued'));
  assert.ok(types.includes('grant.revoked'));
  assert.ok(types.indexOf('grant.revoked') < types.indexOf('interaction.resolved'));
});
