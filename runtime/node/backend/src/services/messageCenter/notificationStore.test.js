'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const moduleUnderTest = require('./notificationStore');

test('notification store exposes state and preference operations', () => {
  assert.equal(typeof moduleUnderTest.updateNotification, 'function');
  assert.equal(typeof moduleUnderTest.updatePreferences, 'function');
});
