'use strict';

/**
 * gelabAgentRunner.test.js — deterministic runner-loop contract tests.
 *
 * The model, phone, memory store and clock are all injected fakes. No test
 * contacts a device, invokes a real model, waits on wall-clock time, or writes
 * artifacts.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { createGelabAgentRunner, TERMINAL_STATES } = require('./gelabAgentRunner');
const { resolveGelabConfig } = require('./gelabConfig');
const { redact } = require('./gelabMemoryStore');
const {
  MANAGER_SYSTEM,
  OPERATOR_SYSTEM,
  REFLECTOR_SYSTEM,
} = require('./gelabPrompt');

function frame(frameId) {
  return {
    frameId,
    width: 1200,
    height: 2670,
    png: Buffer.from(`fake-png:${frameId}`),
  };
}

function click(point) {
  return `action: CLICK\nexplain: tap ${point}\npoint: ${point}`;
}

function abortedError() {
  const error = new Error('aborted');
  error.code = 'aborted';
  return error;
}

function take(queue, label) {
  assert.ok(Array.isArray(queue) && queue.length > 0, `missing scripted ${label} response`);
  return queue.shift();
}

function createHarness(options = {}) {
  const scripts = {
    manager: [...(options.manager || [])],
    operator: [...(options.operator || [])],
    reflector: [...(options.reflector || [])],
  };
  const frames = [...(options.frames || [])];
  const calls = { manager: [], operator: [], reflector: [] };
  const counts = { manager: 0, operator: 0, reflector: 0, captures: 0, executions: 0 };
  const events = [];
  const notes = [];
  const experience = [];
  const executions = [];
  const sleeps = [];
  const controls = {};
  let now = 1000;

  const config = resolveGelabConfig({
    KHY_GELAB_MAX_STEPS: '10',
    KHY_GELAB_IDLE_TIMEOUT_MS: '100000',
    ...(options.config || {}),
  });

  const screenSource = {
    serial: 'fake-serial',
    async listApps() {
      return [{ package: 'com.android.settings', label: 'Settings' }];
    },
    async capture(context) {
      counts.captures += 1;
      const scripted = take(frames, 'screen capture');
      const value = typeof scripted === 'function'
        ? await scripted({ context, controls, counts })
        : scripted;
      if (value instanceof Error) throw value;
      return value;
    },
  };

  const actuator = {
    async execute(plan, context) {
      counts.executions += 1;
      executions.push({ plan, context });
      if (typeof options.execute === 'function') {
        return options.execute({ plan, context, controls, counts });
      }
      return { ok: true };
    },
  };

  const memoryStore = {
    root: path.join(__dirname, '.fake-memory'),
    findRelevantExperience() {
      return experience;
    },
    recordOutcome(value) {
      experience.push(value);
      return value;
    },
    appendNote(taskId, note) {
      notes.push({ taskId, note });
    },
    redact,
  };

  const gateway = {
    async json(prompt, callOptions) {
      const role = callOptions.system === MANAGER_SYSTEM
        ? 'manager'
        : callOptions.system === REFLECTOR_SYSTEM
          ? 'reflector'
          : 'unknown';
      assert.notEqual(role, 'unknown', 'unexpected JSON system prompt');
      counts[role] += 1;
      calls[role].push({ prompt, options: callOptions });
      if (callOptions.signal?.aborted) throw abortedError();
      const scripted = take(scripts[role], `${role} JSON`);
      const value = typeof scripted === 'function'
        ? await scripted({ prompt, options: callOptions, controls, counts })
        : scripted;
      if (value instanceof Error) throw value;
      return { value, text: JSON.stringify(value) };
    },
    async call(prompt, callOptions) {
      assert.equal(callOptions.system, OPERATOR_SYSTEM);
      counts.operator += 1;
      calls.operator.push({ prompt, options: callOptions });
      if (callOptions.signal?.aborted) throw abortedError();
      const scripted = take(scripts.operator, 'operator action');
      const text = typeof scripted === 'function'
        ? await scripted({ prompt, options: callOptions, controls, counts })
        : scripted;
      if (text instanceof Error) throw text;
      return { text, result: { content: text } };
    },
  };

  const runner = createGelabAgentRunner({
    config,
    screenSource,
    actuator,
    memoryStore,
    gateway,
    clock: () => now,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw abortedError();
      sleeps.push(ms);
      now += ms;
    },
    onEvent: (event) => events.push(event),
  });
  controls.runner = runner;

  return {
    runner,
    calls,
    counts,
    controls,
    events,
    notes,
    experience,
    executions,
    sleeps,
    scripts,
    frames,
    run: (task = {}) => runner.runTask({
      taskId: 'gelab-test',
      goal: 'complete the phone task',
      ...task,
    }),
  };
}

function plan(goal = 'open settings') {
  return { state: 'plan', subgoals: [{ id: 's1', goal }] };
}

function progress(overrides = {}) {
  return {
    verdict: 'progress',
    effective: true,
    reason: 'the expected screen is visible',
    next: 'continue',
    noteDelta: '',
    ...overrides,
  };
}

test('runs scripted Manager, Operator and Reflector turns through completion', async () => {
  const harness = createHarness({
    manager: [plan(), { state: 'complete', reason: 'settings opened' }],
    operator: [click('100,200')],
    reflector: [progress({ noteDelta: 'secret observed' })],
    frames: [frame('f1'), frame('f2'), frame('f3')],
  });

  const result = await harness.run();

  assert.equal(result.success, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.summary, 'settings opened');
  assert.equal(result.steps.length, 1);
  assert.deepEqual(
    {
      executed: result.steps[0].executed,
      effective: result.steps[0].effective,
      frameChanged: result.steps[0].frameChanged,
      verdict: result.steps[0].verdict,
    },
    { executed: true, effective: true, frameChanged: true, verdict: 'progress' },
  );
  assert.equal(harness.counts.manager, 2);
  assert.equal(harness.counts.operator, 1);
  assert.equal(harness.counts.reflector, 1);
  assert.equal(harness.counts.captures, 3);
  assert.equal(harness.executions.length, 1);
  assert.deepEqual(harness.executions[0].plan.steps[0].args, {
    argv: ['input', 'tap', '120', '534'],
  });
  assert.equal(harness.executions[0].context.goal, 'complete the phone task');
  assert.equal(harness.executions[0].context.intent, 'tap 100,200');
  assert.deepEqual(harness.experience, [{
    goal: 'complete the phone task', app: undefined, summary: 'settings opened', success: true,
  }]);
  assert.ok(harness.notes.some(({ note }) => note.type === 'note' && /\[REDACTED\]/.test(note.text)));
  assert.ok(harness.notes.some(({ note }) => note.type === undefined && note.effective === true));
  assert.deepEqual(
    harness.events.map((event) => event.type),
    ['status', 'frame', 'plan', 'action', 'reflection', 'frame', 'finished'],
  );
  assert.equal(harness.events.at(-1).state, 'completed');
  assert.equal(harness.runner.getStatus('gelab-test').state, 'completed');
});

test('authorization denial stops the run in waiting_user without reflection', async () => {
  const harness = createHarness({
    manager: [plan()],
    operator: [click('500,500')],
    frames: [frame('f1')],
    execute: async () => ({
      ok: false,
      code: 'authorization_denied',
      error: 'user approval is required',
    }),
  });

  const result = await harness.run();

  assert.equal(result.success, false);
  assert.equal(result.status, 'waiting_user');
  assert.equal(result.summary, 'user approval is required');
  assert.deepEqual(result.steps, []);
  assert.equal(harness.counts.captures, 1);
  assert.equal(harness.counts.executions, 1);
  assert.equal(harness.counts.reflector, 0);
  assert.equal(harness.events.at(-1).type, 'finished');
  assert.equal(harness.events.at(-1).state, 'waiting_user');
});

test('retries a malformed action once and executes the corrected action', async () => {
  const harness = createHarness({
    manager: [plan(), { state: 'complete', reason: 'corrected action worked' }],
    operator: [
      'action: CLICK\nexplain: missing coordinates',
      click('300,400'),
    ],
    reflector: [progress()],
    frames: [frame('f1'), frame('f2'), frame('f3')],
  });

  const result = await harness.run();

  assert.equal(result.status, 'completed');
  assert.equal(harness.counts.operator, 2);
  assert.equal(harness.counts.executions, 1);
  assert.doesNotMatch(harness.calls.operator[0].prompt, /上次动作解析失败/);
  assert.match(harness.calls.operator[1].prompt, /上次动作解析失败/);
  assert.match(harness.calls.operator[1].prompt, /missing_field/);
  assert.deepEqual(harness.executions[0].plan.steps[0].args, {
    argv: ['input', 'tap', '360', '1068'],
  });
  assert.equal(result.steps.length, 1);
});

test('terminates at maxSteps with a failed result and bounded step history', async () => {
  const harness = createHarness({
    manager: [plan('first step'), plan('second step')],
    operator: [click('100,100'), click('200,200')],
    reflector: [progress(), progress()],
    frames: [frame('f1'), frame('f2'), frame('f3'), frame('f4')],
  });

  const result = await harness.run({ maxSteps: 2 });

  assert.equal(result.success, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.summary, '已达到最大步数 2，任务未完成');
  assert.equal(result.steps.length, 2);
  assert.equal(harness.counts.manager, 2);
  assert.equal(harness.counts.executions, 2);
  assert.equal(harness.counts.captures, 4);
  assert.equal(harness.events.at(-1).state, 'failed');
  assert.equal(harness.events.at(-1).step, 2);
});

test('cancel(taskId) aborts an active run and records cancelled terminal state', async () => {
  const harness = createHarness({
    manager: [],
    operator: [],
    frames: [
      async ({ controls }) => {
        controls.cancelResult = controls.runner.cancel('cancel-me');
        return frame('f1');
      },
    ],
  });

  const result = await harness.run({ taskId: 'cancel-me' });

  assert.deepEqual(controlsResult(harness), {
    found: true,
    taskId: 'cancel-me',
    cancelling: true,
  });
  assert.equal(result.success, false);
  assert.equal(result.status, 'cancelled');
  assert.equal(result.summary, '任务已取消');
  assert.equal(harness.counts.operator, 0);
  assert.equal(harness.counts.executions, 0);
  assert.equal(harness.counts.captures, 1);
  assert.equal(harness.events.at(-1).state, 'cancelled');
  assert.equal(harness.runner.getStatus('cancel-me').state, 'cancelled');
  assert.ok(TERMINAL_STATES.has(result.status));
});

function controlsResult(harness) {
  return harness.controls.cancelResult;
}

test('an already-aborted external signal cancels before the first capture', async () => {
  const controller = new AbortController();
  controller.abort();
  const harness = createHarness({ manager: [], operator: [], frames: [] });

  const result = await harness.run({ signal: controller.signal });

  assert.equal(result.status, 'cancelled');
  assert.equal(harness.counts.captures, 0);
  assert.equal(harness.counts.manager, 0);
  assert.equal(harness.counts.executions, 0);
  assert.equal(harness.events.at(-1).state, 'cancelled');
});

test('three identical executed actions stop in waiting_user', async () => {
  const harness = createHarness({
    manager: [plan(), plan(), plan()],
    operator: [click('500,500'), click('500,500'), click('500,500')],
    reflector: [
      progress({ reason: 'same action accepted' }),
      progress({ reason: 'same action accepted' }),
      progress({ reason: 'same action accepted' }),
    ],
    frames: [frame('f1'), frame('f2'), frame('f3'), frame('f4'), frame('f5'), frame('f6')],
  });

  const result = await harness.run();

  assert.equal(result.status, 'waiting_user');
  assert.equal(result.summary, 'same action accepted');
  assert.equal(result.steps.length, 3);
  assert.equal(harness.counts.executions, 3);
  assert.equal(harness.counts.manager, 3);
  assert.ok(result.steps.every((step) => step.frameChanged === true));
});

test('three unchanged screens stop in waiting_user even when actions differ', async () => {
  const unchanged = frame('same-frame');
  const harness = createHarness({
    manager: [plan(), plan(), plan()],
    operator: [click('100,100'), click('200,200'), click('300,300')],
    reflector: [
      progress({ verdict: 'stuck', effective: false, reason: 'screen unchanged' }),
      progress({ verdict: 'stuck', effective: false, reason: 'screen unchanged' }),
      progress({ verdict: 'stuck', effective: false, reason: 'screen unchanged' }),
    ],
    frames: [unchanged, unchanged, unchanged, unchanged, unchanged, unchanged],
  });

  const result = await harness.run();

  assert.equal(result.status, 'waiting_user');
  assert.equal(result.summary, 'screen unchanged');
  assert.equal(result.steps.length, 3);
  assert.equal(harness.counts.executions, 3);
  assert.ok(result.steps.every((step) => step.frameChanged === false));
});

test('effective is three-state and becomes null when the post-action capture fails', async () => {
  const harness = createHarness({
    manager: [plan('first'), plan('second'), plan('third'), { state: 'complete', reason: 'all steps observed' }],
    operator: [
      click('100,100'),
      'action: BACK\nexplain: go back',
      'action: HOME\nexplain: go home',
    ],
    reflector: [
      progress({ verdict: 'stuck', effective: false, reason: 'first action regressed' }),
      progress({ reason: 'third action progressed' }),
    ],
    frames: [
      frame('f1'),
      frame('f2'),
      frame('f3'),
      new Error('capture down'),
      frame('f4'),
      frame('f5'),
      frame('f6'),
    ],
  });

  const result = await harness.run();

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.steps.map((step) => step.effective), [false, null, true]);
  assert.deepEqual(result.steps.map((step) => step.frameChanged), [true, null, true]);
  assert.deepEqual(result.steps.map((step) => step.verdict), ['stuck', 'unknown', 'progress']);
  assert.match(result.steps[1].reason, /动作后截图失败：capture down/);
  assert.equal(harness.counts.reflector, 2);
  assert.equal(harness.counts.captures, 7);
  assert.equal(harness.counts.executions, 3);
});

test('repeated-action detection ignores changing explanations', async () => {
  const harness = createHarness({
    manager: [plan(), plan(), plan()],
    operator: [
      'action: CLICK\nexplain: first wording\npoint: 500,500',
      'action: CLICK\nexplain: second wording\npoint: 500,500',
      'action: CLICK\nexplain: third wording\npoint: 500,500',
    ],
    reflector: [progress(), progress(), progress()],
    frames: [frame('f1'), frame('f2'), frame('f3'), frame('f4'), frame('f5'), frame('f6')],
  });

  const result = await harness.run();

  assert.equal(result.status, 'waiting_user');
  assert.equal(result.steps.length, 3);
});

test('WAIT is capped and cannot bypass the idle budget', async () => {
  const harness = createHarness({
    manager: [plan(), { state: 'complete', reason: 'wait completed' }],
    operator: ['action: WAIT\nexplain: wait for load\nvalue: 3600'],
    frames: [frame('f1'), frame('f2')],
  });

  const result = await harness.run();

  assert.equal(result.status, 'completed');
  assert.deepEqual(harness.sleeps, [30000]);
});

test('abort during post-action capture is cancelled even at maxSteps', async () => {
  const harness = createHarness({
    manager: [plan()],
    operator: [click('100,100')],
    frames: [
      frame('f1'),
      async ({ controls }) => {
        controls.runner.cancel('abort-after-action');
        throw abortedError();
      },
    ],
  });

  const result = await harness.run({ taskId: 'abort-after-action', maxSteps: 1 });

  assert.equal(result.status, 'cancelled');
  assert.equal(result.summary, '任务已取消');
  assert.equal(result.steps.length, 0);
});

test('cancel on a terminal task reports already_finished', async () => {
  const harness = createHarness({
    manager: [{ state: 'complete', reason: 'done' }],
    operator: [],
    frames: [frame('f1')],
  });
  await harness.run({ taskId: 'finished-task' });

  assert.deepEqual(harness.runner.cancel('finished-task'), {
    found: true, taskId: 'finished-task', cancelling: false, state: 'completed', message: 'already_finished',
  });
});

test('completed outcomes are reused as advisory experience on the next run', async () => {
  const harness = createHarness({
    manager: [plan(), { state: 'complete', reason: 'settings opened' }, plan(), { state: 'complete', reason: 'done again' }],
    operator: [click('100,100'), click('200,200')],
    reflector: [progress(), progress()],
    frames: [frame('f1'), frame('f2'), frame('f3'), frame('f4'), frame('f5'), frame('f6')],
  });

  await harness.run({ taskId: 'first-run' });
  await harness.run({ taskId: 'second-run' });

  assert.match(harness.calls.manager[2].prompt, /settings opened/);
  assert.equal(harness.experience.length, 2);
});

test('plan progress events redact screen-derived subgoals before emission', async () => {
  const harness = createHarness({
    manager: [plan('password=abc123'), { state: 'complete', reason: 'done' }],
    operator: [click('100,100')],
    reflector: [progress()],
    frames: [frame('f1'), frame('f2'), frame('f3')],
  });

  await harness.run();

  const event = harness.events.find((item) => item.type === 'plan');
  assert.doesNotMatch(JSON.stringify(event), /abc123/);
  assert.match(event.subgoal, /\[REDACTED\]/);
  assert.match(event.subgoals[0].goal, /\[REDACTED\]/);
});

test('TYPE values never appear in persisted steps or notes', async () => {
  const harness = createHarness({
    manager: [plan(), { state: 'complete', reason: 'typed' }],
    operator: ['action: TYPE\nexplain: enter credentials\nvalue: hunter2\npoint: 500,500'],
    reflector: [progress({ noteDelta: 'otp 123456' })],
    frames: [frame('f1'), frame('f2'), frame('f3')],
  });

  const result = await harness.run();
  const persisted = JSON.stringify({ steps: result.steps, notes: harness.notes });

  assert.equal(result.status, 'completed');
  assert.doesNotMatch(persisted, /hunter2/);
  assert.match(persisted, /\[REDACTED\]|\[OTP\]/);
});

test('long notes are truncated before entering later prompts', async () => {
  const harness = createHarness({
    manager: [plan(), { state: 'complete', reason: 'done' }],
    operator: [click('100,100')],
    reflector: [progress({ noteDelta: 'x'.repeat(5000) })],
    frames: [frame('f1'), frame('f2'), frame('f3')],
  });

  const result = await harness.run();

  assert.equal(result.notes[0].length, 2000);
  assert.ok(harness.calls.manager[1].prompt.length < 30000);
});

test('prompt compaction truncates an oversized newest note instead of dropping all notes', async () => {
  const harness = createHarness({
    config: { KHY_GELAB_HISTORY_CHARS: '1000', KHY_GELAB_NOTE_CHARS: '2000' },
    manager: [plan(), { state: 'complete', reason: 'done' }],
    operator: [click('100,100')],
    reflector: [progress({ noteDelta: 'x'.repeat(5000) })],
    frames: [frame('f1'), frame('f2'), frame('f3')],
  });

  await harness.run();

  const managerPrompt = harness.calls.manager[1].prompt;
  assert.match(managerPrompt, /笔记：x+/);
  assert.ok(managerPrompt.length < 10000);
});

function isWithin(parent, candidate) {
  const relative = path.relative(parent, candidate);
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  );
}

function listJavaScriptFiles(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return listJavaScriptFiles(absolute);
    if (!entry.isFile() || !entry.name.endsWith('.js') || entry.name.endsWith('.test.js')) return [];
    return [absolute];
  });
}

test('gelab production modules do not import D1 services', () => {
  const servicesRoot = path.resolve(__dirname, '../../../..');
  const domainRoot = path.join(servicesRoot, 'domain');
  const files = listJavaScriptFiles(__dirname);
  const violations = [];

  assert.ok(files.includes(path.join(__dirname, 'gelabAgentRunner.js')));

  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    const specifiers = [];
    for (const pattern of [
      /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
      /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
      /\b(?:import|export)\s+(?:[^;\n]*?\s+from\s+)?(['"])([^'"]+)\1/g,
    ]) {
      for (const match of source.matchAll(pattern)) specifiers.push(match[2]);
    }
    for (const specifier of specifiers) {
      if (!specifier.startsWith('.')) continue;
      const target = path.resolve(path.dirname(file), specifier);
      if (isWithin(servicesRoot, target) && !isWithin(domainRoot, target)) {
        violations.push(`${path.relative(__dirname, file)} -> ${specifier}`);
      }
    }
  }

  assert.deepEqual(violations, []);
});
