'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const collaboration = require('./index');
const contracts = require('../index');
const vectors = require('../../../conformance/collaboration.vectors.json');

const {
  CollaborationRequestSchema,
  CollaborationResponseSchema,
  CollaborationEventSchema,
  normalizeLegacyRequest,
  normalizeLegacyResponse,
  encodeLegacyRequest,
  encodeLegacyResponse,
  redactSecrets,
  fingerprintAction,
} = collaboration;

const vector = (name) => vectors.vectors.find((entry) => entry.name === name);

test('collaboration exports are available from the contracts surface', () => {
  assert.equal(contracts.CollaborationRequestSchema, CollaborationRequestSchema);
  assert.equal(contracts.normalizeLegacyRequest, normalizeLegacyRequest);
  assert.equal(contracts.fingerprintAction, fingerprintAction);
});

test('request schema accepts the canonical v1 envelope and rejects malformed fields', () => {
  const canonical = vector('legacy-approval').expectedRequest;
  assert.deepEqual(CollaborationRequestSchema.parse(canonical), canonical);
  assert.equal(CollaborationRequestSchema.safeParse({ ...canonical, version: 2 }).success, false);
  assert.equal(CollaborationRequestSchema.safeParse({ ...canonical, subtype: 'other' }).success, false);
  assert.equal(CollaborationRequestSchema.safeParse({ ...canonical, requestId: '' }).success, false);
  assert.equal(CollaborationRequestSchema.safeParse({
    ...canonical,
    subject: { ...canonical.subject, argsDigest: 'not-a-digest' },
  }).success, false);
  assert.equal(CollaborationRequestSchema.safeParse({ ...canonical, actions: [] }).success, false);
});

test('request schema accepts rollout stage and preserves it through legacy encoding', () => {
  const request = CollaborationRequestSchema.parse({
    ...vector('legacy-approval').expectedRequest,
    stage: 'assist',
  });
  assert.strictEqual(request.stage, 'assist');
  assert.strictEqual(encodeLegacyRequest(request).request.input.stage, 'assist');
});

test('response schema enforces decision and scope values while preserving typed answers', () => {
  const response = {
    version: 1,
    requestId: 'req-1',
    decision: 'answer',
    scope: 'task',
    typed: 'YES',
    answers: { q1: ['a', 'b'] },
    itemDecisions: { i1: { decision: 'allow', scope: 'once' } },
    argsDigest: 'a'.repeat(64),
  };
  assert.deepEqual(CollaborationResponseSchema.parse(response), response);
  assert.equal(CollaborationResponseSchema.safeParse({ ...response, scope: 'session' }).success, false);
  assert.equal(CollaborationResponseSchema.safeParse({ ...response, decision: 'maybe' }).success, false);
});

test('event schema validates type, sequence, timestamp, scope and required payload', () => {
  const event = {
    version: 1,
    type: 'interaction.requested',
    eventId: 'evt-1',
    seq: 0,
    at: '2026-11-30T10:00:00.000Z',
    scope: { turnId: 'turn-1', runId: 'run-1' },
    payload: { requestId: 'req-1' },
  };
  assert.deepEqual(CollaborationEventSchema.parse(event), event);
  assert.equal(CollaborationEventSchema.safeParse({ ...event, type: 'unknown' }).success, false);
  assert.equal(CollaborationEventSchema.safeParse({ ...event, seq: -1 }).success, false);
  assert.equal(CollaborationEventSchema.safeParse({ ...event, payload: undefined }).success, false);
});

test('legacy approval normalizes to canonical request and allow response', () => {
  const fixture = vector('legacy-approval');
  const request = normalizeLegacyRequest(fixture.request, fixture.context);
  const response = normalizeLegacyResponse(fixture.response, fixture.expectedResponse.requestId);
  assert.deepEqual(request, fixture.expectedRequest);
  assert.deepEqual(response, fixture.expectedResponse);
});

test('legacy clarification preserves multi-select questions and updatedInput answers', () => {
  const fixture = vector('clarification-multiselect');
  const request = normalizeLegacyRequest(fixture.request, fixture.context);
  const response = normalizeLegacyResponse(fixture.response, fixture.expectedResponse.requestId);
  assert.deepEqual(request, fixture.expectedRequest);
  assert.equal(request.questions[0].multiSelect, true);
  assert.equal(request.questions[0].allowCustom, true);
  assert.deepEqual(response, fixture.expectedResponse);
});

test('legacy batch keeps per-item fingerprints and partial item decisions', () => {
  const fixture = vector('batch-partial-approval');
  const request = normalizeLegacyRequest(fixture.request, fixture.context);
  const response = normalizeLegacyResponse(fixture.response, fixture.expectedResponse.requestId);
  assert.deepEqual(request, fixture.expectedRequest);
  assert.equal(request.items.length, 2);
  assert.notEqual(request.items[0].fingerprint, request.items[1].fingerprint);
  assert.deepEqual(response, fixture.expectedResponse);
});

test('L2 typed confirmation survives legacy normalization', () => {
  const fixture = vector('l2-typed');
  const request = normalizeLegacyRequest(fixture.request, fixture.context);
  const response = normalizeLegacyResponse(fixture.response, fixture.expectedResponse.requestId);
  assert.deepEqual(request, fixture.expectedRequest);
  assert.equal(request.requireTyped, true);
  assert.equal(request.actions[0].requiresTyped, true);
  assert.deepEqual(response, fixture.expectedResponse);
  assert.equal(response.typed, 'YES');
});

