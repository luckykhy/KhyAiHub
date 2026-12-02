'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('./FamilyVaultMember');

test('FamilyVaultMember model keeps its table mapping', () => {
  assert.equal(model.name, 'FamilyVaultMember');
  assert.ok(model.tableName);
});
