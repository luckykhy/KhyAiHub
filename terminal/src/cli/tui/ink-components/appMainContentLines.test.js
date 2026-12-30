'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMainContentLines } = require('./appMainContentLines');

test('main content projection reads context lazily', () => {
  let reads = 0;
  const project = createMainContentLines(() => {
    reads += 1;
    throw new Error('context read');
  });
  assert.equal(reads, 0);
  assert.throws(() => project(), /context read/);
  assert.equal(reads, 1);
});

test('transcript-owned layout suppresses the inline main content projection', () => {
  const project = createMainContentLines(() => ({ transcriptOpen: true }));
  assert.deepEqual(project(), []);
});
