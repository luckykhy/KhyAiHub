'use strict';

const test = require('node:test');
const assert = require('node:assert');

const { summarize } = require('./routeDecisionReport');

function ticket(id, at, decision, extra = {}) {
  return {
    ev: 'decision',
    pid: 'p1',
    sessionId: 's1',
    ticketId: id,
    at,
    decision,
    candidateHash: extra.candidateHash || 'h1',
    pool: { state: 'ready' },
    sticky: extra.sticky || null,
    quality: extra.quality || null,
    compare: {
      display: { available: true, match: true },
      legacy: { available: true, match: false },
      ...(extra.compare || {}),
    },
    cooldown: extra.cooldown || [],
    applied: extra.applied === true,
  };
}

test('summarize 首问/后续、展示、legacy、冷却、重排、实际落点', () => {
  const rows = [
    ticket('rt1', 1, { adapter: 'claude', model: 'A' }),
    ticket('rt2', 2, { adapter: 'claude', model: 'A' }),
    ticket('rt3', 3, { adapter: 'claude', model: 'B' }, {
      cooldown: [{ adapter: 'api', errorType: 'rate_limit', remainingMs: 12000 }],
      applied: true,
      compare: { display: { available: true, match: false } },
      sticky: {
        incumbent: { adapter: 'claude', model: 'A' },
        wouldChoose: { adapter: 'claude', model: 'A' },
        switched: false,
        reason: 'hysteresis_hold',
        margin: 0.1,
      },
      quality: {
        pick: { adapter: 'claude', model: 'A', qualityClass: 'frontier' },
        differs: true,
        allowed: ['frontier', 'strong'],
      },
    }),
    { ev: 'rerank', pid: 'p1', sessionId: 's1', ticketId: 'rt3', at: 4 },
    {
      ev: 'cooldown_scope',
      pid: 'p1',
      sessionId: 's1',
      ticketId: 'rt3',
      at: 4.5,
      adapter: 'api',
      action: 'observe',
      cachedModel: 'step-5',
      currentModel: 'glm-5.3',
    },
    { ev: 'outcome', pid: 'p1', sessionId: 's1', ticketId: 'rt3', at: 5, success: true, actualAdapter: 'api', actualModel: 'C' },
  ];
  const s = summarize(rows);
  assert.strictEqual(s.counts.decisions, 3);
  assert.strictEqual(s.firstVsLater.sessions, 1);
  assert.strictEqual(s.firstVsLater.compared, 2);
  assert.strictEqual(s.firstVsLater.changes, 1);
  assert.strictEqual(s.firstVsLater.changeRate, 0.5);
  assert.strictEqual(s.display.available, 3);
  assert.strictEqual(s.display.mismatches, 1);
  assert.strictEqual(s.legacy.available, 3);
  assert.strictEqual(s.legacy.mismatches, 3);
  assert.strictEqual(s.cooldown.decisionsWithCooldown, 1);
  assert.strictEqual(s.cooldown.channels.api, 1);
  assert.strictEqual(s.cooldownScope.events, 1);
  assert.strictEqual(s.cooldownScope.observe, 1);
  assert.strictEqual(s.cooldownScope.adapters.api, 1);
  assert.strictEqual(s.applied.applied, 1);
  assert.strictEqual(s.rerank.events, 1);
  assert.strictEqual(s.rerank.decisionsAffected, 1);
  assert.strictEqual(s.sticky.available, 1);
  assert.strictEqual(s.sticky.holds, 1);
  assert.strictEqual(s.sticky.switches, 0);
  assert.strictEqual(s.sticky.wouldDiffer, 1);
  assert.strictEqual(s.quality.available, 1);
  assert.strictEqual(s.quality.differs, 1);
  assert.strictEqual(s.quality.allowed.frontier, 1);
  assert.strictEqual(s.audit.tickets, 3);
  assert.strictEqual(s.audit.duplicates, 0);
  assert.strictEqual(s.audit.missingOutcome, 2);
  assert.strictEqual(s.audit.unstableHashes, 1);
  assert.strictEqual(s.audit.rerankTickets, 1);
  assert.strictEqual(s.outcome.joined, 1);
  assert.strictEqual(s.outcome.actualMismatch, 1);
});

test('summarize 坏行跳过，不抛', () => {
  const s = summarize([null, {}, { ev: 'decision' }, { ev: 'outcome' }]);
  // 空 decision（cold pool 的 winner=null）仍算一条 decision 事件；null/无 ev 的行跳过。
  assert.strictEqual(s.counts.decisions, 1);
  assert.strictEqual(s.counts.outcomes, 1);
  assert.strictEqual(s.counts.total, 2);
});
