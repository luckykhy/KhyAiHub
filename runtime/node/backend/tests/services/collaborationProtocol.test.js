'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const policy = require('../../src/services/tool/loop/collaborationPolicy');
const { ApprovalBroker, fingerprint } = require('../../src/services/tool/loop/approvalBroker');
const interaction = require('../../src/services/tool/loop/interaction');
const events = require('../../src/services/tool/loop/collaborationEvents');

const workspaceRoot = path.resolve('D:/Portable/1-code/Khyaihub');
const inside = path.join(workspaceRoot, 'runtime', 'node', 'backend', 'package.json');
const outside = path.resolve('D:/Portable/outside.txt');

function context(overrides = {}) {
  return {
    mode: policy.MODES.FULL_ACCESS,
    stage: policy.STAGES.ENFORCE,
    cwd: workspaceRoot,
    workspaceRoot,
    taskId: 'task-1',
    runId: 'run-1',
    callId: 'call-1',
    policyVersion: 'collaboration-v1',
    ...overrides,
  };
}

test('fullAccess 自动放行只读与任务内普通写入，confirm 按批次询问', () => {
  assert.strictEqual(policy.classify('Read', { file_path: inside }, context()).decision, 'allow');
  assert.strictEqual(policy.classify('Write', { file_path: inside, content: 'x' }, context()).decision, 'allow');
  assert.strictEqual(policy.classify('Write', { file_path: inside, content: 'x' }, context({ mode: policy.MODES.CONFIRM })).decision, 'ask');
  assert.strictEqual(policy.classify('Write', { file_path: inside, content: 'x' }, context({ mode: policy.MODES.PLAN })).decision, 'deny');
});

test('fullAccess 下提交、推送、安装、删除、越界与未知命令链仍是红线', () => {
  const cases = [
    ['shell_command', { command: 'git commit -m "x"' }, policy.REDLINE.COMMIT],
    ['shell_command', { command: 'git push origin main' }, policy.REDLINE.PUSH],
    ['shell_command', { command: 'npm install' }, policy.REDLINE.INSTALL],
    ['shell_command', { command: 'rm -rf build' }, policy.REDLINE.DELETE],
    ['Write', { file_path: outside, content: 'x' }, policy.REDLINE.OUTSIDE_WORKSPACE],
    ['shell_command', { command: 'echo ok && git status' }, policy.REDLINE.UNKNOWN],
    ['shell_command', { command: 'git add -A' }, policy.REDLINE.UNKNOWN],
    ['shell_command', { command: 'echo x > /etc/example' }, policy.REDLINE.OUTSIDE_WORKSPACE],
  ];
  for (const [tool, params, redline] of cases) {
    const result = policy.classify(tool, params, context());
    assert.strictEqual(result.decision, 'ask', `${tool}: ${params.command || params.file_path}`);
    assert.ok(result.redlines.includes(redline), `${tool} missing ${redline}`);
    assert.deepStrictEqual(result.scope, ['once']);
    assert.strictEqual(policy.canRemember(result, 'task'), false);
  }
});

test('外发只拦改变状态的请求，普通只读 GET 自动', () => {
  assert.ok(policy.classify('shell_command', { command: 'curl -X POST https://example.test/api' }, context()).redlines.includes(policy.REDLINE.EGRESS));
  assert.ok(policy.classify('shell_command', { command: 'Invoke-WebRequest -Method Put https://example.test/api' }, context()).redlines.includes(policy.REDLINE.EGRESS));
  assert.ok(policy.classify('shell_command', { command: 'curl -d payload=https://example.test/api' }, context()).redlines.includes(policy.REDLINE.EGRESS));
  assert.strictEqual(policy.classify('shell_command', { command: 'curl https://example.test/api' }, context()).redlines.includes(policy.REDLINE.EGRESS), false);
});

test('observe/assist 只提出决策，enforce 才标记可执行', () => {
  assert.strictEqual(policy.classify('shell_command', { command: 'git commit -m "x"' }, context({ stage: policy.STAGES.OBSERVE })).enforced, false);
  assert.strictEqual(policy.classify('shell_command', { command: 'git commit -m "x"' }, context({ stage: policy.STAGES.ASSIST })).enforced, false);
  assert.strictEqual(policy.classify('shell_command', { command: 'git commit -m "x"' }, context({ stage: policy.STAGES.ENFORCE })).enforced, true);
});

