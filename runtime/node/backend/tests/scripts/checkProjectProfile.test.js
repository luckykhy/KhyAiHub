'use strict';

/**
 * checkProjectProfile.test.js — S1 observer wiring.
 *
 * Pins: the dossier drift check emits only advisory `info` findings (never
 * `error`), so it cannot turn the layout gate red during S1.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const layout = require('../../../../../scripts/ci/check-repo-layout.js');

test('checkProjectProfile is exported and advisory-only', () => {
  assert.equal(typeof layout.checkProjectProfile, 'function');
  const findings = [];
  layout.checkProjectProfile(findings);
  for (const f of findings) {
    assert.equal(f.id, 'profile-drift');
    assert.equal(f.severity, 'info');
    assert.ok(f.message);
  }
  assert.ok(!findings.some((f) => f.severity === 'error'), 'drift must never be blocking at S1');
});
