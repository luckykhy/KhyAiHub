'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const thresholds = require('./thresholds');

test('thresholds expose stable defaults', () => {
  assert.deepEqual(thresholds.snapshot({}), thresholds.DEFAULTS);
  assert.equal(thresholds.stuckStreak(), 2);
});

test('threshold env values are clamped and invalid values fall back', () => {
  assert.equal(thresholds.screenChangeBits({ KHY_VISUAL_CHANGE_BITS: '0' }), 1);
  assert.equal(thresholds.screenChangeBits({ KHY_VISUAL_CHANGE_BITS: '999' }), 64);
  assert.equal(thresholds.screenChangeLuma({ KHY_VISUAL_CHANGE_LUMA: 'bad' }), 2);
  assert.equal(thresholds.iouDedup({ KHY_VISUAL_IOU: '2' }), 1);
  assert.equal(thresholds.safetyBudget({ KHY_DESKTOP_MAX_ACTUATIONS: '0' }), 1);
});