test('审批 broker：once 一次性消费，task 跨调用复用但按任务隔离', async () => {
  let now = 1000;
  const broker = new ApprovalBroker({ now: () => now, codec: null });
  const owner = { userId: 'u1', sessionId: 's1', runId: 'r1', taskId: 't1' };
  const binding = { tool: 'Write', target: inside, argsDigest: 'a', risk: 'medium', workspaceRoot, redlines: [] };

  const once = broker.runWithContext(owner, () => broker.register({ request: { requestId: 'req-once', kind: 'approval' }, binding }));
  assert.strictEqual(broker.resolve('req-once', { behavior: 'allow', scope: 'once' }, owner).ok, true);
  assert.strictEqual((await once.promise).decision, 'allow');
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem(binding, 'once', owner)).allowed, true);
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem(binding, 'once', owner)).allowed, false);

  const task = broker.runWithContext(owner, () => broker.register({ request: { requestId: 'req-task', kind: 'approval' }, binding }));
  broker.resolve('req-task', { behavior: 'allow', scope: 'task' }, owner);
  await task.promise;
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem({ ...binding, argsDigest: 'b' }, 'task', owner)).allowed, true);
  assert.strictEqual(broker.runWithContext({ ...owner, taskId: 't2' }, () => broker.redeem({ ...binding, argsDigest: 'c' }, 'task', { ...owner, taskId: 't2' })).allowed, false);
});

test('审批 broker：红线不可记住，跨会话/过期/重放均 fail-closed', async () => {
  let now = 1000;
  const broker = new ApprovalBroker({ now: () => now, codec: null });
  const owner = { userId: 'u1', sessionId: 's1', runId: 'r1', taskId: 't1' };
  const binding = { tool: 'shell_command', target: 'git push', argsDigest: 'a', risk: 'high', workspaceRoot, redlines: [policy.REDLINE.PUSH] };
  const redline = broker.runWithContext(owner, () => broker.register({ request: { requestId: 'req-redline', kind: 'approval' }, binding }));
  broker.resolve('req-redline', { behavior: 'allow', scope: 'task' }, owner);
  await redline.promise;
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem(binding, 'task', owner)).allowed, false);

  const destructive = broker.runWithContext(owner, () => broker.register({ request: { requestId: 'req-destructive', kind: 'approval' }, binding: { ...binding, redlines: [], irreversible: true } }));
  broker.resolve('req-destructive', { behavior: 'allow', scope: 'task' }, owner);
  await destructive.promise;
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem({ ...binding, redlines: [], irreversible: true }, 'task', owner)).allowed, false);

  const expiring = broker.runWithContext(owner, () => broker.register({ request: { requestId: 'req-exp', kind: 'approval', expiresAt: 1001 }, binding: { ...binding, redlines: [] } }));
  now = 1002;
  assert.strictEqual(broker.resolve('req-exp', true, owner).ok, false);
  assert.strictEqual((await expiring.promise).reason, 'expired');

  const other = broker.runWithContext(owner, () => broker.register({ request: { requestId: 'req-owner', kind: 'approval' }, binding: { ...binding, redlines: [] } }));
  assert.strictEqual(broker.resolve('req-owner', true, { ...owner, sessionId: 's2' }).ok, false);
  broker.close('test-cleanup');
  assert.strictEqual((await other.promise).reason, 'test-cleanup');
});

