'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('./FamilyVaultRecord');

test('FamilyVaultRecord model keeps its table mapping', () => {
  assert.equal(model.name, 'FamilyVaultRecord');
  assert.ok(model.tableName);
});
