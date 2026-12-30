'use strict';

/**
 * ErrorBoundary isolation test (Ink render suite): a throwing sidebar only
 * replaces that region; siblings (main content + input) keep rendering, the
 * error lands in the log, and the footer bus reports a component error.
 */

const { Writable } = require('stream');
const { EventEmitter } = require('events');
const React = require('react');
const fs = require('fs');
const os = require('os');
const path = require('path');

const rt = require('../../../../../../terminal/src/cli/tui/inkRuntime');
const VM_MODULES = (process.env.NODE_OPTIONS || '').includes('experimental-vm-modules');
const describeOrSkip = VM_MODULES ? describe : describe.skip;

function fakeStdout(columns = 120, rows = 30) {
  let buffer = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buffer += chunk.toString();
      cb();
    },
  });
  stream.columns = columns;
  stream.rows = rows;
  stream.isTTY = false;
  stream.getBuffer = () => buffer;
  return stream;
}

function fakeStdin() {
  const stream = new EventEmitter();
  stream.isTTY = true;
  stream.setRawMode = () => stream;
  stream.setEncoding = () => stream;
  stream.resume = () => stream;
  stream.pause = () => stream;
  stream.ref = () => {};
  stream.unref = () => {};
  stream.read = () => null;
  return stream;
}

const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');

describeOrSkip('ErrorBoundary — region isolation', () => {
  let ink;
  let ErrorBoundary;
  let tuiErrorLog;

  beforeAll(async () => {
    await rt.loadInk();
    ink = rt.get();
    ErrorBoundary = require('../../../../../../terminal/src/cli/tui/ink-components/ErrorBoundary');
    tuiErrorLog = require('../../../../../../terminal/src/cli/tui/tuiErrorLog');
  });

  test('throwing sidebar becomes one red placeholder; main + input stay alive', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-eb-'));
    const logPath = path.join(dir, 'tui-error.log');
    const prev = process.env.KHY_TUI_ERROR_LOG;
    process.env.KHY_TUI_ERROR_LOG = logPath;
    tuiErrorLog.resetComponentErrors();
    const origError = console.error;
    console.error = () => {};
    const { Box, Text } = rt.get();
    const Throw = () => {
      throw new Error('sidebar exploded');
    };
    const tree = React.createElement(
      Box,
      { flexDirection: 'column' },
      React.createElement(ErrorBoundary, { name: '侧栏' }, React.createElement(Throw)),
      React.createElement(Text, null, 'MAIN_STILL_ALIVE'),
      React.createElement(Text, null, 'INPUT_STILL_ALIVE')
    );
    const stdout = fakeStdout();
    const instance = ink.render(tree, {
      stdout,
      stdin: fakeStdin(),
      exitOnCtrlC: false,
      patchConsole: false,
    });
    try {
      await new Promise((r) => setTimeout(r, 60));
      const frame = stripAnsi(stdout.getBuffer());
      expect(frame).toContain('⚠ 侧栏渲染失败（Enter 查看错误）');
      expect(frame).toContain('MAIN_STILL_ALIVE');
      expect(frame).toContain('INPUT_STILL_ALIVE');
      const log = fs.readFileSync(logPath, 'utf8');
      expect(log).toContain('sidebar exploded');
      expect(log).toContain('侧栏');
    } finally {
      instance.unmount();
      console.error = origError;
      if (prev === undefined) delete process.env.KHY_TUI_ERROR_LOG;
      else process.env.KHY_TUI_ERROR_LOG = prev;
      tuiErrorLog.resetComponentErrors();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('footer shows ⚠ once the error bus has a component error', async () => {
    tuiErrorLog.resetComponentErrors();
    tuiErrorLog.reportComponentError('侧栏', new Error('boom'), 'render');
    const FooterBar = require('../../../../../../terminal/src/cli/tui/ink-components/FooterBar');
    const stdout = fakeStdout();
    const instance = ink.render(
      React.createElement(FooterBar, { model: 'auto', effort: 'medium', permissionMode: 'default' }),
      { stdout, stdin: fakeStdin(), exitOnCtrlC: false, patchConsole: false }
    );
    try {
      await new Promise((r) => setTimeout(r, 40));
      const frame = stripAnsi(stdout.getBuffer());
      expect(frame).toContain('⚠');
    } finally {
      instance.unmount();
      tuiErrorLog.resetComponentErrors();
    }
  });
});
