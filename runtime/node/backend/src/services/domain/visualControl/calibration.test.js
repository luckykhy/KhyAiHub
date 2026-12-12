'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MIN_SAMPLES, calibrate } = require('./calibration');

test('calibration refuses insufficient or single-class samples', () => {
  assert.equal(calibrate([]).ok, false);
  assert.match(calibrate([]).reason, new RegExp(String(MIN_SAMPLES)));
  const singleClass = Array.from({ length: MIN_SAMPLES }, (_, i) => ({ score: i, label: 1 }));
  assert.equal(calibrate(singleClass).ok, false);
  assert.match(calibrate(singleClass).reason, /单类样本/);
});

test('perfectly separated samples produce a usable threshold and AUC', () => {
  const samples = [
    ...Array.from({ length: 100 }, (_, i) => ({ score: i / 100, label: 0 })),
    ...Array.from({ length: 100 }, (_, i) => ({ score: 1 + i / 100, label: 1 })),
  ];
  const result = calibrate(samples);
  assert.equal(result.ok, true);
  assert.equal(result.count, 200);
  assert.equal(result.auc, 1);
  assert.equal(result.precision, 1);
  assert.equal(result.recall, 1);
});
