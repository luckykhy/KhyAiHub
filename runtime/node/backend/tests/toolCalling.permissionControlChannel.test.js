'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// Regression: under the Ink TUI, interactive tool approval must route through the
// host channel (onControlRequest →Ink PermissionsPrompt) and must NOT touch the
// shared TTY raw mode. The classic readline dialog calls stdin.setRawMode(false),
// which drops the Ink TUI to cooked mode (↑→^[[A, Enter→newline, input leaks below
// the box). These tests pin the routing + decision mapping at the requestPermission
// seam, and assert raw mode is never touched on the host-channel path.

describe('toolCalling requestPermission —host control channel (Ink-safe)', () => {
  const originalEnv = { ...process.env };
  let tmpHome;

  beforeEach(() => {
    // Redirect homedir so approveTool()/savePermissions() write to a throwaway dir
    // (PERMISSIONS_FILE = ~/.khyquant/tool_permissions.json is resolved from
    // os.homedir() at module load). os.homedir() ignores process.env.HOME on macOS
    // (getpwuid), so we mock the module. This isolates tests from each other and
    // from the developer's real permissions file.
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-perm-test-'));
    jest.doMock('os', () => ({ ...jest.requireActual('os'), homedir: () => tmpHome }));

    // Skip the human-gate riskGate probe and force the enhanced (non-legacy) UI
    // so the test deterministically reaches the approval branch.
    process.env.KHY_HUMAN_GATE = 'off';
    process.env.KHY_PERMISSION_MODE = 'default';
    delete process.env.KHY_LEGACY_PERMISSION_UI;
    delete process.env.KHY_PERMISSION_STORE;

    // permissionStore: always 'ask' so no early allow/deny short-circuit; spy on
    // persistence so we can assert the host decision is recorded.
    jest.doMock('../src/services/permissionStore', () => ({
      check: jest.fn(() => 'ask'),
      approve: jest.fn(),
      deny: jest.fn(),
      approvePattern: jest.fn(() => ({ ok: true })),
      denyPattern: jest.fn(() => ({ ok: true })),
      getProfile: jest.fn(() => 'normal'),
    }));
    // Unknown tool in the registry →not auto-approved as safe/low.
    jest.doMock('../src/tools', () => ({ get: jest.fn(() => undefined) }));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
    jest.clearAllMocks();
    try { if (tmpHome) fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  function withRawModeSpy(fn) {
    const had = Object.prototype.hasOwnProperty.call(process.stdin, 'setRawMode');
    const original = process.stdin.setRawMode;
    const spy = jest.fn();
    // eslint-disable-next-line no-param-reassign
    process.stdin.setRawMode = spy;
    return Promise.resolve(fn(spy)).finally(() => {
      if (had) process.stdin.setRawMode = original;
      else delete process.stdin.setRawMode;
    });
  }

  test('onControlRequest resolving true →allow, raw mode untouched', async () => {
    const permStore = require('../src/services/permissionStore');
    const { requestPermission } = require('../src/services/toolCalling');
    await withRawModeSpy(async (rawSpy) => {
      const onControlRequest = jest.fn(async () => true);
      const decision = await requestPermission('qux_unapproved_tool', { foo: 1 }, onControlRequest);
      expect(decision).toBe('allow');
      expect(onControlRequest).toHaveBeenCalledTimes(1);
      const arg = onControlRequest.mock.calls[0][0];
      expect(arg.request.subtype).toBe('can_use_tool');
      expect(arg.request.tool_name).toBe('qux_unapproved_tool');
      expect(Array.isArray(arg.request.permission_suggestions)).toBe(true);
      expect(arg.request.permission_suggestions[0].rules[0].toolName).toBe(
        'qux_unapproved_tool'
      );
      expect(permStore.approve).toHaveBeenCalledWith('qux_unapproved_tool', 'once', expect.anything());
      expect(rawSpy).not.toHaveBeenCalled();
    });
  });

  test("onControlRequest resolving 'always' →allow-always, persisted forever", async () => {
    const permStore = require('../src/services/permissionStore');
    const { requestPermission } = require('../src/services/toolCalling');
    await withRawModeSpy(async (rawSpy) => {
      const decision = await requestPermission('qux_unapproved_tool', {}, async () => 'always');
      expect(decision).toBe('allow-always');
      expect(permStore.approve).toHaveBeenCalledWith('qux_unapproved_tool', 'forever', expect.anything());
      expect(rawSpy).not.toHaveBeenCalled();
    });
  });

  test('onControlRequest resolving false →deny, raw mode untouched', async () => {
    const permStore = require('../src/services/permissionStore');
    const { requestPermission } = require('../src/services/toolCalling');
    await withRawModeSpy(async (rawSpy) => {
      const decision = await requestPermission('qux_unapproved_tool_deny', {}, async () => false);
      expect(decision).toBe('deny');
      expect(permStore.deny).toHaveBeenCalledWith('qux_unapproved_tool_deny', 'session', expect.anything());
      expect(rawSpy).not.toHaveBeenCalled();
    });
  });

  test('no host channel →falls back to the injected prompter (port, not direct require)', async () => {
    // DESIGN-ARCH-057: the dialog is injected via permissionPromptPort, not
    // required from cli. The service consumes whatever the cli registered.
    const prompt = jest.fn(async () => 'deny');
    require('../src/services/permissionPromptPort').registerPermissionPrompter({ prompt });
    const { requestPermission } = require('../src/services/toolCalling');
    const decision = await requestPermission('qux_unapproved_tool_prompt', {});
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(decision).toBe('deny');
  });

  test('control_response with updatedPermissions → pattern rule applied', async () => {
    const permStore = require('../src/services/permissionStore');
    const { requestPermission } = require('../src/services/toolCalling');
    const resp = {
      type: 'control_response',
      response: {
        subtype: 'success',
        response: {
          behavior: 'allow',
          updatedPermissions: [
            {
              type: 'addRules',
              rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }],
              behavior: 'allow',
              destination: 'session',
            },
          ],
        },
      },
    };
    const decision = await requestPermission('qux_updated_perm', {}, async () => resp);
    expect(decision).toBe('allow');
    expect(permStore.approvePattern).toHaveBeenCalledWith('Bash', 'npm test *', 'session');
  });

  test('suppressAlwaysAllow ignores updatedPermissions', async () => {
    const permStore = require('../src/services/permissionStore');
    const { requestPermission } = require('../src/services/toolCalling');
    const resp = {
      behavior: 'allow',
      updatedPermissions: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'npm test *' }],
          behavior: 'allow',
          destination: 'userSettings',
        },
      ],
    };
    const decision = await requestPermission(
      'qux_updated_perm_suppressed',
      {},
      async () => resp,
      { suppressAlwaysAllow: true }
    );
    expect(decision).toBe('allow');
    expect(permStore.approvePattern).not.toHaveBeenCalled();
  });

  test('deny update applies denyPattern only; allow update is not applied', async () => {
    const permStore = require('../src/services/permissionStore');
    const { requestPermission } = require('../src/services/toolCalling');
    const resp = {
      behavior: 'deny',
      updatedPermissions: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'rm -rf *' }],
          behavior: 'deny',
          destination: 'session',
        },
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash', ruleContent: 'git *' }],
          behavior: 'allow',
          destination: 'session',
        },
      ],
    };
    const decision = await requestPermission('qux_updated_perm_deny', {}, async () => resp);
    expect(decision).toBe('deny');
    expect(permStore.denyPattern).toHaveBeenCalledWith('Bash', 'rm -rf *', 'session');
    expect(permStore.approvePattern).not.toHaveBeenCalled();
  });

  test('payload carries permission_suggestions for a simple command', async () => {
    const { requestPermission } = require('../src/services/toolCalling');
    const onControlRequest = jest.fn(async () => true);
    await requestPermission('bash', { command: 'npm test --watch' }, onControlRequest);
    const req = onControlRequest.mock.calls[0][0].request;
    expect(req.permission_suggestions[0].type).toBe('addRules');
    expect(req.permission_suggestions[0].rules.map((r) => r.ruleContent)).toEqual([
      'npm test --watch',
      'npm test --watch *',
    ]);
    expect(req.suppress_always_allow_rule).toBeUndefined();
  });

  test('suppressAlwaysAllow removes suggestions and marks the request', async () => {
    const { requestPermission } = require('../src/services/toolCalling');
    const onControlRequest = jest.fn(async () => true);
    await requestPermission('bash', { command: 'npm test' }, onControlRequest, {
      suppressAlwaysAllow: true,
    });
    const req = onControlRequest.mock.calls[0][0].request;
    expect(req.permission_suggestions).toBeUndefined();
    expect(req.suppress_always_allow_rule).toBe(true);
  });

  test('MCP tool payload carries mcp_server.name', async () => {
    const { requestPermission } = require('../src/services/toolCalling');
    const onControlRequest = jest.fn(async () => true);
    await requestPermission('mcp__github__search', {}, onControlRequest);
    const req = onControlRequest.mock.calls[0][0].request;
    expect(req.mcp_server).toEqual({ name: 'github' });
    expect(req.permission_suggestions[0].rules).toEqual([{ toolName: 'mcp__github__search' }]);
  });
});

describe('preflightPermission runPreflight —Ink channel skips classic batch dialog', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
    jest.resetModules();
    jest.clearAllMocks();
  });

  test('with onControlRequest →returns empty sets and never opens the batch dialog', async () => {
    const promptBatch = jest.fn(async () => ({ decision: 'approve-all' }));
    require('../src/services/permissionPromptPort').registerPermissionPrompter({ promptBatch });
    const { runPreflight } = require('../src/services/preflightPermission');
    const res = await runPreflight(
      [{ name: 'writeFile' }, { name: 'shell_command' }],
      { onControlRequest: async () => true },
    );
    expect(res.approved.size).toBe(0);
    expect(res.denied.size).toBe(0);
    expect(promptBatch).not.toHaveBeenCalled();
  });
});

