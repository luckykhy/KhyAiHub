'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { eventLogPath, logTuiEvent } = require('./tuiEventLog');

test('logTuiEvent appends a JSON line and never throws', () => {
  const file = path.join(os.tmpdir(), `khy-tui-event-${process.pid}-${Date.now()}.log`);
  try {
    const p = logTuiEvent({ kind: 'residency', detail: '已统计本会话进程' }, file);
    assert.equal(p, file);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const rec = JSON.parse(lines[0]);
    assert.equal(rec.kind, 'residency');
    assert.ok(rec.ts);
  } finally {
    try {
      fs.unlinkSync(file);
    } catch {
      /* ignore */
    }
  }
});

test('eventLogPath defaults under the user data-log directory', () => {
  assert.ok(eventLogPath().endsWith(path.join('.khyquant', 'logs', 'tui-events.log')));
});
