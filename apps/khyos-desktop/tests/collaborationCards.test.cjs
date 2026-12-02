'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const ts = require('typescript');

const appDir = path.resolve(__dirname, '..');
const read = (relative) => fs.readFileSync(path.join(appDir, relative), 'utf8').replace(/^\uFEFF/, '');
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

function loadTs(relative, overrides = {}) {
  const output = ts.transpileModule(read(relative), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  const module = { exports: {} };
  const localRequire = (id) => Object.prototype.hasOwnProperty.call(overrides, id) ? overrides[id] : require(id);
  new Function('exports', 'module', 'require', output)(module.exports, module, localRequire);
  return module.exports;
}

const collaboration = loadTs('src/shared/collaboration.ts');
const hostCollaboration = loadTs('src/host/collaboration.ts');

const bundlePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'khy-collab-card-')), 'harness.cjs');
const built = spawnSync(process.execPath, [
  path.join(appDir, 'node_modules', 'esbuild', 'bin', 'esbuild'),
  path.join(appDir, 'tests', 'collaborationCards.harness.tsx'),
  '--bundle', '--format=cjs', '--platform=node', '--jsx=automatic',
  `--outfile=${bundlePath}`, '--define:process.env.NODE_ENV="development"', '--log-level=silent',
], { cwd: appDir, encoding: 'utf8' });
assert.equal(built.status, 0, `canonical card harness 打包失败：${built.stderr}`);
const cards = require(bundlePath);

test('桌面模式映射到后端会话级 permissionMode，未知值保守 default', () => {
  assert.equal(hostCollaboration.desktopPermissionMode('fullAccess'), 'bypass');
  assert.equal(hostCollaboration.desktopPermissionMode('autoEdit'), 'acceptEdits');
  assert.equal(hostCollaboration.desktopPermissionMode('confirm'), 'default');
  assert.equal(hostCollaboration.desktopPermissionMode('plan'), 'plan');
  assert.equal(hostCollaboration.desktopPermissionMode(''), 'default');
  assert.equal(hostCollaboration.desktopPermissionMode('unknown'), 'default');
});

test('collaboration context 带稳定 taskId/workspace，空 taskId 不伪造', () => {
  const broker = {};
  const events = [];
  const context = hostCollaboration.buildDesktopCollaboration({
    id: 'run-1',
    options: { agentMode: 'autoEdit', taskId: 'task-1', turnId: 'turn-1', callId: 'call-1', userId: 'user-1' },
    cwd: 'D:/repo',
    sessionId: 'session-1',
    stage: 'observe',
    broker,
    onCollaborationEvent: (event) => events.push(event),
  });
  assert.equal(context.collaboration.enabled, true);
  assert.equal(context.collaboration.mode, 'autoEdit');
  assert.equal(context.permissionMode, 'default');
  assert.equal(context.collaboration.stage, 'observe');
  assert.equal(context.collaboration.wireVersion, 2);
  assert.equal(context.collaboration.workspaceRoot, 'D:/repo');
  assert.equal(context.collaboration.taskId, 'task-1');
  assert.equal(context.collaboration.broker, broker);
  assert.equal(context.collaborationTraceContext.collaboration.stage, 'observe');
  assert.equal(context.collaborationTraceContext.taskId, 'task-1');
  context.collaboration.onCollaborationEvent({ type: 'plan.updated' });
  assert.equal(events.length, 1);

  const empty = hostCollaboration.buildDesktopCollaboration({
    id: 'run-2', options: { taskId: '  ' }, cwd: 'D:/repo', sessionId: '', stage: 'observe', broker,
    onCollaborationEvent: () => {},
  });
  assert.equal(empty.collaboration.enabled, false);
  assert.equal('taskId' in empty.collaboration, false);
});

test('S3 enforce 才把 fullAccess 映射为 bypass，S1/S2 保持 legacy 权限地板', () => {
  const broker = {};
  const base = { id: 'run-3', options: { agentMode: 'fullAccess' }, cwd: 'D:/repo', sessionId: 's', broker, onCollaborationEvent: () => {} };
  assert.equal(hostCollaboration.buildDesktopCollaboration({ ...base, stage: 'observe' }).permissionMode, 'default');
  assert.equal(hostCollaboration.buildDesktopCollaboration({ ...base, stage: 'assist' }).permissionMode, 'default');
  assert.equal(hostCollaboration.buildDesktopCollaboration({ ...base, stage: 'enforce' }).permissionMode, 'bypass');
});

test('canonical response：typed 必须精确 YES，并回带 argsDigest', () => {
  const request = cards.approvalRequest;
  assert.equal(collaboration.buildCollaborationResponse(request, { actionId: 'allow-once', typed: 'yes' }), null);
  assert.equal(collaboration.buildCollaborationResponse(request, { actionId: 'allow-once' }), null);
});

