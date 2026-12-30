'use strict';

/**
 * codexAdapter.coverage.test.js — locks the codex-adapter seams that the
 * pre-existing suites (tomlEditing / execTimeouts / fileOps) do not reach:
 *
 *  1. the codex progress-evidence state machine re-exported through
 *     `__test__` (create / record / snapshot / classify / format), including
 *     every branch of classifyCodexPreResponseStall's fingerprint ladder;
 *  2. the tracked-file-op normalisation ladder (operation aliasing,
 *     rename-vs-move, dedupe, shell-command extraction);
 *  3. the live codex upstream config writer (setCodexUpstream) and its
 *     read-only twin (getCodexUpstreamSnapshot / getConfiguredEffort), against
 *     a throwaway `os.homedir()` so real user config is never touched.
 *
 * Zero network, zero credentials, zero child processes. os.homedir() is pinned
 * to a fresh mkdtemp dir and removed in afterEach. Who changes the stall
 * fingerprint order, the TOML upsert/remove semantics, or the upstream
 * validation rules goes red first — those decide what the operator UI writes
 * into a real ~/.codex/config.toml.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  __test__: {
    isReconnectChannelClosed,
    createCodexProgressEvidence,
    recordCodexProgressEvent,
    classifyCodexPreResponseStall,
    snapshotCodexProgressEvidence,
    formatCodexProgressEvidence,
    normalizeTrackedFileOperation,
    classifyTrackedRelocation,
    dedupeTrackedFileOps,
    extractTrackedFileOpsFromShellCommand,
    inferTrackedFileOps,
  },
} = require('../../../../src/services/gateway/adapters/codexAdapter');

// ── progress evidence ───────────────────────────────────────────────────────

describe('codexAdapter progress evidence state machine', () => {
  test('createCodexProgressEvidence: 全新证据对象的初始形状', () => {
    const before = Date.now();
    const p = createCodexProgressEvidence();
    const after = Date.now();

    expect(p.furthestStage).toBe('spawned');
    expect(p.lastEventChannel).toBe('process');
    expect(p.lastEventKind).toBe('spawn');
    expect(p.lastEventSummary).toBe('codex spawned');
    expect(p.recentEvents).toEqual(['process:spawn(codex spawned)']);
    expect(p.meaningfulEvents).toBe(0);
    expect(p.reconnectWarnings).toBe(0);
    expect(p.firstMeaningfulAt).toBe(0);
    expect(p.startedAt).toBeGreaterThanOrEqual(before);
    expect(p.startedAt).toBeLessThanOrEqual(after);
    expect(p.lastEventAt).toBe(p.startedAt);
  });

  test('recordCodexProgressEvent: null 证据对象是安全的 no-op', () => {
    expect(() => recordCodexProgressEvent(null, { channel: 'stdout' })).not.toThrow();
    expect(() => recordCodexProgressEvent(undefined)).not.toThrow();
  });

  test('recordCodexProgressEvent: 按 channel 分桶计数，json 与 plain 分开', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'thread.started', stage: '' });
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'item.completed' });
    recordCodexProgressEvent(p, { channel: 'stderr_json', kind: 'noise' });
    recordCodexProgressEvent(p, { channel: 'stdout', kind: 'line' });
    recordCodexProgressEvent(p, { channel: 'stdout', kind: 'line' });
    recordCodexProgressEvent(p, { channel: 'stderr', kind: 'line' });

    expect(p.stdoutJsonEvents).toBe(2);
    expect(p.stderrJsonEvents).toBe(1);
    expect(p.stdoutPlainLines).toBe(2);
    expect(p.stderrPlainLines).toBe(1);
    // first-* milestones are stamped once
    expect(p.firstStdoutAt).toBeGreaterThan(0);
    expect(p.firstStderrAt).toBeGreaterThan(0);
    expect(p.threadStartedCount).toBe(1);
  });

  test('recordCodexProgressEvent: meaningful 只登记一次 firstMeaningfulAt 并累计', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'reasoning', meaningful: true });
    const first = p.firstMeaningfulAt;
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'reasoning', meaningful: true });
    expect(p.meaningfulEvents).toBe(2);
    expect(p.firstMeaningfulAt).toBe(first);
    expect(p.lastMeaningfulAt).toBeGreaterThanOrEqual(first);
  });

  test('recordCodexProgressEvent: stage 秩只进不退（assistant_message 之后 reasoning 不回落）', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'x', stage: 'assistant_message' });
    expect(p.furthestStage).toBe('assistant_message');
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'x', stage: 'reasoning' });
    expect(p.furthestStage).toBe('assistant_message');
    // equal rank still wins (latest timestamp)
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'x', stage: 'plain_output' });
    expect(p.furthestStage).toBe('plain_output');
  });

  test('recordCodexProgressEvent: stage 分类计数 reasoning / tool_call / assistant', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'r', stage: 'reasoning' });
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 't', stage: 'tool_call' });
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'a', stage: 'assistant_message' });
    recordCodexProgressEvent(p, { channel: 'stdout', kind: 'p', stage: 'plain_output' });
    expect(p.reasoningEvents).toBe(1);
    expect(p.toolCallEvents).toBe(1);
    expect(p.assistantMessageEvents).toBe(2);
  });

  test('recordCodexProgressEvent: reconnectWarning 累计并留下最后一条摘要', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, {
      channel: 'stderr',
      kind: 'transport_warning',
      reconnectWarning: true,
      summary: 'stream disconnected',
    });
    recordCodexProgressEvent(p, {
      channel: 'stderr',
      kind: 'transport_warning',
      reconnectWarning: true,
      summary: 'channel closed again',
    });
    expect(p.reconnectWarnings).toBe(2);
    expect(p.firstTransportWarningAt).toBeGreaterThan(0);
    expect(p.lastTransportWarningSummary).toBe('channel closed again');
  });

  test('recordCodexProgressEvent: recentEvents 环形缓冲最多留 6 条', () => {
    const p = createCodexProgressEvidence();
    for (let i = 0; i < 10; i += 1) {
      recordCodexProgressEvent(p, { channel: 'stdout_json', kind: `k${i}`, summary: `s${i}` });
    }
    expect(p.recentEvents).toHaveLength(6);
    expect(p.recentEvents[p.recentEvents.length - 1]).toBe('stdout_json:k9(s9)');
    expect(p.recentEvents[0]).toBe('stdout_json:k4(s4)');
  });

  test('recordCodexProgressEvent: 空 channel/kind/summary 归一为 unknown/event/kind', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: '   ', kind: '  ', summary: '   ' });
    expect(p.lastEventChannel).toBe('unknown');
    expect(p.lastEventKind).toBe('event');
    expect(p.lastEventSummary).toBe('event');
  });
});

describe('codexAdapter classifyCodexPreResponseStall fingerprint ladder', () => {
  test('无快照 → unknown', () => {
    expect(classifyCodexPreResponseStall(null)).toEqual({
      code: 'unknown',
      summary: 'codex progress snapshot unavailable',
    });
    expect(classifyCodexPreResponseStall('nope').code).toBe('unknown');
  });

  test('有 meaningful 进展 → meaningful_progress_seen（优先于一切传输噪音）', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stderr', kind: 'w', reconnectWarning: true });
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'r', stage: 'reasoning', meaningful: true });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'meaningful_progress_seen'
    );
  });

  test('reconnect + turn.started → turn_started_reconnect_loop', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'turn.started', stage: 'turn_started' });
    recordCodexProgressEvent(p, { channel: 'stderr', kind: 'w', reconnectWarning: true });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'turn_started_reconnect_loop'
    );
  });

  test('reconnect + thread.started（无 turn）→ thread_started_reconnect_loop', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'thread.started', stage: 'thread_started' });
    recordCodexProgressEvent(p, { channel: 'stderr', kind: 'w', reconnectWarning: true });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'thread_started_reconnect_loop'
    );
  });

  test('reconnect only → transport_reconnect_before_turn', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stderr', kind: 'w', reconnectWarning: true });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'transport_reconnect_before_turn'
    );
  });

  test('turn.started 无后续 → turn_started_no_followup', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'turn.started', stage: 'turn_started' });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'turn_started_no_followup'
    );
  });

  test('thread.started 无后续 → thread_started_no_followup', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'thread.started', stage: 'thread_started' });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'thread_started_no_followup'
    );
  });

  test('只有 stderr 噪音 → stderr_only_startup_noise', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stderr', kind: 'line' });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'stderr_only_startup_noise'
    );
  });

  test('只有非 meaningful json → non_meaningful_json_only', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'item.completed' });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'non_meaningful_json_only'
    );
  });

  test('只有 plain 输出 → plain_output_without_model_progress', () => {
    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout', kind: 'line' });
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(p)).code).toBe(
      'plain_output_without_model_progress'
    );
  });

  test('全新证据 → no_subprocess_output', () => {
    expect(classifyCodexPreResponseStall(snapshotCodexProgressEvidence(createCodexProgressEvidence())).code).toBe(
      'no_subprocess_output'
    );
  });
});

describe('codexAdapter progress snapshot / formatter', () => {
  test('snapshotCodexProgressEvidence: null → null；否则派生 since-start / age 字段', () => {
    expect(snapshotCodexProgressEvidence(null)).toBeNull();

    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'thread.started', stage: 'thread_started' });
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'turn.started', stage: 'turn_started' });
    recordCodexProgressEvent(p, { channel: 'stderr', kind: 'w', reconnectWarning: true, summary: 'channel closed' });

    const snap = snapshotCodexProgressEvidence(p);
    expect(snap.furthestStage).toBe('turn_started');
    expect(snap.threadStartedCount).toBe(1);
    expect(snap.turnStartedCount).toBe(1);
    expect(snap.reconnectWarnings).toBe(1);
    expect(typeof snap.firstThreadStartedSinceStartMs).toBe('number');
    expect(snap.firstThreadStartedSinceStartMs).toBeGreaterThanOrEqual(0);
    expect(typeof snap.lastTransportWarningAgeMs).toBe('number');
    expect(snap.lastTransportWarningSummary).toBe('channel closed');
    expect(snap.recentEvents).toHaveLength(4);
    expect(snap.stallFingerprint).toBe('turn_started_reconnect_loop');
    expect(snap.stallSummary).toContain('reconnect');
  });

  test('formatCodexProgressEvidence: null → 空串；否则单行摘要带 stall/stage/milestones/counts', () => {
    expect(formatCodexProgressEvidence(null)).toBe('');

    const p = createCodexProgressEvidence();
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'thread.started', stage: 'thread_started' });
    recordCodexProgressEvent(p, { channel: 'stdout_json', kind: 'r', stage: 'reasoning', meaningful: true });
    const line = formatCodexProgressEvidence(p);
    expect(line).not.toContain('\n');
    expect(line).toContain('stall=meaningful_progress_seen');
    expect(line).toContain('stage=reasoning');
    expect(line).toContain('milestones=thread:');
    expect(line).toContain('first_meaningful:');
    expect(line).toContain('counts=stdout_json:2');
    expect(line).toContain('recent=');
  });

  test('isReconnectChannelClosed: 只认传输层重连措辞', () => {
    expect(isReconnectChannelClosed('reconnecting 1/5')).toBe(true);
    expect(isReconnectChannelClosed('channel closed')).toBe(true);
    expect(isReconnectChannelClosed('failed to record rollout items')).toBe(true);
    expect(isReconnectChannelClosed('transport issue during rollout recording')).toBe(true);
    expect(isReconnectChannelClosed('model overloaded')).toBe(false);
    expect(isReconnectChannelClosed('')).toBe(false);
    expect(isReconnectChannelClosed(undefined)).toBe(false);
  });
});

// ── tracked file ops ────────────────────────────────────────────────────────

describe('codexAdapter tracked file-op normalisation', () => {
  test('normalizeTrackedFileOperation: 别名归一到 5 类，未知 → 空串', () => {
    expect(normalizeTrackedFileOperation('create')).toBe('create');
    expect(normalizeTrackedFileOperation('WRITE')).toBe('create');
    expect(normalizeTrackedFileOperation('copied')).toBe('create');
    expect(normalizeTrackedFileOperation('scaffold')).toBe('create');
    expect(normalizeTrackedFileOperation('edit')).toBe('modify');
    expect(normalizeTrackedFileOperation('updated')).toBe('modify');
    expect(normalizeTrackedFileOperation('rm')).toBe('delete');
    expect(normalizeTrackedFileOperation('unlink')).toBe('delete');
    expect(normalizeTrackedFileOperation('renamed')).toBe('rename');
    expect(normalizeTrackedFileOperation('moved')).toBe('move');
    expect(normalizeTrackedFileOperation('mv')).toBe('move');
    expect(normalizeTrackedFileOperation('chmod')).toBe('');
    expect(normalizeTrackedFileOperation('')).toBe('');
    expect(normalizeTrackedFileOperation(null)).toBe('');
  });

  test('classifyTrackedRelocation: 同目录 = rename，跨目录 = move，缺路径 = move', () => {
    expect(classifyTrackedRelocation('a/b/x.js', 'a/b/y.js')).toBe('rename');
    expect(classifyTrackedRelocation('a/b/x.js', 'c/d/x.js')).toBe('move');
    expect(classifyTrackedRelocation('', 'c/d/x.js')).toBe('move');
    expect(classifyTrackedRelocation('a/x.js', '')).toBe('move');
  });

  test('dedupeTrackedFileOps: 丢弃非对象/未知 op/无路径，按四元组去重', () => {
    const out = dedupeTrackedFileOps([
      { path: 'a.js', operation: 'write' },
      { path: 'a.js', operation: 'create' }, // same normalised op → deduped
      { path: 'b.js', operation: 'create' },
      { path: 'c.js', operation: 'chmod' }, // unknown op → dropped
      { operation: 'create' }, // no path → dropped
      null,
      'garbage',
      { path: 'd.js', op: 'delete' },
    ]);
    expect(out).toEqual([
      { path: 'a.js', operation: 'create', fromPath: '', toPath: '' },
      { path: 'b.js', operation: 'create', fromPath: '', toPath: '' },
      { path: 'd.js', operation: 'delete', fromPath: '', toPath: '' },
    ]);
  });

  test('extractTrackedFileOpsFromShellCommand: 重定向/tee 记为 create', () => {
    expect(extractTrackedFileOpsFromShellCommand('echo hi > out.txt')).toEqual([
      { path: 'out.txt', operation: 'create', fromPath: '', toPath: '' },
    ]);
    expect(extractTrackedFileOpsFromShellCommand('echo hi | tee -a log.txt')).toEqual([
      { path: 'log.txt', operation: 'create', fromPath: '', toPath: '' },
    ]);
    // a leading-dash target is a flag-looking artifact, not a path
    expect(extractTrackedFileOpsFromShellCommand('echo hi > -n')).toEqual([]);
    expect(extractTrackedFileOpsFromShellCommand('   ')).toEqual([]);
  });

  test('extractTrackedFileOpsFromShellCommand: mv 单源同目录 = rename，跨目录 = move', () => {
    expect(extractTrackedFileOpsFromShellCommand('mv src/a.js src/b.js')).toEqual([
      { path: 'src/b.js', operation: 'rename', fromPath: 'src/a.js', toPath: 'src/b.js' },
    ]);
    expect(extractTrackedFileOpsFromShellCommand('mv src/a.js lib/a.js')).toEqual([
      { path: 'lib/a.js', operation: 'move', fromPath: 'src/a.js', toPath: 'lib/a.js' },
    ]);
  });

  test('extractTrackedFileOpsFromShellCommand: mv 多源或目录目标 → 逐源 join', () => {
    expect(extractTrackedFileOpsFromShellCommand('mv a.js b.js dist/')).toEqual([
      { path: path.join('dist', 'a.js'), operation: 'move', fromPath: 'a.js', toPath: path.join('dist', 'a.js') },
      { path: path.join('dist', 'b.js'), operation: 'move', fromPath: 'b.js', toPath: path.join('dist', 'b.js') },
    ]);
  });

  test('extractTrackedFileOpsFromShellCommand: rm/unlink → delete，flag 与 -- 之后的位置参数被跳过', () => {
    expect(extractTrackedFileOpsFromShellCommand('rm -f a.js b.js')).toEqual([
      { path: 'a.js', operation: 'delete', fromPath: 'a.js', toPath: '' },
      { path: 'b.js', operation: 'delete', fromPath: 'b.js', toPath: '' },
    ]);
    // after `--` everything is positional, including a leading-dash filename
    expect(extractTrackedFileOpsFromShellCommand('rm -- -weird.js')).toEqual([
      { path: '-weird.js', operation: 'delete', fromPath: '-weird.js', toPath: '' },
    ]);
    expect(extractTrackedFileOpsFromShellCommand('unlink gone.js')).toEqual([
      { path: 'gone.js', operation: 'delete', fromPath: 'gone.js', toPath: '' },
    ]);
  });

  test('extractTrackedFileOpsFromShellCommand: 控制符切分，非文件命令不产 op', () => {
    expect(extractTrackedFileOpsFromShellCommand('ls -la && rm x.js')).toEqual([
      { path: 'x.js', operation: 'delete', fromPath: 'x.js', toPath: '' },
    ]);
    expect(extractTrackedFileOpsFromShellCommand('cat a.js | head -5')).toEqual([]);
  });

  test('inferTrackedFileOps: 声明的 delete/rename/move 优先，其余按 toolName 分派', () => {
    expect(inferTrackedFileOps('file_op', { file_path: 'x.js', operation: 'delete' }, 'tool')).toEqual([
      { path: 'x.js', operation: 'delete', fromPath: 'x.js', toPath: '' },
    ]);
    expect(
      inferTrackedFileOps(
        'file_op',
        { from_path: 'a/x.js', to_path: 'b/x.js', action: 'rename' },
        'tool'
      )
    ).toEqual([{ path: 'b/x.js', operation: 'move', fromPath: 'a/x.js', toPath: 'b/x.js' }]);
    // declared move without a destination falls through to the toolName branch
    expect(inferTrackedFileOps('file_op', { file_path: 'x.js', action: 'move' }, 'file_write')).toEqual([
      { path: 'x.js', operation: 'create', fromPath: '', toPath: '' },
    ]);
    expect(inferTrackedFileOps('file_op', { file_path: 'x.js' }, 'file_edit')).toEqual([
      { path: 'x.js', operation: 'modify', fromPath: '', toPath: '' },
    ]);
    // bash tool → shell extraction
    expect(inferTrackedFileOps('command_execution', { command: 'rm y.js' }, 'bash')).toEqual([
      { path: 'y.js', operation: 'delete', fromPath: 'y.js', toPath: '' },
    ]);
    // nothing recognisable
    expect(inferTrackedFileOps('message', { text: 'hi' }, 'tool')).toEqual([]);
  });
});

// ── direct tool surface ─────────────────────────────────────────────────────

describe('codexAdapter buildDirectToolDefs (offline)', () => {
  const CODEX_TOOL_ENV_KEYS = ['GATEWAY_CODEX_MODE', 'GATEWAY_CODEX_TIMEOUT_MS'];
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function loadWithRegistry(defs, { throws = false } = {}) {
    jest.resetModules();
    for (const key of CODEX_TOOL_ENV_KEYS) delete process.env[key];
    jest.doMock('../../../../src/services/toolCalling', () => ({
      getToolDefinitions: () => {
        if (throws) {
          throw new Error('registry unavailable');
        }
        return defs;
      },
    }));
    // pluginContribResolver is best-effort; keep it inert so only the registry
    // decides the surface.
    jest.doMock('../../../../src/services/domain/extensions/plugins/pluginContribResolver', () => ({
      listDeclaredTools: () => [],
    }));
    return require('../../../../src/services/gateway/adapters/codexAdapter');
  }

  test('只保留允许名单内的 PascalCase 工具，按 name 去重，形状统一', () => {
    const mod = loadWithRegistry([
      { name: 'Bash', description: 'bash', parameters: { type: 'object', properties: {} } },
      { name: 'Bash', description: 'dup', parameters: { type: 'object', properties: {} } },
      { name: 'Task', description: 'not allowed', parameters: { type: 'object' } },
      { name: 'web_search', description: 'search', parameters: { type: 'object' } },
      { name: 'image_generate', parameters: { type: 'object', properties: {} } },
      { name: 'video_generate', description: 'video', parameters: { type: 'object' } },
    ]);
    const defs = mod.__test__.buildDirectToolDefs();
    expect(defs).toEqual([
      {
        type: 'function',
        name: 'Bash',
        description: 'bash',
        parameters: { type: 'object', properties: {} },
      },
      { type: 'function', name: 'web_search', description: 'search', parameters: { type: 'object' } },
      {
        type: 'function',
        name: 'image_generate',
        description: '',
        parameters: { type: 'object', properties: {} },
      },
      { type: 'function', name: 'video_generate', description: 'video', parameters: { type: 'object' } },
    ]);
  });

  test('注册表抛错 → 退回到内置最小工具集（7 条，required 完整）', () => {
    const mod = loadWithRegistry([], { throws: true });
    const defs = mod.__test__.buildDirectToolDefs();
    expect(defs.map((d) => d.name)).toEqual([
      'Bash',
      'Read',
      'Glob',
      'Grep',
      'Edit',
      'Write',
      'web_search',
    ]);
    expect(defs.every((d) => d.type === 'function')).toBe(true);
    expect(defs.find((d) => d.name === 'Edit').parameters.required).toEqual([
      'file_path',
      'old_string',
      'new_string',
    ]);
    expect(defs.find((d) => d.name === 'Read').parameters.required).toEqual(['file_path']);
    expect(defs.find((d) => d.name === 'web_search').parameters.required).toEqual(['query']);
  });

  test('manifest 声明的拓展工具补进清单（仅当允许名单内有且未重复）', () => {
    jest.resetModules();
    for (const key of CODEX_TOOL_ENV_KEYS) delete process.env[key];
    jest.doMock('../../../../src/services/toolCalling', () => ({
      getToolDefinitions: () => [
        { name: 'Bash', description: 'bash', parameters: { type: 'object' } },
      ],
    }));
    jest.doMock('../../../../src/services/domain/extensions/plugins/pluginContribResolver', () => ({
      listDeclaredTools: () => [
        { name: 'image_generate', description: 'img', inputSchema: { type: 'object', properties: { p: {} } } },
        { name: 'Bash', description: 'dup builtin', inputSchema: { type: 'object' } },
        { name: 'Task', description: 'not allowed', inputSchema: { type: 'object' } },
      ],
    }));
    const mod = require('../../../../src/services/gateway/adapters/codexAdapter');
    const defs = mod.__test__.buildDirectToolDefs();
    expect(defs.map((d) => d.name)).toEqual(['Bash', 'image_generate']);
    expect(defs[1]).toEqual({
      type: 'function',
      name: 'image_generate',
      description: 'img',
      parameters: { type: 'object', properties: { p: {} } },
    });
  });
});


// ── live upstream config writer ─────────────────────────────────────────────

const CODEX_UPSTREAM_ENV_KEYS = [
  'GATEWAY_CODEX_MODE',
  'GATEWAY_CODEX_TIMEOUT_MS',
  'KHY_CODEX_TIMEOUT_MS',
  'CODEX_API_KEY',
  'OPENAI_API_KEY',
  'CODEX_DIRECT_BASE_URL',
  'OPENAI_BASE_URL',
];

describe('codexAdapter upstream config writer (throwaway home)', () => {
  let tempHome;
  let mod;

  function loadCodexWithHome() {
    jest.resetModules();
    const realOs = jest.requireActual('os');
    jest.doMock('os', () => ({ ...realOs, homedir: () => tempHome }));
    return require('../../../../src/services/gateway/adapters/codexAdapter');
  }

  beforeEach(() => {
    for (const key of CODEX_UPSTREAM_ENV_KEYS) {
      delete process.env[key];
    }
    tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-codex-upstream-'));
    mod = loadCodexWithHome();
  });

  afterEach(() => {
    mod.destroy();
    jest.resetModules();
    jest.dontMock('os');
    try {
      fs.rmSync(tempHome, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
    for (const key of CODEX_UPSTREAM_ENV_KEYS) {
      delete process.env[key];
    }
  });

  test('setCodexUpstream: 空 home 上首写 —— config.toml + auth.json 落盘且字段正确', () => {
    const res = mod.setCodexUpstream({
      providerName: 'Mind Flow',
      baseUrl: 'https://relay.example/v1',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'HIGH',
      wireApi: 'chat',
      apiKey: 'sk-test-not-a-real-key',
    });

    expect(res).toEqual({
      configPath: path.join(tempHome, '.codex', 'config.toml'),
      authPath: path.join(tempHome, '.codex', 'auth.json'),
      provider: 'mind_flow',
      baseUrl: 'https://relay.example/v1',
      model: 'gpt-5.3-codex',
      reasoningEffort: 'high',
      wireApi: 'chat',
    });

    const content = fs.readFileSync(res.configPath, 'utf8');
    expect(content).toContain('model_provider = "mind_flow"');
    expect(content).toContain('model = "gpt-5.3-codex"');
    expect(content).toContain('model_reasoning_effort = "high"');
    expect(content).toContain('[model_providers.mind_flow]');
    expect(content).toContain('name = "mind_flow"');
    expect(content).toContain('base_url = "https://relay.example/v1"');
    expect(content).toContain('wire_api = "chat"');
    expect(content).toContain('requires_openai_auth = true');

    const auth = JSON.parse(fs.readFileSync(res.authPath, 'utf8'));
    expect(auth.OPENAI_API_KEY).toBe('sk-test-not-a-real-key');

    // read-only twin sees exactly what was written
    const snap = mod.getCodexUpstreamSnapshot();
    expect(snap.provider).toBe('mind_flow');
    expect(snap.model).toBe('gpt-5.3-codex');
    expect(snap.baseUrl).toBe('https://relay.example/v1');
    expect(snap.reasoningEffort).toBe('high');
    expect(snap.contextWindow).toBeNull();
    expect(snap.hasApiKey).toBe(true);
    expect(snap.configExists).toBe(true);
    expect(mod.getConfiguredEffort()).toBe('high');
  });

  test('setCodexUpstream: 覆盖写保留无关配置、重建同一 provider 表、留 .khy-bak 备份', () => {
    const dir = path.join(tempHome, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    const original = [
      '# my precious config',
      'model_provider = "stale"',
      'model = "old-model"',
      'approval_policy = "never"',
      '',
      '[model_providers.mind_flow]',
      'base_url = "https://stale.example/v1"',
      'wire_api = "responses"',
      '',
      '[shell_environment_policy]',
      'inherit = "all"',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'config.toml'), original, 'utf8');
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-old' }, null, 2), 'utf8');

    const res = mod.setCodexUpstream({
      providerName: 'Mind Flow',
      baseUrl: 'https://fresh.example/v1',
      model: 'gpt-5.3-codex',
    });

    const content = fs.readFileSync(res.configPath, 'utf8');
    // unrelated top-level key and unrelated table survive byte-identically
    expect(content).toContain('# my precious config');
    expect(content).toContain('approval_policy = "never"');
    expect(content).toContain('[shell_environment_policy]');
    expect(content).toContain('inherit = "all"');
    // the managed table is rebuilt from scratch: exactly one header, new base_url
    expect(content.match(/\[model_providers\.mind_flow\]/g)).toHaveLength(1);
    expect(content).not.toContain('https://stale.example/v1');
    expect(content).toContain('base_url = "https://fresh.example/v1"');
    // the preamble model_provider was rewritten in place (not appended)
    expect(content.match(/^model_provider = /gm)).toHaveLength(1);
    expect(content).toContain('model_provider = "mind_flow"');
    expect(content).toContain('model = "gpt-5.3-codex"');
    // wire_api defaults to responses
    expect(content).toContain('wire_api = "responses"');
    // no apiKey passed → the existing auth.json is left alone
    const auth = JSON.parse(fs.readFileSync(res.authPath, 'utf8'));
    expect(auth.OPENAI_API_KEY).toBe('sk-old');
    // one backup of the prior contents
    expect(fs.readFileSync(`${res.configPath}.khy-bak`, 'utf8')).toBe(original);
    // no temp file left behind
    expect(fs.existsSync(`${res.configPath}.khy-tmp`)).toBe(false);
    // effort was not requested → null
    expect(res.reasoningEffort).toBeNull();
    expect(mod.getConfiguredEffort()).toBeNull();
  });

  test('setCodexUpstream: 用户自填的裸整数 model_context_window 被 snapshot 读回', () => {
    const dir = path.join(tempHome, '.codex');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'config.toml'), 'model_context_window = 1_000_000\n', 'utf8');

    const res = mod.setCodexUpstream({
      providerName: 'p',
      baseUrl: 'https://p.example/v1',
      model: 'm',
    });
    expect(fs.readFileSync(res.configPath, 'utf8')).toContain('model_context_window = 1_000_000');
    expect(mod.getCodexUpstreamSnapshot().contextWindow).toBe(1000000);
  });

  test('setCodexUpstream: 校验失败逐个抛错，一个字节都不写', () => {
    const cases = [
      [{ providerName: '', baseUrl: 'https://x/v1', model: 'm' }, 'providerName is required'],
      [{ baseUrl: 'https://x/v1', model: 'm' }, 'providerName is required'],
      [{ providerName: 'p', baseUrl: '   ', model: 'm' }, 'baseUrl is required'],
      [{ providerName: 'p', baseUrl: 'https://x/v1', model: '' }, 'model is required'],
      [{ providerName: 'p', baseUrl: 'not-a-url', model: 'm' }, 'baseUrl must be a valid http(s) URL'],
      [
        { providerName: 'p', baseUrl: 'https://x/v1', model: 'm', reasoningEffort: 'ultra' },
        'reasoningEffort must be one of minimal|low|medium|high|xhigh',
      ],
      [
        { providerName: 'p', baseUrl: 'https://x/v1', model: 'm', wireApi: 'grpc' },
        'wireApi must be one of responses|chat',
      ],
    ];
    for (const [opts, message] of cases) {
      expect(() => mod.setCodexUpstream(opts)).toThrow(message);
    }
    expect(fs.existsSync(path.join(tempHome, '.codex', 'config.toml'))).toBe(false);
  });

  test('getCodexUpstreamSnapshot: 无 home 目录时全空且 configExists=false', () => {
    const snap = mod.getCodexUpstreamSnapshot();
    expect(snap.provider).toBe('');
    expect(snap.model).toBe('');
    expect(snap.baseUrl).toBe('');
    expect(snap.reasoningEffort).toBe('');
    expect(snap.contextWindow).toBeNull();
    expect(snap.hasApiKey).toBe(false);
    expect(snap.configExists).toBe(false);
    expect(snap.configPath).toBe(path.join(tempHome, '.codex', 'config.toml'));
  });

  test('resolveCodexConfigPaths: 已存在 .config/codex 时优先返回它，且只改托管字段', () => {
    const dir = path.join(tempHome, '.config', 'codex');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'config.toml'),
      'model = "from-config"\napproval_policy = "never"\n',
      'utf8'
    );
    const res = mod.setCodexUpstream({ providerName: 'p', baseUrl: 'https://p/v1', model: 'm' });
    expect(res.configPath).toBe(path.join(dir, 'config.toml'));
    const content = fs.readFileSync(path.join(dir, 'config.toml'), 'utf8');
    // the pre-existing preamble `model` is rewritten in place; unrelated keys stay
    expect(content.match(/^model = .*$/gm)).toEqual(['model = "m"']);
    expect(content).toContain('approval_policy = "never"');
    // canonical ~/.codex is not created when the other root already exists
    expect(fs.existsSync(path.join(tempHome, '.codex', 'config.toml'))).toBe(false);
  });
});
