'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const anchor = require('./hiddenRoutingAnchor');

test('anchor is a stable constant injected once into worker prompt only', () => {
  assert.equal(anchor.buildWorkerRoutingAnchor(), anchor.ANCHOR);
  const once = anchor.injectWorkerRoutingAnchor('run tests');
  assert.ok(once.startsWith(anchor.ANCHOR));
  assert.equal(anchor.injectWorkerRoutingAnchor(once), once);
  assert.equal(anchor.stripWorkerRoutingAnchor(once), 'run tests');
  assert.equal(anchor.hasWorkerRoutingAnchor('plain main message'), false);
});

test('empty prompt yields empty string', () => {
  assert.equal(anchor.injectWorkerRoutingAnchor('   '), '');
});
