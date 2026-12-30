'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequestRecovery } = require('./aiGatewayRequestRecovery');

function fixture(options = {}) {
  const messages = [];
  const host = {
    _contextWindowCache: new Map(),
    _setContextWindowCache(model, limit) { this._contextWindowCache.set(model, limit); },
    async _clearAdapterFailure() {},
  };
  const recovery = createRequestRecovery({
    host,
    options,
    emitStatus: (text) => messages.push(text),
    scopedAdapterKey: (key) => key,
  });
  return { recovery, host, messages };
}

test('request recovery classifies source and defaults flags', () => {
  assert.equal(fixture().recovery.requestSource, 'foreground');
  assert.equal(fixture({ requestSource: 'background' }).recovery.requestSource, 'background');
  assert.equal(fixture({ requestSource: 'internal' }).recovery.requestSource, 'internal');
  assert.equal(fixture({ requestSource: 'invalid' }).recovery.requestSource, 'foreground');
});

test('context overflow shrink happens once and updates shared state', () => {
  const previous = process.env.KHY_CONTEXT_OVERFLOW_AUTO_ADJUST;
  try {
    process.env.KHY_CONTEXT_OVERFLOW_AUTO_ADJUST = '1';
    const { recovery } = fixture();
    const adapterOpts = { maxTokens: 1000, _maxTokensPolicy: {} };
    const first = recovery.tryContextOverflowAdjust(adapterOpts, 'maximum context length is 128000 tokens', 0, 3);
    assert.equal(first.adjusted, false, 'limit-only sentinel must not shrink');
    const second = recovery.tryContextOverflowAdjust(adapterOpts, 'prompt is too long: 127000 tokens > 128000 maximum', 0, 3);
    assert.equal(second.adjusted, true);
    assert.equal(recovery.state.contextOverflowAdjusted, true);
    assert.ok(recovery.state.maxTokensShrunkTo < 1000);
    assert.equal(adapterOpts._maxTokensPolicy.shrunk, true);
    const third = recovery.tryContextOverflowAdjust(adapterOpts, 'prompt has 127000 tokens, limit 128000', 1, 3);
    assert.equal(third.adjusted, false);
  } finally {
    if (previous === undefined) delete process.env.KHY_CONTEXT_OVERFLOW_AUTO_ADJUST;
    else process.env.KHY_CONTEXT_OVERFLOW_AUTO_ADJUST = previous;
  }
});

test('credential refresh is single-flight per adapter', async () => {
  const previous = process.env.KHY_AUTO_CREDENTIAL_REFRESH;
  try {
    process.env.KHY_AUTO_CREDENTIAL_REFRESH = '1';
    const { recovery, host } = fixture();
    let calls = 0;
    host._clearAdapterFailure = async () => { calls += 1; };
    const entry = { key: 'api', adapter: { refreshCredential: async () => ({ ok: true }) } };
    assert.equal(await recovery.tryCredentialRefresh(entry, 'API'), true);
    assert.equal(await recovery.tryCredentialRefresh(entry, 'API'), false);
    assert.equal(calls, 1);
  } finally {
    if (previous === undefined) delete process.env.KHY_AUTO_CREDENTIAL_REFRESH;
    else process.env.KHY_AUTO_CREDENTIAL_REFRESH = previous;
  }
});
