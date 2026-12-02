'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { LedgerEventV1Schema, LEDGER_EVENT_TYPES } = require('./index');

const digest = (character) => character.repeat(64);

function event(type, payload, overrides = {}) {
  return {
    schemaVersion: 1,
    eventId: 'evt-1',
    seq: 1,
    occurredAt: 1000,
    recordedAt: 2000,
    actor: { kind: 'system', id: 'test' },
    correlation: { sessionId: 's1', turnId: 't1', runId: 'r1', requestId: 'req-1' },
    causationId: null,
    refs: [],
    provenance: 'runtime',
    prevHash: null,
    hash: digest('a'),
    type,
    payload,
    ...overrides,
  };
}

test('ledger schema accepts every lifecycle event type', () => {
  const payloads = {
    'interaction.requested': { requestId: 'req-1', requestDigest: digest('a'), kind: 'approval', stage: 'observe', summary: 'review', items: [] },
    'interaction.decision_recorded': { requestId: 'req-1', decision: 'allow', scope: 'once' },
    'interaction.resolved': { requestId: 'req-1', decision: 'allow', scope: 'once', argsDigest: digest('b') },
    'interaction.rejected': { requestId: 'req-1', decision: 'deny', scope: 'once', reasonCode: 'invalid-response' },
    'interaction.expired': { requestId: 'req-1', decision: 'deny', scope: 'once', reasonCode: 'expired' },
    'grant.issued': { grantId: 'g1', requestId: 'req-1', scope: 'task', status: 'active', owner: { userId: 'u1' }, binding: {} },
    'grant.consumed': { grantId: 'g1', requestId: 'req-1', scope: 'task', status: 'active', owner: { userId: 'u1' }, binding: {} },
    'grant.revoked': { grantId: 'g1', requestId: 'req-1', scope: 'task', status: 'revoked', owner: { userId: 'u1' }, binding: {} },
    'grant.expired': { grantId: 'g1', requestId: 'req-1', scope: 'task', status: 'expired', owner: { userId: 'u1' }, binding: {} },
    'execution.started': { executionId: 'e1', callId: 'c1', tool: 'Write', target: 'a.js', status: 'running' },
    'execution.finished': { executionId: 'e1', callId: 'c1', tool: 'Write', target: 'a.js', status: 'ok' },
    'plan.updated': { planId: 'p1', revision: 1, status: 'running', summary: 'two steps' },
    'ledger.genesis': { source: 'legacy.json', sourceDigest: digest('c'), summary: 'recovered grant' },
    'history.unknown': { source: 'legacy.json', summary: 'missing owner' },
  };
  assert.deepEqual(new Set(Object.keys(payloads)), new Set(LEDGER_EVENT_TYPES));
  for (const [type, payload] of Object.entries(payloads)) {
    assert.equal(LedgerEventV1Schema.safeParse(event(type, payload)).success, true, type);
  }
});

test('ledger schema rejects malformed envelope and payload', () => {
  const valid = event('interaction.requested', { requestId: 'req-1', requestDigest: digest('a'), kind: 'approval', stage: 'observe', summary: 'review', items: [] });
  assert.equal(LedgerEventV1Schema.safeParse({ ...valid, seq: 0 }).success, false);
  assert.equal(LedgerEventV1Schema.safeParse({ ...valid, hash: 'bad' }).success, false);
  assert.equal(LedgerEventV1Schema.safeParse({ ...valid, payload: { ...valid.payload, requestDigest: 'bad' } }).success, false);
  assert.equal(LedgerEventV1Schema.safeParse(event('grant.issued', { grantId: 'g1', requestId: 'req-1', scope: 'forever', status: 'active', owner: {}, binding: {} })).success, false);
});
