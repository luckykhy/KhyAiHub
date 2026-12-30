'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const provider = require('./messageCenterProvider');

test('messageCenterProvider exposes lifecycle and gate helpers', () => {
  assert.equal(typeof provider.createMessageCenterProvider, 'function');
  assert.equal(provider.isMessageCenterEnabled({ KHY_MESSAGE_CENTER: '0' }), false);
  assert.equal(provider.isMessageCenterEnabled({}), true);
});
