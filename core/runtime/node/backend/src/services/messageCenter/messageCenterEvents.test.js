'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./messageCenterEvents');

test('message center events support subscribe and reset', () => {
  let seen = null;
  const unsubscribe = moduleUnderTest.subscribe((event) => { seen = event; });
  moduleUnderTest.publish({ type: 'test' });
  unsubscribe();
  assert.equal(seen.type, 'test');
  moduleUnderTest._resetForTest();
});