test('canonical response：精确 YES 成功，deny 不需要 typed', () => {
  const request = cards.approvalRequest;
  const allowed = collaboration.buildCollaborationResponse(request, { actionId: 'allow-once', typed: 'YES' });
  assert.equal(allowed.decision, 'allow');
  assert.equal(allowed.scope, 'once');
  assert.equal(allowed.argsDigest, request.subject.argsDigest);
  const denied = collaboration.buildCollaborationResponse(request, { actionId: 'deny' });
  assert.equal(denied.decision, 'deny');
});

test('batch response：未勾选项明确 deny，支持部分批准', () => {
  const request = cards.batchRequest;
  const decisions = collaboration.buildBatchItemDecisions(request, ['item-2']);
  assert.deepEqual(decisions, [
    { itemId: 'item-1', decision: 'deny', scope: 'once' },
    { itemId: 'item-2', decision: 'allow', scope: 'once' },
  ]);
  const response = collaboration.buildCollaborationResponse(request, { actionId: 'allow-all', itemDecisions: decisions });
  assert.equal(response.decision, 'allow');
  assert.equal(response.itemDecisions.length, 2);
});

test('typed v2 response：保留 requestDigest/argsDigest/actionId/correlationId', () => {
  const request = cards.approvalRequestV2;
  const allowed = collaboration.buildCollaborationResponse(request, { actionId: 'allow-once', typed: 'YES' });
  assert.equal(allowed.version, 2);
  assert.equal(allowed.requestDigest, request.requestDigest);
  assert.equal(allowed.argsDigest, request.binding.argsDigest);
  assert.equal(allowed.actionId, 'allow-once');
  assert.deepEqual(allowed.correlationId, request.correlationId);
  const denied = collaboration.denyCollaborationRequest(request);
  assert.equal(denied.actionId, 'deny');
  assert.equal(denied.reasonCode, 'user-denied');
});

test('typed v2 clarification：answers 只按 questionId/optionId 传递', () => {
  const request = cards.clarificationRequestV2;
  const response = collaboration.buildCollaborationResponse(request, {
    actionId: 'answer',
    answers: { q1: ['unit', 'ssr'] },
  });
  assert.equal(response.version, 2);
  assert.equal(response.decision, 'answer');
  assert.deepEqual(response.answers, { q1: ['unit', 'ssr'] });
  assert.equal('scope' in response, false);
  assert.deepEqual(collaboration.collaborationRequestView(request), {
    tool: 'AskUserQuestion', target: 'user-choice', argsDigest: '', requestDigest: request.requestDigest,
    risk: 'safe', irreversible: false, policyVersion: '',
  });
});

test('typed v2 batch：itemId 与 deny reasonCode 不丢失', () => {
  const request = cards.batchRequestV2;
  const decisions = collaboration.buildBatchItemDecisions(request, ['item-2']);
  assert.deepEqual(decisions, [
    { itemId: 'item-1', decision: 'deny', scope: 'once', reasonCode: 'user-denied' },
    { itemId: 'item-2', decision: 'allow', scope: 'once' },
  ]);
  const response = collaboration.buildCollaborationResponse(request, { actionId: 'allow-all', itemDecisions: decisions });
  assert.equal(response.requestDigest, request.requestDigest);
  assert.equal(response.argsDigest, request.binding.argsDigest);
  assert.deepEqual(response.itemDecisions, decisions);
});

function nodeText(node) {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  return [].concat(node.props?.children || []).map(nodeText).join('');
}

function buttonWithText(node, text) {
  if (!node || typeof node !== 'object') return null;
  if (node.type === 'button' && nodeText(node) === text) return node;
  for (const child of [].concat(node.props?.children || [])) {
    const found = buttonWithText(child, text);
    if (found) return found;
  }
  return null;
}

test('batch 动作按钮：未勾选时点推荐允许本批仍明确允许所有项', () => {
  const fakeReact = {
    useEffect() {},
    useRef: (value) => ({ current: value }),
    useState: (value) => [typeof value === 'function' ? value() : value, () => {}],
  };
  const { ElicitationPanel } = loadTs('src/renderer/components/message/ElicitationPanel.tsx', {
    react: fakeReact,
    '../../../shared/collaboration': collaboration,
  });
  let response;
  const tree = ElicitationPanel({ request: cards.batchRequestV2, onRespond: (value) => { response = value; } });
  const allowAll = buttonWithText(tree, '允许本批（推荐）');
  assert.ok(allowAll, '推荐动作必须可点击，而不是只能选中后提交空列表');
  assert.equal(allowAll.props.disabled, false);
  allowAll.props.onClick();
  assert.deepEqual(response.itemDecisions, [
    { itemId: 'item-1', decision: 'allow', scope: 'once' },
    { itemId: 'item-2', decision: 'allow', scope: 'once' },
  ]);

  let partial;
  const partialTree = ElicitationPanel({ request: cards.batchRequestV2, onRespond: (value) => { partial = value; } });
  const submit = buttonWithText(partialTree, '允许所选 0 项');
  assert.equal(submit.props.disabled, true, '主提交仍要求明确勾选，不能把部分选择悄悄升级为全批');
});

