'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const vectors = require('../../../conformance/collaboration.vectors.json');

const {
  COLLABORATION_V2_VERSION,
  RiskLevel,
  RedlineCode,
  ItemEffect,
  CollaborationStage,
  InteractionStatus,
  GrantStatus,
  ReasonCode,
  ResourceRefSchema,
  PresentationEvidenceSchema,
  ExtensionPayloadSchema,
  ActionBindingSchema,
  CollaborationRequestV2Schema,
  CollaborationResponseV2Schema,
  InternalCollaborationRequestV2Schema,
  fingerprintAction,
  fingerprintActionV2,
  computeRequestDigest,
  upgradeRequestToV2,
  upgradeResponseToV2,
  downgradeRequestToV1,
  downgradeResponseToV1,
  encodeLegacyRequestV2,
  encodeLegacyResponseV2,
  validateResponseAgainstRequest,
} = require('./index');

const digest = (character) => character.repeat(64);
const scope = {
  sessionId: 'session-1',
  turnId: 'turn-1',
  runId: 'run-1',
  taskId: 'task-1',
  callId: 'call-1',
};
const actions = [
  { id: 'allow-once', label: 'Allow once', decision: 'allow', scope: 'once', recommended: true },
  { id: 'allow-task', label: 'Allow for task', decision: 'allow', scope: 'task' },
  { id: 'allow-always', label: 'Always allow', decision: 'allow', scope: 'always' },
  { id: 'deny', label: 'Deny', decision: 'deny', scope: 'once' },
  { id: 'answer', label: 'Answer', decision: 'answer', scope: 'once' },
  { id: 'discuss', label: 'Discuss', decision: 'discuss', scope: 'once' },
];
const binding = {
  tool: 'apply_patch',
  target: { kind: 'file', path: 'src/app.js' },
  argsDigest: digest('b'),
  cwd: 'D:/work',
  workspaceRoot: 'D:/work',
  policyVersion: 'policy-2',
  risk: RiskLevel.HIGH,
  irreversible: true,
  redlines: [],
  taskId: scope.taskId,
  runId: scope.runId,
  callId: scope.callId,
};
const item = (itemId, overrides = {}) => ({
  itemId,
  callId: `call-${itemId}`,
  toolName: 'apply_patch',
  action: 'write',
  resource: { kind: 'file', path: `${itemId}.txt` },
  effect: ItemEffect.WRITE,
  risk: RiskLevel.LOW,
  redlines: [],
  fingerprint: digest(itemId.length % 2 === 0 ? 'c' : 'd'),
  ...overrides,
});

function makeRequest(kind = 'approval', overrides = {}, parse = true) {
  const base = {
    version: COLLABORATION_V2_VERSION,
    subtype: 'can_use_tool',
    kind,
    requestId: `req-${kind}`,
    correlationId: scope,
    presentation: {
      title: 'Review changes',
      summary: 'A structured review request',
      preview: [{ kind: 'text', text: 'Preview' }],
      details: [{ kind: 'diff-summary', summary: '+1 -1', additions: 1, deletions: 1 }],
      diffPreview: [{ kind: 'file-list', files: ['src/app.js'] }],
      extensions: [{ version: 1, namespace: 'example.preview', data: { view: 'split' } }],
    },
    actions,
    items: kind === 'approval' ? [item('i-1')] : kind === 'batch' ? [item('i-1'), item('i-2')] : [],
    questions: kind === 'clarification' ? [{
      questionId: 'q-1',
      header: 'Scope',
      question: 'Which scope?',
      options: [
        { id: 'o-core', label: 'Core', preview: { kind: 'text', text: 'Core files' } },
        { id: 'o-ui', label: 'UI' },
      ],
      multiSelect: false,
      recommendedOptionId: 'o-core',
      allowCustom: false,
    }] : [],
    stage: CollaborationStage.ASSIST,
    ...overrides,
  };
  if (kind === 'approval' || kind === 'batch' || kind === 'plan_approval') base.binding = binding;
  if (kind === 'plan_approval') {
    base.planId = 'plan-1';
    base.revision = 3;
    base.steps = [{
      stepId: 's-1',
      title: 'Patch',
      effect: ItemEffect.WRITE,
      risk: RiskLevel.LOW,
      resource: { kind: 'file', path: 'src/app.js' },
    }];
    base.riskSummary = 'One low-risk write';
    base.validationSummary = 'Syntax and tests pending';
  }
  const candidate = { ...base };
  delete candidate.requestDigest;
  candidate.requestDigest = computeRequestDigest(candidate);
  return parse ? CollaborationRequestV2Schema.parse(candidate) : candidate;
}

