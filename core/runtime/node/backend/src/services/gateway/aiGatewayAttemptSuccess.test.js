'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { finalizeSuccessfulAttempt } = require('./aiGatewayAttemptSuccess');

test('successful attempt finalizes telemetry and returns the host result', async () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-attempt-success-'));
  const previousDataHome = process.env.KHY_DATA_HOME;
  const previousProjectDataHome = process.env.KHY_PROJECT_DATA_HOME;
  process.env.KHY_DATA_HOME = tempHome;
  process.env.KHY_PROJECT_DATA_HOME = tempHome;
  try {
    const calls = [];
    const marker = { success: true, content: 'final' };
    const result = {
      success: true,
      content: 'answer',
      model: 'model-a',
      provider: 'provider-a',
      tokenUsage: { inputTokens: 10, outputTokens: 20 },
    };
    const finalized = await finalizeSuccessfulAttempt({
      self: { _clearAdapterFailure: async (key) => calls.push(['clear', key]) },
      scopedAdapterKey: (key) => `scope:${key}`,
      entry: { key: 'api' },
      adapterDisplayName: 'API',
      startTime: Date.now() - 5,
      _advDiag: null,
      prompt: 'hello',
      options: {},
      result,
      allAttempts: [],
      preferredAdapter: null,
      failedPreferredReason: null,
      pluginChain: { executeAfterResponse: async (payload) => calls.push(['plugin', payload.adapter]) },
      usageTracker: { record: (payload) => calls.push(['usage', payload.success]) },
      diagnostics: { emitModelResponse: () => calls.push(['diagnostics']) },
      emitStatus: (message) => calls.push(['status', message]),
      maybeRecoverFromRefusal: async () => calls.push(['recovery']),
      finishResult: (value) => {
        calls.push(['finish', value.content]);
        return marker;
      },
    });
    assert.equal(finalized, marker);
    assert.ok(calls.some(([kind, value]) => kind === 'clear' && value === 'scope:api'));
    assert.ok(calls.some(([kind, value]) => kind === 'plugin' && value === 'api'));
    assert.ok(calls.some(([kind, value]) => kind === 'usage' && value === true));
    assert.ok(calls.some(([kind]) => kind === 'recovery'));
    assert.ok(calls.some(([kind, value]) => kind === 'finish' && value === 'answer'));
  } finally {
    if (previousDataHome === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = previousDataHome;
    if (previousProjectDataHome === undefined) delete process.env.KHY_PROJECT_DATA_HOME;
    else process.env.KHY_PROJECT_DATA_HOME = previousProjectDataHome;
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});
