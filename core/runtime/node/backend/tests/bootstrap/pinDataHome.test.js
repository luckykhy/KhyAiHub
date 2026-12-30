'use strict';

/**
 * pinDataHome.test.js — B8 entry-point contract (validation only).
 *
 * The external data root is established by dataLayoutGuard from APP_DATA_DIR;
 * this helper never assigns KHY_DATA_HOME and rejects disagreement between
 * KHY_DATA_HOME and the canonical resolver. A legacy shadow DB is reported
 * rather than silently abandoned.
 */

const assert = require('node:assert');
const path = require('node:path');
const test = require('node:test');

const { pinDataHome, EXPLICIT_ENV } = require('../../src/bootstrap/pinDataHome');

const ROOT = path.resolve('/repo/backend');

function opts(overrides = {}) {
  return {
    env: {},
    legacyRoot: ROOT,
    getDataHome: () => '/data/khy',
    exists: () => false,
    warn: () => {},
    ...overrides,
  };
}

test('never assigns KHY_DATA_HOME when no explicit data-home env is set', () => {
  const env = {};
  const r = pinDataHome(opts({ env }));
  assert.strictEqual(r.pinned, false);
  assert.strictEqual(r.reason, 'validated');
  assert.strictEqual(r.home, '/data/khy');
  assert.strictEqual(env.KHY_DATA_HOME, undefined);
});

test('every explicit data-home env passes validation without mutation', () => {
  for (const key of EXPLICIT_ENV) {
    const env = { [key]: '/data/khy' };
    const r = pinDataHome(opts({ env }));
    assert.strictEqual(r.pinned, false, key);
    assert.strictEqual(r.reason, 'explicit-env', key);
    assert.strictEqual(env.KHY_DATA_HOME, key === 'KHY_DATA_HOME' ? '/data/khy' : undefined, key);
  }
});

test('KHY_DATA_HOME disagreeing with the canonical resolver throws', () => {
  const env = { KHY_DATA_HOME: '/wrong/home' };
  assert.throws(() => pinDataHome(opts({ env })), /DATA_HOME_CONFLICT/);
});

test('an existing legacy DB is reported, never silently switched away from', () => {
  const env = {};
  const warnings = [];
  const r = pinDataHome(
    opts({
      env,
      exists: (p) => p === path.join(ROOT, '.khy', 'khyquant', 'data', 'khy-quant.db'),
      warn: (m) => warnings.push(m),
    })
  );
  assert.strictEqual(r.pinned, false);
  assert.strictEqual(r.reason, 'validated');
  assert.strictEqual(env.KHY_DATA_HOME, undefined);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /\[B8\]/);
});

test('requires the injectable resolver and legacy root', () => {
  assert.throws(() => pinDataHome({ legacyRoot: ROOT }), /getDataHome/);
  assert.throws(() => pinDataHome({ getDataHome: () => '/x' }), /legacyRoot/);
});
