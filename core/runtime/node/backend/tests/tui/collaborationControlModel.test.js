'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const model = require('../../../../../../terminal/src/cli/tui/collaborationControlModel');
const vectors = require(path.resolve(__dirname, '../../../../substrate/platform/packages/core/conformance/collaboration.vectors.json')).vectors;
const v2Vector = (name) => vectors.find((entry) => entry.name === name);

const canonical = {
  version: 1,
  subtype: 'can_use_tool',
  kind: 'batch',
  requestId: 'req-1',
  correlationId: { turnId: 'turn-1', runId: 'run-1', taskId: 'task-1' },
  subject: { tool: '_batch', target: 'D:/repo', argsDigest: 'a'.repeat(64), risk: 'mixed', irreversible: false, policyVersion: 'v1' },
  presentation: { title: '确认本批 2 项操作', summary: 'a.js；b.js' },
  actions: [{ id: 'allow-all', label: '允许本批', decision: 'allow', scope: 'once' }],
  items: [
    { itemId: 'i1', callId: 'c1', toolName: 'Write', action: 'write', resource: 'a.js', risk: 'medium', redlines: [], fingerprint: 'b'.repeat(64) },
    { itemId: 'i2', callId: 'c2', toolName: 'Edit', action: 'write', resource: 'b.js', risk: 'medium', redlines: [], fingerprint: 'c'.repeat(64) },
  ],
  questions: [],
};

test('legacy 请求保持原样，canonical 请求被识别', () => {
  assert.strictEqual(model.isCanonical({ subtype: 'can_use_tool', tool_name: 'Write', input: { path: 'a.js' } }), false);
  assert.strictEqual(model.isCanonical(canonical), true);
  assert.strictEqual(model.isCanonical({ requestId: 'r', request: { subtype: 'can_use_tool', tool_name: '_batch', input: { kind: 'batch', items: [] } } }), true);
});

test('encoded legacy canonical 请求可还原全部决策字段', () => {
  const encoded = {
    requestId: canonical.requestId,
    request: {
      subtype: 'can_use_tool',
      tool_name: '_batch',
      input: {
        kind: 'batch',
        correlationId: canonical.correlationId,
        target: canonical.subject.target,
        argsDigest: canonical.subject.argsDigest,
        risk: canonical.subject.risk,
        irreversible: false,
        policyVersion: 'v1',
        title: canonical.presentation.title,
        summary: canonical.presentation.summary,
        actions: canonical.actions,
        items: canonical.items,
        questions: [],
      },
    },
  };
  const restored = model.canonicalOf(encoded);
  assert.strictEqual(restored.kind, 'batch');
  assert.strictEqual(restored.requestId, 'req-1');
  assert.deepStrictEqual(restored.correlationId, canonical.correlationId);
  assert.deepStrictEqual(restored.items, canonical.items);
});

test('批次支持部分批准，未选项保持拒绝', () => {
  let states = model.initialItemStates(canonical.items);
  states = model.toggleItem(states, 'i1');
  const result = model.submitBatch(canonical, states);
  assert.strictEqual(result.decision, 'allow');
  assert.deepStrictEqual(result.itemDecisions.map((entry) => entry.decision), ['allow', 'deny']);
  assert.strictEqual(result.argsDigest, canonical.subject.argsDigest);
});

test('单选审批保留 scope 与 typed', () => {
  const approval = { ...canonical, kind: 'approval', requireTyped: true, typedConfirmation: 'YES', actions: [{ id: 'allow-once', label: '允许本次', decision: 'allow', scope: 'once' }] };
  const result = model.submitApproval(approval, approval.actions[0], 'YES');
  assert.strictEqual(result.scope, 'once');
  assert.strictEqual(result.typed, 'YES');
  assert.strictEqual(result.actionId, 'allow-once');
});

test('澄清卡保留多选、说明与推荐项', () => {
  const question = { ...canonical, kind: 'clarification', items: [], questions: [{ questionId: 'q1', header: '范围', description: '选择影响面', question: '改哪里？', options: [{ id: 'a', label: 'A', description: '仅A' }], multiSelect: true, recommendedOptionId: 'a', allowCustom: true }] };
  const legacy = model.toQuestionRequest(question);
  assert.strictEqual(legacy.input.questions[0].multiSelect, true);
  assert.strictEqual(legacy.input.questions[0].description, '选择影响面');
  assert.strictEqual(legacy.input.questions[0].options[0].description, '仅A');
});

test('帧高与可见窗口不随长文本漂移', () => {
  assert.strictEqual(model.frameRowCount({ request: canonical, rows: 24 }), 7);
  const many = { ...canonical, items: Array.from({ length: 20 }, (_, index) => ({ ...canonical.items[0], itemId: `i${index}` })) };
  const window = model.visibleWindow(many.items, 14);
  assert.strictEqual(window.items.length, 5);
  assert.strictEqual(window.hidden, 15);
  assert.strictEqual(model.frameRowCount({ request: many, rows: 14 }), 11);
});

