'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('./FamilyVault');

test('FamilyVault model keeps its table mapping', () => {
  assert.equal(model.name, 'FamilyVault');
  assert.equal(model.tableName, 'family_vaults');
});
