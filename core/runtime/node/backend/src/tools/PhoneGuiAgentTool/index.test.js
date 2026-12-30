'use strict';

/**
 * PhoneGuiAgentTool wiring contract.
 *
 * The D2 gelab services own device/model policy. This suite pins the D1 tool
 * boundary: registration metadata, read-only actions, fail-closed gates and
 * input validation, plus the rule that D2 services must not reach back into D1
 * gateway/tool services.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const TOOL_PATH = path.join(__dirname, 'index.js');
const GELAB_DIR = path.resolve(__dirname, '../../services/domain/network/phone/gelab');
const SERVICES_DIR = path.resolve(__dirname, '../../services');

function isolatedEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('KHY_GELAB_') || key === 'KHY_PHONE_BRIDGE_SERIAL' || key === 'GATEWAY_PREFERRED_MODEL') {
      delete env[key];
    }
  }
  return {
    ...env,
    KHY_GELAB_AGENT_TOOL: '1',
    KHY_GELAB_AGENT: '1',
    ...overrides,
  };
}

function runProbe(overrides, body) {
  const script = [
    "'use strict';",
    'const tool = require(process.argv[1]);',
    'const out = (value) => process.stdout.write((typeof value === "string" ? value : JSON.stringify(value)) + "\\n");',
    body,
  ].join('\n');
  const stdout = execFileSync(process.execPath, ['-e', script, TOOL_PATH], {
    env: isolatedEnv(overrides),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
    windowsHide: true,
  });
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  assert.ok(lines.length > 0, 'child probe must emit one JSON result');
  return JSON.parse(lines[lines.length - 1]);
}

test('enabled export has PhoneGuiAgent metadata and a bounded prompt', () => {
  const shape = runProbe({}, [
    'const Ctor = tool.constructor;',
    'out(JSON.stringify({',
    '  toolName: Ctor.toolName,',
    '  category: Ctor.category,',
    '  risk: Ctor.risk,',
    '  aliases: Ctor.aliases,',
    '  searchHint: Ctor.searchHint,',
    '  shouldDefer: Ctor.shouldDefer,',
    '  maxResultSizeChars: Ctor.maxResultSizeChars,',
    '  prompt: tool.prompt(),',
    '  apiSchema: tool.toAPISchema(),',
    '  activity: tool.getActivityDescription({ action: "status", taskId: "phone-1" }),',
    '}));',
  ].join('\n'));

  assert.equal(shape.toolName, 'PhoneGuiAgent');
  assert.equal(shape.category, 'system');
  assert.equal(shape.risk, 'high');
  assert.deepEqual(shape.aliases, ['phone_gui_agent', 'android_visual_agent', '手机视觉智能体']);
  assert.equal(shape.shouldDefer, true);
  assert.equal(shape.maxResultSizeChars, 20000);
  assert.equal(typeof shape.searchHint, 'string');
  assert.ok(shape.searchHint.trim().length > 0);
  assert.ok(shape.prompt.length > 0 && shape.prompt.length <= 600,
    `prompt length must be 1..600, got ${shape.prompt.length}`);
  assert.match(shape.prompt, /screenshot/i);
  assert.match(shape.prompt, /approval/i);
  assert.match(shape.prompt, /lowercase ASCII/i);
  assert.match(shape.prompt, /XML/i);
  assert.equal(shape.apiSchema.name, 'PhoneGuiAgent');
  assert.equal(shape.apiSchema.description, shape.prompt);
  assert.equal(shape.activity, '手机视觉智能体:status phone-1');
});

test('input schema declares all actions and start constraints', () => {
  const schema = runProbe({}, 'out(JSON.stringify(tool.inputSchema));');

  assert.equal(schema.type, 'object');
  assert.deepEqual(schema.required, ['action']);
  assert.deepEqual(Object.keys(schema.properties).sort(), [
    'action', 'goal', 'maxSteps', 'model', 'saveArtifacts', 'serial', 'taskId',
  ]);
  assert.deepEqual(schema.properties.action.enum, ['plan', 'start', 'status', 'cancel']);
  assert.equal(schema.properties.goal.maxLength, 2000);
  assert.equal(schema.properties.serial.maxLength, 128);
  assert.equal(schema.properties.model.maxLength, 200);
  assert.equal(schema.properties.taskId.maxLength, 128);
  assert.equal(schema.properties.maxSteps.type, 'integer');
  assert.equal(schema.properties.maxSteps.minimum, 1);
  assert.equal(schema.properties.maxSteps.maximum, 200);
  assert.equal(schema.properties.saveArtifacts.type, 'boolean');
});

test('read-only and destructive declarations match action semantics', () => {
  const shape = runProbe({}, [
    'const actions = ["plan", "start", "status", "cancel"];',
    'out(JSON.stringify({',
    '  enabled: tool.isEnabled(),',
    '  concurrencySafe: tool.isConcurrencySafe(),',
    '  interruptBehavior: tool.interruptBehavior,',
    '  actions: Object.fromEntries(actions.map((action) => [action, {',
    '    readOnly: tool.isReadOnly({ action }),',
    '    destructive: tool.isDestructive({ action }),',
    '  }])),',
    '}));',
  ].join('\n'));

  assert.equal(shape.enabled, true);
  assert.equal(shape.concurrencySafe, false);
  assert.equal(shape.interruptBehavior, 'cancel');
  assert.deepEqual(shape.actions.plan, { readOnly: true, destructive: false });
  assert.deepEqual(shape.actions.status, { readOnly: true, destructive: false });
  assert.deepEqual(shape.actions.start, { readOnly: false, destructive: true });
  assert.deepEqual(shape.actions.cancel, { readOnly: false, destructive: true });
});

test('plan and status execute without progress activity or device work', async () => {
  const shape = runProbe({ KHY_GELAB_MAX_STEPS: '37' }, [
    '(async () => {',
    '  const calls = [];',
    '  const context = {',
    '    onProgress: (event) => calls.push(["progress", event]),',
    '    onActivity: (event) => calls.push(["activity", event]),',
    '  };',
    '  const plan = await tool.execute({',
    '    action: "plan", serial: "emulator-5554", model: "vision-test",',
    '  }, context);',
    '  const status = await tool.execute({',
    '    action: "status", taskId: "phone-no-such-task",',
    '    goal: "ignored by status", serial: "emulator-5554",',
    '  }, context);',
    '  out(JSON.stringify({ plan, status, calls }));',
    '})().catch((err) => { console.error(err); process.exitCode = 1; });',
  ].join('\n'));

  assert.equal(shape.plan.success, true);
  assert.equal(shape.plan.action, 'plan');
  assert.equal(shape.plan.serialConfigured, true);
  assert.equal(shape.plan.model, 'vision-test');
  assert.equal(shape.plan.visionMode, 'gateway-auto');
  assert.equal(shape.plan.maxSteps, 37);
  assert.equal(shape.plan.textInput, 'lowercase-ascii-keyevents');
  assert.match(shape.plan.privacy, /截图/);
  assert.equal(shape.status.success, false);
  assert.equal(shape.status.error, '找不到任务');
  assert.equal(shape.status.taskId, 'phone-no-such-task');
  assert.deepEqual(shape.calls, []);
});

test('tool gate off exports only a benign disabled placeholder', () => {
  for (const value of ['0', 'false', 'off', 'no']) {
    const shape = runProbe({ KHY_GELAB_AGENT_TOOL: value }, [
      'out(JSON.stringify({',
      '  keys: Object.keys(tool),',
      '  disabled: tool._khyPhoneGuiAgentDisabled === true,',
      '  hasExecute: typeof tool.execute === "function",',
      '  hasPrompt: typeof tool.prompt === "function",',
      '  hasSchema: Boolean(tool.inputSchema),',
      '}));',
    ].join('\n'));

    assert.equal(shape.disabled, true, `${value} must export the disabled marker`);
    assert.deepEqual(shape.keys, ['_khyPhoneGuiAgentDisabled']);
    assert.equal(shape.hasExecute, false);
    assert.equal(shape.hasPrompt, false);
    assert.equal(shape.hasSchema, false);
  }
});

test('start without a goal fails closed before model or device work', async () => {
  const shape = runProbe({}, [
    '(async () => {',
    '  const missing = await tool.execute({ action: "start", serial: "emulator-5554" });',
    '  const blank = await tool.execute({',
    '    action: "start", goal: "   ", serial: "emulator-5554", model: "not-a-vision-model",',
    '  });',
    '  out(JSON.stringify({ missing, blank }));',
    '})().catch((err) => { console.error(err); process.exitCode = 1; });',
  ].join('\n'));

  assert.equal(shape.missing.success, false);
  assert.equal(shape.missing.error, 'start 需要 goal');
  assert.equal(shape.blank.success, false);
  assert.equal(shape.blank.error, 'start 需要 goal');
});

test('start without an explicit serial fails closed instead of guessing', async () => {
  const shape = runProbe({}, [
    '(async () => {',
    '  const missing = await tool.execute({',
    '    action: "start", goal: "打开设置", model: "not-a-vision-model",',
    '  });',
    '  const blank = await tool.execute({',
    '    action: "start", goal: "打开设置", serial: "   ", model: "not-a-vision-model",',
    '  });',
    '  out(JSON.stringify({ missing, blank }));',
    '})().catch((err) => { console.error(err); process.exitCode = 1; });',
  ].join('\n'));

  assert.equal(shape.missing.success, false);
  assert.match(shape.missing.error, /start 需要显式 serial/);
  assert.match(shape.missing.error, /不会猜测设备/);
  assert.equal(shape.blank.success, false);
  assert.match(shape.blank.error, /start 需要显式 serial/);
});

test('the executing session model wins over global gateway defaults', () => {
  const shape = runProbe({}, [
    'const gateway = { getActiveAdapter: () => ({ activeModel: "active-model" }) };',
    'out({ model: tool.resolveModel(gateway, "auto", { GATEWAY_PREFERRED_MODEL: "global-model" }, "session-model") });',
  ].join('\n'));
  assert.equal(shape.model, 'session-model');
});

test('start launches the runner without awaiting the long task', () => {
  const source = fs.readFileSync(TOOL_PATH, 'utf8');
  assert.match(source, /const runPromise = runner\.runTask\(/);
  assert.doesNotMatch(source, /await runner\.runTask\(/);
  assert.match(source, /status: 'running'/);
  assert.match(source, /runPromise\.then\(/);
  assert.match(source, /rememberRunner\(taskId, \{ runner, owner: ownerKey\(context\) \}\)/);
  assert.match(source, /runnersByTask\.size >= 50/);
  assert.match(source, /if \(activeTask\)/);
  assert.match(source, /taskId 已存在/);
  assert.match(source, /success: result\.cancelling === true/);
  assert.match(source, /createGelabMemoryStore\(\{ owner \}\)/);
  assert.match(source, /createAuthorization\(context, goal, serial\)/);
});

test('internal actions reject bypass grants and require fresh user approval for sensitive intents', async () => {
  const perm = require('../../services/tool/toolCallingPermissions');
  const originalRequest = perm.requestPermission;
  const originalRule = perm.lastPermissionRule;
  const { createAuthorization } = require('./index');
  try {
    perm.requestPermission = async () => 'allow';
    perm.lastPermissionRule = () => 'bypass-mode';
    assert.equal(await createAuthorization({}, 'goal')({ sensitive: false }), 'deny');

    perm.lastPermissionRule = () => 'prior-allow';
    assert.equal(await createAuthorization({}, 'goal', 'serial-1')({ sensitive: false }), 'deny');
    assert.equal(await createAuthorization({}, 'goal', 'serial-1')({ sensitive: true }), 'deny');

    perm.lastPermissionRule = () => 'user-allow';
    assert.equal(await createAuthorization({}, 'goal', 'serial-1')({ sensitive: true }), 'allow');
  } finally {
    perm.requestPermission = originalRequest;
    perm.lastPermissionRule = originalRule;
  }
});

test('D2 gelab modules do not import D1 gateway or tool services', () => {
  const files = fs.readdirSync(GELAB_DIR)
    .filter((name) => name.endsWith('.js') && !name.endsWith('.test.js'))
    .sort();
  assert.ok(files.length > 0, 'gelab production modules must be present');

  const violations = [];
  for (const name of files) {
    const filePath = path.join(GELAB_DIR, name);
    const source = fs.readFileSync(filePath, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    const specifiers = [];
    for (const match of source.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      specifiers.push(match[1]);
    }
    for (const match of source.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      specifiers.push(match[1]);
    }

    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue;
      const resolved = path.resolve(path.dirname(filePath), specifier);
      const relative = path.relative(SERVICES_DIR, resolved);
      const topLevel = relative.split(path.sep)[0].toLowerCase();
      if (topLevel === 'gateway' || topLevel === 'tool') {
        violations.push(`${name} -> ${specifier}`);
      }
    }
  }

  assert.deepEqual(violations, [], `D2 -> D1 service imports found: ${violations.join(', ')}`);
});
