'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./sessionRegistry');

test('session registry exposes canonical session operations', () => {
  assert.equal(typeof moduleUnderTest.resolveSession, 'function');
  assert.equal(typeof moduleUnderTest.claimRuntime, 'function');
});
