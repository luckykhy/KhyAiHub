'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { upsertAmooProvider, readAmooProvider } = require('./zcodeAmooProvider');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zcode-amoo-provider-'));
  const file = path.join(dir, 'provider_config.json');
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerOrder: ['stepfun-step-plan'],
      providerConfigRules: { providerRules: [] },
      modelConfigRules: { providerModelRules: [], manualProviderModelRules: [] },
    },
  }, null, 2));
  return { dir, file, env: { ZCODE_PROVIDER_CONFIG_FILE: file } };
}

test('upsert registers Amoo provider and models in ZCode v2 config', () => {
  const { dir, file, env } = fixture();
  const res = upsertAmooProvider(env, { token: 'sk-test-token', models: ['openclaw/default', 'openclaw/main'] });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.providerId, 'amoo-api');
  assert.equal(fs.existsSync(res.backup), true);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(doc.config.providerOrder.includes('amoo-api'));
  const rule = doc.config.providerConfigRules.providerRules.find((entry) => entry.providerId === 'amoo-api');
  assert.equal(rule.providerName, 'Amoo API');
  assert.equal(rule.config.api.baseUrl, 'http://127.0.0.1:8899/v1');
  assert.equal(rule.config.access.apiKey, 'sk-test-token');
  assert.deepEqual(rule.config.personalModelIds, ['openclaw/default', 'openclaw/main']);
  assert.equal(doc.config.modelConfigRules.providerModelRules.filter((entry) => entry.providerId === 'amoo-api').length, 2);
  for (const entry of doc.config.modelConfigRules.providerModelRules) {
    assert.equal(entry.config.properties.supportsToolCall, true);
    assert.equal(entry.config.properties.contextWindow, 128000);
  }
  assert.equal(readAmooProvider(env).token, 'sk-test-token');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('upsert updates existing provider without duplicating it', () => {
  const { dir, file, env } = fixture();
  upsertAmooProvider(env, { token: 'sk-first', models: ['openclaw/default'] });
  const res = upsertAmooProvider(env, { token: 'sk-second', models: ['openclaw/main'] });
  assert.equal(res.ok, true);
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.config.providerConfigRules.providerRules.filter((entry) => entry.providerId === 'amoo-api').length, 1);
  assert.equal(doc.config.providerOrder.filter((id) => id === 'amoo-api').length, 1);
  assert.equal(readAmooProvider(env).token, 'sk-second');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('upsert rejects non-loopback base URL', () => {
  const { dir, env } = fixture();
  const res = upsertAmooProvider(env, { token: 'sk-test', baseUrl: 'https://evil.example/v1' });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'amoo_provider_base_url_invalid');
  fs.rmSync(dir, { recursive: true, force: true });
});
