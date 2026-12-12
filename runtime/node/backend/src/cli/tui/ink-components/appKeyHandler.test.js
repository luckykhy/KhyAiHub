'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createAppKeyHandler } = require('./appKeyHandler');

function context(overrides) {
  const values = {
    _sgrHoldRef: { current: { buf: '', timer: null } },
    _mouse: null,
    exitNativePassthrough: () => {},
    modelPicker: false,
    rewindPicker: false,
    rollbackPicker: false,
    formFlow: false,
    khyosOpen: false,
    ...overrides,
  };
  return new Proxy(values, {
    get(target, key) {
      return key in target ? target[key] : false;
    },
  });
}

test('key handler reads render context lazily', () => {
  let reads = 0;
  const handler = createAppKeyHandler(() => {
    reads += 1;
    throw new Error('context read');
  });
  assert.equal(reads, 0);
  assert.throws(() => handler('x', {}), /context read/);
  assert.equal(reads, 1);
});

test('ordinary input reaches the current text input handler', () => {
  const calls = [];
  const handler = createAppKeyHandler(() => context({
    textInput: { onInput: (...args) => calls.push(args) },
  }));
  const key = { ctrl: false };
  handler('a', key);
  assert.deepEqual(calls, [['a', key]]);
});

test('partial SGR input is held and replayed after the timeout', () => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let pending;
  global.setTimeout = (fn, ms) => {
    pending = { fn, ms };
    return 1;
  };
  global.clearTimeout = () => {};
  try {
    const dispatched = [];
    const hold = { current: { buf: '', timer: null } };
    const handler = createAppKeyHandler(() => context({
      _sgrHoldRef: hold,
      _keyDispatch: (...args) => dispatched.push(args),
    }));
    handler('[<', {});
    assert.equal(hold.current.buf, '[<');
    assert.equal(pending.ms, 60);
    assert.deepEqual(dispatched, []);
    pending.fn();
    assert.equal(hold.current.buf, '');
    assert.deepEqual(dispatched, [['[<', {}]]);
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
});