test('typed v2 response：core 校验与 legacy 镜像往返不丢 digest/answer/itemId', () => {
  const core = require('@khy/core');
  const approval = cards.approvalRequestV2;
  const allowed = collaboration.buildCollaborationResponse(approval, { actionId: 'allow-once', typed: 'YES' });
  const validated = core.validateResponseAgainstRequest(approval, allowed);
  const roundTrip = core.upgradeResponseToV2(core.encodeLegacyResponse(validated), approval);
  assert.equal(roundTrip.requestDigest, approval.requestDigest);
  assert.equal(roundTrip.argsDigest, approval.binding.argsDigest);
  assert.equal(roundTrip.actionId, 'allow-once');

  const clarification = cards.clarificationRequestV2;
  const answered = collaboration.buildCollaborationResponse(clarification, { actionId: 'answer', answers: { q1: ['unit'] } });
  assert.deepEqual(core.upgradeResponseToV2(core.encodeLegacyResponse(answered), clarification).answers, { q1: ['unit'] });

  const batch = cards.batchRequestV2;
  const decisions = collaboration.buildBatchItemDecisions(batch, ['item-2']);
  const batched = collaboration.buildCollaborationResponse(batch, { actionId: 'allow-all', itemDecisions: decisions });
  assert.deepEqual(core.upgradeResponseToV2(core.encodeLegacyResponse(batched), batch).itemDecisions, decisions);
});

test('control_response_ack：仅 accepted/duplicate 终态移除，rejected 可重试，expired 保留查询', () => {
  const request = cards.approvalRequestV2;
  assert.deepEqual(collaboration.parseControlResponseAck({ success: true }, request), {
    status: 'accepted', code: '', retryable: false, terminal: true,
  });
  assert.equal(collaboration.parseControlResponseAck({ success: true, duplicate: true }, request).status, 'duplicate');
  assert.equal(collaboration.parseControlResponseAck({ success: false, code: 'INVALID_RESPONSE' }, request).retryable, true);
  assert.equal(collaboration.parseControlResponseAck({ success: false, code: 'EXPIRED' }, request).status, 'expired');
  assert.equal(collaboration.parseControlResponseAck({ success: true, requestDigest: 'f'.repeat(64) }, request).terminal, true);
});

test('expiresAt 倒计时纯函数：过期钳零、非法时间未知', () => {
  assert.equal(collaboration.collaborationRemainingSeconds(10000, 7000), 3);
  assert.equal(collaboration.collaborationRemainingSeconds(1000, 7000), 0);
  assert.equal(collaboration.collaborationRemainingSeconds(undefined, 7000), null);
  assert.equal(collaboration.collaborationRemainingSeconds('not-a-date', 7000), null);
  assert.equal(collaboration.formatCollaborationCountdown(65), '01:05');
});

test('SSR：approval 卡展示 header/summary/target/scope 与精确 YES 输入', () => {
  const html = cards.renderApproval();
  assert.match(html, /确认删除构建目录/);
  assert.match(html, /该操作不可逆，需要精确确认/);
  assert.match(html, /rm -rf build/);
  assert.match(html, /本任务同类允许/);
  assert.match(html, /精确输入 YES/);
  assert.match(html, /placeholder="YES"/);
  assert.match(html, /剩余 \d+:\d{2}/);
});

test('SSR：clarification 卡保留 header/description/multiSelect/recommended/preview/Other', () => {
  const html = cards.renderClarification();
  assert.match(html, /请选择实施方式/);
  assert.match(html, /实施方式/);
  assert.match(html, /可以多选，推荐项已标出/);
  assert.match(html, /推荐/);
  assert.match(html, /tests\/\*\.test\.cjs/);
  assert.match(html, /Other（自定义回答）/);
  assert.match(html, /先讨论/);
});

test('SSR：batch 卡列出全部项目并允许只批准部分项目', () => {
  const html = cards.renderBatch();
  assert.match(html, /确认执行本批 2 项操作/);
  assert.match(html, /可只批准部分项目/);
  assert.match(html, /src\/a\.ts/);
  assert.match(html, /npm test/);
  assert.match(html, /允许所选 0 项/);
  assert.match(html, /disabled/);
});