function allowResponse(request, overrides = {}) {
  return CollaborationResponseV2Schema.parse({
    version: COLLABORATION_V2_VERSION,
    requestId: request.requestId,
    correlationId: request.correlationId,
    decision: 'allow',
    actionId: 'allow-once',
    scope: 'once',
    argsDigest: request.binding.argsDigest,
    requestDigest: request.requestDigest,
    ...overrides,
  });
}

test('v2 enums are frozen and expose stable wire values', () => {
  for (const value of [RiskLevel, RedlineCode, ItemEffect, CollaborationStage, InteractionStatus, GrantStatus, ReasonCode]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assert.equal(RiskLevel.CRITICAL, 'critical');
  assert.equal(RedlineCode.DESTRUCTIVE, 'destructive');
  assert.equal(CollaborationStage.ENFORCE, 'enforce');
  assert.equal(GrantStatus.CONSUMED, 'consumed');
});

test('v2 request discriminates approval, batch, clarification and plan approval', () => {
  for (const kind of ['approval', 'batch', 'clarification', 'plan_approval']) {
    const request = makeRequest(kind);
    assert.equal(request.kind, kind);
    assert.equal(request.version, 2);
  }
  assert.equal(CollaborationRequestV2Schema.safeParse(makeRequest('approval', { items: [] }, false)).success, false);
  assert.equal(CollaborationRequestV2Schema.safeParse(makeRequest('batch', { items: [item('i-1')] }, false)).success, false);
  assert.equal(CollaborationRequestV2Schema.safeParse(makeRequest('clarification', { questions: [] }, false)).success, false);
  assert.equal(CollaborationRequestV2Schema.safeParse(makeRequest('approval', {
    questions: makeRequest('clarification').questions,
  }, false)).success, false);
});

test('resource references and presentation evidence are bounded discriminated unions', () => {
  for (const resource of [
    { kind: 'file', path: 'a.txt' },
    { kind: 'command', command: 'npm test' },
    { kind: 'url', url: 'https://example.com' },
    { kind: 'workspace', path: 'D:/work' },
  ]) assert.equal(ResourceRefSchema.safeParse(resource).success, true);
  assert.equal(ResourceRefSchema.safeParse({ kind: 'file', path: 'a.txt', data: {} }).success, false);
  for (const evidence of [
    { kind: 'text', text: 'hello' },
    { kind: 'diff-summary', summary: '+1' },
    { kind: 'file-list', files: ['a.txt'] },
    { kind: 'test-result', suite: 'unit', passed: 2, failed: 0, total: 2 },
    { kind: 'artifact-ref', ref: 'artifact-1' },
  ]) assert.equal(PresentationEvidenceSchema.safeParse(evidence).success, true);
  assert.equal(PresentationEvidenceSchema.safeParse({ kind: 'test-result', suite: 'unit', passed: 3, failed: 0, total: 2 }).success, false);
  assert.equal(PresentationEvidenceSchema.safeParse({ arbitrary: true }).success, false);
  assert.equal(CollaborationRequestV2Schema.safeParse(makeRequest('approval', {
    presentation: { title: 'x', summary: 'y', details: [{ arbitrary: true }] },
  }, false)).success, false);
  assert.equal(ExtensionPayloadSchema.safeParse({ version: 1, namespace: 'x', data: { arbitrary: true } }).success, true);
});

test('action binding is strict and internal requests retain server context', () => {
  assert.equal(ActionBindingSchema.safeParse(binding).success, true);
  assert.equal(ActionBindingSchema.safeParse({ ...binding, risk: 'unknown' }).success, false);
  const request = makeRequest('approval');
  assert.equal(InternalCollaborationRequestV2Schema.safeParse({
    ...request,
    server: { receivedAt: '2026-12-01T00:00:00.000Z', issuer: 'core' },
  }).success, true);
  assert.equal(CollaborationRequestV2Schema.safeParse({
    ...request,
    server: { receivedAt: '2026-12-01T00:00:00.000Z', issuer: 'core' },
  }).success, false);
});

test('typed confirmation is required and checked against the exact phrase', () => {
  const request = makeRequest('approval', {
    typedConfirmation: { required: true, phrase: 'YES', prompt: 'Type YES' },
  });
  assert.equal(validateResponseAgainstRequest(request, allowResponse(request, { typed: 'YES' })).typed, 'YES');
  assert.throws(() => validateResponseAgainstRequest(request, allowResponse(request)), /typed confirmation/);
  assert.throws(() => validateResponseAgainstRequest(request, allowResponse(request, { typed: 'yes' })), /typed confirmation/);
});

test('deny and discuss responses enforce their required payloads', () => {
  const request = makeRequest('approval');
  const deny = CollaborationResponseV2Schema.parse({
    version: 2,
    requestId: request.requestId,
    correlationId: request.correlationId,
    decision: 'deny',
    reasonCode: ReasonCode.USER_DENIED,
  });
  assert.equal(validateResponseAgainstRequest(request, deny).decision, 'deny');
  assert.equal(CollaborationResponseV2Schema.safeParse({
    version: 2,
    requestId: request.requestId,
    correlationId: request.correlationId,
    decision: 'deny',
  }).success, false);
  const discuss = CollaborationResponseV2Schema.parse({
    version: 2,
    requestId: request.requestId,
    correlationId: request.correlationId,
    decision: 'discuss',
    actionId: 'discuss',
    text: 'Explain the rollback plan first.',
  });
  assert.equal(validateResponseAgainstRequest(request, discuss).decision, 'discuss');
  assert.equal(CollaborationResponseV2Schema.safeParse({
    version: 2,
    requestId: request.requestId,
    correlationId: request.correlationId,
    decision: 'discuss',
  }).success, false);
});

test('batch partial approval covers every item and rejects missing, duplicate or foreign items', () => {
  const request = makeRequest('batch');
  const response = allowResponse(request, {
    itemDecisions: [
      { itemId: 'i-1', decision: 'allow', scope: 'once' },
      { itemId: 'i-2', decision: 'deny', scope: 'once', reasonCode: ReasonCode.USER_DENIED },
    ],
  });
  assert.equal(validateResponseAgainstRequest(request, response).itemDecisions.length, 2);
  assert.throws(() => validateResponseAgainstRequest(request, allowResponse(request)), /itemDecisions/);
  assert.throws(() => validateResponseAgainstRequest(request, allowResponse(request, {
    itemDecisions: [response.itemDecisions[0]],
  })), /cover every item/);
  assert.throws(() => validateResponseAgainstRequest(request, allowResponse(request, {
    itemDecisions: [response.itemDecisions[0], response.itemDecisions[0]],
  })), /cover every item/);
  assert.throws(() => validateResponseAgainstRequest(request, allowResponse(request, {
    itemDecisions: [response.itemDecisions[0], { ...response.itemDecisions[1], itemId: 'i-3' }],
  })), /cover every item/);
  assert.equal(CollaborationResponseV2Schema.safeParse({
    version: 2,
    requestId: request.requestId,
    correlationId: request.correlationId,
    decision: 'allow',
    actionId: 'allow-once',
    scope: 'once',
    argsDigest: request.binding.argsDigest,
    requestDigest: request.requestDigest,
    itemDecisions: [{ itemId: 'i-1', decision: 'allow', scope: 'task' }],
  }).success, false);
});

test('response validation rejects unknown action, question, item and option references', () => {
  const approval = makeRequest('approval');
  assert.throws(() => validateResponseAgainstRequest(approval, allowResponse(approval, {
    actionId: 'missing',
  })), /unknown actionId/);
  const clarification = makeRequest('clarification');
  const answer = {
    version: 2,
    requestId: clarification.requestId,
    correlationId: clarification.correlationId,
    decision: 'answer',
    actionId: 'answer',
    answers: { 'q-missing': 'o-core' },
  };
  assert.throws(() => validateResponseAgainstRequest(clarification, answer), /cover every question/);
  assert.throws(() => validateResponseAgainstRequest(clarification, {
    ...answer,
    answers: { 'q-1': 'o-missing' },
  }), /unknown optionId/);
  const batch = makeRequest('batch');
  assert.throws(() => validateResponseAgainstRequest(batch, allowResponse(batch, {
    itemDecisions: [
      { itemId: 'i-1', decision: 'allow', scope: 'once' },
      { itemId: 'i-missing', decision: 'deny', scope: 'once', reasonCode: ReasonCode.USER_DENIED },
    ],
  })), /cover every item/);
});

test('redlined actions cannot be remembered for task or always scope', () => {
  const request = makeRequest('approval', {
    binding: { ...binding, redlines: [RedlineCode.DESTRUCTIVE] },
    items: [item('i-1', { redlines: [RedlineCode.DESTRUCTIVE] })],
  });
  for (const actionId of ['allow-task', 'allow-always']) {
    assert.throws(() => validateResponseAgainstRequest(request, allowResponse(request, {
      actionId,
      scope: actionId === 'allow-task' ? 'task' : 'always',
    })), /only be approved once/);
  }
  assert.equal(validateResponseAgainstRequest(request, allowResponse(request)).scope, 'once');
});

test('request IDs are unique and request digest helper detects content tampering', () => {
  assert.equal(CollaborationRequestV2Schema.safeParse(makeRequest('batch', {
    items: [item('same'), item('same')],
  }, false)).success, false);
  assert.equal(CollaborationRequestV2Schema.safeParse(makeRequest('clarification', {
    questions: [{ ...makeRequest('clarification').questions[0], options: [
      { id: 'same', label: 'A' },
      { id: 'same', label: 'B' },
    ] }],
  }, false)).success, false);
  const request = makeRequest('approval');
  const tampered = { ...request, presentation: { ...request.presentation, summary: 'Tampered' } };
  assert.notEqual(computeRequestDigest(tampered), computeRequestDigest(request));
  assert.equal(computeRequestDigest(request), request.requestDigest);
  assert.throws(() => validateResponseAgainstRequest(tampered, allowResponse(request)), /requestDigest/);
});

test('legacy upgrade maps answer text and object item decisions and preserves stage', () => {
  const legacyRequest = {
    requestId: 'req-legacy',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'AskUserQuestion',
      input: {
        stage: 'enforce',
        questions: [{
          questionId: 'q-1',
          header: 'Scope',
          question: 'Which scope?',
          multiSelect: true,
          options: [{ id: 'o-core', label: 'Core' }, { id: 'o-ui', label: 'UI' }],
        }],
      },
    },
  };
  const request = upgradeRequestToV2(legacyRequest, { ...scope });
  assert.equal(request.stage, 'enforce');
  const response = upgradeResponseToV2({
    behavior: 'allow',
    updatedInput: { answers: { 'Which scope?': 'Core, UI' } },
  }, request);
  assert.deepEqual(response.answers, { 'q-1': ['o-core', 'o-ui'] });
  assert.equal(validateResponseAgainstRequest(request, response).decision, 'answer');

  const batch = makeRequest('batch');
  const upgraded = upgradeResponseToV2({
    behavior: 'allow',
    itemDecisions: {
      'i-1': { decision: 'allow', scope: 'once' },
      'i-2': { decision: 'deny', scope: 'once' },
    },
  }, batch);
  assert.equal(Array.isArray(upgraded.itemDecisions), true);
  assert.equal(validateResponseAgainstRequest(batch, upgraded).itemDecisions.length, 2);
});

