'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateEffect } = require('./effect');

test('effect skips only when no expectation was declared', () => {
  assert.equal(evaluateEffect({}, {}, {}).status, 'skip');
  assert.equal(evaluateEffect(null, {}, {}).status, 'skip');
});

test('effect honors explicit sizeChanged and width fallback', () => {
  assert.equal(evaluateEffect({ sizeChanged: true }, { width: 10 }, { width: 12 }).status, 'pass');
  assert.equal(evaluateEffect({ sizeChanged: false }, { width: 10 }, { sizeChanged: true }).status, 'fail');
  assert.equal(evaluateEffect({ sizeChanged: true }, {}, {}).status, 'fail');
});

test('effect requires every declared expectation to match', () => {
  const pass = evaluateEffect({ changed: true, sizeChanged: false }, {}, { changed: true, sizeChanged: false });
  assert.equal(pass.status, 'pass');
  const fail = evaluateEffect({ changed: true, sizeChanged: false }, {}, { changed: false, sizeChanged: false });
  assert.equal(fail.status, 'fail');
  assert.match(fail.evidence, /changed=false/);
});
