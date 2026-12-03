'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./schema');

test('schema exposes its version and initializer', () => {
  assert.equal(moduleUnderTest.SCHEMA_VERSION, 1);
  assert.equal(typeof moduleUnderTest.ensureSchema, 'function');
});
