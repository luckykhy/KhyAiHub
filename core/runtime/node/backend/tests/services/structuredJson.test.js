'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const sj = require('../../src/services/structuredJson');

test('parseJsonLoose handles objects, JSON strings, fences and embedded JSON', () => {
  assert.deepEqual(sj.parseJsonLoose({ a: 1 }), { a: 1 });
  assert.deepEqual(sj.parseJsonLoose('{"a":1}'), { a: 1 });
  assert.deepEqual(sj.parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(sj.parseJsonLoose('prefix {"a":1,"b":[2]} suffix'), { a: 1, b: [2] });
  assert.equal(sj.parseJsonLoose('plain text'), undefined);
  assert.equal(sj.parseJsonLoose(null), undefined);
  assert.equal(sj.isStructuredJson('[1,2]'), true);
  assert.equal(sj.isStructuredJson('plain'), false);
});

test('formatJsonPretty and formatJsonLines indent/structure JSON and cap size', () => {
  const pretty = sj.formatJsonPretty({ a: 1, b: [1, 2] });
  assert.match(pretty, /\n  "a": 1,/);
  assert.match(pretty, /\n  "b": \[/);
  const lines = sj.formatJsonLines({ a: { b: 1 } }, { maxLines: 2 });
  assert.equal(lines.length, 3);
  assert.match(lines[2], /JSON/);
  const clipped = sj.formatJsonPretty({ big: 'x'.repeat(200) }, { maxChars: 60 });
  assert.match(clipped, /JSON 已截断/);
});

test('describeJsonShape summarizes arrays/result counts/object fields', () => {
  assert.equal(sj.describeJsonShape('[1,2,3]'), '3 项');
  assert.equal(sj.describeJsonShape('{"results":[1,2],"total":2}'), '2 条结果');
  assert.match(sj.describeJsonShape('{"a":1,"b":2,"c":3}'), /JSON 对象 · 3 字段/);
  assert.equal(sj.describeJsonShape('plain'), '');
});

test('formatJsonFence wraps pure JSON text and leaves prose untouched', () => {
  const fenced = sj.formatJsonFence('{"a":1,"b":[2]}');
  assert.match(fenced, /^```json\n/);
  assert.match(fenced, /\n  "a": 1,/);
  assert.match(fenced, /\n```$/);
  assert.equal(sj.formatJsonFence('普通回答，不是 JSON'), '普通回答，不是 JSON');
  assert.equal(sj.formatJsonFence('前缀 {"a":1} 后缀'), '前缀 {"a":1} 后缀');
});
