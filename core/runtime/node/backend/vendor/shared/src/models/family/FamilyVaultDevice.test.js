'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('./FamilyVaultDevice');

test('FamilyVaultDevice model keeps its table mapping', () => {
  assert.equal(model.name, 'FamilyVaultDevice');
  assert.ok(model.tableName);
});
