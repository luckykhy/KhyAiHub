'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-community-resource-'));
process.env.KHY_DATA_HOME = dataHome;
after(() => fs.rmSync(dataHome, { recursive: true, force: true }));

const model = require('./CommunityResource');

test('CommunityResource model keeps its table and ownership mapping', () => {
  assert.equal(model.name, 'CommunityResource');
  assert.equal(model.tableName, 'community_resources');
  assert.equal(model.rawAttributes.ownerId.field, 'owner_id');
  assert.equal(model.rawAttributes.appId.field, 'app_id');
});