test('v2 canonical 直接解析并保留 typed 字段与 digest', () => {
  const wire = v2Vector('v2-approval-typed-redline-extension').requestV2;
  const parsed = model.canonicalOf(wire);
  assert.deepStrictEqual(parsed, wire);
  assert.strictEqual(model.isV2Request(wire), true);
  assert.strictEqual(model.isCanonical(wire), false);
  const previous = process.env.KHY_COLLABORATION_CONTROL_V2;
  process.env.KHY_COLLABORATION_CONTROL_V2 = '1';
  try {
    assert.strictEqual(model.isCanonical(wire), true);
    assert.strictEqual(model.canonicalOf(wire).typedConfirmation.required, true);
  } finally {
    if (previous === undefined) delete process.env.KHY_COLLABORATION_CONTROL_V2;
    else process.env.KHY_COLLABORATION_CONTROL_V2 = previous;
  }
});

test('encoded v2 wire request 解码后保留 typed clarification IDs', () => {
  const core = require(require.resolve('@khy/core', { paths: [path.resolve(__dirname, '../..')] }));
  const wire = v2Vector('v2-clarification-answer').requestV2;
  const encoded = core.encodeLegacyRequestV2(wire);
  encoded.request.input.collaboration = { version: 2, kind: wire.kind, requestId: wire.requestId };
  assert.strictEqual(model.isV2Request(encoded), true);
  const decoded = model.canonicalOf(encoded);
  assert.strictEqual(decoded.version, 2);
  assert.strictEqual(decoded.questions[0].questionId, wire.questions[0].questionId);
  assert.strictEqual(decoded.questions[0].options[0].id, wire.questions[0].options[0].id);
  const previous = process.env.KHY_COLLABORATION_CONTROL_V2;
  process.env.KHY_COLLABORATION_CONTROL_V2 = '1';
  try {
    assert.strictEqual(model.isCanonical(encoded), true);
  } finally {
    if (previous === undefined) delete process.env.KHY_COLLABORATION_CONTROL_V2;
    else process.env.KHY_COLLABORATION_CONTROL_V2 = previous;
  }
});

test('v2 batch response 回显 request/correlation 并完整覆盖 itemDecisions', () => {
  const wire = v2Vector('v2-batch-partial-approval').requestV2;
  let states = model.initialItemStates(wire.items);
  states = model.toggleItem(states, wire.items[0].itemId);
  const result = model.submitBatch(wire, states);
  assert.strictEqual(result.version, 2);
  assert.strictEqual(result.requestDigest, wire.requestDigest);
  assert.strictEqual(result.argsDigest, wire.binding.argsDigest);
  assert.deepStrictEqual(result.correlationId, wire.correlationId);
  assert.deepStrictEqual(result.itemDecisions.map((entry) => entry.itemId), wire.items.map((item) => item.itemId));
  assert.deepStrictEqual(result.itemDecisions.map((entry) => entry.decision), ['allow', 'deny']);
  assert.strictEqual(result.itemDecisions[1].reasonCode, 'user-denied');
});

test('v2 clarification answer 保留 questionId/optionId、多选与 custom', () => {
  const wire = v2Vector('v2-clarification-answer').requestV2;
  const question = wire.questions[0];
  const answers = {
    [question.questionId]: question.multiSelect
      ? [question.options[0].id]
      : question.options[0].id,
  };
  const result = model.submitClarification(wire, answers, wire.actions[0]);
  assert.deepStrictEqual(result.answers, answers);
  assert.strictEqual(result.version, 2);
  assert.strictEqual(result.correlationId, wire.correlationId);
  assert.throws(() => model.submitClarification(wire, {}, wire.actions[0]), /cover every question/);
  const denied = model.submitDeny(wire, wire.actions[0]);
  assert.strictEqual(denied.decision, 'deny');
  assert.strictEqual(denied.actionId, wire.actions.find((action) => action.decision === 'deny').id);
  assert.strictEqual(denied.reasonCode, 'user-denied');
  const discussed = model.submitDiscuss(wire, '用户请求讨论', wire.actions[0]);
  assert.strictEqual(discussed.decision, 'discuss');
  assert.strictEqual(discussed.actionId, wire.actions.find((action) => action.decision === 'discuss').id);
  const { buildQuestionRequestV2 } = require('../../src/services/tool/loop/interaction');
  const customWire = buildQuestionRequestV2({
    requestId: 'req-custom',
    input: { questions: [{ questionId: 'q-custom', header: '范围', question: '哪里？', options: [{ id: 'o-a', label: 'A' }], multiSelect: true, allowCustom: true }] },
    correlationId: { sessionId: 's', turnId: 't', runId: 'r' },
  });
  const custom = model.submitClarification(customWire, { 'q-custom': ['o-a', '自定义选择'] }, customWire.actions[0]);
  assert.deepStrictEqual(custom.answers['q-custom'], ['o-a', '自定义选择']);
});

test('v2 篡改 requestDigest 或缺少 batch item 时 fail closed', () => {
  const wire = v2Vector('v2-batch-partial-approval').requestV2;
  assert.throws(() => model.canonicalOf({ ...wire, presentation: { ...wire.presentation, title: 'tampered' } }), /requestDigest/);
  const states = model.setAllItems(new Map(), wire.items, 'allow');
  assert.throws(() => model.buildResponse(wire, {
    version: 2,
    requestId: wire.requestId,
    requestDigest: wire.requestDigest,
    correlationId: wire.correlationId,
    decision: 'allow',
    actionId: 'allow-all',
    scope: 'once',
    argsDigest: wire.binding.argsDigest,
    itemDecisions: [wire.items[0]],
  }), /itemDecisions/);
});
