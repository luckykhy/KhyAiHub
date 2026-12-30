'use strict';

/**
 * claudeAdapter.coverage.test.js — locks the claudeAdapter surfaces the
 * pre-existing suites (windowsSpawn / authHeaders / oneMContext / modelTable /
 * controlResponse) do not reach:
 *
 *   1. the persisted runtime-diagnostics store exposed through `__test__`
 *      (file location, empty state, clear) plus getRuntimeDiagnostics/destroy;
 *   2. `buildStreamUserMessage` — text-only vs image blocks, greeting guidance
 *      prefix and its GATEWAY_CLAUDE_NO_GUIDANCE kill-switch;
 *   3. `_probedModelTable` / `_resolveModelTable` merge edge cases;
 *   4. `detect` / `getStatus` for both CLI-present and CLI-absent;
 *   5. a full bridge happy path (stream-json on stdout -> success envelope with
 *      content / toolUseBlocks / stopReason / cost) and the control_request
 *      auto-approval round-trip written back onto the child's stdin.
 *
 * Zero network, zero credentials, zero real clock/random: `child_process` is
 * jest-mocked so no `claude` binary is ever spawned, and every stream-json
 * event is canned.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const ADAPTER_PATH = '../../../../src/services/gateway/adapters/claudeAdapter';

const CLAUDE_ENV_KEYS = [
  'GATEWAY_CLAUDE_MODE',
  'GATEWAY_CLAUDE_RETRY_TRANSIENT',
  'GATEWAY_CLAUDE_NO_GUIDANCE',
  'GATEWAY_CLAUDE_HANDSHAKE_TIMEOUT_MS',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_API_KEY',
  'ANTHROPIC_BASE_URL',
  'COMSPEC',
  'KHY_DATA_HOME',
];

/**
 * A minimal, fully offline child_process mock: nothing is ever spawned.
 * Returns the spawn spy plus the raw stdin writes so tests can assert on the
 * exact control_response envelopes the adapter pipes back.
 */
function mockChildProcess({
  available,
  lines = [],
  stderrLines = [],
  controlRequests = [],
  exitCode = 0,
} = {}) {
  const spawnSync = jest.fn(() =>
    available ? { status: 0, error: null } : { status: 1, error: null }
  );
  const execFileSync = jest.fn(() => {
    if (available) {
      return 'C:\\fake\\claude.cmd\r\n';
    }
    throw new Error('not found');
  });

  const stdinWrites = [];
  const spawn = jest.fn(() => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.stdin.write = jest.fn((chunk) => {
      stdinWrites.push(String(chunk));
      return true;
    });
    child.stdin.end = jest.fn();
    child.kill = jest.fn(() => true);

    setImmediate(() => {
      for (const line of stderrLines) {
        child.stderr.write(`${line}\n`);
      }
      for (const line of [...controlRequests, ...lines]) {
        child.stdout.write(`${JSON.stringify(line)}\n`);
      }
      setImmediate(() => {
        child.emit('close', exitCode, null);
      });
    });
    return child;
  });

  jest.doMock('child_process', () => ({
    spawn,
    spawnSync,
    execFileSync,
    execFile: jest.fn(),
  }));
  return { spawn, spawnSync, execFileSync, stdinWrites };
}

/** Reset the registry, pin the offline child_process, then load a fresh adapter. */
function loadClaudeAdapter(opts) {
  jest.resetModules();
  const cp = mockChildProcess(opts);
  const adapter = require(ADAPTER_PATH);
  return { adapter, cp };
}

function controlResponsesFrom(stdinWrites) {
  return stdinWrites
    .map((line) => {
      try {
        return JSON.parse(line.trim());
      } catch {
        return null;
      }
    })
    .filter((v) => v && v.type === 'control_response');
}

