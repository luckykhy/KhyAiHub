'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { useAppSessionState } = require('./useAppSessionState');

test('session-state hook owns startup, overlays, selection refs, and mount effects', () => {
  assert.equal(typeof useAppSessionState, 'function');
  const source = fs.readFileSync(path.join(__dirname, 'useAppSessionState.js'), 'utf8');
  assert.match(source, /useState/);
  assert.match(source, /useEffect/);
  assert.match(source, /messageCenterProviderRef/);
  assert.match(source, /_selectRegionRef/);
  assert.match(source, /return \{\s*state:/);
});
