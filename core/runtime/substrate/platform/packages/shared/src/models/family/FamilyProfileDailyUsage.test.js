'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const model = require('./FamilyProfileDailyUsage');

test('FamilyProfileDailyUsage model keeps its table mapping', () => {
  assert.equal(model.name, 'FamilyProfileDailyUsage');
  assert.ok(model.tableName);
});