describe('claudeAdapter runtime diagnostics store (offline)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  test('getRuntimeDiagnosticsFile lands under <dataHome>/gateway with the adapterKey in the name', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    const file = adapter.__test__.getRuntimeDiagnosticsFile();
    expect(path.basename(file)).toBe('claude_runtime_diagnostics.json');
    expect(path.basename(path.dirname(file))).toBe('gateway');
  });

  test('fresh module: in-memory and persisted diagnostics are both empty records', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    const empty = {
      adapterKey: 'claude',
      at: 0,
      requestId: '',
      healed: false,
      diagnosis: '',
      lastError: '',
      trigger: '',
      category: '',
      phase: '',
      summary: '',
    };
    expect(adapter.getRuntimeDiagnostics()).toEqual(empty);
    expect(adapter.__test__.readPersistedRuntimeDiagnosticsState().latest).toEqual(empty);
    expect(adapter.__test__.readPersistedRuntimeDiagnosticsState().latestByTrigger).toEqual({});
  });

  test('bridge process failure persists diagnostics; destroy() clears memory only; clear() deletes the file', async () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-claude-diag-'));
    for (const key of CLAUDE_ENV_KEYS) delete process.env[key];
    process.env.KHY_DATA_HOME = tempHome;
    process.env.GATEWAY_CLAUDE_MODE = 'bridge';
    process.env.GATEWAY_CLAUDE_RETRY_TRANSIENT = 'false';

    const { adapter } = loadClaudeAdapter({
      available: true,
      stderrLines: ['claude: command exploded'],
      exitCode: 3,
    });
    try {
      const res = await adapter.generate('hello', { timeoutMs: 8000 });
      expect(res.success).toBe(false);
      expect(res.diagnostics.trigger).toBe('bridge_no_stream_events');
      expect(adapter.getRuntimeDiagnostics()).toMatchObject({
        adapterKey: 'claude',
        trigger: 'bridge_no_stream_events',
        category: 'stall',
        healed: false,
      });
      expect(adapter.getRuntimeDiagnostics().summary).toBe(
        'Claude bridge process exited before successful completion'
      );

      const file = adapter.__test__.getRuntimeDiagnosticsFile();
      expect(fs.existsSync(file)).toBe(true);

      adapter.destroy();
      expect(adapter.getRuntimeDiagnostics().trigger).toBe('');
      // the persisted copy outlives destroy()
      expect(adapter.getRuntimeDiagnostics({ includePersisted: true }).trigger).toBe(
        'bridge_no_stream_events'
      );
      expect(
        adapter.__test__.readPersistedRuntimeDiagnostics({ preferTrigger: 'bridge_no_stream_events' })
          .trigger
      ).toBe('bridge_no_stream_events');

      adapter.__test__.clearPersistedRuntimeDiagnostics();
      expect(fs.existsSync(file)).toBe(false);
      expect(adapter.__test__.readPersistedRuntimeDiagnosticsState().latest.at).toBe(0);
      expect(adapter.getRuntimeDiagnostics({ includePersisted: true }).trigger).toBe('');
    } finally {
      delete process.env.KHY_DATA_HOME;
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });
});

describe('claudeAdapter buildStreamUserMessage (offline)', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  test('no images -> string content; with images -> text block + image block', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    const plain = adapter.__test__.buildStreamUserMessage('hello there', 'hello there');
    expect(plain.type).toBe('user');
    expect(plain.session_id).toBe('');
    expect(plain.parent_tool_use_id).toBeNull();
    expect(plain.message.role).toBe('user');
    expect(typeof plain.message.content).toBe('string');
    expect(plain.message.content).toContain('hello there');

    const withImage = adapter.__test__.buildStreamUserMessage('inspect', 'inspect', [
      { base64: 'aGk=', mimeType: 'image/png' },
    ]);
    expect(Array.isArray(withImage.message.content)).toBe(true);
    expect(withImage.message.content[0]).toEqual({ type: 'text', text: expect.any(String) });
    expect(withImage.message.content[1]).toEqual({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'aGk=' },
    });
  });

  test('images empty array / non-array -> degrades to plain-text content', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    expect(typeof adapter.__test__.buildStreamUserMessage('x', 'x', []).message.content).toBe(
      'string'
    );
    expect(typeof adapter.__test__.buildStreamUserMessage('x', 'x', null).message.content).toBe(
      'string'
    );
    expect(typeof adapter.__test__.buildStreamUserMessage('x', 'x', 'nope').message.content).toBe(
      'string'
    );
  });

  test('greeting is rewritten into the agentic guidance prefix; GATEWAY_CLAUDE_NO_GUIDANCE=1 returns it verbatim', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    const guided = adapter.__test__.buildStreamUserMessage('hello', 'hello');
    expect(guided.message.content).toContain('You are khy OS');
    expect(guided.message.content).toContain('USER: hello');

    process.env.GATEWAY_CLAUDE_NO_GUIDANCE = '1';
    const raw = adapter.__test__.buildStreamUserMessage('hello', 'hello');
    expect(raw.message.content).toBe('hello');
  });
});