test('SSR：typed v2 approval/clarification/batch 正确映射 binding 与 resource', () => {
  const approval = cards.renderApprovalV2();
  assert.match(approval, /确认删除构建目录/);
  assert.match(approval, /rm -rf build/);
  assert.match(approval, /精确输入 YES/);
  const clarification = cards.renderClarificationV2();
  assert.match(clarification, /请选择实施方式/);
  assert.match(clarification, /tests\/\*\.test\.cjs/);
  const batch = cards.renderBatchV2();
  assert.match(batch, /src\/a\.ts/);
  assert.match(batch, /npm test/);
});

test('SSR：submitting 期间禁用交互并显示等待宿主确认', () => {
  const html = cards.renderSubmittingV2();
  assert.match(html, /正在提交，等待宿主确认/);
  assert.match(html, /disabled/);
});

test('接线：Composer 把模式、工作区、稳定 taskId 放进 aiSend.options', () => {
  const src = stripComments(read('src/renderer/components/composer/Composer.tsx'));
  assert.match(src, /sendOptions\.agentMode = agentMode/);
  assert.match(src, /sendOptions\.workspacePath = workspacePath/);
  assert.match(src, /sendOptions\.taskId = activeSessionId/);
  assert.match(src, /workspacePath\?: string/);
});

test('接线：App 以 requestId Map 去重，提交后等待 ack，回合结果清理队列', () => {
  const src = stripComments(read('src/renderer/App.tsx'));
  assert.match(src, /isCanonicalCollaborationRequest\(/);
  assert.match(src, /request=\{activeControl\.request as CollaborationRequest\}/);
  assert.match(src, /onRespond=/);
  assert.match(src, /useState<Map<string, PendingControl>>/);
  assert.match(src, /previous\.has\(d\.requestId\)/);
  assert.match(src, /status: 'submitting'/);
  assert.match(src, /control_response_ack/);
  assert.match(src, /ack\.status === 'accepted' \|\| ack\.status === 'duplicate'/);
  assert.match(src, /next\.delete\(event\.requestId\)/);
  assert.match(src, /entry\.request\.id === finishedId/);
  assert.match(src, /workspacePath=\{workspacePath\}/);
});

test('ledger host API：query/verify/rebuild/genesis/revoke typed 分派', () => {
  const hostSource = stripComments(read('src/host/index.ts'));
  assert.match(hostSource, /collaboration\.ledgerRequest/);
  assert.match(hostSource, /executeDesktopLedgerRequest\(loadCollaborationLedgerApi\(\), request\)/);
  const calls = [];
  const api = {
    listCollaborationTimeline: (filter) => { calls.push(['timeline', filter]); return ['t']; },
    listCollaborationGrants: (filter) => { calls.push(['grants', filter]); return ['g']; },
    verifyCollaborationLedger: () => { calls.push(['verify']); return { ok: true }; },
    rebuildCollaborationProjection: () => { calls.push(['rebuild']); return { rebuilt: 1 }; },
    dryRunLegacyCollaboration: (options) => { calls.push(['genesis-dry', options]); return { recovered: 1 }; },
    importLegacyCollaboration: (options) => { calls.push(['genesis-apply', options]); return { imported: 1 }; },
    revokeCollaborationGrant: (grantId, owner) => { calls.push(['revoke', grantId, owner]); return { ok: true }; },
  };
  assert.deepEqual(hostCollaboration.executeDesktopLedgerRequest(api, { op: 'query', filter: { runId: 'r' } }), {
    timeline: ['t'], grants: ['g'],
  });
  assert.deepEqual(hostCollaboration.executeDesktopLedgerRequest(api, { op: 'verify' }), { ok: true });
  assert.deepEqual(hostCollaboration.executeDesktopLedgerRequest(api, { op: 'rebuild' }), { rebuilt: 1 });
  assert.deepEqual(hostCollaboration.executeDesktopLedgerRequest(api, { op: 'genesis' }), { recovered: 1 });
  assert.deepEqual(hostCollaboration.executeDesktopLedgerRequest(api, { op: 'genesis', apply: true }), { imported: 1 });
  assert.deepEqual(hostCollaboration.executeDesktopLedgerRequest(api, { op: 'revoke', grantId: 'g1', owner: { userId: 'u' } }), { ok: true });
  assert.deepEqual(calls[0], ['timeline', { runId: 'r' }]);
  assert.deepEqual(calls[6], ['revoke', 'g1', { userId: 'u' }]);
  assert.throws(() => hostCollaboration.executeDesktopLedgerRequest(api, { op: 'revoke', grantId: '' }), /grantId/);
});
