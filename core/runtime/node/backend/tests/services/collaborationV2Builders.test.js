'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

const core = require('@khy/core');
const policy = require('../../src/services/tool/loop/collaborationPolicy');
const interaction = require('../../src/services/tool/loop/interaction');
const { ApprovalBroker } = require('../../src/services/tool/loop/approvalBroker');

const workspaceRoot = path.resolve('D:/Portable/1-code/Khyaihub');
const context = (overrides = {}) => ({
  mode: policy.MODES.CONFIRM,
  stage: policy.STAGES.ENFORCE,
  cwd: workspaceRoot,
  workspaceRoot,
  sessionId: 'session-1',
  turnId: 'turn-1',
  runId: 'run-1',
  taskId: 'task-1',
  callId: 'call-1',
  policyVersion: 'policy-2',
  ...overrides,
});

function approvalFixture(overrides = {}) {
  const toolName = overrides.toolName || 'Write';
  const params = overrides.params || { file_path: path.join(workspaceRoot, 'a.js'), content: 'x' };
  const ctx = context(overrides.context);
  const assessment = policy.classify(toolName, params, ctx);
  return {
    requestId: 'approval-1',
    assessment,
    binding: interaction.makeBinding(toolName, params, assessment, ctx),
    owner: { userId: 'user-1', sessionId: ctx.sessionId },
  };
}

function batchFixture() {
  return [
    approvalFixture({ context: { callId: 'call-a' } }),
    approvalFixture({
      params: { file_path: path.join(workspaceRoot, 'b.js'), content: 'y' },
      context: { callId: 'call-b' },
    }),
  ].map((entry, index) => ({
    assessment: entry.assessment,
    binding: entry.binding,
    itemId: `stable-${index + 1}`,
    diffSummary: index === 0 ? '+1 -0' : undefined,
  }));
}

function questionInput() {
  return {
    title: '选择数据库',
    policyVersion: 'policy-2',
    questions: [{
      id: 'database',
      header: '数据库',
      description: '选择持久化方案',
      question: '使用哪个数据库？',
      options: [
        { id: 'pg', label: 'PostgreSQL', description: '成熟稳定', preview: { kind: 'text', text: 'PG 18' } },
        { label: 'SQLite' },
      ],
      multiSelect: false,
      recommendedOptionId: 'pg',
      allowCustom: false,
    }],
  };
}

test('approval v2 is strictly parsed with structured binding, item and typed evidence', () => {
  const fixture = approvalFixture();
  const details = { arbitrary: 'legacy detail' };
  const request = interaction.buildApprovalRequestV2({
    ...fixture,
    details,
    presentation: {
      preview: [{ kind: 'file-list', files: ['a.js'] }],
      details: [{ kind: 'test-result', suite: 'unit', passed: 2, failed: 0, total: 2 }],
    },
  });
  assert.equal(request.version, core.COLLABORATION_V2_VERSION);
  assert.equal(request.kind, 'approval');
  assert.deepEqual(core.InternalCollaborationRequestV2Schema.parse(request), request);
  assert.deepEqual(request.binding.target, { kind: 'file', path: fixture.binding.target });
  assert.equal(request.binding.policyVersion, 'policy-2');
  assert.equal(request.binding.taskId, 'task-1');
  assert.equal(request.binding.runId, 'run-1');
  assert.equal(request.binding.callId, 'call-1');
  assert.equal(request.items[0].effect, core.ItemEffect.WRITE);
  assert.deepEqual(request.presentation.preview, [{ kind: 'file-list', files: ['a.js'] }]);
  assert.deepEqual(request.presentation.details, [{ kind: 'test-result', suite: 'unit', passed: 2, failed: 0, total: 2 }]);
  assert.deepEqual(request.presentation.extensions, [{ version: 1, namespace: 'khy.interaction.details', data: details }]);
});

test('resource, effect and risk mappings are explicit and fail closed for unknown risk', () => {
  const cases = [
    ['Write', { file_path: path.join(workspaceRoot, 'x.txt'), content: 'x' }, 'file', 'write'],
    ['shell_command', { command: 'git status' }, 'command', 'read'],
    ['WebFetch', { url: 'https://example.test' }, 'url', 'read'],
    ['custom_tool', {}, 'workspace', 'write'],
  ];
  for (const [toolName, params, kind, effect] of cases) {
    const fixture = approvalFixture({ toolName, params });
    if (kind === 'url') fixture.binding.target = params.url;
    const request = interaction.buildApprovalRequestV2(fixture);
    assert.equal(request.items[0].resource.kind, kind, toolName);
    assert.equal(request.items[0].effect, effect, toolName);
  }
  const fixture = approvalFixture();
  assert.throws(() => interaction.buildApprovalRequestV2({
    ...fixture,
    assessment: { ...fixture.assessment, risk: 'unknown' },
  }), /unsupported collaboration risk/);
});

