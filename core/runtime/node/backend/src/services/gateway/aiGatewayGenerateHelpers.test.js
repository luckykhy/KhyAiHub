'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  _bareModelFromRoutingId,
  _buildAdapterRaceArms,
  _collectApiPoolCascadeCandidates,
  _pickModelForCascadePool,
  _tracePoolNoKeySkip,
} = require('./aiGatewayGenerateHelpers');

test('routing ids keep the model segment intact for pool reselection', () => {
  assert.equal(_bareModelFromRoutingId('api:pool:provider/model'), 'provider/model');
  assert.equal(_bareModelFromRoutingId('provider/model'), 'provider/model');
  assert.equal(_bareModelFromRoutingId(''), '');
});

test('pool cascade refuses disabled or unconfigured inputs', () => {
  assert.deepEqual(_collectApiPoolCascadeCandidates({ allowCascade: false, pool: {} }), []);
  assert.deepEqual(_collectApiPoolCascadeCandidates({ pool: null }), []);
  assert.equal(_pickModelForCascadePool('', 'model'), null);
});

test('pool skip trace records one virtual attempt and emits a status line', () => {
  const previous = process.env.KHY_POOL_SKIP_TRACE;
  try {
    process.env.KHY_POOL_SKIP_TRACE = '1';
    const attempts = [];
    const messages = [];
    const ctx = { adapterKey: 'api', adapterDisplayName: 'API', allAttempts: attempts, emitStatus: (text) => messages.push(text) };
    _tracePoolNoKeySkip('empty-pool', ctx);
    _tracePoolNoKeySkip('empty-pool', ctx);
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].virtualSkip, true);
    assert.equal(attempts[0].errorType, 'no_available_key');
    assert.equal(messages.length, 2);
  } finally {
    if (previous === undefined) delete process.env.KHY_POOL_SKIP_TRACE;
    else process.env.KHY_POOL_SKIP_TRACE = previous;
  }
});

test('abort race arms honor the parent timeout gate', () => {
  const previous = process.env.KHY_GATEWAY_HARD_TIMEOUT;
  try {
    process.env.KHY_GATEWAY_HARD_TIMEOUT = '0';
    const adapter = Promise.resolve('adapter');
    const timeout = Promise.resolve('timeout');
    const result = _buildAdapterRaceArms(adapter, timeout, new AbortController().signal);
    assert.deepEqual(result.arms, [adapter, timeout]);
    assert.doesNotThrow(() => result.cleanup());
  } finally {
    if (previous === undefined) delete process.env.KHY_GATEWAY_HARD_TIMEOUT;
    else process.env.KHY_GATEWAY_HARD_TIMEOUT = previous;
  }
});
