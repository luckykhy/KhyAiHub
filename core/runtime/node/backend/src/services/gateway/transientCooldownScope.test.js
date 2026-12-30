'use strict';

const test = require('node:test');
const assert = require('node:assert');

const ts = require('./transientCooldownScope');

function withEnv(env, fn) {
  const prev = {};
  for (const key of Object.keys(env)) {
    prev[key] = process.env[key];
    if (env[key] === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = env[key];
    }
  }
  try {
    return fn();
  } finally {
    for (const key of Object.keys(env)) {
      if (prev[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev[key];
      }
    }
  }
}

test('transient + 不同模型：默认 apply 真正放行（2026-12-15 用户授权）', () => {
  withEnv({ KHY_FASTFAIL_SCOPE: undefined, KHY_FASTFAIL_SCOPE_OBSERVE: '1' }, () => {
    const v = ts.evaluate({
      cached: { errorType: 'rate_limit', model: 'step-5-preview' },
      currentModel: 'claude-opus-5-5::auto',
    });
    assert.strictEqual(v.action, 'bypass');
    assert.strictEqual(v.reason, 'model_differs');
  });
});

test('apply 闸打开：不同模型真正放行', () => {
  withEnv({ KHY_FASTFAIL_SCOPE: '1', KHY_FASTFAIL_SCOPE_OBSERVE: '1' }, () => {
    const v = ts.evaluate({
      cached: { errorType: 'timeout', model: 'api:pool:a' },
      currentModel: 'api:pool:b',
    });
    assert.strictEqual(v.action, 'bypass');
  });
});

test('circuitOpen 永不因换模型放行', () => {
  withEnv({ KHY_FASTFAIL_SCOPE: '1' }, () => {
    const v = ts.evaluate({
      cached: { errorType: 'rate_limit', model: 'a', circuitOpen: true },
      currentModel: 'b',
    });
    assert.strictEqual(v.action, 'respect');
    assert.strictEqual(v.reason, 'circuit_open');
  });
});

test('同模型 / 缺模型 / 非 transient 一律尊重冷却', () => {
  withEnv({ KHY_FASTFAIL_SCOPE: '1' }, () => {
    assert.strictEqual(
      ts.evaluate({ cached: { errorType: 'rate_limit', model: 'a' }, currentModel: 'A' }).action,
      'respect'
    );
    assert.strictEqual(
      ts.evaluate({ cached: { errorType: 'rate_limit' }, currentModel: 'a' }).action,
      'respect'
    );
    assert.strictEqual(
      ts.evaluate({
        cached: { errorType: 'model_not_found', model: 'a' },
        currentModel: 'b',
      }).action,
      'respect'
    );
  });
});

test('四层 key：keyId / endpoint 不同也能放行', () => {
  withEnv({ KHY_FASTFAIL_SCOPE: '1', KHY_FASTFAIL_SCOPE_OBSERVE: '1' }, () => {
    const key = ts.evaluate({
      cached: { errorType: 'rate_limit', model: 'm', keyId: 'key-a' },
      currentModel: 'm',
      currentKeyId: 'key-b',
    });
    assert.strictEqual(key.action, 'bypass');
    assert.strictEqual(key.reason, 'key_differs');
    const endpoint = ts.evaluate({
      cached: { errorType: 'timeout', model: 'm', endpoint: 'https://a/v1' },
      currentModel: 'm',
      currentEndpoint: 'https://b/v1',
    });
    assert.strictEqual(endpoint.action, 'bypass');
    assert.strictEqual(endpoint.reason, 'endpoint_differs');
  });
});

test('四层 key：任一层都不同才算同 scope；缺层跳过', () => {
  withEnv({ KHY_FASTFAIL_SCOPE: '1' }, () => {
    const same = ts.evaluate({
      cached: { errorType: 'rate_limit', model: 'm', keyId: 'k', endpoint: 'https://a/v1' },
      currentModel: 'm',
      currentKeyId: 'k',
      currentEndpoint: 'https://a/v1/',
    });
    assert.strictEqual(same.action, 'respect');
    assert.strictEqual(same.reason, 'same_scope');
    const missing = ts.evaluate({
      cached: { errorType: 'rate_limit' },
      currentModel: 'm',
    });
    assert.strictEqual(missing.action, 'respect');
    assert.strictEqual(missing.reason, 'missing_scope');
  });
});

test('两个闸都关：respect/scope_off', () => {
  withEnv({ KHY_FASTFAIL_SCOPE: '0', KHY_FASTFAIL_SCOPE_OBSERVE: '0' }, () => {
    const v = ts.evaluate({
      cached: { errorType: 'overloaded', model: 'a' },
      currentModel: 'b',
    });
    assert.strictEqual(v.action, 'respect');
    assert.strictEqual(v.reason, 'scope_off');
  });
});
