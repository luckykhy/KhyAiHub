'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./messageStore');

test('message store exposes send and paginated reads', () => {
  assert.equal(typeof moduleUnderTest.sendMessage, 'function');
  assert.equal(typeof moduleUnderTest.listMessages, 'function');
});
