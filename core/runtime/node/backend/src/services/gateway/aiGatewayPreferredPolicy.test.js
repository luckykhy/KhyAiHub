'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyPreferredPolicy } = require('./aiGatewayPreferredPolicy');

function withEnv(values, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('auto policy applies the selected adapter first when observation is disabled', () => {
  withEnv({ KHY_AUTO_MODEL_OBSERVE: '0' }, () => {
    const state = {
      options: {},
      orderedAdapters: [{ key: 'relay' }, { key: 'api' }],
      protocolHintLockedAdapter: '',
    };
    const result = applyPreferredPolicy({
      preferredAdapter: 'auto',
      preferredModel: '',
      prompt: 'hello',
      hasImageInput: false,
      _glmVisionPinned: false,
      _pinSourceNow: 'env',
      userPinnedAdapter: false,
      strictPreferredOnly: false,
      defaultRouteOptions: {},
      autoTierRouter: {},
      modeAxisStatus: {},
      routeModeChannel: {},
      routeModeOf: () => null,
      resolvePreferredModelForAdapter: () => '',
      emitStatus() {},
      finishResult: (value) => value,
      self: {
        autoSelectModel: () => ({ adapter: 'api', model: 'selected-model' }),
        _adapters: [],
      },
      get options() { return state.options; },
      set options(value) { state.options = value; },
      get orderedAdapters() { return state.orderedAdapters; },
      set orderedAdapters(value) { state.orderedAdapters = value; },
      get protocolHintLockedAdapter() { return state.protocolHintLockedAdapter; },
      set protocolHintLockedAdapter(value) { state.protocolHintLockedAdapter = value; },
    });
    assert.equal(result.handled, false);
    assert.equal(state.options.model, 'selected-model');
    assert.deepEqual(state.orderedAdapters.map((entry) => entry.key), ['api', 'relay']);
    assert.equal(state.protocolHintLockedAdapter, 'api');
  });
});

test('invalid explicit pin fails fast without cascading', () => {
  withEnv({ KHY_ENV_PIN_VALIDATION: '1' }, () => {
    const marker = { success: false, errorType: 'env_pin_invalid' };
    const result = applyPreferredPolicy({
      preferredAdapter: 'codex',
      preferredModel: '',
      prompt: 'hello',
      hasImageInput: false,
      _glmVisionPinned: false,
      _pinSourceNow: 'caller',
      userPinnedAdapter: true,
      strictPreferredOnly: true,
      options: {},
      orderedAdapters: [{ key: 'codex', enabled: false, available: false }],
      protocolHintLockedAdapter: '',
      defaultRouteOptions: {},
      emitStatus() {},
      finishResult: () => marker,
      self: {
        _adapters: [{ key: 'codex', enabled: false, available: false }],
        _envPinModelResolver: () => 'unknown',
      },
    });
    assert.equal(result.handled, true);
    assert.equal(result.result, marker);
  });
});
