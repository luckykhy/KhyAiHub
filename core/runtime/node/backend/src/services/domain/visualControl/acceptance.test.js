'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { currentMode, verifyVisualTask } = require('./acceptance');

test('currentMode defaults to observe and recognizes rollback tokens', () => {
  assert.equal(currentMode({}), 'observe');
  assert.equal(currentMode({ KHY_VISUAL_ACCEPTANCE: 'off' }), 'off');
  assert.equal(currentMode({ KHY_VISUAL_ACCEPTANCE: 'strict' }), 'enforce');
});

test('off skips all checks without constructing a verifier', async () => {
  const result = await verifyVisualTask({ mode: 'off', checkpoints: [{ id: 'cp' }] });
  assert.equal(result.verdict, 'off');
  assert.equal(result.checks.length, 0);
  assert.equal(result.blockers.length, 0);
});

test('observe reports failure without blocking while enforce blocks it', async () => {
  const opts = { extraChecks: [{ id: 'assert', passed: false, evidence: 'missing marker' }] };
  const observed = await verifyVisualTask({ ...opts, mode: 'observe' });
  assert.equal(observed.verdict, 'observed_fail');
  assert.equal(observed.blockers.length, 0);
  const enforced = await verifyVisualTask({ ...opts, mode: 'enforce' });
  assert.equal(enforced.verdict, 'fail');
  assert.match(enforced.blockers[0], /missing marker/);
});

test('verifier exceptions become unverified checks instead of escaping', async () => {
  const result = await verifyVisualTask({
    mode: 'enforce',
    checkpoints: [{ id: 'cp', type: 'semantic' }],
    verifier: { verify: async () => { throw new Error('verifier offline'); } },
  });
  assert.equal(result.verdict, 'pending_review');
  assert.equal(result.checks[0].unverified, true);
  assert.match(result.checks[0].evidence, /verifier offline/);
});
