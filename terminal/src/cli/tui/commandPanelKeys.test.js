'use strict';

/**
 * commandPanelKeys 的契约单测 —— 面板的**键盘决策**。
 *
 * 这里钉住的是规格阶段 3 的键盘语义：
 *   ←/→ 与 PageUp/PageDown = 分组跳转（面板没有页）
 *   Enter = 命令名没写全 ⇒ 补全；写全了 ⇒ 执行（写全但高亮不在它身上 ⇒ 执行它自己）
 *   Tab   = 参数提示模式下循环枚举值（菜单不关）
 *   Esc   = 一次关菜单（有过滤词也一样；关闭后 ↑/↓ 回到输入历史）
 *   门控关 ⇒ 决策恒为 null（旧路径逐字节不变）
 *
 * 决策与执行分开：执行要 React 侧的 setText / acceptCompletionItem，纯函数给不了，
 * 所以这里只断言「该干什么」，执行侧由 app-flow.js 在真 App 里端到端验过。
 *
 * 本测试**不加载 ink**（tui/AGENTS.md §0.9.6①）。
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const keys = require('./commandPanelKeys');
const model = require('./commandPanelModel');

/** 造一个首层面板菜单（slash + panelRows）。 */
function panelMenu(overrides = {}) {
  const items = [
    { value: '/model', label: '/model' },
    { value: '/mode', label: '/mode' },
    { value: '/models', label: '/models' },
  ];
  const rows = [
    { type: 'group', header: '模型与通道', groupKey: 'model' },
    { type: 'item', index: 0, cmd: '/model' },
    { type: 'item', index: 1, cmd: '/mode' },
    { type: 'item', index: 2, cmd: '/models' },
  ];
  return Object.assign({ active: true, kind: 'slash', items, panelRows: rows }, overrides);
}

/** 造一个参数提示模式菜单（slash-sub）。 */
function paramMenu(overrides = {}) {
  const items = [
    { value: 'show', label: 'show' },
    { value: 'init', label: 'init' },
    { value: 'paths', label: 'paths' },
  ];
  return Object.assign(
    {
      active: true,
      kind: 'slash-sub',
      items,
      panelRows: items.map((it, i) => ({ type: 'item', index: i, cmd: it.value })),
    },
    overrides
  );
}

const act = (o) => keys.panelKeyAction(Object.assign({ envOverride: { KHY_MENU_PANEL: '1' } }, o));

/* ── 分组跳转 ───────────────────────────────────────────────────────────── */

test('← / → = 分组跳转（不是翻页）', () => {
  assert.deepEqual(act({ menu: panelMenu(), key: { rightArrow: true } }), {
    type: 'jumpGroup',
    dir: 1,
  });
  assert.deepEqual(act({ menu: panelMenu(), key: { leftArrow: true } }), {
    type: 'jumpGroup',
    dir: -1,
  });
});

test('PageUp / PageDown = 整组', () => {
  assert.deepEqual(act({ menu: panelMenu(), key: { pageDown: true } }), {
    type: 'jumpGroup',
    dir: 1,
  });
  assert.deepEqual(act({ menu: panelMenu(), key: { pageUp: true } }), {
    type: 'jumpGroup',
    dir: -1,
  });
});

test('jumpGroup 的落点：相邻组的第一条', () => {
  const rows = [
    { type: 'group', header: 'A', groupKey: 'a' },
    { type: 'item', index: 0, cmd: '/a1' },
    { type: 'group', header: 'B', groupKey: 'b' },
    { type: 'item', index: 1, cmd: '/b1' },
  ];
  assert.equal(model.jumpGroup(rows, 0, 1), 1, '下一组的第一条');
  assert.equal(model.jumpGroup(rows, 1, -1), 0, '上一组的第一条');
  assert.equal(model.jumpGroup(rows, 0, -1), -1, '没有上一组 ⇒ -1（不拦键）');
});

/* ── Enter ──────────────────────────────────────────────────────────────── */

test('Enter：首页（只打了 /）⇒ 执行高亮项', () => {
  const a = act({ menu: panelMenu(), menuValue: '/', key: { return: true }, selectedIndex: 0 });
  assert.equal(a.type, 'execute');
  assert.equal(a.value, null, 'value=null ⇒ 执行高亮项本身');
});

