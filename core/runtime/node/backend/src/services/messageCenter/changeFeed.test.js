'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./changeFeed');

test('changeFeed exports event operations', () => {
  assert.equal(typeof moduleUnderTest.insertEvent, 'function');
  assert.equal(typeof moduleUnderTest.listEvents, 'function');
});
