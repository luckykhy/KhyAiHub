'use strict';

// gatewayBackendAvailability — pure availability summary leaf.
const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeBackendAvailability } = require('./gatewayBackendAvailability');

test('only one usable backend lists usable / disabled / circuit-open counts', () => {
  const s = summarizeBackendAvailability({
    adapters: [
      { key: 'commandcode', enabled: true, available: true },
      { key: 'api', enabled: false, available: true },
      { key: 'claude', enabled: true, available: false },
    ],
    getRecentFastFail: () => null,
  });
  assert.equal(s.usableCount, 1);
  assert.deepEqual(s.usableNames, ['commandcode']);
  assert.equal(s.disabledCount, 2);
  assert.equal(s.circuitOpenCount, 0);
  assert.equal(s.line, '可用后端：仅 1 个（commandcode）；未启用 2 个；熔断中 0 个');
});

test('circuit-open adapters are counted separately from disabled', () => {
  const s = summarizeBackendAvailability({
    adapters: [
      { key: 'a', enabled: true, available: true },
      { key: 'b', enabled: true, available: true },
    ],
    getRecentFastFail: (k) => (k === 'b' ? { circuitOpen: true } : null),
  });
  assert.equal(s.usableCount, 1);
  assert.equal(s.circuitOpenCount, 1);
  assert.equal(s.disabledCount, 0);
});

test('>1 usable backend omits the availability line', () => {
  const s = summarizeBackendAvailability({
    adapters: [
      { key: 'a', enabled: true, available: true },
      { key: 'b', enabled: true, available: true },
    ],
    getRecentFastFail: () => null,
  });
  assert.equal(s.usableCount, 2);
  assert.equal(s.line, '');
});

test('bad input never throws', () => {
  assert.equal(summarizeBackendAvailability(null).total, 0);
  assert.equal(summarizeBackendAvailability({ adapters: 'x' }).usableCount, 0);
});
