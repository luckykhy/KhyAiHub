'use strict';

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');

const parity = require('../../scripts/parityScorecard');
const gateC = require('../../scripts/gateCScorecard');

function parityProbe(id) {
  const dimension = parity.DIMENSIONS.find((row) => row.id === id);
  assert.ok(dimension, `missing Gate A dimension ${id}`);
  return dimension.run();
}

function gateCProbe(id) {
  const dimension = gateC.DIMENSIONS.find((row) => row.id === id);
  assert.ok(dimension, `missing Gate C dimension ${id}`);
  return dimension.probe();
}

describe('parity scorecards probe the implementation, not the re-export', () => {
  test('Gate A V1 sees the real loop guards and closure wiring', () => {
    const result = parityProbe('V1');
    assert.equal(result.score, 4, result.detail);
    assert.match(result.detail, /loop=true maxIter=true streamGuard=true closure=true/);
  });

  test('Gate C C6 sees bounded iteration, stream guard and closure', () => {
    const result = gateCProbe('C6');
    assert.equal(result.score, 3, result.reason);
    assert.deepEqual(result.evidence, {
      hasMaxIter: true,
      hasStreamGuard: true,
      hasClosure: true,
    });
  });

  test('Gate C C7 sees the post-tool verification seam', () => {
    const result = gateCProbe('C7');
    assert.equal(result.score, 2, result.reason);
    assert.deepEqual(result.evidence, {
      hasProgressCheck: true,
      hasIntermediateCheck: true,
    });
  });
});
