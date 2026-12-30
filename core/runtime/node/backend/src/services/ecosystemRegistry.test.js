'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getEcosystemApp, listEcosystemApps } = require('./ecosystemRegistry');

test('ecosystem defaults contain unique ids and valid ordering', () => {
  const apps = listEcosystemApp();
  assert.ok(apps.length > 0);
  assert.equal(new Set(apps.map((app) => app.id)).size, apps.length);
  assert.ok(apps.every((app) => app.name && app.url));
  assert.deepEqual(apps.map((app) => app.order), apps.map((_, index) => index));
});

test('ecosystem override rejects malformed entries and supports lookup', () => {
  const previous = process.env.KHY_ECOSYSTEM_APPS_JSON;
  try {
    process.env.KHY_ECOSYSTEM_APPS_JSON = JSON.stringify([
      { id: 'a', name: 'A', url: 'https://example.com/a', order: 2 },
      { id: 'b', name: 'B', url: 'https://example.com/b', order: 1 },
      { id: 'bad', name: '' },
    ]);
    assert.deepEqual(listEcosystemApps().map((app) => app.id), ['b', 'a']);
    assert.equal(getEcosystemApp('a').name, 'A');
    assert.equal(getEcosystemApp('missing'), null);
    process.env.KHY_ECOSYSTEM_APPS_JSON = '{bad json';
    assert.ok(listEcosystemApps().length > 0);
  } finally {
    if (previous === undefined) delete process.env.KHY_ECOSYSTEM_APPS_JSON;
    else process.env.KHY_ECOSYSTEM_APPS_JSON = previous;
  }
});

function listEcosystemApp() {
  return listEcosystemApps();
}
