'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { useAppCommands } = require('./useAppCommands');

test('command hook keeps routing, plan, submit, and picker callbacks together', () => {
  assert.equal(typeof useAppCommands, 'function');
  const source = fs.readFileSync(path.join(__dirname, 'useAppCommands.js'), 'utf8');
  assert.match(source, /runRouted/);
  assert.match(source, /handleSubmit/);
  assert.match(source, /openModelPicker/);
  assert.match(source, /executePlan/);
  assert.match(source, /return \{\s*state:/);
});
