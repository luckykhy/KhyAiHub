'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const routeSource = fs.readFileSync(path.join(__dirname, 'community.js'), 'utf8');
const serverSource = fs.readFileSync(path.resolve(__dirname, '..', '..', 'server.js'), 'utf8');

test('server mounts the community router under /api/community', () => {
  assert.match(serverSource, /const communityRoutes = require\(['"]\.\/src\/routes\/community['"]\)/);
  assert.match(serverSource, /app\.use\(\s*['"]\/api\/community['"]\s*,\s*communityRoutes\s*\)/);
});

test('community router exposes resource, membership, and favorite endpoints', () => {
  assert.match(routeSource, /router\.get\(\s*['"]\/resources['"]/);
  assert.match(routeSource, /router\.post\(\s*['"]\/resources['"]/);
  assert.match(routeSource, /router\.patch\(\s*['"]\/resources\/:id['"]/);
  assert.match(routeSource, /router\.delete\(\s*['"]\/resources\/:id['"]/);
  assert.match(routeSource, /router\.get\(\s*['"]\/resources\/:id\/members['"]/);
  assert.match(routeSource, /router\.post\(\s*['"]\/resources\/:id\/members['"]/);
  assert.match(routeSource, /router\.post\(\s*['"]\/resources\/:id\/favorite['"]/);
});
