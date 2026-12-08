'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

function loadModel() {
  const databasePath = require.resolve('../config/database');
  const previous = require.cache[databasePath];
  require.cache[databasePath] = {
    id: databasePath, filename: databasePath, loaded: true,
    exports: { sequelize: { define: (name, attributes, options) => ({ name, attributes, options }) } },
  };
  try {
    return require('./OAuthAuthorizationCode');
  } finally {
    if (previous) require.cache[databasePath] = previous;
    else delete require.cache[databasePath];
  }
}

test('OAuth authorization code schema keeps hashes unique and consumption nullable', () => {
  const model = loadModel();
  assert.equal(model.name, 'OAuthAuthorizationCode');
  assert.equal(model.options.tableName, 'oauth_authorization_codes');
  assert.equal(model.attributes.codeHash.unique, true);
  assert.equal(model.attributes.codeHash.allowNull, false);
  assert.equal(model.attributes.usedAt.allowNull, true);
  assert.equal(model.attributes.expiresAt.allowNull, false);
});
