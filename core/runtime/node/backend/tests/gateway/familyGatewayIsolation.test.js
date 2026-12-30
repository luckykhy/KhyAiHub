'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'family-gateway-'));
process.env.KHY_DATA_HOME = dataDir;
process.env.KHY_PROJECT_DATA_HOME = path.join(dataDir, 'project');
process.env.GATEWAY_COOLDOWN_SELF_HEAL_ENABLED = 'false';
process.env.GATEWAY_POOL_MAX_RETRIES = '1';
process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS = '0';
const gateway = require('../../src/services/gateway/aiGateway');
let fakeaFails = true;
let lastGenerateOptions = null;

function adapter(key, fail) {
  return {
    key, enabled: true, available: true, priority: key === 'fakea' ? 10 : 1,
    adapter: {
      detect: () => true,
      getStatus: () => ({ name: key, available: true }),
      generate: async (_prompt, options) => {
        lastGenerateOptions = options;
        return (key === 'fakea' ? fakeaFails : fail)
        ? { success: false, content: '', provider: key, adapter: key, error: 'rate limited', errorType: 'rate_limit', statusCode: 429, attempts: [] }
        : { success: true, content: key, provider: key, adapter: key, attempts: [] };
      },
    },
  };
}

function resolveCredentials() {
  return { profile: { provider: 'fake' }, key: { keyId: 'same-key', secret: 'vault-only-secret', provider: 'fake', apiEndpoint: 'https://example.invalid/v1' } };
}
resolveCredentials.assessBudget = async () => ({ allowed: true, state: 'within_budget' });
const credentialOptions = { _familyCredentialResolver: resolveCredentials };
const identity = (id, adapters) => ({ ...credentialOptions, preferredAdapter: 'auto', model: 'm', profileId: id, profile: { adapters } });

beforeEach(() => {
  gateway._initialized = true;
  gateway._adapters = [adapter('fakea', true), adapter('fakeb', false)];
  fakeaFails = true;
  lastGenerateOptions = null;
  gateway._adapterLastError = {};
  gateway._adapterFailures = {};
  gateway._fastFailProbeMeta = {};
  gateway._failoverOrderCache = null;
});

test('profile A 429 does not poison profile B using the same gateway adapter', async () => {
  const a = await gateway.generate('profile isolation request', identity('a', ['fakea', 'fakeb']));
  assert.equal(a.success, true, JSON.stringify(a));
  assert.equal(a.adapter, 'fakeb');
  fakeaFails = false;
  const b = await gateway.generate('profile isolation request', { ...identity('b', ['fakea', 'fakeb']), preferredAdapter: 'fakea' });
  assert.equal(b.success, true);
  assert.equal(b.adapter, 'fakea');
});

test('profile candidate allow-list prevents fallback outside the profile', async () => {
  const result = await gateway.generate('bounded fallback request', identity('bounded', ['fakea']));
  assert.equal(result.success, false, JSON.stringify(result));
  assert.equal(result.adapter, 'none');
  assert.equal(gateway._adapterLastError['profile:bounded:fakea'] !== undefined, true);
  assert.equal(gateway._adapterLastError.fakea, undefined);
});

test('locked profile fails explicitly without using a global key', async () => {
  const result = await gateway.generate('locked request', {
    profileId: 'locked', model: 'm', apiKey: 'global-must-not-be-used',
    _familyCredentialResolver: () => { throw new Error('vault is locked'); },
  });
  assert.equal(result.success, false);
  assert.equal(result.errorType, 'family_vault_locked');
  assert.equal(lastGenerateOptions, null);
  assert.equal(JSON.stringify(result).includes('global-must-not-be-used'), false);
});

test('resolved vault secret is injected into the adapter but never into the result', async () => {
  fakeaFails = false;
  const result = await gateway.generate('vault request', {
    profileId: 'vault', preferredAdapter: 'fakea', model: 'm',
    _familyCredentialResolver: Object.assign(() => ({
      profile: { provider: 'fake', defaultModel: 'm' },
      key: { keyId: 'vault-key', secret: 'vault-only-secret', provider: 'fake', apiEndpoint: 'https://example.invalid/v1' },
    }), { assessBudget: async () => ({ allowed: true, state: 'within_budget' }) }),
  });
  assert.equal(result.success, true);
  assert.equal(lastGenerateOptions.apiKey, 'vault-only-secret');
  assert.equal(lastGenerateOptions.apiEndpoint, 'https://example.invalid/v1');
  assert.equal(JSON.stringify(result).includes('vault-only-secret'), false);
  assert.equal(JSON.stringify(result.attempts).includes('vault-only-secret'), false);
});
