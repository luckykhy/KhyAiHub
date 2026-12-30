'use strict';

/**
 * tuiStdoutProxy 测试 — 唯一一次 createTuiStdout 调用之后的写管线:
 *   clearNormalizer → frameEraseLedger → sidebar rail → inkWriteGate.
 *
 * 台账本身的行为由 utils/terminal/frameEraseLedger.test.js 覆盖;这里只证明
 * Proxy 把「上一帧实际视觉行数」真正送进了 ink 的下一块擦除,并保持非帧写直通。
 *
 * Run: `node --test src/cli/tui/tuiStdoutProxy.test.js`
 */

const assert = require('node:assert');
const test = require('node:test');

const { createTuiStdout } = require('./tuiStdoutProxy');

const ESC = '\x1b';
const E = ESC + '[2K';
const U = ESC + '[1A';
const G = ESC + '[G';

function eraseLines(n) {
  let out = '';
  for (let i = 0; i < n; i++) out += E + (i < n - 1 ? U : '');
  return out + G;
}

function makeProxy(cols = 80) {
  const writes = [];
  const target = { write(chunk) { writes.push(String(chunk)); return true; } };
  const state = { gateCalls: 0, inGate: false };
  const deps = {
    clearNormalizer: { write: (c) => c, flush: () => '' },
    // normalizeFrameErase is only used when the ledger gate is off.
    scrollbackPreserve: { normalizeFrameErase: (c) => c },
    sidebarRail: { clearBytes: () => '', paintBytes: () => '' },
    inkWriteGate: {
      runInkWrite(fn) {
        state.gateCalls += 1;
        state.inGate = true;
        try {
          return fn();
        } finally {
          state.inGate = false;
        }
      },
    },
  };
  const prev = process.stdout.columns;
  Object.defineProperty(process.stdout, 'columns', {
    value: cols,
    configurable: true,
    writable: true,
  });
  const proxy = createTuiStdout(target, deps);
  const restore = () => {
    Object.defineProperty(process.stdout, 'columns', {
      value: prev,
      configurable: true,
      writable: true,
    });
  };
  return { proxy, writes, state, restore };
}

test('等高帧: 正确前缀原样写入,且始终在 ink 写闸内', () => {
  const h = makeProxy(80);
  try {
    const frame = '  Khy · top\nx\n';
    h.proxy.write(frame);
    assert.strictEqual(h.writes[0], frame);
    const next = eraseLines(3) + frame;
    h.proxy.write(next);
    assert.strictEqual(h.writes[1], next);
    assert.strictEqual(h.state.gateCalls, 2);
    assert.strictEqual(h.state.inGate, false);
  } finally {
    h.restore();
  }
});

test('软换行帧: 下一块 eraseLines 补到实际视觉行', () => {
  const h = makeProxy(80);
  try {
    const long = 'A'.repeat(81); // 80 列终端 → 2 视觉行
    const frame = '  Khy · top\n' + long + '\n';
    h.proxy.write(frame);
    h.proxy.write(eraseLines(3) + frame);
    const out = h.writes[1];
    assert.strictEqual((out.match(/\x1b\[2K/g) || []).length, 4);
    assert.strictEqual((out.match(/\x1b\[1A/g) || []).length, 3);
  } finally {
    h.restore();
  }
});

test('erase-only + static + live payload: 静态写不参与台账', () => {
  const h = makeProxy(80);
  try {
    h.proxy.write('  Khy · top\nx\n');
    h.proxy.write(eraseLines(2)); // ink log.clear, 少一行
    assert.strictEqual((h.writes[1].match(/\x1b\[2K/g) || []).length, 3);
    h.proxy.write('BANNER\n');
    assert.strictEqual(h.writes[2], 'BANNER\n');
    h.proxy.write('  Khy · top\ny\n');
    assert.strictEqual(h.writes[3], '  Khy · top\ny\n');
  } finally {
    h.restore();
  }
});

test('非帧写原样透传', () => {
  const h = makeProxy(80);
  try {
    h.proxy.write('\x1b[?1003h');
    assert.strictEqual(h.writes[0], '\x1b[?1003h');
  } finally {
    h.restore();
  }
});
