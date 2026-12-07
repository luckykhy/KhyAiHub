'use strict';

// Host cancellation contract without booting Electron or the real backend.
// The selected functions are transpiled from the shipped TypeScript and run
// against narrow mocks, so ordering/persistence assertions exercise real code.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');

const hostPath = join(__dirname, '..', 'src', 'host', 'index.ts');
const source = readFileSync(hostPath, 'utf8');
const parsed = ts.createSourceFile(hostPath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const wanted = new Set([
  'sendHostMessage',
  'markTerminalAiResult',
  'cancelAiGeneration',
  'isAbortError',
  'handleAiGenerate',
  'controlTimeoutMs',
  'controlDeadline',
  'expandBatchAllowResponse',
]);
const selectedFunctions = parsed.statements
  .filter((statement) => ts.isFunctionDeclaration(statement) && statement.name && wanted.has(statement.name.text))
  .map((statement) => statement.getText(parsed))
  .join('\n');
assert.equal(selectedFunctions.split('function ').length - 1, wanted.size, 'host test must load every selected function');
const selectedConstants = parsed.statements
  .filter((statement) => ts.isVariableStatement(statement) && statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && ['DEFAULT_CONTROL_TIMEOUT_MS', 'MAX_CONTROL_TIMEOUT_MS'].includes(declaration.name.text)))
  .map((statement) => statement.getText(parsed))
  .join('\n');