test('审批 broker：requestId 变参复用拒绝，batch 支持部分批准', async () => {
  const broker = new ApprovalBroker({ codec: null });
  const owner = { userId: 'u1', sessionId: 's1' };
  const b1 = { tool: 'Write', target: inside, argsDigest: 'a', risk: 'medium', workspaceRoot, redlines: [] };
  const b2 = { ...b1, argsDigest: 'b' };
  broker.runWithContext(owner, () => broker.register({ request: { requestId: 'same', kind: 'approval' }, binding: b1 }));
  assert.throws(() => broker.runWithContext(owner, () => broker.register({ request: { requestId: 'same', kind: 'approval' }, binding: b2 })), /different action binding/);
  broker.close();

  const batchBroker = new ApprovalBroker({ codec: null });
  const request = {
    requestId: 'batch-1',
    kind: 'batch',
    items: [
      { itemId: 'i1', binding: b1 },
      { itemId: 'i2', binding: { ...b2, target: path.join(workspaceRoot, 'b.js') } },
    ],
  };
  const pending = batchBroker.runWithContext(owner, () => batchBroker.register({ request, binding: { argsDigest: fingerprint([b1, b2]) } }));
  batchBroker.resolve('batch-1', { behavior: 'allow', scope: 'once', itemDecisions: [{ itemId: 'i1', decision: 'allow', scope: 'once' }] }, owner);
  await pending.promise;
  assert.strictEqual(batchBroker.runWithContext(owner, () => batchBroker.redeem(b1, 'once', owner)).allowed, true);
  assert.strictEqual(batchBroker.runWithContext(owner, () => batchBroker.redeem(b2, 'once', owner)).allowed, false);
});

test('审批 broker：batch 缺省 allow 覆盖所有项，显式 deny/空列表不扩大授权', async () => {
  const owner = { userId: 'u1', sessionId: 's1' };
  const b1 = { tool: 'Write', target: 'a.js', argsDigest: 'a', risk: 'medium', workspaceRoot, redlines: [] };
  const b2 = { ...b1, target: 'b.js', argsDigest: 'b' };
  const request = {
    requestId: 'batch-all', kind: 'batch',
    items: [{ itemId: 'i1' }, { itemId: 'i2' }],
  };
  const broker = new ApprovalBroker({ codec: null });
  const pending = broker.runWithContext(owner, () => broker.register({ request, binding: b1, itemBindings: [
    { itemId: 'i1', binding: b1 }, { itemId: 'i2', binding: b2 },
  ] }));
  broker.resolve('batch-all', { behavior: 'allow', scope: 'task' }, owner);
  const result = await pending.promise;
  assert.deepStrictEqual(result.itemDecisions, [
    { itemId: 'i1', decision: 'allow', scope: 'once' },
    { itemId: 'i2', decision: 'allow', scope: 'once' },
  ]);
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem(b1, 'once', owner)).allowed, true);
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem(b2, 'once', owner)).allowed, true);
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem(b1, 'task', owner)).allowed, false);

  for (const [requestId, response, expected] of [
    ['batch-deny', { behavior: 'deny' }, false],
    ['batch-empty', { behavior: 'allow', itemDecisions: [] }, false],
  ]) {
    const denied = new ApprovalBroker({ codec: null });
    const waiting = denied.runWithContext(owner, () => denied.register({ request: { ...request, requestId }, binding: b1, itemBindings: [
      { itemId: 'i1', binding: b1 }, { itemId: 'i2', binding: b2 },
    ] }));
    denied.resolve(requestId, response, owner);
    await waiting.promise;
    assert.strictEqual(denied.runWithContext(owner, () => denied.redeem(b1, 'once', owner)).allowed, expected);
    assert.strictEqual(denied.runWithContext(owner, () => denied.redeem(b2, 'once', owner)).allowed, expected);
  }
});