test('legacy allow-always normalizes to allow plus always scope', () => {
  assert.deepEqual(normalizeLegacyResponse('always', 'req-always'), {
    version: 1,
    requestId: 'req-always',
    decision: 'allow',
    scope: 'always',
  });
  assert.deepEqual(normalizeLegacyResponse({ behavior: 'allow-always' }, 'req-always'), {
    version: 1,
    requestId: 'req-always',
    decision: 'allow',
    scope: 'always',
  });
});

test('nested control_response envelopes and legacy scope aliases normalize canonically', () => {
  const response = normalizeLegacyResponse({
    type: 'control_response',
    response: {
      request_id: 'req-nested',
      response: {
        subtype: 'success',
        response: { behavior: 'allow', scope: 'session', typed: 'YES' },
      },
    },
  });
  assert.deepEqual(response, {
    version: 1,
    requestId: 'req-nested',
    decision: 'allow',
    scope: 'task',
    typed: 'YES',
  });
  assert.equal(normalizeLegacyResponse({ behavior: 'allow', scope: 'forever' }, 'req-forever').scope, 'always');
});

test('unreadable legacy responses fail closed as deny', () => {
  for (const raw of [undefined, null, 0, '', 'yes', { behavior: 'unknown' }]) {
    assert.deepEqual(normalizeLegacyResponse(raw, 'req-deny'), {
      version: 1,
      requestId: 'req-deny',
      decision: 'deny',
      scope: 'once',
    });
  }
});

test('redaction masks sensitive fields, bearer tokens, sk keys and URL userinfo without mutation', () => {
  const fixture = vector('redaction');
  const before = JSON.stringify(fixture.input);
  assert.deepEqual(redactSecrets(fixture.input), fixture.expected);
  assert.equal(JSON.stringify(fixture.input), before);
});

test('canonical request normalization also redacts diffPreview content', () => {
  const source = vector('legacy-approval').expectedRequest;
  const redacted = normalizeLegacyRequest({
    ...source,
    presentation: {
      ...source.presentation,
      diffPreview: 'https://user:pass@example.com/a and Bearer abc.def',
    },
  });
  assert.equal(
    redacted.presentation.diffPreview,
    'https://[REDACTED]@example.com/a and Bearer [REDACTED]',
  );
});

test('fingerprint is stable across argument key order and sensitive to meaningful changes', () => {
  const fixture = vector('fingerprint-stability');
  assert.equal(fingerprintAction(fixture.inputs[0]), fixture.expected);
  assert.equal(fingerprintAction(fixture.inputs[1]), fixture.expected);
  assert.notEqual(fingerprintAction({ ...fixture.inputs[0], target: 'other.json' }), fixture.expected);
  assert.notEqual(fingerprintAction({ ...fixture.inputs[0], args: { a: 1, b: 3 } }), fixture.expected);
  const circular = {};
  circular.self = circular;
  assert.throws(() => fingerprintAction({ tool: 'x', args: circular }), /circular/);
});

test('golden vectors cover every required collaboration scenario', () => {
  const names = new Set(vectors.vectors.map((entry) => entry.name));
  for (const required of [
    'legacy-approval',
    'clarification-multiselect',
    'batch-partial-approval',
    'l2-typed',
    'redaction',
    'fingerprint-stability',
  ]) {
    assert.ok(names.has(required), `missing golden vector ${required}`);
  }
  for (const fixture of vectors.vectors) {
    if (fixture.expectedRequest) {
      assert.deepEqual(
        normalizeLegacyRequest(fixture.request, fixture.context),
        fixture.expectedRequest,
        fixture.name,
      );
    }
    if (fixture.expectedResponse) {
      assert.deepEqual(
        normalizeLegacyResponse(fixture.response, fixture.expectedResponse.requestId),
        fixture.expectedResponse,
        fixture.name,
      );
    }
    if (fixture.name === 'redaction') {
      assert.deepEqual(redactSecrets(fixture.input), fixture.expected, fixture.name);
    }
    if (fixture.name === 'fingerprint-stability') {
      assert.deepEqual(fixture.inputs.map((input) => fingerprintAction(input)), [
        fixture.expected,
        fixture.expected,
      ], fixture.name);
    }
  }
});

test('canonical request and response survive legacy encode/decode round trips', () => {
  for (const name of ['legacy-approval', 'clarification-multiselect', 'batch-partial-approval', 'l2-typed']) {
    const fixture = vector(name);
    const request = normalizeLegacyRequest(fixture.request, fixture.context);
    assert.deepEqual(normalizeLegacyRequest(encodeLegacyRequest(request), fixture.context), request, name);
    const response = normalizeLegacyResponse(fixture.response, fixture.expectedResponse.requestId);
    assert.deepEqual(
      normalizeLegacyResponse(encodeLegacyResponse(response), response.requestId),
      response,
      name,
    );
  }
  const always = normalizeLegacyResponse('always', 'req-always');
  assert.deepEqual(normalizeLegacyResponse(encodeLegacyResponse(always), always.requestId), always);
});

test('vector file is loaded from the package conformance directory', () => {
  assert.equal(vectors.version, 1);
  assert.ok(vectors.vectors.length >= 6);
  assert.equal(path.basename(require.resolve('../../../conformance/collaboration.vectors.json')), 'collaboration.vectors.json');
});