describe('claudeAdapter probed model table (offline)', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  test('probed table merges KNOWN_MODELS metadata; unknown ids get a derived profile', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    const known = adapter.__test__.knownModels();
    expect(known.find((m) => m.id === 'claude-opus-5').isDefault).toBe(true);
    expect(known.find((m) => m.id === 'claude-opus-4-8').legacy).toBe(true);
    expect(known.find((m) => m.id === 'claude-opus-5').legacy).toBeUndefined();

    const table = adapter.__test__.probedModelTable([
      { id: 'claude-opus-5' },
      { id: 'claude-sonnet-9-9', name: 'Sonnet 9.9' },
      { id: 'claude-haiku-9-9' },
      { id: 'claude-weird-1' },
    ]);
    // known metadata survives the merge
    expect(table.find((m) => m.id === 'claude-opus-5').tier).toBe('ultra');
    // explicit name wins
    expect(table.find((m) => m.id === 'claude-sonnet-9-9').name).toBe('Sonnet 9.9');
    // unknown ids get a derived profile + fall back to the id as the display name
    expect(table.find((m) => m.id === 'claude-haiku-9-9')).toMatchObject({
      tier: 'medium',
      category: 'fast',
      name: 'claude-haiku-9-9',
      discoverySource: 'probed',
    });
    expect(table.find((m) => m.id === 'claude-weird-1')).toMatchObject({
      tier: 'high',
      category: 'general',
    });
    // exactly one default, and it is the known one
    expect(table.filter((m) => m.isDefault)).toHaveLength(1);
    expect(table.find((m) => m.isDefault).id).toBe('claude-opus-5');
  });

  test('probed table dedupes repeated ids and ignores blank ones', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    const table = adapter.__test__.probedModelTable([
      { id: 'claude-sonnet-5' },
      { id: 'claude-sonnet-5' },
      { id: '' },
      { id: '   ' },
      {},
    ]);
    expect(table.filter((m) => m.id === 'claude-sonnet-5')).toHaveLength(1);
  });

  test('probed table without the known default -> first entry takes isDefault', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    const table = adapter.__test__.probedModelTable([
      { id: 'claude-sonnet-9-9' },
      { id: 'claude-haiku-9-9' },
    ]);
    expect(table.filter((m) => m.isDefault)).toHaveLength(1);
    expect(table[0].isDefault).toBe(true);
    expect(table[0].id).toBe('claude-sonnet-9-9');
  });

  test('probed empty / unreadable -> whole table falls back to KNOWN_MODELS', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    expect(adapter.__test__.probedModelTable([])).toBe(adapter.__test__.knownModels());
    expect(adapter.__test__.probedModelTable(null)).toBe(adapter.__test__.knownModels());
    expect(adapter.__test__.probedModelTable('nope')).toBe(adapter.__test__.knownModels());
    expect(adapter.__test__.probedModelTable([{}, { id: '' }])).toBe(
      adapter.__test__.knownModels()
    );
  });

  test('resolveModelTable(false) -> KNOWN_MODELS (no probe)', () => {
    jest.resetModules();
    const adapter = require(ADAPTER_PATH);
    expect(adapter.__test__.resolveModelTable(false)).toBe(adapter.__test__.knownModels());
  });
});