const transpiled = ts.transpileModule(`${selectedConstants}\n${selectedFunctions}`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function harness(options = {}) {
  const events = [];
  const messages = [];
  const leases = [];
  const activeGenerations = new Map();
  const activeAborts = new Map();
  const terminalAiResults = new Set();
  const pendingControls = new Map();
  const resolvedControls = new Map();
  let cancelAiGeneration;
  const stats = { persist: 0, restore: 0, run: 0, release: 0 };
  const lease = { key: 'session:s1', owner: Symbol('owner') };
  const deps = {
    process: {
      send: (message) => messages.push(message),
      cwd: () => 'D:/workspace',
      env: {},
    },
    path: require('node:path'),
    aiSessions: {
      acquire(sessionId, requestId) {
        events.push('acquire');
        if (options.busy) return null;
        leases.push({ sessionId, requestId, lease });
        return lease;
      },
      release(value) {
        stats.release += 1;
        events.push('release');
        return value === lease;
      },
    },
    activeGenerations,
    activeAborts,
    terminalAiResults,
    // 活动超时默认关：本套件钉的是关掉时的今日行为，状态机侧由
    // sessionStateMachine.test.mjs / sessionStateBroadcast.test.cjs 覆盖。
    ACTIVITY_TIMEOUT_ENABLED: false,
    sessionMachines: new Map(),
    pendingActionCounts: new Map(),
    noteActionRequired() {},
    noteActionResolved() {},
    runCeilingMs: () => 300_000,
    createSessionStateMachine: () => ({
      begin() { return false; },
      activity() { return false; },
      actionRequired() { return false; },
      actionResolved() { return false; },
      result() { return false; },
      turnEnd() { return false; },
      dispose() {},
    }),
    pendingControls,
    resolvedControls,
    failAllControls() {},
    clearResolvedControls() {},
    sendControlResponseAck() {},
    clearToolCallQueue() {},
    loadSessionPersistence() {
      return {
        restoreSession() {
          stats.restore += 1;
          events.push('restore');
          if (options.restoreError) throw options.restoreError;
          return { messages: [], title: 'title', createdAt: 1, model: 'provider/model' };
        },
      };
    },
    loadTaskMonitor: () => null,
    newTurnPhaseTracker: () => null,
    loadGatewayEnvFile() {},
    loadAiChat: async () => ({}),
    normalizeSessionSource: () => null,
    loadAiModule: () => ({}),
    loadToolLoop: () => ({
      async runToolUseLoop(_prompt, loopOptions) {
        stats.run += 1;
        return options.run ? options.run(loopOptions, { activeGenerations, activeAborts, cancelAiGeneration, env: deps.process.env }) : {
          finalResponse: 'done',
          toolCallLog: [],
        };
      },
    }),
    loadToolCallingModule: () => ({ runWithSessionMode: (_mode, fn) => fn() }),
    resolveKhyOsDir: () => 'D:/repo',
    nodeRequire: () => ({ getCollaborationRuntime: () => ({ recorder: {} }) }),
    loadApprovalBrokerCtor: () => class {
      close() {}
    },
    buildDesktopCollaboration: () => ({
      permissionMode: 'observe',
      collaboration: { onCollaborationEvent() {} },
      collaborationTraceContext: {},
      scope: {},
    }),
    familyVault: { runtime: () => ({ resolveCredentials() {}, recordUsage() {} }) },
    normalizeContextWindowLimitInput: (value) => value,
    toContinuationMessages: (value) => value,
    registerToolCall: () => 'call',
    registerToolUseId() {},
    buildToolDiff: () => null,
    affectedFilesOf: () => [],
    takeToolUseId: () => undefined,
    settleToolCall: () => undefined,
    loadCollaborationCodec: () => ({
      normalizeLegacyRequest: (value) => value,
      normalizeLegacyResponse: (value) => value,
      encodeLegacyResponse: (value) => value,
    }),
    persistTurn() {
      stats.persist += 1;
      return 's1';
    },
  };
  const names = [
    'process', 'path', 'aiSessions', 'activeGenerations', 'activeAborts', 'terminalAiResults',
    'ACTIVITY_TIMEOUT_ENABLED', 'sessionMachines', 'pendingActionCounts',
    'noteActionRequired', 'noteActionResolved', 'runCeilingMs', 'createSessionStateMachine',
    'pendingControls', 'resolvedControls', 'failAllControls', 'clearResolvedControls',
    'sendControlResponseAck', 'clearToolCallQueue', 'loadSessionPersistence', 'loadTaskMonitor',
    'newTurnPhaseTracker', 'loadGatewayEnvFile', 'loadAiChat', 'normalizeSessionSource',
    'loadAiModule', 'loadToolLoop', 'loadToolCallingModule', 'resolveKhyOsDir', 'nodeRequire',
    'loadApprovalBrokerCtor', 'buildDesktopCollaboration', 'familyVault',
    'normalizeContextWindowLimitInput', 'toContinuationMessages', 'registerToolCall',
    'registerToolUseId', 'buildToolDiff', 'affectedFilesOf', 'takeToolUseId',
    'settleToolCall', 'loadCollaborationCodec', 'persistTurn',
  ];
  const factory = new Function('deps', `const { ${names.join(', ')} } = deps;\n${transpiled}\nreturn { handleAiGenerate, cancelAiGeneration, controlTimeoutMs, controlDeadline, expandBatchAllowResponse };`);
  const loaded = factory(deps);
  cancelAiGeneration = loaded.cancelAiGeneration;
  return { ...loaded, events, messages, leases, activeGenerations, activeAborts, stats, pendingControls };
}

test('控制请求无 expiresAt 时可配置宿主兜底， canonical deadline 优先', async () => {
  assert.equal(harness().controlTimeoutMs({ KHY_DESKTOP_CONTROL_TIMEOUT_MS: '250' }), 250);
  assert.equal(harness().controlTimeoutMs({ KHY_DESKTOP_CONTROL_TIMEOUT_MS: '0' }), 86400000);
  assert.equal(harness().controlDeadline({}, 1000), 86401000);
  assert.equal(harness().controlDeadline({ expiresAt: '1970-01-01T00:00:02Z' }, 1000), 2000);

  const h = harness({
    run: async (loopOptions, { env }) => {
      env.KHY_DESKTOP_CONTROL_TIMEOUT_MS = '20';
      const decision = await loopOptions.chatOpts.onControlRequest({ requestId: 'legacy-control', request: { requestId: 'legacy-control', kind: 'approval' } });
      assert.deepEqual(decision, { behavior: 'deny' });
      assert.equal(h.pendingControls.size, 0);
      return { finalResponse: 'closed', toolCallLog: [] };
    },
  });
  // run closure observes h after harness construction; timer only fires when loop starts.
  await h.handleAiGenerate('r-timeout', 'hello', { sessionId: 's1' });
  assert.equal(h.stats.release, 1);
});

test('宿主 batch allow 展开保持逐项 once，显式部分列表不变', () => {
  const h = harness();
  const request = { kind: 'batch', items: [{ itemId: 'i1' }, { itemId: 'i2' }] };
  assert.deepEqual(h.expandBatchAllowResponse(request, { decision: 'allow', scope: 'task' }), {
    decision: 'allow', scope: 'once',
    itemDecisions: [
      { itemId: 'i1', decision: 'allow', scope: 'once' },
      { itemId: 'i2', decision: 'allow', scope: 'once' },
    ],
  });
  const partial = [{ itemId: 'i1', decision: 'allow', scope: 'once' }];
  assert.equal(h.expandBatchAllowResponse(request, { decision: 'allow', itemDecisions: partial }).itemDecisions, partial);
});

test('host acquires the session lease before restore and releases it after cancelled result', async () => {
  const h = harness({ run: async () => ({ cancelled: true, finalResponse: 'must not persist' }) });
  await h.handleAiGenerate('r1', 'hello', { sessionId: 's1' });
  assert.ok(h.events.indexOf('acquire') < h.events.indexOf('restore'));
  assert.equal(h.stats.restore, 1);
  assert.equal(h.stats.run, 1, JSON.stringify(h.messages));
  assert.equal(h.stats.persist, 0);
  assert.equal(h.stats.release, 1);
  const results = h.messages.filter((message) => message.type === 'ai.result');
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].code, 'cancelled', JSON.stringify(h.messages));
  assert.equal(h.activeGenerations.size, 0);
  assert.equal(h.activeAborts.size, 0);
});

