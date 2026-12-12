'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { catalogEnabled, shapeCatalog, shapeLine } = require('./catalogShape');

test('catalog gate defaults on and honors explicit off tokens', () => {
  assert.equal(catalogEnabled({}), true);
  for (const value of ['0', 'false', 'off', 'no']) {
    assert.equal(catalogEnabled({ KHY_VISUAL_CATALOG: value }), false);
  }
});

test('shapeLine strips contract-external fields and bounds text', () => {
  const line = shapeLine({
    line: 'desktop', available: true, mode: 'on', detail: 'x'.repeat(300),
    tools: ['a', 'b'], secret: 'must-not-leak',
  });
  assert.equal(line.available, true);
  assert.equal(line.detail.length, 200);
  assert.equal(line.tools.length, 2);
  assert.equal(Object.hasOwn(line, 'secret'), false);
  assert.match(line.reason, /secret/);
});

test('shapeCatalog fills missing lines and counts only available entries', () => {
  const result = shapeCatalog([{ line: 'phone', available: true }], { enabled: true });
  assert.equal(result.lines.length, 3);
  assert.equal(result.summary.availableCount, 1);
  assert.equal(result.lines[0].available, false);
  assert.match(result.lines[0].reason, /未探测/);
});
