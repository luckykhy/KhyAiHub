'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createCollaborationRecorder } = require('./collaborationRecorder');

test('collaborationRecorder emits lifecycle facts and fails closed for critical enforce writes', () => {
  const events = [];
  const recorder = createCollaborationRecorder({
    stage: 'enforce',
    ledger: { append: (event) => { events.push(event); return { record: { seq: events.length } }; } },
  });
  const request = { requestId: 'r', kind: 'approval', correlationId: { sessionId: 's', turnId: 't', runId: 'run' }, presentation: { summary: 'review' } };
  assert.equal(recorder.recordRequested(request, { argsDigest: 'a'.repeat(64) }, { sessionId: 's', runId: 'run' }).ok, true);
  assert.equal(events[0].type, 'interaction.requested');
  assert.equal(events[0].payload.requestId, 'r');

  const failing = createCollaborationRecorder({ stage: 'enforce', ledger: { append: () => { throw new Error('disk full'); } } });
  assert.equal(failing.recordGrant('issued', { key: 'g', scope: 'task', owner: {}, binding: {} }, { requestId: 'r' }).ok, false);
});
