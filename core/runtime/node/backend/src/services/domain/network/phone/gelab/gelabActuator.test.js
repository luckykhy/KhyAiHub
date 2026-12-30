'use strict';

/**
 * Co-located safety tests for the visual-agent actuator. These tests never
 * touch ADB: runStep and authorizeAction are injected observers.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  createGelabActuator,
  isAllowedArgv,
  SENSITIVE_RE,
} = require('./gelabActuator');

function adbStep(argv) {
  return { backend: 'adb', tool: 'shell', args: { argv } };
}

function plan(steps, observation = 'tap the requested control') {
  return { ok: true, observation, steps };
}

const TAP = Object.freeze(['input', 'tap', '100', '200']);

function makeActuator(overrides = {}) {
  const calls = { authorize: [], run: [] };
  const actuator = createGelabActuator({
    authorizeAction: async (request) => {
      calls.authorize.push(request);
      return Object.prototype.hasOwnProperty.call(overrides, 'authorization')
        ? overrides.authorization
        : 'allow';
    },
    runStep: async (step, context) => {
      calls.run.push({ step, context });
      if (overrides.runStep) return overrides.runStep(step, context, calls.run.length);
      return { ok: true, stdout: 'ok' };
    },
  });
  return { actuator, calls };
}

test('requires injected authorization and execution dependencies', () => {
  assert.throws(() => createGelabActuator(), /runStep is required/);
  assert.throws(() => createGelabActuator({ runStep: async () => ({}) }), /authorizeAction is required/);
  assert.throws(() => createGelabActuator({ authorizeAction: async () => 'allow' }), /runStep is required/);
});

test('argv allowlist accepts only exact supported ADB command shapes', () => {
  const accepted = [
    ['input', 'tap', '0', '0'],
    ['input', 'swipe', '10', '20', '30', '40', '300'],
    ['input', 'keyevent', '4'],
    ['monkey', '-p', 'com.example.app', '-c', 'android.intent.category.LAUNCHER', '1'],
  ];
  for (const argv of accepted) assert.equal(isAllowedArgv(argv), true, argv.join(' '));

  const rejected = [
    null,
    'input tap 1 2',
    [],
    ['input', 'tap', '1'],
    ['input', 'tap', '-1', '2'],
    ['input', 'tap', '1.5', '2'],
    ['input', 'tap', '1', '2', '3'],
    ['input', 'swipe', '1', '2', '3', '4'],
    ['input', 'keyevent', 'KEYCODE_BACK'],
    ['monkey', '-p', 'com.example;rm', '-c', 'android.intent.category.LAUNCHER', '1'],
    ['sh', '-c', 'input tap 1 2'],
    ['input', 'tap', '1', '2;id'],
    ['input', 'tap', '1', '2\nid'],
    ['input', 'tap', '1', '2\0id'],
    ['input', 'tap', 1, '2'],
    ['input', 'tap', '', '2'],
  ];
  for (const argv of rejected) assert.equal(isAllowedArgv(argv), false, String(argv));
});

test('rejects an invalid plan before authorization or device side effects', async () => {
  const { actuator, calls } = makeActuator();
  for (const invalid of [null, {}, { ok: false }, { ok: true, steps: null }]) {
    const result = await actuator.execute(invalid);
    assert.equal(result.ok, false);
    assert.equal(result.code, 'invalid_plan');
    assert.equal(result.executed, 0);
    assert.deepEqual(result.results, []);
  }
  assert.equal(calls.authorize.length, 0);
  assert.equal(calls.run.length, 0);
});

test('validates every step before authorizing or executing any step', async () => {
  const { actuator, calls } = makeActuator();
  const invalidSecond = plan([
    adbStep(TAP),
    adbStep(['input', 'tap', '3', '4', ';id']),
  ]);

  const result = await actuator.execute(invalidSecond, { taskId: 'task-1' });

  assert.equal(result.ok, false);
  assert.equal(result.code, 'step_not_allowed');
  assert.equal(result.executed, 0);
  assert.deepEqual(result.results, []);
  assert.match(result.error, /第 2 步/);
  assert.equal(calls.authorize.length, 0, 'an invalid plan must not prompt for authorization');
  assert.equal(calls.run.length, 0, 'an earlier valid step must not run if a later step is invalid');
});

test('rejects non-ADB or non-shell steps before side effects', async () => {
  const { actuator, calls } = makeActuator();
  for (const step of [
    { backend: 'bridge', tool: 'shell', args: { argv: TAP } },
    { backend: 'adb', tool: 'ui_tap', args: { argv: TAP } },
    { backend: 'adb', tool: 'shell', args: {} },
  ]) {
    const result = await actuator.execute(plan([step]));
    assert.equal(result.code, 'step_not_allowed');
  }
  assert.equal(calls.authorize.length, 0);
  assert.equal(calls.run.length, 0);
});

test('requests one authorization for the whole logical action', async () => {
  const { actuator, calls } = makeActuator({ authorization: 'allow-session' });
  const steps = [
    adbStep(TAP),
    adbStep(['input', 'keyevent', '4']),
  ];
  const controller = new AbortController();

  const result = await actuator.execute(plan(steps, 'open then go back'), {
    taskId: 'task-42',
    stepNo: 7,
    goal: 'open the requested screen',
    signal: controller.signal,
  });

  assert.equal(result.ok, true);
  assert.equal(result.executed, 2);
  assert.equal(calls.authorize.length, 1);
  assert.deepEqual(calls.authorize[0], {
    taskId: 'task-42',
    stepNo: 7,
    deviceAction: [TAP, ['input', 'keyevent', '4']],
    description: 'open then go back',
    sensitive: false,
  });
  assert.equal(calls.run.length, 2);
  assert.deepEqual(calls.run.map((entry) => entry.context), [
    { taskId: 'task-42', stepNo: 7, signal: controller.signal },
    { taskId: 'task-42', stepNo: 7, signal: controller.signal },
  ]);
});

test('recognizes sensitive goals and observations for the authorization prompt', async () => {
  const samples = [
    { observation: '确认付款', goal: '' },
    { observation: 'delete the record', goal: '' },
    { observation: 'ordinary navigation', goal: 'submit the password form' },
    { observation: 'send a message', goal: '' },
    { observation: '点击 (600,1200)', goal: 'complete setup', intent: 'confirm payment' },
    { observation: 'tap button', goal: 'complete setup', intent: 'place order' },
  ];
  for (const sample of samples) {
    const { actuator, calls } = makeActuator();
    const result = await actuator.execute(plan([adbStep(TAP)], sample.observation), { goal: sample.goal, intent: sample.intent });
    assert.equal(result.ok, true);
    assert.equal(calls.authorize[0].sensitive, true, JSON.stringify(sample));
    if (sample.intent) {
      assert.equal(calls.authorize[0].intent, sample.intent);
      assert.match(calls.authorize[0].description, new RegExp(sample.intent));
    }
  }
  assert.equal(SENSITIVE_RE.test('open settings'), false);
});

test('denial stops before the first device step', async () => {
  for (const authorization of ['deny', 'deny-session', undefined, null]) {
    const { actuator, calls } = makeActuator({ authorization });
    const result = await actuator.execute(plan([adbStep(TAP)]));
    assert.equal(result.ok, false);
    assert.equal(result.code, 'authorization_denied');
    assert.equal(result.executed, 0);
    assert.deepEqual(result.results, []);
    assert.equal(calls.authorize.length, 1);
    assert.equal(calls.run.length, 0);
  }
});

test('abort cancels a pending authorization without running the device action', async () => {
  const controller = new AbortController();
  const { actuator, calls } = makeActuator({ authorization: () => new Promise(() => {}) });
  const pending = actuator.execute(plan([adbStep(TAP)]), { signal: controller.signal });
  controller.abort();

  await assert.rejects(pending, (error) => error.code === 'aborted');
  assert.equal(calls.run.length, 0);
});

test('accepts all explicit allow decisions', async () => {
  for (const authorization of ['allow', 'allow-session', 'allow-always']) {
    const { actuator, calls } = makeActuator({ authorization });
    const result = await actuator.execute(plan([adbStep(TAP)]));
    assert.equal(result.ok, true, authorization);
    assert.equal(calls.run.length, 1);
  }
});

test('executes steps in order and stops at the first failed device result', async () => {
  const steps = [
    adbStep(TAP),
    adbStep(['input', 'keyevent', '4']),
    adbStep(['input', 'keyevent', '3']),
  ];
  const { actuator, calls } = makeActuator({
    runStep: (_step, _context, runNumber) => runNumber === 2
      ? { ok: false, code: 'adb_timeout', error: 'device timed out' }
      : { ok: true, stdout: `run-${runNumber}` },
  });

  const result = await actuator.execute(plan(steps));

  assert.equal(result.ok, false);
  assert.equal(result.code, 'adb_timeout');
  assert.equal(result.error, 'device timed out');
  assert.equal(result.executed, 2);
  assert.equal(result.results.length, 2);
  assert.deepEqual(calls.run.map((entry) => entry.step), steps.slice(0, 2));
});

test('uses adb_failed when a failed device result omits its code', async () => {
  const { actuator } = makeActuator({ runStep: async () => ({ ok: false, error: 'broken pipe' }) });
  const result = await actuator.execute(plan([adbStep(TAP)]));
  assert.equal(result.ok, false);
  assert.equal(result.code, 'adb_failed');
  assert.equal(result.error, 'broken pipe');
  assert.equal(result.executed, 1);
});

test('an empty action is authorized once but executes no device step', async () => {
  const { actuator, calls } = makeActuator();
  const result = await actuator.execute(plan([]));
  assert.equal(result.ok, true);
  assert.equal(result.executed, 0);
  assert.deepEqual(result.results, []);
  assert.equal(calls.authorize.length, 1);
  assert.deepEqual(calls.authorize[0].deviceAction, []);
  assert.equal(calls.run.length, 0);
});
