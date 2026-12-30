'use strict';

// node:test entry for wrapCjk (tests/ tree convention; run with `node --test`).
const test = require('node:test');
const assert = require('node:assert');

const { wrapCjk, cjkWidth, truncateCjk } = require('../../../../../../../terminal/src/cli/tui/wrapCjk');

const SAMPLES = [
  '｜world｜',
  '[YOLO MODE] cmdc started…',
  '已统计本会话进程（pid 13156，运行 12.1s）',
];

for (const sample of SAMPLES) {
  for (const cols of [20, 36, 60]) {
    test(`wrapCjk ${cols} cols: ${sample}`, () => {
      const lines = wrapCjk(sample, cols);
      assert.ok(lines.length >= 1);
      for (const ln of lines) {
        assert.ok(cjkWidth(ln) <= cols, `row width ${cjkWidth(ln)} > ${cols}: ${JSON.stringify(ln)}`);
      }
      // Join ignoring wrap whitespace must keep every original word / fullwidth
      // character; no ASCII word may be broken across two rows.
      const flat = lines.join(' ');
      if (sample === '｜world｜') {
        assert.equal(flat, '｜world｜');
      } else if (sample.startsWith('[YOLO')) {
        for (const word of ['[YOLO', 'MODE]', 'cmdc', 'started…']) assert.ok(flat.includes(word));
      } else {
        for (const word of ['13156', '12.1s', '（', '）']) assert.ok(flat.includes(word));
      }
      const truncated = truncateCjk(sample, cols);
      assert.ok(cjkWidth(truncated) <= cols);
    });
  }
}

test('wrapCjk keeps explicit newlines', () => {
  assert.deepStrictEqual(wrapCjk('abc\ndef', 20), ['abc', 'def']);
});

test('wrapCjk forces only an over-wide Latin token to split', () => {
  const out = wrapCjk('a'.repeat(25), 10);
  assert.ok(out.length >= 3);
  for (const ln of out) assert.ok(cjkWidth(ln) <= 10);
});
