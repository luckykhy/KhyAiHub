'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setupReplInput } = require('./replSessionInput');

test('input module owns readline rendering, pickers, paste, and busy helpers', () => {
  assert.equal(typeof setupReplInput, 'function');
  const source = fs.readFileSync(path.join(__dirname, 'replSessionInput.js'), 'utf8');
  assert.match(source, /ctx\._renderSlashPicker/);
  assert.match(source, /_consumeBracketedPaste/);
  assert.match(source, /showBusyInterjectPrompt/);
  assert.match(source, /state:/);
  assert.doesNotMatch(source, /rl\.on\('line'/);
});
