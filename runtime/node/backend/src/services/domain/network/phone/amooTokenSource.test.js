'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const { resolveAmooApiToken } = require('./amooTokenSource');

test('显式 KHY_AMOO_API_TOKEN 优先且不回显到诊断', () => {
  const res = resolveAmooApiToken({ KHY_AMOO_API_TOKEN: 'sk-env-token' }, {
    zcodeAdapter: { usable: () => ({ success: true, providers: [] }) },
  });
  assert.equal(res.ok, true);
  assert.equal(res.token, 'sk-env-token');
  assert.equal(res.source, 'env');
});

test('从 ZCode 的 8899 provider 读取 token', () => {
  const res = resolveAmooApiToken({}, {
    zcodeAdapter: {
      usable: () => ({
        success: true,
        providers: [
          { id: 'other', endpoint: 'http://127.0.0.1:9100/v1', apiKey: 'sk-other' },
          { id: 'amoo', endpoint: 'http://127.0.0.1:8899/v1', apiKey: 'sk-amoo' },
        ],
      }),
    },
  });
  assert.equal(res.ok, true);
  assert.equal(res.token, 'sk-amoo');
  assert.equal(res.providerId, 'amoo');
});

test('多个 8899 provider 时要求显式 token，避免猜错', () => {
  const res = resolveAmooApiToken({}, {
    zcodeAdapter: {
      usable: () => ({
        success: true,
        providers: [
          { id: 'a', endpoint: 'http://localhost:8899/v1', apiKey: 'sk-a' },
          { id: 'b', endpoint: 'http://127.0.0.1:8899/v1', apiKey: 'sk-b' },
        ],
      }),
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'amoo_token_ambiguous');
});

test('未配置 token 时明确返回 not_configured', () => {
  const res = resolveAmooApiToken({
    ZCODE_PROVIDER_CONFIG_FILE: path.join(os.tmpdir(), `missing-zcode-provider-${process.pid}.json`),
  }, {
    zcodeAdapter: { usable: () => ({ success: true, providers: [] }) },
  });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'amoo_token_not_configured');
});