test('审批 broker：v2 batch aggregate allow 先展开逐项再通过严格校验', async () => {
  const core = require('@khy/core');
  const owner = { userId: 'u1', sessionId: 's1', runId: 'r1', taskId: 't1' };
  const digest = 'a'.repeat(64);
  const legacy = {
    version: 1, subtype: 'can_use_tool', kind: 'batch', requestId: 'batch-v2',
    correlationId: { turnId: 'turn-1', runId: 'r1', taskId: 't1' },
    subject: { tool: '_batch', target: 'workspace', argsDigest: digest, risk: 'high', irreversible: false, policyVersion: 'v1' },
    presentation: { title: 'Batch', summary: 'two writes' },
    actions: [{ id: 'allow-all', label: 'Allow batch', decision: 'allow', scope: 'once' }],
    items: [
      { itemId: 'i1', callId: 'c1', toolName: 'Write', action: 'write', resource: 'a.js', risk: 'medium', redlines: [], fingerprint: digest },
      { itemId: 'i2', callId: 'c2', toolName: 'Write', action: 'write', resource: 'b.js', risk: 'medium', redlines: [], fingerprint: digest },
    ],
    questions: [], requireTyped: false,
  };
  const request = core.upgradeRequestToV2(legacy);
  const b1 = { tool: 'Write', target: 'a.js', argsDigest: digest, risk: 'medium', workspaceRoot, redlines: [] };
  const b2 = { ...b1, target: 'b.js' };
  const broker = new ApprovalBroker({ codec: core });
  const pending = broker.runWithContext(owner, () => broker.register({ request, binding: b1, itemBindings: [
    { itemId: 'i1', binding: b1 }, { itemId: 'i2', binding: b2 },
  ] }));
  const resolved = broker.resolve('batch-v2', { requestId: 'batch-v2', behavior: 'allow', scope: 'once', argsDigest: digest }, owner);
  assert.strictEqual(resolved.ok, true, JSON.stringify(resolved));
  const result = await pending.promise;
  assert.deepStrictEqual(result.itemDecisions.map((entry) => entry.decision), ['allow', 'allow']);
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem(b1, 'once', owner)).allowed, true);
  assert.strictEqual(broker.runWithContext(owner, () => broker.redeem(b2, 'once', owner)).allowed, true);
});

test('always grant 仅低风险非破坏写入，按用户+项目持久化且可撤销', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-grant-store-'));
  const previous = process.env.KHY_DATA_HOME;
  process.env.KHY_DATA_HOME = tmp;
  try {
    const owner = { userId: 'u1', sessionId: 's1', runId: 'r1', taskId: 't1' };
    const binding = { tool: 'writeFile', target: path.join(workspaceRoot, 'note.md'), argsDigest: 'a', risk: 'low', irreversible: false, workspaceRoot, redlines: [] };
    const first = new ApprovalBroker({ codec: null, persistAlways: true });
    const pending = first.runWithContext(owner, () => first.register({ request: { requestId: 'always-1', kind: 'approval' }, binding }));
    first.resolve('always-1', { behavior: 'allow', scope: 'always' }, owner);
    await pending.promise;

    const second = new ApprovalBroker({ codec: null, persistAlways: true });
    assert.strictEqual(second.runWithContext(owner, () => second.redeem({ ...binding, argsDigest: 'b' }, 'always', owner)).allowed, true);
    assert.strictEqual(second.runWithContext({ ...owner, userId: 'u2' }, () => second.redeem(binding, 'always', { ...owner, userId: 'u2' })).allowed, false);
    assert.strictEqual(second.runWithContext(owner, () => second.redeem({ ...binding, workspaceRoot: path.resolve('D:/other') }, 'always', owner)).allowed, false);

    const store = require('../../src/services/tool/loop/collaborationGrantStore');
    for (const grant of store.load()) store.revoke(grant.key);
    assert.strictEqual(second.runWithContext(owner, () => second.redeem(binding, 'always', owner)).allowed, false);
    const third = new ApprovalBroker({ codec: null, persistAlways: true });
    assert.strictEqual(third.runWithContext(owner, () => third.redeem(binding, 'always', owner)).allowed, false);
  } finally {
    if (previous === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = previous;
  }
});

test('task grant 跨 broker/续轮按 taskId 恢复，换任务拒绝', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-task-grant-'));
  const previous = process.env.KHY_DATA_HOME;
  process.env.KHY_DATA_HOME = tmp;
  try {
    const owner = { userId: 'u1', sessionId: 's1', runId: 'r1', taskId: 't1' };
    const binding = { tool: 'writeFile', target: path.join(workspaceRoot, 'task.md'), argsDigest: 'a', risk: 'low', irreversible: false, workspaceRoot, cwd: workspaceRoot, policyVersion: 'v1', redlines: [], taskId: 't1', runId: 'r1', callId: 'c1' };
    const first = new ApprovalBroker({ codec: null, persistAlways: true });
    const pending = first.runWithContext(owner, () => first.register({ request: { requestId: 'task-1', kind: 'approval' }, binding }));
    first.resolve('task-1', { behavior: 'allow', scope: 'task' }, owner);
    await pending.promise;

    const second = new ApprovalBroker({ codec: null, persistAlways: true });
    assert.strictEqual(second.runWithContext({ ...owner, runId: 'r2' }, () => second.redeem({ ...binding, argsDigest: 'b', runId: 'r2' }, 'task', { ...owner, runId: 'r2' })).allowed, true);
    assert.strictEqual(second.runWithContext({ ...owner, taskId: 't2' }, () => second.redeem({ ...binding, taskId: 't2' }, 'task', { ...owner, taskId: 't2' })).allowed, false);
  } finally {
    if (previous === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = previous;
  }
});

