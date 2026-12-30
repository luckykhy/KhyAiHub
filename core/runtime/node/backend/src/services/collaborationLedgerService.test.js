'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const service = require('./collaborationLedgerService');

test('collaborationLedgerService verifies an isolated empty ledger', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-service-colocated-'));
  const previous = { home: process.env.KHY_DATA_HOME, project: process.env.KHY_PROJECT_DATA_HOME, real: process.env.KHY_TEST_USE_REAL_DATA_HOME };
  process.env.KHY_DATA_HOME = dir;
  process.env.KHY_PROJECT_DATA_HOME = dir;
  process.env.KHY_TEST_USE_REAL_DATA_HOME = '0';
  service.resetCollaborationRuntime();
  t.after(() => {
    service.resetCollaborationRuntime();
    for (const [key, value] of [['KHY_DATA_HOME', previous.home], ['KHY_PROJECT_DATA_HOME', previous.project], ['KHY_TEST_USE_REAL_DATA_HOME', previous.real]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(service.verifyCollaborationLedger().ok, true);
});
