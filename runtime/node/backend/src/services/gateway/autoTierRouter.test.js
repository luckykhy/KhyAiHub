'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { pickTier } = require('./autoTierRouter');

// 与仓内 routing-modes.json thresholds 同构的最小卡（默认阈值即卡里实测值）。
const CARD = {
  thresholds: {
    deepConversationTurns: { value: 4 },
    heavyContextTokens: { value: 2000 },
    ctxRatioPromote: { value: 0.7 },
  },
};

function demand(tier, demandVal, features = {}) {
  return {
    tier,
    demand: demandVal,
    flags: [],
    features: { turnIndex: 0, ctxRatio: 0, estCtxTokens: 0, ...features },
    admitted: false,
    capabilityRequired: null,
    reasons: [],
    stateInputs: { present: [], absent: [], independent: [], queryOnly: true },
  };
}

test('映射矩阵：T3/T2→经济、T1→性能、T0→极致，基线理由标注 demand→tier→档名', () => {
  assert.deepStrictEqual(pickTier({ autoModeCard: CARD, demand: demand('T3', 0.1), env: {} }), {
    tierKey: 'economy',
    reasons: ['demand=0.1→T3→economy'],
  });
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('T2', 0.3), env: {} }).tierKey, 'economy');
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('T1', 0.6), env: {} }).tierKey, 'perf');
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('T0', 0.9), env: {} }).tierKey, 'extreme');
});

test('总闸 KHY_ROUTE_DEMAND：显式关 → null；父闸 KHY_ROUTING_MODES 关 → 子关（resolver 集中施加）', () => {
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('T1', 0.6), env: { KHY_ROUTE_DEMAND: '0' } }), null);
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('T1', 0.6), env: { KHY_ROUTE_DEMAND: 'false' } }), null);
  assert.equal(
    pickTier({
      autoModeCard: CARD,
      demand: demand('T1', 0.6),
      env: { KHY_ROUTING_MODES: '0' },
    }),
    null,
    '父闸关则子关'
  );
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('T1', 0.6), env: { KHY_ROUTE_DEMAND: 'off' } }), null);
});

test('前置：demand 缺 / 非对象 / demand 非有限 / tier 非法 → null（不看 admitted）', () => {
  assert.equal(pickTier({ autoModeCard: CARD, demand: null, env: {} }), null);
  assert.equal(pickTier({ autoModeCard: CARD, demand: undefined, env: {} }), null);
  assert.equal(pickTier({ autoModeCard: CARD, demand: 'T1', env: {} }), null);
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('T1', 'not-a-number'), env: {} }), null);
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('T9', 0.5), env: {} }), null);
  assert.equal(pickTier({ autoModeCard: CARD, demand: demand('', 0.5), env: {} }), null);
  // admitted=false 但 tier=T1：minTier 分支（会话深度抬到 T2 之上）也必须参与定档
  const minTierRaised = demand('T2', 0.3);
  assert.equal(pickTier({ autoModeCard: CARD, demand: minTierRaised, env: {} }).tierKey, 'economy');
});

test('地板上抬：turnIndex ≥ deepConversationTurns(4) → perf，理由带来源键与卡阈值', () => {
  const out = pickTier({ autoModeCard: CARD, demand: demand('T3', 0.1, { turnIndex: 5 }), env: {} });
  assert.equal(out.tierKey, 'perf');
  assert.ok(out.reasons.some((r) => r.includes('turnIndex=5≥4→地板上抬')), out.reasons.join(' | '));
});

test('地板上抬阈值全读卡：卡把 deepConversationTurns 收到 2 时第 2 轮即抬', () => {
  const card = {
    thresholds: { deepConversationTurns: { value: 2 }, heavyContextTokens: { value: 2000 }, ctxRatioPromote: { value: 0.7 } },
  };
  assert.equal(pickTier({ autoModeCard: card, demand: demand('T3', 0.1, { turnIndex: 2 }), env: {} }).tierKey, 'perf');
  assert.equal(pickTier({ autoModeCard: card, demand: demand('T3', 0.1, { turnIndex: 1 }), env: {} }).tierKey, 'economy');
});

test('地板上抬：estCtxTokens ≥ heavyContextTokens(2000) → perf；来源区分调用方显式值与未经确认的估算值', () => {
  const derived = pickTier({ autoModeCard: CARD, demand: demand('T3', 0.1, { estCtxTokens: 2432 }), env: {} });
  assert.equal(derived.tierKey, 'perf');
  assert.ok(derived.reasons.some((r) => r.includes('estCtxTokens=2432≥2000(估算值，未经调用方确认)')), derived.reasons.join(' | '));

  const caller = pickTier({
    autoModeCard: CARD,
    demand: demand('T3', 0.1, { estCtxTokens: 2432 }),
    options: { estCtxTokens: 2432 },
    env: {},
  });
  assert.equal(caller.tierKey, 'perf');
  assert.ok(
    caller.reasons.some((r) => r.includes('estCtxTokens=2432≥2000→地板上抬') && !r.includes('未经调用方确认')),
    caller.reasons.join(' | ')
  );
});

test('地板上抬：ctxRatio ≥ ctxRatioPromote(0.70) → perf，理由带百分比', () => {
  const out = pickTier({ autoModeCard: CARD, demand: demand('T3', 0.1, { ctxRatio: 0.85 }), env: {} });
  assert.equal(out.tierKey, 'perf');
  assert.ok(out.reasons.some((r) => r.includes('ctxRatio=85%≥70%→地板上抬')), out.reasons.join(' | '));
});

test('低于全部阈值时不抬：economy 保持 economy', () => {
  const out = pickTier({
    autoModeCard: CARD,
    demand: demand('T3', 0.1, { turnIndex: 3, estCtxTokens: 1999, ctxRatio: 0.69 }),
    env: {},
  });
  assert.equal(out.tierKey, 'economy');
  assert.equal(out.reasons.length, 1);
});

test('绝不抛：各种坏入参一律 null 或安全返回', () => {
  assert.equal(pickTier(), null);
  assert.equal(pickTier({}), null);
  assert.equal(pickTier({ autoModeCard: CARD, demand: { tier: 'T2' }, env: {} }), null, '缺 demand 数值');
  assert.doesNotThrow(() => pickTier({ autoModeCard: null, demand: demand('T1', 0.6) }));
  const weird = new Proxy({}, { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => pickTier({ autoModeCard: CARD, demand: { tier: 'T3', demand: 0.1, features: weird }, env: {} }));
});