test('v2 request and response codecs preserve stage and decision data across legacy boundaries', () => {
  for (const kind of ['approval', 'batch', 'clarification', 'plan_approval']) {
    const request = makeRequest(kind);
    const downgraded = downgradeRequestToV1(request);
    const upgraded = upgradeRequestToV2(encodeLegacyRequestV2(request), { ...scope });
    assert.equal(downgraded.version, 1);
    assert.equal(upgraded.stage, request.stage, kind);
  }
  const request = makeRequest('approval');
  const response = allowResponse(request, { typed: 'OK' });
  const roundTrip = upgradeResponseToV2(encodeLegacyResponseV2(response), request);
  assert.deepEqual(roundTrip, response);
  assert.deepEqual(downgradeResponseToV1(response), normalizeV1Response(response));

  const clarification = makeRequest('clarification');
  for (const response of [
    { version: 2, requestId: clarification.requestId, correlationId: clarification.correlationId, decision: 'answer', actionId: 'answer', answers: { 'q-1': 'o-core' } },
    { version: 2, requestId: clarification.requestId, correlationId: clarification.correlationId, decision: 'discuss', actionId: 'discuss', text: 'Need more context' },
  ]) {
    const legacy = downgradeResponseToV1(response);
    assert.equal(legacy.version, 1);
    assert.equal(legacy.scope, 'once');
    assert.equal(upgradeResponseToV2(encodeLegacyResponseV2(response), clarification).decision, response.decision);
  }
});

