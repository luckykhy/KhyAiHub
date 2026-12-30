'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCollaborationLedger } = require('../../src/services/tool/loop/collaborationLedger');
const genesis = require('../../src/services/tool/loop/collaborationGenesis');

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-collab-genesis-'));
  const source = path.join(dir, 'collaboration-grants.json');
  const ledgerPath = path.join(dir, 'collaboration-events.jsonl');
  const ledger = createCollaborationLedger({ filePath: ledgerPath, now: () => 5000 });
  t.after(() => { try { ledger.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, source, ledger };
}

function grant(extra = {}) {
  return {
    key: 'always:abc',
    scope: 'always',
    binding: { tool: 'Write', target: 'note.md', argsDigest: 'a'.repeat(64), risk: 'low', irreversible: false, workspaceRoot: 'D:/repo', redlines: [] },
    owner: { userId: 'u1' },
    requestId: 'req-legacy',
    createdAt: 1000,
    ...extra,
  };
}

test('dry-run 区分可恢复与 unknown，不写文件', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.source, JSON.stringify({ version: 1, grants: [grant(), grant({ key: 'bad', scope: 'task' })] }));
  const result = genesis.dryRun({ filePath: f.source });
  assert.equal(result.recovered, 1);
  assert.equal(result.unknown, 1);
  assert.equal(result.events[0].type, 'ledger.genesis');
  assert.equal(result.events[1].type, 'history.unknown');
  assert.equal(fs.existsSync(`${f.source}.legacy-backup.json`), false);
});

test('import 幂等、备份来源并保留 legacy provenance', (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.source, JSON.stringify({ version: 1, grants: [grant()] }));
  const first = genesis.importLegacy({ filePath: f.source, ledger: f.ledger });
  assert.equal(first.imported, 1);
  assert.equal(first.skipped, 0);
  assert.equal(fs.existsSync(first.backup), true);
  const second = genesis.importLegacy({ filePath: f.source, ledger: f.ledger });
  assert.equal(second.imported, 0);
  assert.equal(second.skipped, 1);
  const records = f.ledger.query({ type: 'ledger.genesis' });
  assert.equal(records.length, 1);
  assert.equal(records[0].provenance, 'legacy-genesis');
  assert.equal(records[0].payload.grant.key, 'always:abc');
});

test('来源缺失或损坏不会伪造 grant', (t) => {
  const f = fixture(t);
  assert.equal(genesis.dryRun({ filePath: f.source }).report, 'source-missing');
  fs.writeFileSync(f.source, '{broken');
  const result = genesis.dryRun({ filePath: f.source });
  assert.equal(result.recovered, 0);
  assert.equal(result.unknown, 1);
  assert.equal(result.events[0].type, 'history.unknown');
});