test('host abort sends one terminal result, keeps generation until loop exit, and suppresses later events', async () => {
  const h = harness({
    run: async (loopOptions, { activeGenerations, activeAborts, cancelAiGeneration }) => {
      loopOptions.chatOpts.onChunk({ text: 'before' });
      const controller = activeAborts.get('r1');
      cancelAiGeneration('r1', controller, 'test abort');
      cancelAiGeneration('r1', controller, 'duplicate abort');
      assert.equal(activeGenerations.has('r1'), true, 'generation must remain until actual loop exit');
      assert.equal(activeAborts.has('r1'), false, 'active abort handle is removed idempotently');
      loopOptions.chatOpts.onChunk({ text: 'after' });
      loopOptions.onToolCall('shell', {});
      loopOptions.onToolResult('shell', {}, { success: true }, 1, 1);
      loopOptions.onPhase({ to: 'done' });
      return { finalResponse: 'late success', toolCallLog: [] };
    },
  });
  await h.handleAiGenerate('r1', 'hello', { sessionId: 's1' });
  const chunks = h.messages.filter((message) => message.type === 'ai.chunk');
  assert.deepEqual(chunks.map((message) => message.chunk.text), ['before']);
  assert.equal(h.messages.some((message) => message.type === 'ai.toolCall'), false);
  assert.equal(h.messages.some((message) => message.type === 'ai.toolResult'), false);
  assert.equal(h.messages.some((message) => message.type === 'ai.turn'), false);
  const results = h.messages.filter((message) => message.type === 'ai.result');
  assert.equal(results.length, 1);
  assert.equal(results[0].code, 'cancelled', JSON.stringify(h.messages));
  assert.equal(h.stats.persist, 0);
  assert.equal(h.activeGenerations.size, 0);
});

test('host restore failure releases its lease and never starts the loop', async () => {
  const h = harness({ restoreError: new Error('broken history') });
  await h.handleAiGenerate('r1', 'hello', { sessionId: 's1' });
  assert.equal(h.stats.restore, 1);
  assert.equal(h.stats.run, 0);
  assert.equal(h.stats.release, 1);
  const results = h.messages.filter((message) => message.type === 'ai.result');
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.match(results[0].error, /读取会话历史失败/);
});

test('host busy rejection cannot release the existing owner lease', async () => {
  const h = harness({ busy: true });
  await h.handleAiGenerate('r2', 'hello', { sessionId: 's1' });
  assert.equal(h.stats.restore, 0);
  assert.equal(h.stats.run, 0);
  assert.equal(h.stats.release, 0);
  const results = h.messages.filter((message) => message.type === 'ai.result');
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.equal(results[0].code, 'session_busy');
});

test('host AbortError uses the same cancelled terminal and never persists', async () => {
  const error = new Error('aborted');
  error.name = 'AbortError';
  const h = harness({ run: async () => { throw error; } });
  await h.handleAiGenerate('r1', 'hello', { sessionId: 's1' });
  const results = h.messages.filter((message) => message.type === 'ai.result');
  assert.equal(results.length, 1);
  assert.equal(results[0].code, 'cancelled', JSON.stringify(h.messages));
  assert.equal(h.stats.persist, 0);
  assert.equal(h.stats.release, 1);
});

test('host preserves partial closure instead of reporting text-bearing success', async () => {
  const taskClosure = { action: 'close_partial', reason: 'steps-incomplete', redrives: 1 };
  const h = harness({
    run: async () => ({ finalResponse: '部分完成', toolCallLog: [], taskClosure }),
  });
  await h.handleAiGenerate('r1', 'hello', { sessionId: 's1' });
  const results = h.messages.filter((message) => message.type === 'ai.result');
  assert.equal(results.length, 1);
  assert.equal(results[0].ok, false);
  assert.deepEqual(results[0].taskClosure, taskClosure);
  assert.equal(h.stats.persist, 1, 'partial text is still persisted honestly');
});
