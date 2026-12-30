const test = require('node:test');
const assert = require('node:assert/strict');
const td = require('../src/services/gateway/tuiDriving');

function fakePty() {
  const handlers = { data: null, written: [] };
  return {
    handlers,
    spawn(cmd, args) {
      return {
        pid: 123,
        write(d) { handlers.written.push(d); },
        onData(cb) { handlers.data = cb; },
        kill(sig) { handlers.killed = sig; },
      };
    },
  };
}

test('start/write/read lines', () => {
  const { handlers, spawn } = fakePty();
  const d = td.createTuiDriver({ spawn });
  d.start('claude', []);
  assert.equal(d.isRunning(), true);
  d.write('hello\n');
  assert.deepEqual(handlers.written, ['hello\n']);
  handlers.data('line1\nline2\npartial');
  assert.deepEqual(d.readLines(), ['line1', 'line2']);
  d.kill();
  assert.equal(d.isRunning(), false);
});

test('no spawn throws', () => {
  const d = td.createTuiDriver({});
  assert.throws(() => d.start('x', []), /no PTY/);
});