test('交互构建器保留澄清多选/说明，并把普通写入组成批次', () => {
  const question = interaction.buildQuestionRequest({
    requestId: 'q1',
    input: { questions: [{ questionId: 'q', header: '范围', description: '选择影响面', question: '改哪里？', options: [{ id: 'a', label: 'A', description: '仅A' }, { id: 'b', label: 'B' }], multiSelect: true, recommendedOptionId: 'a' }] },
  });
  assert.strictEqual(question.questions[0].multiSelect, true);
  assert.strictEqual(question.questions[0].description, '选择影响面');
  assert.strictEqual(question.questions[0].recommendedOptionId, 'a');

  const proposal = interaction.planPreflight([
    { name: 'Write', params: { file_path: inside, content: 'x' } },
    { name: 'Edit', params: { file_path: path.join(workspaceRoot, 'a.js'), old_string: 'a', new_string: 'b' } },
    { name: 'shell_command', params: { command: 'git commit -m "x"' } },
  ], context({ mode: policy.MODES.CONFIRM }));
  assert.strictEqual(proposal.request.kind, 'batch');
  assert.strictEqual(proposal.request.items.length, 2);
  assert.ok(proposal.request.items.every((item) => item.redlines.length === 0));
});

test('最终权限闸门：fullAccess 普通写入自动，红线在 bypass 前仍要求 typed 确认', async () => {
  require('../../src/services/tool/toolCalling');
  const permissions = require('../../src/services/tool/toolCallingPermissions');
  const broker = new ApprovalBroker({ codec: null });
  const owner = { userId: 'u1', sessionId: 's1', runId: 'r1', taskId: 't1' };
  const base = context({ enabled: true, userId: owner.userId, sessionId: owner.sessionId, broker });
  const withContext = (params) => ({ ...params, [Symbol.for('khy.collaboration.context')]: base });

  const write = await permissions.runWithSessionMode('bypass', () => permissions.requestPermission('Write', withContext({ file_path: inside, content: 'x' }), null));
  assert.strictEqual(write, 'allow');

  let prompt;
  const allowed = await permissions.runWithSessionMode('bypass', () => permissions.requestPermission('shell_command', withContext({ command: 'git commit -m "x"' }), async (request) => {
    prompt = request;
    return { behavior: 'allow', scope: 'once', typed: 'YES' };
  }));
  assert.strictEqual(allowed, 'allow');
  assert.ok(prompt);

  const denied = await permissions.runWithSessionMode('bypass', () => permissions.requestPermission('shell_command', withContext({ command: 'git push origin main' }), async () => ({ behavior: 'allow', scope: 'once', typed: 'NO' })));
  assert.strictEqual(denied, 'deny');

  const noChannel = await permissions.runWithSessionMode('bypass', () => permissions.requestPermission('shell_command', withContext({ command: 'git push origin main' }), null));
  assert.strictEqual(noChannel, 'deny');
  broker.close();
});

