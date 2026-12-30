'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOnSelectEvent, createPerformRewind } = require('./appSelectionCallbacks');

test('selection callbacks read render context lazily', async () => {
  for (const factory of [createOnSelectEvent, createPerformRewind]) {
    let reads = 0;
    const callback = factory(() => {
      reads += 1;
      throw new Error('context read');
    });
    assert.equal(reads, 0);
    await assert.rejects(() => Promise.resolve().then(() => callback('move', {})), /context read/);
    assert.equal(reads, 1);
  }
});

test('selection event is inert when the selection leaf is unavailable', () => {
  const onSelect = createOnSelectEvent(() => ({ _selectMod: null }));
  assert.equal(onSelect('move', { row: 1, col: 1 }), undefined);
});
