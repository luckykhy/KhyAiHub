'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCollaborationLedger } = require('./collaborationLedger');

test('collaborationLedger appends and verifies a local hash chain', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-ledger-colocated-'));
  const ledger = createCollaborationLedger({ filePath: path.join(dir, 'events.jsonl'), now: () => 1 });
  t.after(() => { ledger.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const record = ledger.append({
    schemaVersion: 1,
    eventId: 'evt-local',
    type: 'plan.updated',
    occurredAt: 1,
    actor: { kind: 'system', id: 'test', host: 'test' },
    correlation: { sessionId: 's', turnId: 't', runId: 'r' },
    causationId: null,
    refs: [],
    provenance: 'runtime',
    payload: { planId: 'p', revision: 1, status: 'active', summary: 'local' },
  }).record;
  assert.equal(record.seq, 1);
  assert.equal(ledger.verify().ok, true);
});
