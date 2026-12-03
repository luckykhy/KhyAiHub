'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./db');

test('message center db manager exposes lifecycle helpers', () => {
  assert.equal(typeof moduleUnderTest.getDb, 'function');
  assert.equal(typeof moduleUnderTest.shutdown, 'function');
});