test('Enter：命令名已写全且就是高亮项 ⇒ 执行', () => {
  const a = act({
    menu: panelMenu(),
    menuValue: '/model',
    key: { return: true },
    selectedIndex: 0,
  });
  assert.equal(a.type, 'execute');
  assert.equal(a.value, null);
});

test('Enter：命令名写全但高亮不在它身上 ⇒ 执行它自己', () => {
  const a = act({
    menu: panelMenu(),
    menuValue: '/mode',
    key: { return: true },
    selectedIndex: 0, // 高亮在 /model
  });
  assert.equal(a.type, 'execute');
  assert.equal(a.value, '/mode');
});

test('Enter：命令名没写全 ⇒ 补全（不执行）', () => {
  const a = act({
    menu: panelMenu(),
    menuValue: '/mo',
    key: { return: true },
    selectedIndex: 0,
  });
  assert.equal(a.type, 'complete');
});

test('Enter：带尾随空格的完整命令名 ⇒ 仍算写全（执行）', () => {
  const a = act({
    menu: panelMenu(),
    menuValue: '/model ',
    key: { return: true },
    selectedIndex: 0,
  });
  assert.equal(a.type, 'execute');
});

/* ── Esc ───────────────────────────────────────────────────────────────── */

test('Esc：有过滤词也一次关菜单（关闭后输入保留，↑/↓ 可回溯历史）', () => {
  const a = act({ menu: panelMenu(), menuValue: '/mo', key: { escape: true } });
  assert.equal(a.type, 'close');
});

test('Esc：只有 / ⇒ 关菜单', () => {
  assert.equal(act({ menu: panelMenu(), menuValue: '/', key: { escape: true } }).type, 'close');
  assert.equal(act({ menu: panelMenu(), menuValue: '', key: { escape: true } }).type, 'close');
});

/* ── Tab ───────────────────────────────────────────────────────────────── */

test('Tab：参数提示模式 ⇒ 循环枚举值（菜单不关）', () => {
  const a = act({ menu: paramMenu(), menuValue: '/mode ', key: { tab: true } });
  assert.equal(a.type, 'cycle');
});

test('Tab：首层面板 ⇒ 不接管（落回旧路径的「补全命令名」）', () => {
  assert.equal(act({ menu: panelMenu(), menuValue: '/mo', key: { tab: true } }), null);
});

test('Tab：参数提示模式之外的键不接管（Enter 仍走旧行为=填入取值）', () => {
  assert.equal(act({ menu: paramMenu(), menuValue: '/mode ', key: { return: true } }), null);
  assert.equal(act({ menu: paramMenu(), menuValue: '/mode ', key: { escape: true } }).type, 'close');
});

/* ── 门控与回退 ─────────────────────────────────────────────────────────── */

test('门控关 ⇒ 决策恒为 null（旧路径逐字节不变）', () => {
  const off = { envOverride: { KHY_MENU_PANEL: '0' } };
  for (const key of [{ rightArrow: true }, { return: true }, { escape: true }, { tab: true }]) {
    assert.equal(keys.panelKeyAction(Object.assign({ menu: panelMenu(), key }, off)), null);
  }
});

test('不是面板路（没有 panelRows）⇒ 不接管', () => {
  const plain = { active: true, kind: 'slash', items: [{ value: '/model' }] };
  assert.equal(act({ menu: plain, menuValue: '/mo', key: { return: true } }), null);
});

test('菜单没开 ⇒ 不接管', () => {
  assert.equal(act({ menu: { active: false, items: [] }, key: { return: true } }), null);
});

/* ── 命令名表 ───────────────────────────────────────────────────────────── */

test('isExactCommand：只认命令表里逐字存在的命令名', () => {
  assert.equal(keys.isExactCommand('/model'), true);
  assert.equal(keys.isExactCommand('/mo'), false, '前缀不是命令名');
  assert.equal(keys.isExactCommand('/'), false);
  assert.equal(keys.isExactCommand(''), false);
});
