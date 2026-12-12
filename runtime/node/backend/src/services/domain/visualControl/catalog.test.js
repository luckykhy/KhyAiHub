'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildCatalog } = require('./catalog');

test('catalog reports all three execution lines from injected probes', () => {
  const result = buildCatalog({
    desktopController: { capabilities: () => ({ success: true, summary: { canSee: true, canActuate: true } }) },
    browserSession: { isActive: () => true },
    gelabConfig: { resolveGelabConfig: () => ({ enabled: true }) },
    phoneBridge: { resolvePhoneBridgeConfig: () => ({ serial: 'device-1' }) },
  });
  assert.deepEqual(result.lines.map((line) => line.line), ['desktop', 'browser', 'phone']);
  assert.equal(result.summary.availableCount, 3);
  assert.match(result.lines[2].detail, /device-1/);
});

test('one failed probe does not hide the other lines', () => {
  const result = buildCatalog({
    desktopController: { capabilities: () => { throw new Error('desktop offline'); } },
    browserSession: { isActive: () => false },
    gelabConfig: { resolveGelabConfig: () => ({ enabled: false }) },
  });
  assert.equal(result.lines[0].available, false);
  assert.match(result.lines[0].reason, /desktop offline/);
  assert.equal(result.lines[1].available, true);
  assert.equal(result.lines[2].available, false);
});
