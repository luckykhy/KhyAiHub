'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const { runAll, chunkByArgv } = require('./test-summary');

function fakeRun(results) {
  const calls = [];
  const run = (label, file, args) => {
    calls.push({ label, file, args });
    return { out: '', status: 0, spawnError: false, ...(results[label] || {}) };
  };
  return { calls, run };
}

test('Jest failure does not skip TUI or either node:test tree', () => {
  const fake = fakeRun({
    jest: { status: 1, out: 'Test Suites: 1 failed\n' },
    tui: { out: '# tests 1\n# pass 1\n# fail 0\n' },
    'node:test batch 1/1': { out: 'ok 1 - first\nok 2 - second\n' },
  });
  const result = runAll({
    run: fake.run,
    jestArgs: [],
    jestOnly: false,
    scoped: false,
    discover: (dir) => [dir.endsWith('src') ? '/src/example.test.js' : '/tests/example.test.js'],
  });

  assert.deepEqual(fake.calls.map((call) => call.label), ['jest', 'tui', 'node:test batch 1/1']);
  assert.equal(result.failed, true);
  assert.ok(result.summary.some((line) => line.includes('[tui] # pass 1')));
  assert.ok(result.summary.some((line) => line.includes('pass=2 fail=0')));
  assert.ok(fake.calls[2].args.includes('/src/example.test.js'));
  assert.ok(fake.calls[2].args.includes('/tests/example.test.js'));
});

test('all successful runners produce a passing aggregate', () => {
  const fake = fakeRun({
    jest: { out: 'Tests: 1 passed\n' },
    tui: { out: '# fail 0\n' },
    'node:test batch 1/1': { out: 'ok 1 - first\n' },
  });
  const result = runAll({
    run: fake.run,
    jestOnly: false,
    scoped: false,
    discover: () => ['/tests/example.test.js'],
  });
  assert.equal(result.failed, false);
});

test('a node:test runner without verdicts cannot look green', () => {
  const fake = fakeRun({ jest: {}, tui: {}, 'node:test batch 1/1': { out: '' } });
  const result = runAll({
    run: fake.run,
    jestOnly: false,
    scoped: false,
    discover: () => ['/tests/example.test.js'],
  });
  assert.equal(result.failed, true);
  assert.ok(result.summary.some((line) => line.includes('NO RESULT')));
});

test('jest-only mode does not run other runners', () => {
  const fake = fakeRun({ jest: { status: 1 } });
  const result = runAll({ run: fake.run, jestOnly: true, scoped: false });
  assert.deepEqual(fake.calls.map((call) => call.label), ['jest']);
  assert.equal(result.failed, true);
});

test('argv chunking stays within the Windows command-line budget', () => {
  const batches = chunkByArgv(['a'.repeat(9000), 'b'.repeat(9000), 'c'.repeat(100)]);
  assert.equal(batches.length, 2);
  assert.ok(batches.every((batch) => batch.join(' ').length < 16000));
});
