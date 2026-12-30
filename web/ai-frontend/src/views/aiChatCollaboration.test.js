import { test } from 'vitest';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const core = require(fileURLToPath(new URL(
  '../../../../../../core/runtime/substrate/platform/packages/core/src/contracts/collaboration/schema.js',
  import.meta.url
)));
import {
  normalizeControlRequestPayload,
  controlRequestKind,
  normalizeClarificationQuestions,
  buildClarificationAnswers,
  buildClarificationResponse,
  buildApprovalResponse,
  buildBatchItemDecisions,
  upsertControlRequest,
  buildControlResponseEnvelope,
  parseControlResponseAck,
  restorePendingControlRequests,
} from './aiChatEventUtils.js';

const clarificationEvent = {
  type: 'control_request',
  requestId: 'q-request',
  sessionId: 's-1',
  runId: 'r-1',
  controlRequest: {
    version: 1,
    subtype: 'can_use_tool',
    kind: 'clarification',
    requestId: 'q-request',
    correlationId: { turnId: 'r-1', runId: 'r-1' },
    subject: { tool: 'AskUserQuestion', target: 'user-choice', argsDigest: 'a'.repeat(64), risk: 'safe', irreversible: false, policyVersion: 'v1' },
    presentation: { title: '请选择', summary: '范围' },
    actions: [{ id: 'answer', label: '提交', decision: 'answer', scope: 'once' }],
    items: [],
    questions: [{
      questionId: 'scope',
      header: '范围',
      description: '决定本次处理覆盖哪些文件',
      question: '选择范围',
      options: [
        { id: 'all', label: '全部', description: '整个项目', preview: { files: 3 } },
        { id: 'one', label: '仅当前文件' },
      ],
      multiSelect: false,
      recommendedOptionId: 'all',
      allowCustom: true,
    }],
  },
};

test('canonical control request keeps request/session/run ownership', () => {
  const normalized = normalizeControlRequestPayload(clarificationEvent);
  assert.equal(normalized.requestId, 'q-request');
  assert.equal(normalized.sessionId, 's-1');
  assert.equal(normalized.runId, 'r-1');
  assert.equal(normalized.canonical.kind, 'clarification');
  assert.equal(controlRequestKind(clarificationEvent), 'clarification');
});

test('clarification questions preserve header/description/recommended/preview/Other', () => {
  const questions = normalizeClarificationQuestions(clarificationEvent);
  assert.equal(questions.length, 1);
  assert.equal(questions[0].header, '范围');
  assert.equal(questions[0].description, '决定本次处理覆盖哪些文件');
  assert.equal(questions[0].recommendedOptionId, 'all');
  assert.deepEqual(questions[0].options[0].preview, { files: 3 });
  assert.equal(questions[0].allowCustom, true);
});

test('clarification response is structured and does not create a user message', () => {
  const questions = normalizeClarificationQuestions(clarificationEvent);
  const answers = buildClarificationAnswers(questions, { scope: '全部' });
  const response = buildClarificationResponse('q-request', answers);
  assert.deepEqual(response, {
    version: 1,
    requestId: 'q-request',
    decision: 'answer',
    scope: 'once',
    answers: { scope: 'all' },
  });
  assert.equal('message' in response, false);
  assert.equal('question' in response, false);
});

test('multi-select clarification keeps an array answer', () => {
  const questions = normalizeClarificationQuestions({
    ...clarificationEvent,
    controlRequest: {
      ...clarificationEvent.controlRequest,
      questions: [{ ...clarificationEvent.controlRequest.questions[0], multiSelect: true }],
    },
  });
  const answers = buildClarificationAnswers(questions, { scope: ['全部', '仅当前文件'] });
  assert.deepEqual(answers.scope, ['all', 'one']);
});

test('approval response preserves action scope and typed confirmation', () => {
  const request = {
    requestId: 'a-1',
    actions: [{ id: 'allow-task', label: '本任务', decision: 'allow', scope: 'task' }],
    requireTyped: true,
  };
  assert.deepEqual(buildApprovalResponse(request, 'allow-task', { typed: 'YES' }), {
    version: 1,
    requestId: 'a-1',
    decision: 'allow',
    scope: 'task',
    actionId: 'allow-task',
    typed: 'YES',
  });
});

test('batch response supports partial approval', () => {
  const request = {
    requestId: 'b-1',
    kind: 'batch',
    actions: [{ id: 'allow-all', label: '允许本批', decision: 'allow', scope: 'once' }],
    items: [{ itemId: 'i1' }, { itemId: 'i2' }, { itemId: 'i3' }],
  };
  const itemDecisions = buildBatchItemDecisions(request, ['i1', 'i3']);
  const response = buildApprovalResponse(request, 'allow-all', { itemDecisions });
  assert.deepEqual(response.itemDecisions, [
    { itemId: 'i1', decision: 'allow', scope: 'once' },
    { itemId: 'i2', decision: 'deny', scope: 'once' },
    { itemId: 'i3', decision: 'allow', scope: 'once' },
  ]);
});

const digest = 'a'.repeat(64);
const v2Request = {
  version: 2,
  subtype: 'can_use_tool',
  kind: 'clarification',
  requestId: 'v2-q',
  requestDigest: digest,
  correlationId: { sessionId: 's-v2', turnId: 't-v2', runId: 'r-v2' },
  presentation: { title: 'V2', summary: 'typed' },
  actions: [{ id: 'answer', label: '回答', decision: 'answer', scope: 'once' }],
  items: [],
  questions: [{
    questionId: 'scope', header: '范围', question: '选择范围', multiSelect: true, allowCustom: true,
    options: [{ id: 'all', label: '全部' }, { id: 'one', label: '仅当前文件' }],
  }],
};

