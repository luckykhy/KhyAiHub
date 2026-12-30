'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { CAPABILITY_KEYS, detectCapabilities, explainPlainTextMode } = require('../../../../../../terminal/src/cli/capabilities');

const TTY_OUT = { isTTY: true, columns: 120 };
const TTY_IN = { isTTY: true };

test('capability surface is exactly interactive/ansi/wide', () => {
  assert.deepEqual([...CAPABILITY_KEYS], ['interactive', 'ansi', 'wide']);
  const caps = detectCapabilities({ env: {}, stdout: TTY_OUT, stdin: TTY_IN });
  assert.deepEqual(Object.keys(caps).sort(), ['ansi', 'interactive', 'wide']);
});

test('wide interactive terminal enables all three bits', () => {
  const caps = detectCapabilities({ env: { COLUMNS: '120' }, stdout: TTY_OUT, stdin: TTY_IN });
  assert.deepEqual(caps, { interactive: true, ansi: true, wide: true });
});

test('80-column terminal is interactive but not wide', () => {
  const caps = detectCapabilities({
    env: { COLUMNS: '80' },
    stdout: { isTTY: true, columns: 80 },
    stdin: TTY_IN,
  });
  assert.deepEqual(caps, { interactive: true, ansi: true, wide: false });
});

test('redirected stdout collapses interaction and colour', () => {
  const stdout = { isTTY: false, columns: 120 };
  const caps = detectCapabilities({ env: {}, stdout, stdin: { isTTY: false } });
  assert.deepEqual(caps, { interactive: false, ansi: false, wide: true });
  assert.match(explainPlainTextMode({ env: {}, stdout, stdin: { isTTY: false } }), /重定向|管道/);
});

test('narrow terminal (<40 columns) is pure text with a reason', () => {
  const stdout = { isTTY: true, columns: 39 };
  const env = { COLUMNS: '39' };
  const caps = detectCapabilities({ env, stdout, stdin: TTY_IN });
  assert.deepEqual(caps, { interactive: false, ansi: false, wide: false });
  assert.match(explainPlainTextMode({ env, stdout, stdin: TTY_IN }), /39.*40/);
});

test('CI environment disables interactive/ansi even on a TTY', () => {
  const env = { CI: 'true' };
  const caps = detectCapabilities({ env, stdout: TTY_OUT, stdin: TTY_IN });
  assert.deepEqual(caps, { interactive: false, ansi: false, wide: true });
  assert.match(explainPlainTextMode({ env, stdout: TTY_OUT, stdin: TTY_IN }), /CI/);
});

test('KHY_PLAIN=1 forces pure text; KHY_NO_COLOR only drops colour', () => {
  const plainCaps = detectCapabilities({ env: { KHY_PLAIN: '1' }, stdout: TTY_OUT, stdin: TTY_IN });
  assert.deepEqual(plainCaps, { interactive: false, ansi: false, wide: false });
  assert.match(explainPlainTextMode({ env: { KHY_PLAIN: '1' }, stdout: TTY_OUT, stdin: TTY_IN }), /KHY_PLAIN/);

  const noColorCaps = detectCapabilities({ env: { KHY_NO_COLOR: '1' }, stdout: TTY_OUT, stdin: TTY_IN });
  assert.deepEqual(noColorCaps, { interactive: true, ansi: false, wide: true });
  assert.equal(explainPlainTextMode({ env: { KHY_NO_COLOR: '1' }, stdout: TTY_OUT, stdin: TTY_IN }), '');
});

test('full TTY has no plain-text reason', () => {
  assert.equal(explainPlainTextMode({ env: {}, stdout: TTY_OUT, stdin: TTY_IN }), '');
});
