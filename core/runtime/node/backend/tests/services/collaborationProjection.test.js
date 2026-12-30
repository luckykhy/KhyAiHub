'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const projection = require('../../src/services/collaborationProjection');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-collab-projection-'));
  const filePath = path.join(dir, 'projection.db');
  projection.shutdown();
  t.after(() => {
    projection.shutdown();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, filePath };
}

function record(seq, type, payload, extra = {}) {
  return {
    schemaVersion: 1,
    eventId: `evt-${seq}`,
    seq,
    type,
    occurredAt: 1000 + seq,
    recordedAt: 2000 + seq,
    actor: { kind: 'agent', id: 'a1' },
    correlation: { sessionId: 's1', turnId: 't1', runId: 'r1', taskId: 'task-1', requestId: 'req-1' },
    causationId: null,
    refs: [],
    provenance: 'runtime',
    payload,
    prevHash: seq === 1 ? null : `h${seq - 1}`,
    hash: `h${seq}`,
    ...extra,
  };
}

const records = [
  record(1, 'interaction.requested', { requestId: 'req-1', requestDigest: 'a'.repeat(64), kind: 'approval', stage: 'observe', summary: 'confirm write' }),
  record(2, 'interaction.resolved', { requestId: 'req-1', decision: 'allow', scope: 'once', actionId: 'allow-once', argsDigest: 'b'.repeat(64) }),
  record(3, 'grant.issued', { grantId: 'g1', requestId: 'req-1', scope: 'once', status: 'active', owner: { userId: 'u1' }, binding: { tool: 'Write', target: 'a.js' } }),
  record(4, 'grant.consumed', { grantId: 'g1', requestId: 'req-1', scope: 'once', status: 'consumed' }),
  record(5, 'execution.started', { executionId: 'e1', callId: 'c1', requestId: 'req-1', grantId: 'g1', tool: 'Write', target: 'a.js', status: 'running' }),
  record(6, 'execution.finished', { executionId: 'e1', callId: 'c1', requestId: 'req-1', grantId: 'g1', tool: 'Write', target: 'a.js', status: 'ok' }),
  record(7, 'plan.updated', { planId: 'p1', revision: 1, status: 'running', summary: 'two steps' }),
];

test('apply 全生命周期事件并生成可查询投影', (t) => {
  const f = fixture(t);
  projection.init({ filePath: f.filePath, strict: true });
  for (const item of records) projection.apply(item);
  assert.equal(projection.verify(records).ok, true);
  const timeline = projection.timeline({ requestId: 'req-1', limit: 20 });
  assert.equal(timeline.length, 7);
  assert.equal(timeline[0].type, 'plan.updated');
  const grants = projection.listGrants({ status: 'consumed' });
  assert.equal(grants.length, 1);
  assert.equal(grants[0].grant_id, 'g1');
});

test('重复事件幂等，同 eventId 不同 hash 拒绝', (t) => {
  const f = fixture(t);
  projection.init({ filePath: f.filePath, strict: true });
  assert.equal(projection.apply(records[0]).applied, true);
  assert.equal(projection.apply(records[0]).applied, false);
  assert.throws(() => projection.apply({ ...records[0], hash: 'forged' }), /conflict/);
});

test('catchUp 从 cursor 追平且不重复应用', (t) => {
  const f = fixture(t);
  projection.init({ filePath: f.filePath, strict: true });
  projection.apply(records[0]);
  const result = projection.catchUp(records);
  assert.equal(result.applied, records.length - 1);
  assert.equal(result.lastAppliedSeq, records.length);
  assert.equal(projection.catchUp(records).applied, 0);
});

test('rebuild 从权威记录完整重建投影', (t) => {
  const f = fixture(t);
  projection.init({ filePath: f.filePath, strict: true });
  projection.apply(records[0]);
  const result = projection.rebuild(records, { filePath: f.filePath });
  assert.equal(result.ok, true);
  assert.equal(result.count, records.length);
  assert.equal(projection.verify(records).ok, true);
  assert.equal(projection.timeline({ requestId: 'req-1' }).length, 7);
});

test('verify 检测投影缺失或哈希不一致', (t) => {
  const f = fixture(t);
  projection.init({ filePath: f.filePath, strict: true });
  projection.apply(records[0]);
  assert.equal(projection.verify(records).ok, false);
  const db = projection.init({ filePath: f.filePath, strict: true });
  db.prepare('UPDATE collab_events SET hash=? WHERE event_id=?').run('tampered', 'evt-1');
  assert.equal(projection.verify([records[0]]).ok, false);
});
