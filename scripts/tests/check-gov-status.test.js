'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

const { buildStatus, printHuman, summarizeQualityGates } = require('../ci/check-gov-status.js');

const repoRoot = path.resolve(__dirname, '..', '..');

function quality(overrides = {}) {
  return {
    delivery: { ok: true, status: 0, counts: { PASS: 12, GAP: 0, UNKNOWN: 0 } },
    wiring: { ok: true, status: 0 },
    layout: { ok: true, status: 0 },
    ...overrides,
  };
}

test('gov-status is not green when delivery has a gap', () => {
  const status = buildStatus(repoRoot, {
    qualityGates: quality({ delivery: { ok: false, status: 0, counts: { PASS: 8, GAP: 4, UNKNOWN: 0 } } }),
  });
  assert.equal(status.ok, false);
  assert.match(printHuman(status), /存在阻断红线/);
  assert.doesNotMatch(printHuman(status), /可进入发布门/);
});

test('gov-status is not green when wiring fails', () => {
  const status = buildStatus(repoRoot, {
    qualityGates: quality({ wiring: { ok: false, status: 1 } }),
  });
  assert.equal(status.ok, false);
});

test('gov-status is not green when layout fails', () => {
  const status = buildStatus(repoRoot, {
    qualityGates: quality({ layout: { ok: false, status: 1 } }),
  });
  assert.equal(status.ok, false);
});

test('delivery observer exit zero does not turn GAP or UNKNOWN into PASS', () => {
  assert.equal(summarizeQualityGates.delivery({ status: 0, output: JSON.stringify({ counts: { GAP: 1 } }) }).ok, false);
  assert.equal(summarizeQualityGates.delivery({ status: 0, output: JSON.stringify({ counts: { UNKNOWN: 1 } }) }).ok, false);
  assert.equal(summarizeQualityGates.delivery({
    status: 0,
    output: JSON.stringify({ counts: { PASS: 12 }, results: Array.from({ length: 12 }, () => ({ status: 'PASS' })) }),
  }).ok, true);
});

test('malformed quality output fails closed', () => {
  assert.equal(summarizeQualityGates.layout({ status: 0, data: null }).ok, false);
  assert.equal(summarizeQualityGates.wiring({ status: 0, output: '' }).ok, true);
  assert.equal(summarizeQualityGates.wiring({ status: null, error: 'ETIMEDOUT' }).ok, false);
});
