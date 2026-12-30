'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./errors');

test('message center errors carry stable codes', () => {
  const error = moduleUnderTest.notFound();
  assert.equal(error.code, 'NOT_FOUND');
  assert.equal(error.status, 404);
});
