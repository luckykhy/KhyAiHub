'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./utils');

test('message center utils normalize owners and ids', () => {
  assert.equal(moduleUnderTest.normalizeOwnerUserId(7), '7');
  assert.match(moduleUnderTest.newId('test'), /^test_/);
});
