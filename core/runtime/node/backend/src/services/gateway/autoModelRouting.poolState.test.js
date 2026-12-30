'use strict';

const test = require('node:test');
const assert = require('node:assert');

// 锁住根因链里最硬的一条：同一进程里，首问候选池未热身 → rank 无 winner；
// refreshPool 完成后同一请求才有 winner。真实路径里 ensurePool 是 fire-and-forget，
// 所以这个时间差会直接表现为「首问走 legacy、后续走 rank」。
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
        ? ['api:stepfun-step-plan:step-5-preview', 'api:opencode-zen:subq-savant-1.4-free']
        : ['claude-opus-5-5::auto', 'claude-opus-4-8::auto'],
  };
}

test('首问空池 → poolState=cold/无 winner；refreshPool 后同一请求有 winner', async () => {
  const gateway = fakeGateway();
  const mode = { floorIdx: 3, ceilingIdx: 0, lambda: null };

  const before = amr.rank(gateway, 'conversation', { mode, max: 10 });
  assert.ok(before, 'rank 应返回对象而不是 null');
  assert.strictEqual(before.poolReady, false);
  assert.strictEqual(before.poolState, 'cold');
  assert.strictEqual(before.candidateCount, 0);
  assert.strictEqual(before.winner, null);

  await amr.refreshPool(gateway);

  const after = amr.rank(gateway, 'conversation', { mode, max: 10 });
  assert.ok(after, 'warm 后 rank 应返回对象');
  assert.strictEqual(after.poolReady, true);
  assert.strictEqual(after.poolState, 'ready');
  assert.ok(after.candidateCount >= 4, `candidateCount 应 >= 4，实际 ${after.candidateCount}`);
  assert.ok(after.winner && after.winner.model, 'warm 后应有 winner');
  assert.ok(after.poolHash, 'warm 后应带候选指纹');
});
