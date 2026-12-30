'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const router = require('./index');

test('upstream router module loads', () => {
  assert.equal(typeof router, 'function');
});