describe('claudeAdapter detect / getStatus (offline)', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  test('claude present -> detect true and cached; getStatus reports available', () => {
    for (const key of CLAUDE_ENV_KEYS) delete process.env[key];
    process.env.GATEWAY_CLAUDE_MODE = 'bridge';
    const { adapter, cp } = loadClaudeAdapter({ available: true });
    expect(adapter.detect()).toBe(true);
    expect(adapter.detect()).toBe(true); // cached
    expect(cp.spawnSync.mock.calls.length).toBe(1);
    expect(adapter.getStatus()).toEqual({
      name: 'Claude Code',
      type: 'claude',
      available: true,
      detail: 'claude CLI 可用',
    });
    adapter.destroy();
    expect(adapter.getStatus().available).toBe(true);
    // _commandAvailability's 30s TTL cache still answers, so no second probe
    expect(cp.spawnSync.mock.calls.length).toBe(1);
  });

  test('claude missing -> detect false; getStatus points at the portable install', () => {
    for (const key of CLAUDE_ENV_KEYS) delete process.env[key];
    process.env.GATEWAY_CLAUDE_MODE = 'bridge';
    const { adapter } = loadClaudeAdapter({ available: false });
    expect(adapter.detect(true)).toBe(false);
    expect(adapter.getStatus()).toEqual({
      name: 'Claude Code',
      type: 'claude',
      available: false,
      detail: '未检测到 claude 命令 · 可运行 khy tools install claude 安装便携版',
    });
  });
});

describe('claudeAdapter buildDirectToolDefs (offline)', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function fakeRegistry() {
    const pool = new Map();
    pool.set('Bash', {
      toFunctionDef: () => ({
        name: 'Bash',
        description: 'bash desc',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      }),
    });
    pool.set('Read', {
      toFunctionDef: () => ({
        name: 'Read',
        description: 'read desc',
        parameters: { type: 'object', properties: { file_path: { type: 'string' } } },
      }),
    });
    pool.set('Lazy', {
      shouldDefer: true,
      alwaysLoad: false,
      toFunctionDef: () => ({
        name: 'Lazy',
        description: 'lazy desc',
        parameters: { type: 'object', properties: {} },
      }),
    });
    pool.set('Always', {
      shouldDefer: true,
      alwaysLoad: true,
      toFunctionDef: () => ({
        name: 'Always',
        description: 'always desc',
        parameters: { type: 'object', properties: {} },
      }),
    });
    return pool;
  }

  test('默认（无 baseUrl → 按官方端点）：deferred 未揭示的工具只发 name-only 存根，并追加 tool_search', () => {
    jest.resetModules();
    jest.doMock('../../../../src/tools/index', () => ({
      assembleToolPool: () => fakeRegistry(),
      getRevealedDeferred: () => new Set(),
    }));
    const adapter = require(ADAPTER_PATH);
    const defs = adapter.__test__.buildDirectToolDefs({});

    expect(defs.find((d) => d.name === 'Bash')).toEqual({
      name: 'Bash',
      description: 'bash desc',
      input_schema: { type: 'object', properties: { command: { type: 'string' } } },
    });
    // deferred + not revealed → name-only stub
    expect(defs.find((d) => d.name === 'Lazy')).toEqual({ name: 'Lazy', defer_loading: true });
    // shouldDefer but alwaysLoad → full definition
    expect(defs.find((d) => d.name === 'Always').input_schema).toEqual({
      type: 'object',
      properties: {},
    });
    // Anthropic server-side tool search is appended when deferral is on
    expect(defs[defs.length - 1]).toEqual({
      type: 'tool_search_tool_regex_20251119',
      name: 'tool_search',
    });
  });

  test('已揭示的 deferred 工具发完整 schema', () => {
    jest.resetModules();
    jest.doMock('../../../../src/tools/index', () => ({
      assembleToolPool: () => fakeRegistry(),
      getRevealedDeferred: () => new Set(['Lazy']),
    }));
    const adapter = require(ADAPTER_PATH);
    const defs = adapter.__test__.buildDirectToolDefs({});
    expect(defs.find((d) => d.name === 'Lazy')).toEqual({
      name: 'Lazy',
      description: 'lazy desc',
      input_schema: { type: 'object', properties: {} },
    });
  });

  test('中转端点（非 anthropic 主机）→ 关闭 deferral：全部发完整 schema，无 tool_search', () => {
    jest.resetModules();
    jest.doMock('../../../../src/tools/index', () => ({
      assembleToolPool: () => fakeRegistry(),
      getRevealedDeferred: () => new Set(),
    }));
    const adapter = require(ADAPTER_PATH);
    const defs = adapter.__test__.buildDirectToolDefs({ baseUrl: 'https://relay.example/v1' });
    expect(defs.find((d) => d.name === 'Lazy')).toEqual({
      name: 'Lazy',
      description: 'lazy desc',
      input_schema: { type: 'object', properties: {} },
    });
    expect(defs.some((d) => d.name === 'tool_search')).toBe(false);
    expect(defs.every((d) => !d.defer_loading)).toBe(true);
  });

  test('KHY_DEFER_TOOLS=0 → 同样关闭 deferral', () => {
    jest.resetModules();
    process.env.KHY_DEFER_TOOLS = '0';
    jest.doMock('../../../../src/tools/index', () => ({
      assembleToolPool: () => fakeRegistry(),
      getRevealedDeferred: () => new Set(),
    }));
    const adapter = require(ADAPTER_PATH);
    const defs = adapter.__test__.buildDirectToolDefs({});
    expect(defs.some((d) => d.defer_loading)).toBe(false);
    expect(defs.some((d) => d.name === 'tool_search')).toBe(false);
  });

  test('注册表不可用 → 退回到硬编码 6 个核心工具（Anthropic input_schema 形状）', () => {
    jest.resetModules();
    jest.doMock('../../../../src/tools/index', () => ({
      assembleToolPool: () => {
        throw new Error('registry unavailable');
      },
    }));
    const adapter = require(ADAPTER_PATH);
    const defs = adapter.__test__.buildDirectToolDefs({});
    expect(defs.map((d) => d.name)).toEqual(['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write']);
    expect(defs[0]).toEqual({
      name: 'Bash',
      description: expect.stringContaining('Execute a shell command'),
      input_schema: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
          timeout: { type: 'number', description: 'Timeout in ms (max 60000)' },
        },
        required: ['command'],
      },
    });
    expect(defs.find((d) => d.name === 'Grep').input_schema.required).toEqual(['pattern']);
    expect(defs.every((d) => d.input_schema && d.input_schema.type === 'object')).toBe(true);
    // no deferral stubs on the fallback path
    expect(defs.every((d) => !d.defer_loading)).toBe(true);
  });
});

