'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { dryRun, validGrant } = require('./collaborationGenesis');

test('collaborationGenesis separates recoverable grants from unknown history', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-genesis-colocated-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'grants.json');
  const grant = {
    key: 'always-1', scope: 'always', owner: { userId: 'u1' }, createdAt: 1,
    binding: { workspaceRoot: dir, irreversible: false, redlines: [], risk: 'low' },
  };
  assert.equal(validGrant(grant), true);
  fs.writeFileSync(filePath, JSON.stringify({ version: 1, grants: [grant, { key: 'once-1', scope: 'once' }] }));
  const result = dryRun({ filePath });
  assert.equal(result.recovered, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.events[0].provenance, 'legacy-genesis');
});
