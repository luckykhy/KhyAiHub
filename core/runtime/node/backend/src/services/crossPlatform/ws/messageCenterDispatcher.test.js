'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dispatcher = require('./messageCenterDispatcher');

test('messageCenterDispatcher exports replay and frame handling', () => {
  assert.equal(typeof dispatcher.sendReplay, 'function');
  assert.equal(typeof dispatcher.handle, 'function');
});
