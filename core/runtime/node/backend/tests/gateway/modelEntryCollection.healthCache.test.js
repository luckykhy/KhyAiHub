'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-model-health-cache-'));
process.env.KHY_ZEN_STABILITY_FILE = path.join(TMP, 'stability.json');
process.env.KHY_MODEL_HEALTH_CACHE_MS = '5000';

const stability = require('../../src/services/zenModelStability');
const collection = require('../../src/services/gateway/modelEntryCollection');
const QUOTA_BODY =
  'FreeUsageLimitError Free usage limit reached. Free models work in OpenCode (https://opencode.ai)';
const MODEL = 'api:opencode-zen:mimo-v2.6-flash-free';

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('health cache refreshes immediately after quota recovery and later outcomes', () => {
  stability._reset();
  collection._clearHealthCache();

  for (let i = 0; i < 5; i += 1) {
    stability.recordOutcome('mimo-v2.6-flash-free', false, {
      errorMsg: QUOTA_BODY,
      quotaResetAt: Date.now() + 60 * 60 * 1000,
    });
  }
  const exhausted = collection._healthOf(MODEL);
  assert.equal(exhausted.tier, 'exhausted');
  assert.ok(exhausted.resetAt > Date.now());

  // A success after quota reset must invalidate the cached exhausted classification.
  stability.recordOutcome('mimo-v2.6-flash-free', true);
  assert.deepEqual(collection._healthOf(MODEL), { tier: 'flappy', resetAt: 0 });

  // Once enough successes arrive, the cached warning must disappear as well.
  for (let i = 0; i < 13; i += 1) {
    stability.recordOutcome('mimo-v2.6-flash-free', true);
  }
  assert.equal(collection._healthOf(MODEL), null);
});

test('cached empty health is invalidated when new failures arrive', () => {
  stability._reset();
  collection._clearHealthCache();
  const model = 'api:opencode-zen:new-free-model';
  assert.equal(collection._healthOf(model), null);

  for (let i = 0; i < 5; i += 1) {
    stability.recordOutcome('new-free-model', false, { statusCode: 429 });
  }
  assert.deepEqual(collection._healthOf(model), { tier: 'flappy', resetAt: 0 });
});
