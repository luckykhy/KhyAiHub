'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRoutedCommand } = require('./appRoutedCommand');

test('routed command reads render context lazily', async () => {
  let reads = 0;
  const run = createRoutedCommand(() => {
    reads += 1;
    return {};
  });
  assert.equal(reads, 0);
  await run('   ');
  assert.equal(reads, 1);
});