function normalizeV1Response(response) {
  return require('./index').normalizeLegacyResponse(response, response.requestId);
}

test('v2 fingerprints include policy and fingerprint domains while legacy fingerprints stay stable', () => {
  const input = { tool: 'Bash', args: { b: 2, a: 1 }, target: { kind: 'command', command: 'npm test' } };
  const first = fingerprintActionV2({ ...input, policyVersion: 'p1' });
  assert.equal(first, fingerprintActionV2({ ...input, policyVersion: 'p1' }));
  assert.notEqual(first, fingerprintActionV2({ ...input, policyVersion: 'p2' }));
  assert.notEqual(first, fingerprintActionV2({ ...input, policyVersion: 'p1', fingerprintVersion: 1 }));
  assert.equal(first, fingerprintAction({ ...input, policyVersion: 'p1' }));
  assert.equal(fingerprintAction({ tool: 'Bash', args: { b: 2, a: 1 }, cwd: '', workspaceRoot: '', target: '' }), 'b1995858714418e932a23b03695a556c3278568e4e1d53045c276532ab0d1100');
});

test('golden vectors cover v2 requests, typed answers, batch completeness, references, redlines and extensions', () => {
  const fixtures = vectors.vectors.filter((entry) => entry.requestV2);
  assert.deepEqual(
    [...new Set(fixtures.map((entry) => entry.requestV2.kind))].sort(),
    ['approval', 'batch', 'clarification', 'plan_approval'],
  );
  for (const fixture of fixtures) {
    const request = CollaborationRequestV2Schema.parse(fixture.requestV2);
    const response = CollaborationResponseV2Schema.parse(fixture.responseV2);
    assert.deepEqual(validateResponseAgainstRequest(request, response), response, fixture.name);
    for (const invalid of fixture.invalidResponsePatches || []) {
      assert.throws(
        () => validateResponseAgainstRequest(request, { ...response, ...invalid.patch }),
        undefined,
        `${fixture.name}: ${JSON.stringify(invalid.patch)}`,
      );
    }
    if (fixture.roundTripStage) {
      const upgraded = upgradeRequestToV2(encodeLegacyRequestV2(request), request.correlationId);
      assert.equal(upgraded.stage, request.stage, fixture.name);
    }
  }
  const approval = fixtures.find((entry) => entry.requestV2.kind === 'approval');
  assert.equal(approval.requestV2.presentation.extensions[0].namespace, 'example.review');
  assert.equal(approval.requestV2.typedConfirmation.phrase, 'YES');
});
