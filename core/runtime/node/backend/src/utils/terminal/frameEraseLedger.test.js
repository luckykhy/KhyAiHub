'use strict';

/**
 * frameEraseLedger 测试 — 帧擦除台账（KHY_FRAME_ERASE_LEDGER，默认开）。
 *
 * 覆盖四类真实写入形状:
 *   1. 等高帧: Ink 的 count 已正确,台账不得多擦;
 *   2. 软换行帧: 实际视觉行 > 逻辑行,台账把 count 补足;
 *   3. 变矮帧: 旧实现会按差值多擦,台账必须原样放行;
 *   4. fullscreen 直写(log.sync 记账比实际多一行): 下一帧擦除按实际视觉行重写。
 * 另覆盖 erase-only(ink log.clear / <Static> 提交前)/ static 不误记 / 门控回退。
 *
 * Run: `node --test src/utils/terminal/frameEraseLedger.test.js`
 */

const assert = require('node:assert');
const test = require('node:test');

const sp = require('./frameEraseLedger');

const ESC = '\x1b';
const E = ESC + '[2K';
const U = ESC + '[1A';
const G = ESC + '[G';
const CLEAR_FIXED = ESC + '[H' + ESC + '[J';

// 与 ansi-escapes eraseLines(n) 同形。
function eraseLines(n) {
  let out = '';
  for (let i = 0; i < n; i++) {
    out += E + (i < n - 1 ? U : '');
  }
  return out + G;
}

// 纯文本宽度替身（台账只关心注入函数的结果）。
const w = (s) => String(s == null ? '' : s).length;

function ledger(cols, env) {
  return sp.createFrameEraseLedger({
    env: env || {},
    getColumns: () => cols,
    measureWidth: w,
  });
}

function count(seq, token) {
  return (seq.split(token).length - 1);
}

test('等高帧: 台账不改正确的前缀', () => {
  const l = ledger(20);
  const frame = '  Khy · top\nx\n'; // 2 visible + trailing newline
  l.write(frame); // first frame
  const next = eraseLines(3) + frame; // Ink: logical 2 + 1
  assert.strictEqual(l.write(next), next);
  assert.strictEqual(count(l.write(next), E), 3);
});

test('软换行帧: 擦除数补到实际视觉行', () => {
  const l = ledger(20);
  // 第二行 21 列 → 2 视觉行;第一行 1 行;合计 3 visible + newline。
  const frame = '  Khy · top\nABCDEFGHIJKLMNOPQRSTU\n';
  l.write(frame);
  const inkCount = 3; // 2 logical + trailing newline
  const next = eraseLines(inkCount) + frame;
  const out = l.write(next);
  assert.strictEqual(count(out, E), 4);
  assert.strictEqual(count(out, U), 3);
});

test('变矮帧: 不补额外上移(旧实现的静态区误擦)', () => {
  const l = ledger(20);
  const prev = '  Khy · top\nl1\nl2\nl3\nl4\n'; // 5 visible + newline
  l.write(prev);
  const shrunk = '  Khy · top\nl1\n';
  const next = eraseLines(6) + shrunk; // Ink 已按上一帧 5+1 记
  assert.strictEqual(l.write(next), next);
});

test('fullscreen 直写(无尾换行): 下一帧擦除按实际视觉行重写', () => {
  const l = ledger(20);
  // fullscreen 帧: clear + 4 行(无尾换行)。
  l.write(CLEAR_FIXED + '  Khy · top\nl1\nl2\nl3');
  assert.strictEqual(l._state().rows, 4);
  assert.strictEqual(l._state().endedWithNewline, false);
  // Ink 的 log.sync 收到 output+'\n' → 下一标准帧 count=5(多一行)。
  const next = eraseLines(5) + '  Khy · top\nl1\n';
  const out = l.write(next);
  assert.strictEqual(count(out, E), 4);
});

test('erase-only + static + live payload: static 不误记', () => {
  const l = ledger(20);
  l.write('  Khy · top\nx\n'); // prev rows 2, newline
  const eraseOnly = eraseLines(2); // Ink log.clear, count 2 < 2+1
  const out = l.write(eraseOnly);
  assert.strictEqual(count(out, E), 3); // rewritten to prev 2 + 1
  l.write('BANNER\n'); // static: no erase, no Topbar
  assert.strictEqual(l._state().rows, 2);
  l.write('  Khy · top\ny\n'); // live payload after clear
  assert.strictEqual(l._state().rows, 2);
  const next = eraseLines(3) + '  Khy · top\ny\n';
  assert.strictEqual(l.write(next), next);
});

test('非帧块 / Buffer / 门控关: 原样返回', () => {
  const l = ledger(10);
  assert.strictEqual(l.write('\x1b[?1003h'), '\x1b[?1003h');
  assert.strictEqual(l.write('plain text'), 'plain text');
  const buf = Buffer.from('x');
  assert.strictEqual(l.write(buf), buf);
  const off = ledger(10, { KHY_FRAME_ERASE_LEDGER: '0' });
  const frame = '  Khy · top\nx\n';
  off.write(frame);
  const next = eraseLines(3) + frame;
  assert.strictEqual(off.write(next), next);
});
