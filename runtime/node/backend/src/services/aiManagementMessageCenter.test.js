'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const handler = require('./aiManagementMessageCenter');

test('aiManagementMessageCenter exports its dispatcher', () => {
  assert.equal(typeof handler.handleMessageCenterRequest, 'function');
  assert.equal(typeof handler.setMessageCenterDeps, 'function');
});
