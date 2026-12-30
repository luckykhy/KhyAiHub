'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-community-member-'));
process.env.KHY_DATA_HOME = dataHome;
after(() => fs.rmSync(dataHome, { recursive: true, force: true }));

const model = require('./CommunityMember');

test('CommunityMember model keeps its unique membership mapping', () => {
  assert.equal(model.name, 'CommunityMember');
  assert.equal(model.tableName, 'community_members');
  assert.equal(model.rawAttributes.resourceId.field, 'resource_id');
  assert.equal(model.rawAttributes.userId.field, 'user_id');
  assert.ok(model.options.indexes.some((index) => index.unique && index.fields.includes('resource_id') && index.fields.includes('user_id')));
});