test('preflight 生成真实批次提案并支持部分批准，不写 legacy 工具名授权', async () => {
  const { runPreflight } = require('../../src/services/preflightPermission');
  const broker = new ApprovalBroker({ codec: null });
  const collaboration = context({ enabled: true, mode: policy.MODES.CONFIRM, broker, userId: 'u1', sessionId: 's1' });
  const calls = [
    { id: 'c1', name: 'Write', params: { file_path: inside, content: 'x' } },
    { id: 'c2', name: 'Edit', params: { file_path: path.join(workspaceRoot, 'a.js'), old_string: 'a', new_string: 'b' } },
  ];
  const result = await runPreflight(calls, {
    collaboration,
    broker,
    onControlRequest: async (request) => {
      assert.strictEqual(request.request.input.kind, 'batch');
      return {
        behavior: 'allow',
        scope: 'once',
        itemDecisions: [
          { itemId: request.request.input.items[0].itemId, decision: 'allow', scope: 'once' },
          { itemId: request.request.input.items[1].itemId, decision: 'deny', scope: 'once' },
        ],
      };
    },
  });
  assert.strictEqual(result.collaboration, true);
  assert.ok(result.approved.has('c1'));
  assert.ok(result.denied.has('c2'));
  const first = result.bindings.get('c1');
  const second = result.bindings.get('c2');
  const owner = { userId: 'u1', sessionId: 's1', runId: collaboration.runId, taskId: collaboration.taskId };
  assert.strictEqual(broker.runWithContext(collaboration, () => broker.redeem(first, 'once', owner)).allowed, true);
  assert.strictEqual(broker.runWithContext(collaboration, () => broker.redeem(second, 'once', owner)).allowed, false);
  assert.strictEqual(broker.runWithContext(collaboration, () => broker.isDenied(second, owner)), true);
  broker.close();
});

test('协作开启时澄清请求走 canonical envelope，答案在原轮回灌', async () => {
  const toolResults = [{ tool: 'AskUserQuestion', result: { type: 'question', questions: [{ questionId: 'q1', header: '范围', question: '改哪里？', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], multiSelect: false, allowCustom: true }] } }];
  let seen;
  await interaction.resolveInteractiveQuestions(toolResults, {
    onControlRequest: async (request) => {
      seen = request;
      return { version: 1, requestId: request.requestId, decision: 'answer', scope: 'once', answers: { q1: 'A' } };
    },
    collaboration: context({ enabled: true }),
  });
  assert.strictEqual(seen.request.input.kind, 'clarification');
  assert.strictEqual(seen.request.input.stage, 'enforce');
  assert.strictEqual(toolResults[0].result._questionResolved, true);
  assert.match(toolResults[0].result.output, /A/);
});

test('工作流持久 HITL 适配保留 checkpoint 语义且不合并状态机', () => {
  const workflow = require('../../src/services/tool/loop/workflowInteraction');
  const pending = { nodeId: 'ask-1', question: '选择环境', options: ['dev', 'prod'], answerVar: 'env', loopState: { index: 2 } };
  const request = workflow.toCollaborationRequest(pending, { runId: 42, revision: 3 });
  assert.strictEqual(request.requestId, 'workflow:42:ask-1:3');
  assert.strictEqual(request.kind, 'clarification');
  assert.strictEqual(request.questions[0].options.length, 2);
  assert.deepStrictEqual(workflow.toResumePayload({ decision: 'answer', answers: { 'ask-1:question': 'dev' } }), { answer: 'dev' });
  assert.strictEqual(workflow.toResumePayload({ decision: 'deny' }), null);
  assert.strictEqual(workflow.toCollaborationRequest({ kind: 'quantum', nodeId: 'q' }, { runId: 42 }), null);
});

test('事件投影符合 canonical schema 且默认不泄露密钥', () => {
  const { CollaborationEventSchema } = require('@khy/core');
  const request = interaction.buildApprovalRequest({
    requestId: 'secret-1',
    assessment: policy.classify('shell_command', { command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnop" https://example.test' }, context()),
    binding: interaction.makeBinding('shell_command', { command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnop" https://example.test' }, policy.classify('shell_command', { command: 'curl -H "Authorization: Bearer sk-abcdefghijklmnop" https://example.test' }, context()), context()),
  });
  const projected = events.interactionRequested(request);
  CollaborationEventSchema.parse(projected);
  CollaborationEventSchema.parse(events.interactionResolved({ requestId: request.requestId, decision: 'allow', scope: 'once', correlationId: request.correlationId }));
  CollaborationEventSchema.parse(events.toolEvent('started', { id: 'c1', name: 'Read', runId: 'r1' }));
  const text = JSON.stringify(projected);
  assert.ok(!text.includes('sk-abcdefghijklmnop'));
  assert.ok(!text.includes('Authorization: Bearer'));
  assert.strictEqual(projected.payload.items[0].binding, undefined);
});