test('batch v2 requires two items and fingerprints include policyVersion', () => {
  const entries = batchFixture();
  const first = interaction.buildBatchRequestV2({ requestId: 'batch-1', entries });
  const second = interaction.buildBatchRequestV2({ requestId: 'batch-1', entries });
  assert.equal(first.kind, 'batch');
  assert.equal(first.items.length, 2);
  assert.deepEqual(first, second);
  assert.deepEqual(first.items.map((item) => item.itemId), ['stable-1', 'stable-2']);
  assert.deepEqual(first.items.map((item) => item.callId), ['call-a', 'call-b']);
  assert.deepEqual(first.presentation.diffPreview, [{ kind: 'diff-summary', summary: '+1 -0' }]);

  const changedPolicy = entries.map((entry) => ({
    ...entry,
    binding: { ...entry.binding, policyVersion: 'policy-3' },
  }));
  const changed = interaction.buildBatchRequestV2({ requestId: 'batch-1', entries: changedPolicy });
  assert.notEqual(first.items[0].fingerprint, changed.items[0].fingerprint);
  assert.notEqual(first.binding.argsDigest, changed.binding.argsDigest);
  assert.throws(() => interaction.buildBatchRequestV2({ requestId: 'batch-1', entries: entries.slice(0, 1) }), /at least two/);
});

test('clarification v2 preserves question fields and stable option ids', () => {
  const input = questionInput();
  const first = interaction.buildQuestionRequestV2({ requestId: 'question-1', input, correlationId: context() });
  const second = interaction.buildQuestionRequestV2({ requestId: 'question-1', input, correlationId: context() });
  assert.deepEqual(first, second);
  assert.equal(first.kind, 'clarification');
  assert.deepEqual(first.items, []);
  const question = first.questions[0];
  assert.equal(question.questionId, 'database');
  assert.equal(question.header, '数据库');
  assert.equal(question.description, '选择持久化方案');
  assert.equal(question.multiSelect, false);
  assert.equal(question.recommendedOptionId, 'pg');
  assert.equal(question.allowCustom, false);
  assert.deepEqual(question.options[0].preview, { kind: 'text', text: 'PG 18' });
  assert.match(question.options[1].id, /^o-[a-f0-9]{24}$/);
  assert.equal(core.InternalCollaborationRequestV2Schema.safeParse(first).success, true);
});

test('requestDigest is stable across key order and detects content changes', () => {
  const request = interaction.buildApprovalRequestV2(approvalFixture());
  const reordered = Object.fromEntries(Object.entries(request).reverse());
  assert.equal(core.computeRequestDigest(reordered), request.requestDigest);
  assert.notEqual(core.computeRequestDigest({ ...request, presentation: { ...request.presentation, summary: 'changed' } }), request.requestDigest);
});

test('v1, legacy and canonical requests upgrade and downgrade without losing request identity', () => {
  const approvalV1 = interaction.buildApprovalRequest(approvalFixture());
  const batchV1 = interaction.buildBatchRequest({ requestId: 'batch-v1', entries: batchFixture() });
  const questionV1 = interaction.buildQuestionRequest({ requestId: 'question-v1', input: questionInput(), correlationId: context() });
  for (const v1 of [approvalV1, batchV1, questionV1]) {
    const binding = v1.binding || { callId: context().callId };
    const v2 = interaction.toV2Request(v1, binding, { sessionId: 'session-1' });
    assert.equal(v2.version, 2);
    assert.equal(v2.requestId, v1.requestId);
    assert.equal(v2.kind, v1.kind);
    assert.equal(core.InternalCollaborationRequestV2Schema.safeParse(v2).success, true);
    const downgraded = interaction.fromV2Request(v2);
    assert.equal(downgraded.version, 1);
    assert.equal(downgraded.requestId, v1.requestId);
    assert.equal(downgraded.kind, v1.kind);
    assert.deepEqual(interaction.toV2Request(core.encodeLegacyRequest(v1), binding, { sessionId: 'session-1' }), v2);
  }
});

test('legacy details are retained only as typed evidence or an extension payload', () => {
  const fixture = approvalFixture();
  const v1 = interaction.buildApprovalRequest(fixture);
  v1.subject.target = 'opaque display target';
  v1.items[0].resource = 'opaque display target';
  v1.presentation.details = { arbitrary: true };
  const v2 = interaction.toV2Request(v1, fixture.binding, { sessionId: 'session-1' });
  assert.deepEqual(v2.items[0].resource, { kind: 'workspace', path: 'opaque display target' });
  assert.equal(v2.presentation.details, undefined);
  assert.deepEqual(v2.presentation.extensions, [{ version: 1, namespace: 'khy.interaction.details', data: { arbitrary: true } }]);
});