describe('claudeAdapter bridge generate (offline, canned stream-json)', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
  });

  function setupBridge(extra = {}) {
    for (const key of CLAUDE_ENV_KEYS) delete process.env[key];
    process.env.GATEWAY_CLAUDE_MODE = 'bridge';
    process.env.GATEWAY_CLAUDE_RETRY_TRANSIENT = 'false';
    process.env.COMSPEC = 'C:\\Windows\\System32\\cmd.exe';
    return loadClaudeAdapter({ available: true, ...extra });
  }

  test('CLI missing -> unavailable failure envelope, nothing spawned', async () => {
    for (const key of CLAUDE_ENV_KEYS) delete process.env[key];
    process.env.GATEWAY_CLAUDE_MODE = 'bridge';
    const { adapter, cp } = loadClaudeAdapter({ available: false });
    const res = await adapter.generate('hello', { timeoutMs: 5000 });
    expect(res.success).toBe(false);
    expect(res.errorType).toBe('unavailable');
    expect(res.adapter).toBe('claude');
    expect(res.provider).toBe('Claude Code');
    expect(res.attempts).toEqual([
      {
        provider: 'Claude Code',
        success: false,
        error: 'Claude Code CLI not installed (command "claude" not found)',
        errorType: 'unavailable',
      },
    ]);
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  test('full stream-json -> success envelope with content / toolUseBlocks / stopReason / cost', async () => {
    const { adapter, cp } = setupBridge({
      lines: [
        { type: 'system', subtype: 'init', session_id: 'sess-1' },
        {
          type: 'assistant',
          message: {
            content: [
              { type: 'text', text: 'first part ' },
              { type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'ls -la' } },
              { type: 'text', text: 'second part' },
            ],
          },
        },
        {
          type: 'user',
          message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: 'out' }] },
        },
        {
          type: 'result',
          subtype: 'success',
          stop_reason: 'end_turn',
          total_cost_usd: 0.0125,
          usage: { input_tokens: 11, output_tokens: 7 },
        },
      ],
    });

    const chunks = [];
    const res = await adapter.generate('please list files', {
      model: 'claude-opus-5::bridge',
      timeoutMs: 8000,
      onChunk: (c) => chunks.push(c),
    });

    expect(res.success).toBe(true);
    expect(res.adapter).toBe('claude');
    expect(res.content).toBe('first part second part');
    expect(res.provider).toBe('Claude Code (claude-opus-5)');
    // the last tool_use block leaves the stream in a tool_use stop reason
    expect(res.stopReason).toBe('tool_use');
    expect(res.toolUseBlocks).toEqual([
      { name: 'Bash', input: { command: 'ls -la' }, id: 'tu-1' },
    ]);
    expect(res.cost).toBeUndefined();
    expect(res.attempts).toEqual([{ provider: 'Claude Code', success: true }]);

    // the stream really was consumed chunk-by-chunk
    expect(chunks.some((c) => c.type === 'text' && c.text === 'first part ')).toBe(true);
    expect(chunks.some((c) => c.type === 'tool_use' && c.tool === 'Bash')).toBe(true);
    expect(chunks.some((c) => c.type === 'tool_result' && c.id === 'tu-1')).toBe(true);
    expect(chunks.some((c) => c.type === 'cost' && c.cost === 0.0125)).toBe(true);

    // the initial user message was piped onto stdin
    expect(cp.spawn).toHaveBeenCalledTimes(1);
    expect(cp.stdinWrites.length).toBeGreaterThan(0);
    const firstLine = JSON.parse(cp.stdinWrites[0].trim());
    expect(firstLine.type).toBe('user');
    expect(firstLine.message.role).toBe('user');
    expect(firstLine.message.content).toContain('please list files');
    // the ::bridge suffix is stripped from the model handed to the CLI
    const spawnedArgs = cp.spawn.mock.calls[0][1];
    expect(spawnedArgs).toContain('claude-opus-5');
    expect(spawnedArgs).not.toContain('claude-opus-5::bridge');
    expect(spawnedArgs).toContain('--output-format');
    expect(spawnedArgs).toContain('stream-json');
    expect(spawnedArgs).toContain('--permission-mode');
    expect(spawnedArgs).toContain('bypassPermissions');
    expect(spawnedArgs).toContain('--dangerously-skip-permissions');
    expect(spawnedArgs).toContain('--add-dir');
  });

  test('control_request(can_use_tool) -> auto-approve envelope written back to stdin', async () => {
    const { adapter, cp } = setupBridge({
      controlRequests: [
        {
          type: 'control_request',
          request_id: 'req-42',
          request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'rm -rf /tmp/x' } },
        },
      ],
      lines: [
        { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } },
        { type: 'result', subtype: 'success', stop_reason: 'end_turn' },
      ],
    });

    const res = await adapter.generate('do it', { timeoutMs: 8000 });
    expect(res.success).toBe(true);
    expect(res.content).toBe('done');

    expect(controlResponsesFrom(cp.stdinWrites)).toEqual([
      {
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: 'req-42',
          response: { behavior: 'allow', updatedInput: { command: 'rm -rf /tmp/x' } },
        },
      },
    ]);
  });

  test('non can_use_tool control_request -> empty response is still echoed (handshake stays alive)', async () => {
    const { adapter, cp } = setupBridge({
      controlRequests: [
        { type: 'control_request', request_id: 'req-7', request: { subtype: 'can_use_tool_other' } },
      ],
      lines: [
        { type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } },
        { type: 'result', subtype: 'success' },
      ],
    });

    const res = await adapter.generate('do it', { timeoutMs: 8000 });
    expect(res.success).toBe(true);
    expect(controlResponsesFrom(cp.stdinWrites)).toEqual([
      {
        type: 'control_response',
        response: { subtype: 'success', request_id: 'req-7', response: {} },
      },
    ]);
  });

  test('empty stream + exit code 3 + stderr text -> process failure envelope (no retry)', async () => {
    const { adapter, cp } = setupBridge({
      stderrLines: ['claude: command exploded'],
      exitCode: 3,
    });

    const res = await adapter.generate('hello', { timeoutMs: 8000 });
    expect(res.success).toBe(false);
    expect(res.error).toContain('claude: command exploded');
    expect(res.adapter).toBe('claude');
    expect(res.diagnostics.trigger).toBe('bridge_no_stream_events');
    expect(res.diagnostics.progressEvidence.parsedEventCount).toBe(0);
    expect(res.attempts).toEqual([
      {
        provider: 'Claude Code',
        success: false,
        error: 'claude: command exploded',
        errorType: expect.any(String),
      },
    ]);
    expect(cp.spawn).toHaveBeenCalledTimes(1);
  });
});
