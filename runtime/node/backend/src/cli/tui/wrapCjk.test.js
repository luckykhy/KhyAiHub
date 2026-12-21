'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { wrapCjk, cjkWidth, truncateCjk, tokenizeLine } = require('./wrapCjk');

test('wrapCjk keeps fullwidth punctuation and counts it as 2 columns', () => {
  const lines = wrapCjk('｜world｜', 20);
  assert.deepStrictEqual(lines, ['｜world｜']);
  assert.equal(cjkWidth(lines[0]), 9);
  assert.equal(tokenizeLine('｜')[0].width, 2);
});

test('wrapCjk does not split Latin words / numbers / URLs mid-token', () => {
  const text = 'see https://example.com 12345 package.json';
  for (const cols of [20, 36, 60]) {
    const lines = wrapCjk(text, cols);
    for (const ln of lines) assert.ok(cjkWidth(ln) <= cols);
    const flat = lines.join('\n');
    for (const word of ['https://example.com', '12345', 'package.json']) {
      assert.ok(flat.includes(word));
    }
  }
});

test('wrapCjk wraps CJK at any character and keeps fullwidth brackets', () => {
  const lines = wrapCjk('已统计本会话进程（pid 13156，运行 12.1s）', 20);
  const flat = lines.join('');
  assert.ok(flat.includes('（'));
  assert.ok(flat.includes('）'));
  for (const ln of lines) assert.ok(cjkWidth(ln) <= 20);
});

test('truncateCjk clips to display width with ellipsis', () => {
  const out = truncateCjk('已统计本会话进程（pid 13156）', 12);
  assert.ok(cjkWidth(out) <= 12);
  assert.ok(out.endsWith('…'));
});
