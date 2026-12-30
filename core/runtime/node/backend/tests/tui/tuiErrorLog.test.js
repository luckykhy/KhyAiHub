'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tuiErrorLog = require('../../../../../../terminal/src/cli/tui/tuiErrorLog');

test('TUI errors are appended to tui-error.log and update the footer bus', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-tui-err-'));
  const logPath = path.join(dir, 'tui-error.log');
  const prev = process.env.KHY_TUI_ERROR_LOG;
  process.env.KHY_TUI_ERROR_LOG = logPath;
  tuiErrorLog.resetComponentErrors();
  try {
    assert.equal(tuiErrorLog.errorLogPath(), logPath);
    tuiErrorLog.reportComponentError('侧栏', new Error('sidebar boom'));
    const records = fs
      .readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(records.length, 1);
    assert.equal(records[0].component, '侧栏');
    assert.equal(records[0].message, 'sidebar boom');
    assert.ok(records[0].ts);
    const snap = tuiErrorLog.getComponentErrorSnapshot();
    assert.equal(snap.count, 1);
    assert.equal(snap.lastComponent, '侧栏');
  } finally {
    if (prev === undefined) delete process.env.KHY_TUI_ERROR_LOG;
    else process.env.KHY_TUI_ERROR_LOG = prev;
    tuiErrorLog.resetComponentErrors();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
