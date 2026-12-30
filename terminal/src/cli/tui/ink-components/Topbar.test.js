'use strict';

const test = require('node:test');
const assert = require('node:assert');

test('Topbar module exports a component function', () => {
  const Topbar = require('./Topbar');
  assert.equal(typeof Topbar, 'function');
});
