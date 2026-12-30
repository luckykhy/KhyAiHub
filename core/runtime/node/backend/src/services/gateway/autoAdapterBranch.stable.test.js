'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { runAutoAdapterBranch } = require('./autoAdapterBranch');
const amr = require('./autoModelRouting');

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

function ordered() {
  return [
    { key: 'a', enabled: true, available: true },
    { key: 'b', enabled: true, available: true },
    { key: 'c', enabled: true, available: true },
  ];
}

function row(adapter, model, soft) {
  return { adapter, model, tier: 'T2', soft, qualityClass: 'strong', status: 'active' };
}

function stubRank(rows) {
  const orig = amr.rank;
  const origIsEnabled = amr.isEnabled;
  const origBeginTurn = amr.beginTurn;
  const origObserve = amr.observeSelection;
  amr.rank = () => ({
    winner: rows[0],
    ranked: rows,
    skipped: [],
    poolReady: true,
    poolState: 'ready',
    poolSource: 'snapshot',
    candidateCount: rows.length,
    poolHash: 'h',
    margin: null,
    soft: { enabled: true, weights: { latency: 0.5, load: 0.3, health: 0.2 } },
    quality: { pick: rows[0], differs: false, allowed: ['frontier', 'strong'] },
    cost: { participated: false, lambda: null, coverage: null },
    capability: null,
  });
  amr.isEnabled = () => true;
  amr.beginTurn = () => 'turn-stable';
  amr.observeSelection = () => {};
  return () => {
    amr.rank = orig;
    amr.isEnabled = origIsEnabled;
    amr.beginTurn = origBeginTurn;
    amr.observeSelection = origObserve;
  };
}

function gateway() {
  return {
    autoSelectModel: () => ({ adapter: 'a', model: 'legacy-model', reason: 'test' }),
    _getRecentFastFail: () => null,
    getModelContextWindow: () => 200000,
    getActiveAdapter: () => ({ key: 'a', activeModel: 'm-a' }),
  };
}

test('稳定模式：0.10 滞回内保持 incumbent，超过才换', () => {
  withEnv(
    {
      KHY_AUTO_MODEL_HEALTH_AWARE: '1',
      KHY_ROUTE_DECISION_OBSERVE: '0',
      KHY_ROUTE_STABLE: '1',
      KHY_ROUTING_MODES: '1',
      GATEWAY_ROUTING_MODE: 'economy',
    },
    () => {
      const restore = stubRank([
        row('a', 'm-a', 0.9),
        row('b', 'm-b', 0.8),
      ]);
      try {
        const g = gateway();
        const first = runAutoAdapterBranch({
          gateway: g,
          options: { taskType: 'conversation', sessionId: 'stable-s1' },
          prompt: 'hi',
          hasImageInput: false,
          emitStatus: () => {},
          orderedAdapters: ordered(),
          taskType: 'conversation',
        });
        assert.strictEqual(first.options.model, 'm-a');

        // 第二轮：B 快一点（0.95 vs 0.9），差值 0.05 < 0.10 → 保持 A
        const restore2 = stubRank([
          row('b', 'm-b', 0.95),
          row('a', 'm-a', 0.9),
        ]);
        const second = runAutoAdapterBranch({
          gateway: g,
          options: { taskType: 'conversation', sessionId: 'stable-s1' },
          prompt: 'hi again',
          hasImageInput: false,
          emitStatus: () => {},
          orderedAdapters: ordered(),
          taskType: 'conversation',
        });
        assert.strictEqual(second.options.model, 'm-a', '滞回内必须保持 incumbent');
        assert.strictEqual(second.orderedAdapters[0].key, 'a');
        restore2();

        // 第三轮：C 明显更快（1.0 vs 0.8），差值 0.2 > 0.10 → 换 C
        const restore3 = stubRank([
          row('c', 'm-c', 1.0),
          row('a', 'm-a', 0.8),
        ]);
        const third = runAutoAdapterBranch({
          gateway: g,
          options: { taskType: 'conversation', sessionId: 'stable-s1' },
          prompt: 'hi third',
          hasImageInput: false,
          emitStatus: () => {},
          orderedAdapters: ordered(),
          taskType: 'conversation',
        });
        assert.strictEqual(third.options.model, 'm-c', '超过滞回阈值必须允许挑战者接管');
        assert.strictEqual(third.orderedAdapters[0].key, 'c');
        restore3();
      } finally {
        restore();
      }
    }
  );
});

test('观察门开时 autoAdapterBranch 落一张决定票据', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-branch-ticket-'));
  const file = path.join(dir, 'route-decision.jsonl');
  try {
    withEnv(
      {
        KHY_AUTO_MODEL_HEALTH_AWARE: '1',
        KHY_ROUTE_DECISION_OBSERVE: '1',
        KHY_ROUTE_DECISION_FILE: file,
        KHY_ROUTE_STABLE: '1',
        KHY_ROUTING_MODES: '1',
        GATEWAY_ROUTING_MODE: 'economy',
      },
      () => {
        const restore = stubRank([row('a', 'm-a', 0.9)]);
        try {
          runAutoAdapterBranch({
            gateway: gateway(),
            options: { taskType: 'conversation', sessionId: 'ticket-s1' },
            prompt: 'hi',
            hasImageInput: false,
            emitStatus: () => {},
            orderedAdapters: ordered(),
            taskType: 'conversation',
          });
          const rows = fs
            .readFileSync(file, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line));
          const decision = rows.find((r) => r.ev === 'decision');
          assert.ok(decision, '应写出 decision 事件');
          assert.ok(decision.ticketId, '票据应有 ticketId');
          assert.strictEqual(decision.decision.adapter, 'a');
          assert.strictEqual(decision.pool.state, 'ready');
        } finally {
          restore();
        }
      }
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('稳定模式关闭：逐轮 rank winner 立即接管', () => {
  withEnv(
    {
      KHY_AUTO_MODEL_HEALTH_AWARE: '1',
      KHY_ROUTE_DECISION_OBSERVE: '0',
      KHY_ROUTE_STABLE: '0',
      KHY_ROUTING_MODES: '1',
      GATEWAY_ROUTING_MODE: 'economy',
    },
    () => {
      const restore = stubRank([
        row('a', 'm-a', 0.9),
        row('b', 'm-b', 0.8),
      ]);
      try {
        const g = gateway();
        runAutoAdapterBranch({
          gateway: g,
          options: { taskType: 'conversation', sessionId: 'stable-s2' },
          prompt: 'hi',
          hasImageInput: false,
          emitStatus: () => {},
          orderedAdapters: ordered(),
          taskType: 'conversation',
        });
        const restore2 = stubRank([
          row('b', 'm-b', 0.95),
          row('a', 'm-a', 0.9),
        ]);
        const second = runAutoAdapterBranch({
          gateway: g,
          options: { taskType: 'conversation', sessionId: 'stable-s2' },
          prompt: 'hi again',
          hasImageInput: false,
          emitStatus: () => {},
          orderedAdapters: ordered(),
          taskType: 'conversation',
        });
        assert.strictEqual(second.options.model, 'm-b');
        restore2();
      } finally {
        restore();
      }
    }
  );
});
