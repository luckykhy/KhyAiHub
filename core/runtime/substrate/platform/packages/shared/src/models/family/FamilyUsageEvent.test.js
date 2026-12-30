'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('./FamilyUsageEvent');

test('FamilyUsageEvent model keeps its table mapping', () => {
  assert.equal(model.name, 'FamilyUsageEvent');
  assert.ok(model.tableName);
});
