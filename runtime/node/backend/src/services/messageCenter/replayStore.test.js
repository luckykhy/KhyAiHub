'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./replayStore');

test('replay store exposes cursor and replay operations', () => {
  assert.equal(typeof moduleUnderTest.acknowledge, 'function');
  assert.equal(typeof moduleUnderTest.replay, 'function');
});
