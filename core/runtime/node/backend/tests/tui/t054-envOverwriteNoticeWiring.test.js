'use strict';

/**
 * t054-envOverwriteNoticeWiring.test.js — T-054「三值分裂」收尾（批33）线头②：
 * App.js 把 gatewayModelChoices 留的 onNotice 路由位接进通知区的接线锁。
 *
 * 背景（批32 遗留）：picker 覆写 .env 的告知文案（buildEnvOverwriteNotice）与播报
 * 时机判据（_announceEnvOverwrite）都已落在 leaf，且 leaf 在 Ink TUI 下
 * （KHY_INK_TUI_ACTIVE=1）**故意闭嘴**（直接打印会污染 ink 渲染），把
 * `options.onNotice` 留给调用方路由。但 App.js 的应用路径没传 onNotice →
 * TUI 里 picker 覆写 .env 的告知不显示。
 *
 * 本文件钉的接线（治 T-054 线头②）：
 *   - App.js 的 applyGatewayModelSelection 调用点传 onNotice；
 *   - onNotice 把文案落成 `role:'notice'` 消息（与批30 双标注同一通道同一形态）；
 *   - App.js 只有这一个调用点（不出现第二条绕过 onNotice 的应用路径）。
 *
 * leaf 侧行为（实际覆写才播 / auto 不播 / 门控关不播 / 无 onNotice 时 TUI 闭嘴）
 * 已由 tests/cli/t054-selectionNoticeDual.test.js 块2 钉死；本文件只钉 App.js
 * 这一half的接线，分工不重复。
 *
 * App.js 是 8000 行 React 巨件，测试环境起不来（同 decisionLineHoverRender 头部
 * 说明），故接线用源码形状锁——与 selectionNoticeDual.test.js 的「页脚同源锁」
 * 同一方法论（那条锁的就是 App.js 里的调用点形状）。
 *
 * 可在 jest(describe/test/expect)与 `node --test` 双跑(下方 shim)。
 */

const fs = require('fs');
const path = require('node:path');

/* ── jest-or-node:test shim ─────────────────────────────────────────────── */
let _describe = global.describe;
let _test = global.test || global.it;
let _expect = global.expect;
if (typeof _describe !== 'function' || typeof _expect !== 'function') {
  const nodeTest = require('node:test');
  const assert = require('node:assert');
  _describe = nodeTest.describe;
  _test = nodeTest.test;
  _expect = (actual) => ({
    toBe: (exp) => assert.strictEqual(actual, exp),
    toEqual: (exp) => assert.deepStrictEqual(actual, exp),
    toContain: (sub) => assert.ok(String(actual).includes(sub), `expected to contain: ${sub}`),
    toMatch: (re) => assert.match(String(actual), re),
    toBeTruthy: () => assert.ok(actual),
    toBeGreaterThan: (exp) => assert.ok(actual > exp, `expected > ${exp}, got ${actual}`),
    toBeNull: () => assert.strictEqual(actual, null),
    not: {
      toContain: (sub) => assert.ok(!String(actual).includes(sub), `expected NOT to contain: ${sub}`),
    },
  });
}

const backendRoot = path.resolve(__dirname, '../..');
const APP_SRC = path.join(backendRoot, 'src/cli/tui/ink-components/App.js');

_describe('T-054 收尾②：App.js onNotice 接线（picker 覆写 .env 告知进通知区）', () => {
  const appSrc = fs.readFileSync(APP_SRC, 'utf8');

  _test('App.js 只有一处 applyGatewayModelSelection 调用点（不出现第二条绕过路径）', () => {
    const calls = appSrc.match(/applyGatewayModelSelection\(/g) || [];
    _expect(calls.length).toBe(1);
  });

  _test('调用点传 onNotice：applyGatewayModelSelection(value, { onNotice: … })', () => {
    const callIdx = appSrc.indexOf('await gw.applyGatewayModelSelection(value, {');
    _expect(callIdx).toBeGreaterThan(-1);
    const callSrc = appSrc.slice(callIdx, callIdx + 400);
    _expect(callSrc).toContain('onNotice:');
  });

  _test('onNotice 落成 role:\'notice\' 消息（与批30 双标注同一通道同一形态）', () => {
    const callIdx = appSrc.indexOf('await gw.applyGatewayModelSelection(value, {');
    _expect(callIdx).toBeGreaterThan(-1);
    const callSrc = appSrc.slice(callIdx, callIdx + 400);
    // 同一通道：query.setMessages 推 role:'notice' + timestamp（批30 双标注同款）。
    _expect(callSrc).toMatch(/role:\s*'notice'/);
    _expect(callSrc).toContain('query.setMessages');
    _expect(callSrc).toContain('timestamp: Date.now()');
    // 文案原样透传（String 包裹只治非字符串入参，不改写 leaf 给的文案）。
    _expect(callSrc).toContain('String(msg)');
  });

  _test('接线注释标明治 T-054 哪根线头（可追溯性）', () => {
    _expect(appSrc).toContain('[T-054 收尾]');
  });
});
