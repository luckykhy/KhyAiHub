'use strict';

/**
 * pinDataHome.test.js — B8 entry-point contract.
 *
 * The helper is the direct-entry counterpart to bin/khy.js's bootstrap pin:
 * explicit data-home env wins, a legacy shadow DB is reported instead of being
 * silently abandoned, and otherwise KHY_DATA_HOME is pinned before @khy/shared
 * can fall back to backend/.khy.
 */

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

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

test('pins KHY_DATA_HOME when no explicit data-home env is set', () => {
  const env = {};
  const r = pinDataHome(opts({ env }));
  assert.strictEqual(r.pinned, true);
  assert.strictEqual(r.reason, 'pinned');
  assert.strictEqual(env.KHY_DATA_HOME, '/data/khy');
});

test('every explicit data-home env wins over the pin', () => {
  for (const key of EXPLICIT_ENV) {
    const env = { [key]: '/explicit' };
    const r = pinDataHome(opts({ env }));
    assert.strictEqual(r.pinned, false, key);
    assert.strictEqual(r.reason, 'explicit-env', key);
    assert.strictEqual(env.KHY_DATA_HOME, key === 'KHY_DATA_HOME' ? '/explicit' : undefined, key);
  }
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
  assert.strictEqual(r.reason, 'legacy-exists');
  assert.strictEqual(env.KHY_DATA_HOME, undefined);
  assert.strictEqual(warnings.length, 1);
  assert.match(warnings[0], /\[B8\]/);
});

test('requires the injectable resolver and legacy root', () => {
  assert.throws(() => pinDataHome({ legacyRoot: ROOT }), /getDataHome/);
  assert.throws(() => pinDataHome({ getDataHome: () => '/x' }), /legacyRoot/);
});
