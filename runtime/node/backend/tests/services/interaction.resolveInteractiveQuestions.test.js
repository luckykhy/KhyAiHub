'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { resolveInteractiveQuestions } = require('../../src/services/tool/loop/interaction');

function questionResult() {
  return [{
    tool: 'AskUserQuestion',
    result: {
      type: 'question',
      questions: [{
        question: 'Which database?',
        header: 'Database',
        options: [{ label: 'postgres' }, { label: 'sqlite' }],
        multiSelect: false,
      }],
    },
  }];
}

test('interactive channel splices answers and settles human-time activity', async () => {
  const rows = questionResult();
  let settled = 0;
  const controller = new AbortController();
  await resolveInteractiveQuestions(rows, {
    env: {},
    originalUserMessage: 'Set up postgres',
    parentAbort: { signal: controller.signal },
    onControlRequest: async () => ({ behavior: 'allow', updatedInput: { answers: { 'Which database?': 'postgres' } } }),
    onSettled: () => { settled += 1; },
  });
  assert.strictEqual(settled, 1);
  assert.strictEqual(rows[0].result._questionResolved, true);
  assert.match(rows[0].result.output, /postgres/);
});

test('interactive deny preserves the legacy decline message', async () => {
  const rows = questionResult();
  await resolveInteractiveQuestions(rows, {
    env: {},
    onControlRequest: async () => ({ behavior: 'deny' }),
  });
  assert.strictEqual(rows[0].result.output, 'User declined to answer the question(s).');
});

test('no-channel strict rewrites the queued stub, strict-off leaves it untouched', async () => {
  const strictRows = questionResult();
  await resolveInteractiveQuestions(strictRows, { env: {} });
  assert.match(strictRows[0].result.output, /No interactive user channel/);

  const legacyRows = questionResult();
  const original = legacyRows[0].result;
  await resolveInteractiveQuestions(legacyRows, { env: { KHY_ASK_NOCHANNEL_STRICT: '0' } });
  assert.strictEqual(legacyRows[0].result, original);
});

test('unattended auto-answer still takes precedence over an interactive channel', async () => {
  const rows = questionResult();
  let called = false;
  await resolveInteractiveQuestions(rows, {
    env: { KHY_UNATTENDED_AUTOANSWER: '1' },
    onControlRequest: async () => { called = true; return null; },
  });
  assert.strictEqual(called, false);
  assert.strictEqual(rows[0].result._autoAnswered, true);
  assert.match(rows[0].result.output, /postgres/);
});
