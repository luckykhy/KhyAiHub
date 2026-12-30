'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createOpenModelPicker,
  createResolveModelPicker,
  createOpenModelPickerForVendor,
} = require('./appModelPickerCallbacks');

test('model picker callbacks read render context lazily', async () => {
  for (const factory of [createOpenModelPicker, createResolveModelPicker, createOpenModelPickerForVendor]) {
    let reads = 0;
    const callback = factory(() => {
      reads += 1;
      throw new Error('context read');
    });
    assert.equal(reads, 0);
    await assert.rejects(() => callback('api', 'model'), /context read/);
    assert.equal(reads, 1);
  }
});
