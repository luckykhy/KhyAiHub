'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./retention');

test('retention exposes a bounded sweep entry', () => {
  assert.equal(typeof moduleUnderTest.sweep, 'function');
});
