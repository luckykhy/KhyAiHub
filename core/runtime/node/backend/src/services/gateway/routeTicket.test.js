'use strict';

const test = require('node:test');
const assert = require('node:assert');

const rt = require('./routeTicket');

test('buildRouteTicket 同输入恒同 ticketId/candidateHash', () => {
  const input = {
    turnId: 't1',
    sessionId: 's1',
    taskType: 'conversation',
    decision: { adapter: 'claude', model: 'claude-opus-5-5::auto' },
    ranked: [
      { adapter: 'claude', model: 'claude-opus-5-5::auto', tier: 'T2', soft: 0.5, score: 0.812345, qualityClass: 'frontier' },
      { adapter: 'api', model: 'api:stepfun:step-5-preview', tier: 'T2', soft: 1 },
    ],
    pool: { ready: true, state: 'ready', candidateCount: 2, hash: 'abc' },
  };
  const a = rt.buildRouteTicket(input, 1000);
  const b = rt.buildRouteTicket(input, 1000);
  assert.strictEqual(a.ticketId, b.ticketId);
  assert.strictEqual(a.candidateHash, b.candidateHash);
  assert.strictEqual(a.decision.adapter, 'claude');
  assert.strictEqual(a.runnerUp.model, 'api:stepfun:step-5-preview');
  assert.strictEqual(a.ranked[0].score, 0.812345);
  assert.strictEqual(a.ranked[0].qualityClass, 'frontier');
});

test('buildRouteTicket 空池也产出可 join 的票', () => {
  const t = rt.buildRouteTicket(
    {
      turnId: 't2',
      decision: null,
      ranked: [],
      pool: { ready: false, state: 'cold', candidateCount: 0 },
    },
    2000
  );
  assert.strictEqual(t.pool.ready, false);
  assert.strictEqual(t.pool.state, 'cold');
  assert.strictEqual(t.decision, null);
  assert.strictEqual(t.ranked.length, 0);
});

test('poolStateOf 三态', () => {
  assert.strictEqual(rt.poolStateOf({ lastWarmAt: 0, warming: false }, 1), 'cold');
  assert.strictEqual(rt.poolStateOf({ lastWarmAt: 0, warming: true }, 1), 'warming');
  assert.strictEqual(rt.poolStateOf({ lastWarmAt: 1, warming: false }, 2), 'ready');
});

test('compareDisplay 指出 adapter/model 分歧', () => {
  const same = rt.compareDisplay(
    { adapter: 'claude', model: 'x' },
    { adapter: 'claude', model: 'x' }
  );
  assert.strictEqual(same.match, true);
  const modelDiff = rt.compareDisplay(
    { adapter: 'claude', model: 'x' },
    { adapter: 'claude', model: 'y' }
  );
  assert.strictEqual(modelDiff.match, false);
  assert.strictEqual(modelDiff.reason, 'model_differs');
  const adapterDiff = rt.compareDisplay(
    { adapter: 'claude', model: 'x' },
    { adapter: 'relay_api', model: 'x' }
  );
  assert.strictEqual(adapterDiff.reason, 'adapter_differs');
});

test('buildRouteTicket 保留 sticky 观察结果', () => {
  const t = rt.buildRouteTicket(
    {
      turnId: 't3',
      sessionId: 's3',
      decision: { adapter: 'claude', model: 'B' },
      ranked: [
        { adapter: 'claude', model: 'B', soft: 0.95 },
        { adapter: 'claude', model: 'A', soft: 0.9 },
      ],
      sticky: {
        incumbent: { adapter: 'claude', model: 'A' },
        wouldChoose: { adapter: 'claude', model: 'A' },
        switched: false,
        reason: 'hysteresis_hold',
        margin: 0.1,
      },
    },
    3000
  );
  assert.strictEqual(t.sticky.incumbent.model, 'A');
  assert.strictEqual(t.sticky.wouldChoose.model, 'A');
  assert.strictEqual(t.sticky.switched, false);
  assert.strictEqual(t.sticky.reason, 'hysteresis_hold');
});

test('compactRouteTicket 去掉完整 ranked，保留解释字段', () => {
  const t = rt.buildRouteTicket(
    {
      turnId: 't4',
      decision: { adapter: 'claude', model: 'A' },
      ranked: [
        { adapter: 'claude', model: 'A', soft: 0.9 },
        { adapter: 'api', model: 'B', soft: 0.8 },
      ],
      pool: { ready: true, state: 'ready' },
      sticky: { wouldChoose: { adapter: 'claude', model: 'A' }, switched: false },
      quality: { pick: { adapter: 'claude', model: 'A' }, differs: false },
    },
    4000
  );
  const c = rt.compactRouteTicket(t);
  assert.strictEqual(c.ticketId, t.ticketId);
  assert.strictEqual(c.decision.model, 'A');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(c, 'ranked'), false);
  assert.strictEqual(c.sticky.switched, false);
  assert.strictEqual(c.quality.differs, false);
});

test('chooseWithHysteresis 在 margin 内保持 incumbent', () => {
  const incumbent = { adapter: 'claude', model: 'opus-5-5', soft: 0.90 };
  const ranked = [
    { adapter: 'api', model: 'step-5', soft: 0.95 },
    { adapter: 'claude', model: 'opus-5-5', soft: 0.90 },
  ];
  const held = rt.chooseWithHysteresis(incumbent, ranked, { margin: 0.10 });
  assert.strictEqual(held.winner.model, 'opus-5-5');
  assert.strictEqual(held.switched, false);

  const switched = rt.chooseWithHysteresis(incumbent, ranked, { margin: 0.01 });
  assert.strictEqual(switched.winner.model, 'step-5');
  assert.strictEqual(switched.switched, true);
});

test('diffDecision 区分换通道与换模型', () => {
  const a = { decision: { adapter: 'claude', model: 'x' } };
  const b = { decision: { adapter: 'claude', model: 'y' } };
  const c = { decision: { adapter: 'api', model: 'y' } };
  assert.strictEqual(rt.diffDecision(a, a), null);
  assert.strictEqual(rt.diffDecision(a, b).reason, 'model_changed');
  assert.strictEqual(rt.diffDecision(b, c).reason, 'adapter_changed');
});

test('stableHash 与键序无关', () => {
  assert.strictEqual(rt.stableHash({ a: 1, b: 2 }), rt.stableHash({ b: 2, a: 1 }));
  assert.notStrictEqual(rt.stableHash({ a: 1 }), rt.stableHash({ a: 2 }));
});
