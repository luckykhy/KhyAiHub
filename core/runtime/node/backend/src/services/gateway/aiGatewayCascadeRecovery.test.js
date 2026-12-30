'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recoverCascadeNetwork } = require('./aiGatewayCascadeRecovery');

function networkFailure() {
  return { adapterKey: 'api', errorType: 'network', error: 'ECONNRESET', statusCode: 0 };
}

function baseContext(overrides) {
  return {
    cascadeJitterRetryRounds: 0,
    _cascadeJitterRound: 0,
    gatewayAbort: { signal: { aborted: false } },
    _envGuard: {},
    _isEnvOutageActive: () => false,
    _isNetworkJitterLikeFailure: () => true,
    _isHardDeterministicAttempt: () => false,
    allAttempts: [networkFailure()],
    retryBudgetState: { baseMaxTotalAttempts: 3, totalAdapterAttempts: 0, totalRetryDelayMs: 0 },
    _networkResumeEnabled: false,
    _resumeCyclesUsed: 0,
    _resumeCycleMax: 2,
    _resumeWaitStartedAt: 0,
    _resumeRecovered: false,
    _resumeNote: '',
    _triedAdapters: new Set(['old']),
    _adapterIdx: 0,
    requestSource: 'foreground',
    scopedAdapterKey: (key) => key,
    emitStatus() {},
    _touchGatewayActivity() {},
    _resetEnvOutagePass() {},
    _logGenerateDiagEvent() {},
    self: {
      _clearAdapterFailure: async () => {},
      testAdapter: async () => ({ ok: true }),
      _isHealthyProbeResult: () => true,
    },
    ...overrides,
  };
}

test('cascade recovery is inert when both recovery paths are disabled', async () => {
  const ctx = baseContext();
  assert.equal(await recoverCascadeNetwork(ctx), false);
  assert.equal(ctx._cascadeJitterRound, 0);
  assert.equal(ctx._resumeCyclesUsed, 0);
});

test('jitter recovery clears failures and requests a full cascade retry', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => {
    fn();
    return { unref() {} };
  };
  try {
    const cleared = [];
    const ctx = baseContext({
      cascadeJitterRetryRounds: 1,
      retryBudgetState: { baseMaxTotalAttempts: 3, totalAdapterAttempts: 5, totalRetryDelayMs: 100 },
      _triedAdapters: new Set(['old']),
      _adapterIdx: 2,
      self: { _clearAdapterFailure: async (key) => cleared.push(key) },
    });
    assert.equal(await recoverCascadeNetwork(ctx), true);
    assert.equal(ctx._cascadeJitterRound, 1);
    assert.deepEqual(cleared, ['api']);
    assert.equal(ctx.retryBudgetState.totalAdapterAttempts, 0);
    assert.equal(ctx.retryBudgetState.totalRetryDelayMs, 0);
    assert.deepEqual([...ctx._triedAdapters], []);
    assert.equal(ctx._adapterIdx, 0);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

test('network resume retries the cascade after a healthy probe', async () => {
  const cleared = [];
  const ctx = baseContext({
    _networkResumeEnabled: true,
    _networkResumeMaxMs: 1000,
    _networkResumePollMs: 5,
    _networkResumeProbeTimeoutMs: 100,
    _gatewayHardDeadline: null,
    self: {
      _clearAdapterFailure: async (key) => cleared.push(key),
      testAdapter: async () => ({ ok: true }),
      _isHealthyProbeResult: () => true,
    },
  });
  assert.equal(await recoverCascadeNetwork(ctx), true);
  assert.equal(ctx._resumeCyclesUsed, 1);
  assert.equal(ctx._resumeRecovered, true);
  assert.deepEqual(cleared, ['api']);
  assert.equal(ctx._adapterIdx, 0);
});
