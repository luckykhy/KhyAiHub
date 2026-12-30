'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { applyDraftStash } = require('../../../../../../../terminal/src/cli/tui/draftStash');

test('Ctrl+S: 有文本时暂存并清空输入', () => {
  const out = applyDraftStash({ value: 'hello', offset: 3, stash: null });
  assert.equal(out.value, '');
  assert.equal(out.offset, 0);
  assert.deepEqual(out.stash, { text: 'hello', offset: 3 });
  assert.match(out.hint, /暂存/);
});

test('Ctrl+S: 空输入时恢复草稿与光标', () => {
  const out = applyDraftStash({ value: '', offset: 0, stash: { text: 'world', offset: 2 } });
  assert.equal(out.value, 'world');
  assert.equal(out.offset, 2);
  assert.equal(out.stash, null);
  assert.match(out.hint, /恢复/);
});

test('Ctrl+S: 空输入且无草稿时保持原样并给出提示', () => {
  const out = applyDraftStash({ value: '', offset: 0, stash: null });
  assert.equal(out.value, '');
  assert.equal(out.offset, 0);
  assert.equal(out.stash, null);
  assert.match(out.hint, /没有/);
});

test('Ctrl+S: 非法 offset/缺省入参 fail-soft', () => {
  const out = applyDraftStash({ value: 'abc', offset: NaN, stash: null });
  assert.deepEqual(out.stash, { text: 'abc', offset: 3 });
  const restored = applyDraftStash({ value: '', offset: undefined, stash: { text: 'x' } });
  assert.equal(restored.value, 'x');
  assert.equal(restored.offset, 1);
});
