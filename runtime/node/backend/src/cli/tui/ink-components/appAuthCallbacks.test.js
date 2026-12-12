'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRunAuthForm, createRunApiKeyConfig } = require('./appAuthCallbacks');

test('auth callbacks read render context lazily', async () => {
  for (const factory of [createRunAuthForm, createRunApiKeyConfig]) {
    let reads = 0;
    const callback = factory(() => {
      reads += 1;
      throw new Error('context read');
    });
    assert.equal(reads, 0);
    await assert.rejects(() => callback('login'), /context read/);
    assert.equal(reads, 1);
  }
});
