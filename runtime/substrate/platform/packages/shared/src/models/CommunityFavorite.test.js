'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-community-favorite-'));
process.env.KHY_DATA_HOME = dataHome;
after(() => fs.rmSync(dataHome, { recursive: true, force: true }));

const model = require('./CommunityFavorite');

test('CommunityFavorite model keeps its favorite mapping', () => {
  assert.equal(model.name, 'CommunityFavorite');
  assert.equal(model.tableName, 'community_favorites');
  assert.equal(model.rawAttributes.resourceId.field, 'resource_id');
  assert.equal(model.rawAttributes.userId.field, 'user_id');
});