test('illegal v2 inputs are rejected instead of being coerced', () => {
  assert.throws(() => interaction.toV2Request(null), /risk|request/);
  assert.throws(() => interaction.buildQuestionRequestV2({ requestId: 'q', input: {} }), /requires at least one question/);
  assert.throws(() => interaction.buildQuestionRequestV2({
    requestId: 'q',
    input: { questions: [{ question: 'Q?', options: [{ label: 'A', preview: { arbitrary: true } }] }] },
  }), /invalid collaboration presentation evidence/);
  const request = interaction.buildApprovalRequestV2(approvalFixture());
  assert.throws(() => interaction.fromV2Request({
    ...request,
    presentation: { ...request.presentation, summary: 'tampered' },
  }), /requestDigest/);
});

test('v2 approval wire omits server context and accepts a matching typed response', async () => {
  const fixture = approvalFixture({ context: { wireVersion: 2 } });
  const broker = new ApprovalBroker({ codec: core });
  let seen;
  const result = await broker.runWithContext(fixture.assessment.context, () => interaction.requestCollaborationApproval({
    ...fixture,
    broker,
    onControlRequest: async (request) => {
      seen = request;
      return {
        version: 2,
        requestId: request.requestId,
        correlationId: request.correlationId,
        requestDigest: request.requestDigest,
        decision: 'allow',
        actionId: request.actions.find((action) => action.decision === 'allow').id,
        scope: 'once',
        argsDigest: request.binding.argsDigest,
      };
    },
  }));
  assert.equal(seen.version, 2);
  assert.equal(seen.server, undefined);
  assert.equal(result.decision, 'allow');
  broker.close();
});

test('collaboration approval uses canonical TTL to fail closed when the host never answers', { timeout: 1000 }, async () => {
  const fixture = approvalFixture();
  const broker = new ApprovalBroker({ codec: core, ttlMs: 30 });
  let seen;
  const result = await broker.runWithContext(fixture.assessment.context, () => interaction.requestCollaborationApproval({
    ...fixture,
    broker,
    onControlRequest: (request) => {
      seen = request;
      return new Promise(() => {});
    },
  }));
  assert.equal(typeof seen.request.input.expiresAt, 'number');
  assert.ok(seen.request.input.expiresAt > 0);
  assert.equal(result.decision, 'deny');
  assert.equal(broker.pending.size, 0);
  broker.close();
});

test('collaboration approval aborts fail closed and clear the pending request', { timeout: 1000 }, async () => {
  const fixture = approvalFixture();
  const broker = new ApprovalBroker({ codec: core, ttlMs: 5000 });
  const controller = new AbortController();
  const waiting = broker.runWithContext(fixture.assessment.context, () => interaction.requestCollaborationApproval({
    ...fixture,
    broker,
    signal: controller.signal,
    onControlRequest: () => new Promise(() => {}),
  }));
  setImmediate(() => controller.abort());
  const result = await waiting;
  assert.equal(result.decision, 'deny');
  assert.equal(broker.pending.size, 0);
  broker.close();
});

test('an already-aborted collaboration approval never calls the host', { timeout: 1000 }, async () => {
  const fixture = approvalFixture();
  const broker = new ApprovalBroker({ codec: core, ttlMs: 5000 });
  const controller = new AbortController();
  controller.abort();
  let hostCalls = 0;
  const result = await broker.runWithContext(fixture.assessment.context, () => interaction.requestCollaborationApproval({
    ...fixture,
    broker,
    signal: controller.signal,
    onControlRequest: () => {
      hostCalls += 1;
      return Promise.reject(new Error('host must not be called'));
    },
  }));
  assert.equal(hostCalls, 0);
  assert.equal(result.decision, 'deny');
  assert.equal(broker.pending.size, 0);
  broker.close();
});

test('v2 clarification wire preserves ids and maps option labels back to tool results', async () => {
  const toolResults = [{
    tool: 'AskUserQuestion',
    result: {
      type: 'question',
      questions: [{ questionId: 'scope', question: '改哪里？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], multiSelect: false }],
    },
  }];
  let seen;
  await interaction.resolveInteractiveQuestions(toolResults, {
    onControlRequest: async (request) => {
      seen = request;
      const question = request.questions[0];
      return {
        version: 2,
        requestId: request.requestId,
        correlationId: request.correlationId,
        decision: 'answer',
        actionId: 'answer',
        answers: { [question.questionId]: question.options[0].id },
      };
    },
    collaboration: { ...context(), enabled: true, wireVersion: 2 },
  });
  assert.equal(seen.version, 2);
  assert.equal(seen.kind, 'clarification');
  assert.equal(toolResults[0].result._questionResolved, true);
  assert.deepEqual(toolResults[0].result.answers, { '改哪里？': 'A' });
  assert.match(toolResults[0].result.output, /A/);
});
