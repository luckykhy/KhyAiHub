'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./messageCenterService');

test('message center service exposes the public operations', () => {
  for (const name of ['resolveSession', 'sendMessage', 'markRead', 'replay', 'consumeMessages']) {
    assert.equal(typeof moduleUnderTest[name], 'function', name);
  }
});
