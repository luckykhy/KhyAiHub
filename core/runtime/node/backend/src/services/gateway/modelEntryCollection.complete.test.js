'use strict';

const test = require('node:test');
const assert = require('node:assert');

process.env.KHY_AUTO_MODEL_OBSERVE = '0';
process.env.KHY_ROUTE_DECISION_OBSERVE = '0';
process.env.KHY_ROUTE_POOL_SYNC = '0';

const { collectModelEntries } = require('./modelEntryCollection');

function fakeGateway(models) {
  return {
    isInitialized: () => true,
    getStatus: () => [
      {
        type: 'api',
        name: 'API',
        enabled: true,
        available: true,
        priority: 5,
      },
      {
        type: 'commandcode',
        name: 'CommandCode',
        enabled: true,
        available: true,
        priority: 20,
      },
    ],
    testAdapter: async () => ({
      connectivity: { success: true, latencyMs: 10 },
      generation: { success: true },
    }),
    listModels: async (type) => {
      if (type === 'api') return models;
      if (type === 'commandcode') {
        return [
          {
            id: 'stealth/tinsel-alpha:free',
            name: 'stealth/tinsel-alpha:free',
            isDefault: true,
            provider: 'commandcode',
            discoverySource: 'commandcode-config',
          },
        ];
      }
      return [];
    },
  };
}

function withEnv(env, fn) {
  const prev = {};
  for (const key of Object.keys(env)) {
    prev[key] = process.env[key];
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
  const restore = () => {
    for (const key of Object.keys(env)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  };
  let result;
  try {
    result = fn();
  } catch (err) {
    restore();
    throw err;
  }
  if (result && typeof result.then === 'function') return result.finally(restore);
  restore();
  return result;
}

test('完整列表默认不裁剪：116 条 API 模型全数进入 entries', async () => {
  const models = Array.from({ length: 116 }, (_, i) => ({
    id: `api:commandcode-free:free-${i}`,
    name: `Command Code (Free) / free-${i}`,
    provider: 'api',
    upstreamProvider: 'Command Code (Free)',
  }));
  const result = await collectModelEntries({
    gateway: fakeGateway(models),
    quickFailMode: true,
    onNotice: () => {},
    onError: () => {},
  });
  const apiEntries = result.entries.filter((e) => e.value.adapter === 'api');
  assert.strictEqual(apiEntries.length, 116);
});

test('KHY_MODEL_LIST_COMPLETE=0 时回到可靠性路径（至少不抛且返回结构完好）', async () => {
  const models = Array.from({ length: 5 }, (_, i) => ({
    id: `api:commandcode-free:free-${i}`,
    name: `Command Code (Free) / free-${i}`,
    provider: 'api',
    upstreamProvider: 'Command Code (Free)',
    isDefault: i === 0,
  }));
  const result = await withEnv({ KHY_MODEL_LIST_COMPLETE: '0' }, () =>
    collectModelEntries({
      gateway: fakeGateway(models),
      quickFailMode: true,
      onNotice: () => {},
      onError: () => {},
    })
  );
  assert.ok(Array.isArray(result.entries));
  assert.ok(result.entries.length > 0);
});
