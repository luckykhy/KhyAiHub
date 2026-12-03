'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./readStateStore');

test('read state store exposes cursor operations', () => {
  assert.equal(typeof moduleUnderTest.getReadState, 'function');
  assert.equal(typeof moduleUnderTest.markRead, 'function');
});
