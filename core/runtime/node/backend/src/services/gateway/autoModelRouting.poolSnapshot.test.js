'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.KHY_AUTO_MODEL_OBSERVE = '0';
process.env.KHY_ROUTE_DECISION_OBSERVE = '0';

const amr = require('./autoModelRouting');

function fakeGateway() {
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
        ? ['api:stepfun-step-plan:step-5-preview']
        : ['claude-opus-5-5::auto', 'claude-opus-4-8::auto'],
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
  // async 回调：环境必须在 Promise 结算后才恢复，否则 refreshPool 还没写快照就被改回真实路径。
  if (result && typeof result.then === 'function') {
    return result.finally(restore);
  }
  restore();
  return result;
}

function withoutTestContext(fn) {
  const prev = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  try {
    return fn();
  } finally {
    if (prev !== undefined) {
      process.env.NODE_TEST_CONTEXT = prev;
    }
  }
}

async function waitPoolIdle() {
  for (let i = 0; i < 100; i++) {
    if (!amr.getSnapshot().warming) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('冷启动同步读回快照：首问就有同一套候选，且过滤已下线通道', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-route-pool-'));
  const file = path.join(dir, 'route-pool.json');
  const at = Date.now();
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        at,
        adapters: {
          api: { models: ['api:stepfun-step-plan:step-5-preview'], at, status: 'ok' },
          claude: { models: ['claude-opus-5-5::auto', 'claude-opus-4-8::auto'], at, status: 'ok' },
          dead: { models: ['dead-model'], at, status: 'ok' },
        },
      }),
      'utf8'
    );
    withoutTestContext(() =>
      withEnv(
      { KHY_ROUTE_POOL_SYNC: '1', KHY_ROUTE_POOL_SNAPSHOT_FILE: file },
      () => {
        amr._resetPool();
        const gateway = fakeGateway();
        const mode = { floorIdx: 3, ceilingIdx: 0 };
        const v = amr.rank(gateway, 'conversation', { mode, max: 10 });
        assert.ok(v, 'rank 应返回对象');
        assert.strictEqual(v.poolReady, true);
        assert.strictEqual(v.poolState, 'ready');
        assert.strictEqual(v.poolSource, 'snapshot');
        assert.ok(v.candidateCount >= 3);
        assert.ok(v.winner && v.winner.model);
        assert.ok(
          v.ranked.every((r) => r.adapter !== 'dead'),
          '快照里已下线的通道不得进入候选'
        );
      }
      )
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('门控关闭时回到冷池：首问仍 poolState=cold', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-route-pool-off-'));
  const file = path.join(dir, 'route-pool.json');
  try {
    fs.writeFileSync(
      file,
      JSON.stringify({
        v: 1,
        at: Date.now(),
        adapters: { api: { models: ['api:stepfun-step-plan:step-5-preview'], at: Date.now(), status: 'ok' } },
      }),
      'utf8'
    );
    withEnv(
      { KHY_ROUTE_POOL_SYNC: '0', KHY_ROUTE_POOL_SNAPSHOT_FILE: file },
      () => {
        amr._resetPool();
        const v = amr.rank(fakeGateway(), 'conversation', { mode: { floorIdx: 3, ceilingIdx: 0 } });
        assert.strictEqual(v.poolReady, false);
        assert.strictEqual(v.poolState, 'cold');
        assert.strictEqual(v.poolSource, 'none');
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('refreshPool 成功后原子写快照（测试进程默认跳过，此处显式打开）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-route-pool-write-'));
  const file = path.join(dir, 'route-pool.json');
  const prevTestCtx = process.env.NODE_TEST_CONTEXT;
  try {
    delete process.env.NODE_TEST_CONTEXT;
    await withEnv(
      { KHY_ROUTE_POOL_SYNC: '1', KHY_ROUTE_POOL_SNAPSHOT_FILE: file },
      async () => {
        await waitPoolIdle();
        amr._resetPool();
        await amr.refreshPool(fakeGateway(), process.env, { persist: true });
        assert.strictEqual(fs.existsSync(file), true, '刷新成功后应写出快照');
        const snap = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.strictEqual(snap.v, 1);
        assert.ok(snap.adapters.api);
        assert.ok(snap.adapters.claude);
      }
    );
  } finally {
    if (prevTestCtx !== undefined) {
      process.env.NODE_TEST_CONTEXT = prevTestCtx;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
