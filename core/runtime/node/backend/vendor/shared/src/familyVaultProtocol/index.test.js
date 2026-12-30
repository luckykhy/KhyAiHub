'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const protocol = require('./index');

test('family vault protocol exposes validators', () => {
  assert.equal(typeof protocol.validateVaultWrap, 'function');
  assert.equal(typeof protocol.validateSyncPayload, 'function');
});
