'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-owner-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const { resolveLocalOwnerId, resolveOwnerPrincipal } = require('../../src/services/messageCenter/owner');

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('owner.js 把 0 / "0" / "local" / "user:local" 归一到同一 canonical 本地 owner', () => {
  const local = resolveLocalOwnerId();
  assert.match(local, /^local:/);
  for (const raw of [0, '0', 'local', 'user:local']) {
    assert.equal(resolveOwnerPrincipal({ ok: true, user: { id: raw } }), local, `id=${JSON.stringify(raw)}`);
  }
  assert.equal(resolveOwnerPrincipal({ ok: true, user: { id: 7 } }), 'user:7');
  assert.equal(resolveOwnerPrincipal({ ok: true, user: { id: 'alice' } }), 'user:alice');
});
