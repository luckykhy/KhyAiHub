'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const path = require('path');

test('collaboration-ledger CLI prints help without touching runtime state', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'collaboration-ledger.js'), 'help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /genesis-dry-run/);
  assert.match(result.stdout, /revoke/);
});
