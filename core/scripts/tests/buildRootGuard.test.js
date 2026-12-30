'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { BUILD_ROOT, classifyPath } = require('../lib/buildRootGuard');

const parasiticPath = 'desktop/src/renderer/assets/pet';

function registry(entry) {
  return { meta: { parasiticBudget: 1 }, outputs: [entry] };
}

test('the canonical build root is core/entries', () => {
  assert.equal(BUILD_ROOT, 'core/entries');
  assert.deepEqual(classifyPath('core/entries/pip', registry({
    id: 'pip-dist',
    path: 'core/entries/pip',
    rebuild: 'python -m build',
    inBuildAll: true,
  }), { today: '2026-12-30' }), []);
});

test('a parasitic entry registered by path is not reported as unregistered', () => {
  const findings = classifyPath(parasiticPath, registry({
    id: 'pet-assets-desktop',
    path: parasiticPath,
    parasitic: true,
    hook: 'pretest',
    sunset: '2027-06-30',
  }), { parasitic: { [parasiticPath]: 'required by renderer' }, today: '2026-12-03' });
  assert.deepEqual(findings, []);
});

test('a parasitic entry registered by legacyPath remains supported', () => {
  const findings = classifyPath(parasiticPath, registry({
    id: 'pet-assets-desktop',
    path: 'core/entries/pet',
    legacyPath: parasiticPath,
    parasitic: true,
    hook: 'pretest',
    sunset: '2027-06-30',
  }), { parasitic: { [parasiticPath]: 'required by renderer' }, today: '2026-12-03' });
  assert.deepEqual(findings, []);
});
