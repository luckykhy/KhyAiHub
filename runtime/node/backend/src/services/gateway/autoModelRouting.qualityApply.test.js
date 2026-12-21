'use strict';

const test = require('node:test');
const assert = require('node:assert');

process.env.KHY_AUTO_MODEL_OBSERVE = '0';
process.env.KHY_ROUTE_DECISION_OBSERVE = '0';
process.env.KHY_ROUTE_POOL_SYNC = '0';

const amr = require('./autoModelRouting');

function gateway() {
  return {
    _adapters: [
      {
        key: 'api',
        enabled: true,
        available: true,
        adapter: { detect: () => true, getStatus: () => ({ available: true, name: 'api' }) },
      },
      {
        key: 'claude',
        enabled: true,
        available: true,
        adapter: { detect: () => true, getStatus: () => ({ available: true, name: 'claude' }) },
      },
    ],
    _getRecentFastFail: () => null,
    getModelContextWindow: () => 200000,
    listModels: async (key) =>
      key === 'api'
        ? ['api:opencode-zen:subq-savant-1.4-free']
        : ['claude-opus-5-5::auto'],
  };
}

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
  const restore = () => {
    for (const key of Object.keys(env)) {
      if (prev[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = prev[key];
      }
    }
  };
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') {
    return result.finally(restore);
  }
  restore();
  return result;
}

test('质量域 apply 开：economy 候选被过滤，frontier 接管', async () => {
  const g = gateway();
  await amr.refreshPool(g, process.env, { persist: false });
  const mode = { floorIdx: 3, ceilingIdx: 0 };
  const opts = { mode, demandTier: 'T0', max: 10 };

  const off = amr.rank(g, 'conversation', opts);
  assert.strictEqual(off.qualityFilteredCount, 0);
  assert.strictEqual(off.winner.adapter, 'api', '未开质量域时 T2 economy 先于 T2 frontier');

  await withEnv({ KHY_ROUTE_QUALITY_DOMAIN: '1' }, async () => {
    const on = amr.rank(g, 'conversation', opts);
    assert.ok(on.qualityFilteredCount > 0, 'economy 候选应被过滤');
    assert.strictEqual(on.winner.adapter, 'claude', '过滤后 frontier 接管');
    assert.strictEqual(on.quality.pick.adapter, 'claude');
  });
});
