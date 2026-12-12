'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assessDrift, buildDriftNudge, scopePrefixes } = require('./goalDriftSignals');

test('scope prefixes keep repo paths and drop drive-qualified text', () => {
  const prefixes = scopePrefixes(['不改 services/gateway 以外', 'D:/Portable 不得出现']);
  assert.deepEqual(prefixes, ['services/gateway']);
});

test('drift assessment reports outside writes, pending and rejected decisions', () => {
  const findings = assessDrift({
    cwd: 'D:/repo',
    contract: {
      taskId: 'T-1', scopeGuard: ['不改 services/gateway 以外'],
      pendingDecisions: [{ id: 'D-1' }], rejectedDecisions: [{ id: 'D-2' }],
    },
    entries: [
      { tool: 'editFile', params: { path: 'D:/repo/services/gateway/a.js' } },
      { tool: 'write_file', params: { file_path: 'D:/repo/src/b.js' } },
      { tool: 'readFile', params: { path: 'D:/repo/src/c.js' } },
    ],
  });
  assert.deepEqual(findings.map((finding) => finding.kind), ['scope_outside', 'pending_decisions', 'rejected_decisions']);
  assert.match(findings[0].detail, /src\/b.js/);
});

test('nudge is emitted only for actionable findings', () => {
  assert.equal(buildDriftNudge([]), null);
  assert.equal(buildDriftNudge([{ kind: 'rejected_decisions', detail: 'old' }]), null);
  assert.match(buildDriftNudge([{ kind: 'pending_decisions', detail: 'D-1 pending' }]), /--decision-confirm/);
});