test('canonical v2 request is normalized from request/data envelopes without losing ownership', () => {
  for (const event of [
    { type: 'control_request', request: v2Request },
    { type: 'control_request', data: { controlRequest: v2Request } },
    { type: 'control_request', ...v2Request },
  ]) {
    const normalized = normalizeControlRequestPayload(event);
    assert.equal(normalized.requestId, 'v2-q');
    assert.equal(normalized.sessionId, 's-v2');
    assert.equal(normalized.runId, 'r-v2');
    assert.deepEqual(normalized.canonical, v2Request);
  }
});

test('typed map deduplicates requestId across transports and keeps submission state', () => {
  let requests = upsertControlRequest(new Map(), { ...clarificationEvent, transport: 'ws' }, { transport: 'ws' });
  requests.get('q-request').submitting = true;
  requests = upsertControlRequest(requests, clarificationEvent, { transport: 'stream' });
  assert.equal(requests.size, 1);
  assert.equal(requests.get('q-request').submitting, true);
  assert.equal(requests.get('q-request').transport, 'ws');
});

test('v2 clarification uses questionId/optionId, keeps custom and multi-select shapes', () => {
  const questions = normalizeClarificationQuestions(v2Request);
  const answers = buildClarificationAnswers(questions, { scope: ['全部', '自定义答案'] });
  assert.deepEqual(answers, { scope: ['all', '自定义答案'] });
  const response = buildClarificationResponse('v2-q', answers, v2Request);
  assert.deepEqual(response, {
    version: 2, requestId: 'v2-q', correlationId: v2Request.correlationId,
    decision: 'answer', answers,
  });
  assert.equal(core.CollaborationRequestV2Schema.parse(v2Request).requestId, 'v2-q');
  assert.equal(core.CollaborationResponseV2Schema.parse(response).decision, 'answer');
});

test('v2 batch decisions cover every itemId and allow response echoes binding integrity', () => {
  const request = {
    ...v2Request,
    kind: 'batch',
    binding: {
      tool: 'Write', target: { kind: 'file', path: 'a.txt' }, argsDigest: digest,
      policyVersion: 'v1', risk: 'safe', irreversible: false, redlines: [],
    },
    questions: [],
    items: ['i1', 'i2', 'i3'].map((itemId) => ({
      itemId, callId: itemId, toolName: 'Write', action: 'write',
      resource: { kind: 'file', path: `${itemId}.txt` }, effect: 'write', risk: 'safe', redlines: [], fingerprint: digest,
    })),
    actions: [{ id: 'allow-all', label: '允许', decision: 'allow', scope: 'once' }],
  };
  core.CollaborationRequestV2Schema.parse(request);
  const response = buildApprovalResponse(request, 'allow-all', {
    itemDecisions: buildBatchItemDecisions(request, ['i1', 'i3']),
  });
  assert.deepEqual(response.itemDecisions.map((entry) => entry.itemId), ['i1', 'i2', 'i3']);
  assert.equal(response.itemDecisions[1].reasonCode, 'user-denied');
  assert.equal(response.argsDigest, digest);
  assert.equal(response.requestDigest, digest);
  assert.equal(response.version, 2);
  assert.deepEqual(response.correlationId, v2Request.correlationId);
  assert.equal(core.CollaborationResponseV2Schema.parse(response).decision, 'allow');
});

test('both transports share the response envelope and stable clientResponseId', () => {
  const entry = { requestId: 'q-request', sessionId: 's-1', runId: 'r-1' };
  const response = buildClarificationResponse('q-request', { scope: 'all' });
  const envelope = buildControlResponseEnvelope(entry, response, 'q-request:client-1');
  assert.equal(envelope.type, 'control_response');
  assert.equal(envelope.clientResponseId, 'q-request:client-1');
  assert.equal(envelope.response, response);
});

test('ack parser separates accepted, duplicate, rejected, expired and digest mismatch', () => {
  const entry = { request: v2Request };
  assert.equal(parseControlResponseAck({ success: true }, entry).status, 'accepted');
  assert.equal(parseControlResponseAck({ success: true, duplicate: true }, entry).status, 'duplicate');
  const rejected = parseControlResponseAck({ success: false, code: 'INVALID_RESPONSE' }, entry);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.retryable, true);
  assert.equal(rejected.terminal, false);
  assert.equal(parseControlResponseAck({ status: 'expired' }, entry).terminal, true);
  assert.equal(parseControlResponseAck({ success: true, requestDigest: 'b'.repeat(64) }, entry).terminal, true);
});

test('disconnect restores pending requestIds without approving or losing the response', () => {
  const requests = upsertControlRequest(new Map(), clarificationEvent, { transport: 'ws' });
  const entry = requests.get('q-request');
  entry.submitting = true;
  entry.lastResponse = buildClarificationResponse('q-request', { scope: 'all' });
  const restored = restorePendingControlRequests(requests);
  assert.deepEqual([...restored.keys()], ['q-request']);
  assert.equal(restored.get('q-request').submitting, false);
  assert.equal(restored.get('q-request').transport, 'stream');
  assert.deepEqual(restored.get('q-request').lastResponse.answers, { scope: 'all' });
});
