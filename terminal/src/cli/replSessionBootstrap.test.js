'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { bootstrapRepl } = require('./replSessionBootstrap');

test('bootstrap module owns pre-readline startup and returns explicit state', () => {
  assert.equal(typeof bootstrapRepl, 'function');
  const source = fs.readFileSync(path.join(__dirname, 'replSessionBootstrap.js'), 'utf8');
  assert.match(source, /oneShotPrompt/);
  assert.match(source, /tuiSession/);
  assert.match(source, /__replReturn/);
  assert.match(source, /state:/);
  assert.doesNotMatch(source, /rl\.on\('line'/);
});
