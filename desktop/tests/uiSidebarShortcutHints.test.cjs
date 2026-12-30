'use strict';

// uiSidebarShortcutHints.test.cjs — contract test for issue P2-12, updated
// for the 2026-11-26 sidebar IA change:
// WorkspaceSidebar.tsx shows shortcut badges on its two action rows (新建任务
// Ctrl+N / 搜索 Ctrl+K). The four application pages (自动化 / 插件市场 /
// 开发环境 / 模型管理) no longer live in the sidebar — the session list is
// the sidebar's subject — so they carry no sidebar badge at all; 模型管理's
// real binding (openModels → Ctrl+Shift+M) still shows in the window menu,
// which now carries the whole page group.
//
// Real registration (verified, not assumed):
//   · main side has NO accelerator registry at all — src/main/index.ts only
//     carries a comment saying accelerators moved to the renderer;
//   · the single source of truth is src/renderer/shared/keymap.ts
//     (KEY_BINDINGS), consumed by App.tsx's global keydown chain and
//     AppLayout's panel keys; CommandCenter / TitleBar derive their badges
//     from keyLabelFor().
//
// Contract enforced here (pure source scan, no DOM, no TS loader):
//   1. the registry parsed out of keymap.ts is the "real" set — pinned to the
//      known bindings so the parser itself cannot silently rot;
//   2. every shortcut badge the sidebar displays is derived from
//      keyLabelFor('<action>') with that action really registered — no fake
//      keys (honesty red line);
//   3. the sidebar badge set is exactly {newTask, commandCenter};
//   4. badges keep the exact span/class of the original Ctrl+N / Ctrl+K rows
//      (position + font + color parity), so no new visual form is invented;
//   5. no handwritten key string (Ctrl+…, F11, F12, …) survives anywhere in
//      the sidebar outside comments — everything comes from the keymap;
//   6. the sidebar bottom carries a <details> summary that maps over
//      KEY_BINDINGS and renders each binding's label + keys, so the
//      "displayed summary set" equals the "registered set" by construction;
//   7. the four application pages removed from the sidebar stay reachable:
//      each one is declared in both the window menu (TitleBar) and the
//      command palette (CommandCenter).
//
// runner discipline (same as sidebarProjectClassify.test.cjs / keymap's
// siblings): node:test in tests/ so jest.config.js keeps this file out of the
// jest run; never use bare describe/test/expect here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SIDEBAR_PATH = path.join(
  ROOT,
  'src',
  'renderer',
  'components',
  'layout',
  'WorkspaceSidebar.tsx',
);
const KEYMAP_PATH = path.join(ROOT, 'src', 'renderer', 'shared', 'keymap.ts');
const sidebarSrc = fs.readFileSync(SIDEBAR_PATH, 'utf-8');
const keymapSrc = fs.readFileSync(KEYMAP_PATH, 'utf-8');

// ── comment scanner ────────────────────────────────────────────────────────
// Same proven approach as uiSidebarTitleTooltip.test.cjs: byte ranges of
// block / line comments, so prose like "Ctrl+N" inside a comment is never
// scanned as a rendered token.

function commentRanges(src) {
  const ranges = [];
  const re = /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g;
  let m;
  while ((m = re.exec(src)) !== null) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

const SIDEBAR_COMMENTS = commentRanges(sidebarSrc);

function inComment(pos) {
  return SIDEBAR_COMMENTS.some(([from, to]) => pos >= from && pos < to);
}

// Sidebar source with every comment blanked out (length and line breaks
// preserved, so indices stay meaningful). Literal-key scans run on this.
function maskComments(src, ranges) {
  const chars = src.split('');
  for (const [from, to] of ranges) {
    for (let i = from; i < to; i += 1) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  }
  return chars.join('');
}

const masked = maskComments(sidebarSrc, SIDEBAR_COMMENTS);

// ── the real registry: KEY_BINDINGS parsed out of keymap.ts ───────────────

function parseRegistry(src) {
  const map = new Map();
  const re = /\{\s*action:\s*'([a-zA-Z]+)'\s*,\s*keys:\s*'([^']+)'/g;
  let m;
  while ((m = re.exec(src)) !== null) map.set(m[1], m[2]);
  return map;
}

const REGISTRY = parseRegistry(keymapSrc);

// Literal keyLabelFor('<action>') calls rendered by the sidebar (comments
// masked). The bottom summary renders b.keys dynamically and therefore
// contributes no literal call — this set is exactly the nav badges.
function navBadgeActions() {
  const out = [];
  const re = /keyLabelFor\('([a-zA-Z]+)'\)/g;
  let m;
  while ((m = re.exec(masked)) !== null) out.push(m[1]);
  return out;
}

// The <button>…</button> block that renders the given JSX text label.
function buttonBlockContaining(label) {
  const blocks = [];
  const needle = `>${label}<`;
  let from = 0;
  for (;;) {
    const at = masked.indexOf(needle, from);
    if (at < 0) break;
    const open = masked.lastIndexOf('<button', at);
    const close = masked.indexOf('</button>', at);
    if (open >= 0 && close > at) blocks.push(masked.slice(open, close));
    from = at + needle.length;
  }
  return blocks;
}

// ── 1. the parsed registry is the real registration ────────────────────────

test('registry: keymap.ts KEY_BINDINGS parsed with the known real bindings', () => {
  assert.ok(
    REGISTRY.size >= 12,
    `expected the full KEY_BINDINGS table (>= 12 entries), parsed ${REGISTRY.size}`,
  );
  assert.equal(REGISTRY.get('newTask'), 'Ctrl+N');
  assert.equal(REGISTRY.get('commandCenter'), 'Ctrl+K');
  assert.equal(REGISTRY.get('openModels'), 'Ctrl+Shift+M');
  // The three nav entries without any binding must stay unregistered —
  // this is what forbids showing them a badge.
  for (const action of ['openAutomations', 'openPluginMarket', 'openEnvironments']) {
    assert.ok(!REGISTRY.has(action), `${action} 不应出现在快捷键真源表里`);
  }
});

// ── 2/3. nav badges: real, and exactly the three entitled entries ──────────

test('nav badges: every displayed shortcut is really registered (no fake keys)', () => {
  const displayed = navBadgeActions();
  assert.ok(displayed.length > 0, 'sidebar should display at least one shortcut badge');
  for (const action of displayed) {
    assert.ok(
      REGISTRY.has(action),
      `侧栏展示了 keyLabelFor('${action}')，但 keymap 真源表里没有这个动作 —— 假快捷键`,
    );
  }
});

test('nav badges: exactly the two action rows show badges', () => {
  // 新建任务 → newTask / 搜索 → commandCenter. The page group left the
  // sidebar (2026-11-26), so no page entry contributes a badge here — an
  // exact-set assertion, not a subset one.
  assert.deepStrictEqual(
    [...navBadgeActions()].sort(),
    ['commandCenter', 'newTask'],
  );
});

test('page entries removed from the sidebar stay reachable (window menu + command palette)', () => {
  // 侧栏主题是会话列表：四个应用页面入口从侧栏移走。它们必须仍有两条活路
  // —— 窗口菜单（≡）与命令面板（Ctrl+K）各声明一份，否则就成了只有知道
  // URL 才能到达的孤儿页。
  const titleBarSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'renderer', 'components', 'layout', 'TitleBar.tsx'),
    'utf-8',
  );
  const commandCenterSrc = fs.readFileSync(
    path.join(ROOT, 'src', 'renderer', 'components', 'message', 'CommandCenter.tsx'),
    'utf-8',
  );
  for (const label of ['自动化', '插件市场', '开发环境', '模型管理']) {
    assert.ok(
      !masked.includes(`>${label}<`),
      `侧栏不应再渲染「${label}」页面入口（会话列表才是侧栏主题）`,
    );
    assert.ok(
      titleBarSrc.includes(`label: '${label}'`),
      `窗口菜单缺少「${label}」入口 —— 页面会变成不可达`,
    );
    assert.ok(
      commandCenterSrc.includes(`label: '${label}'`),
      `命令面板缺少「${label}」入口 —— 页面会变成不可达`,
    );
  }
});

// ── 4. badge style parity with the original Ctrl+N / Ctrl+K rows ──────────

test('badge parity: nav badges reuse the exact span/class of the pinned rows', () => {
  for (const action of ['newTask', 'commandCenter']) {
    assert.ok(
      masked.includes(`className="text-xs text-foreground-muted">{keyLabelFor('${action}')}`),
      `徽标 span 与既有 Ctrl+N / Ctrl+K 行的 className 不一致：${action}`,
    );
  }
  const badgeCount = masked.split('className="text-xs text-foreground-muted">{keyLabelFor(').length - 1;
  assert.equal(badgeCount, 2, `应有恰好 2 枚行尾徽标（动作区两条），实为 ${badgeCount}`);
});

// ── 5. no handwritten key strings survive outside comments ────────────────

test('no handwritten key strings: every displayed key comes from the keymap', () => {
  for (const [action, keys] of REGISTRY) {
    assert.ok(
      !masked.includes(keys),
      `侧栏里出现了手写键位字符串「${keys}」（${action}）—— 必须改为从 keymap 单一真源派生`,
    );
  }
  // Belt and braces: no Ctrl+… / F11 / F12 literal anywhere outside comments,
  // including inside template literals or attribute values.
  assert.ok(
    !/(?:Ctrl\+|F1[12]\b)/.test(masked),
    '侧栏（注释外）出现了 Ctrl+ / F11 / F12 字面量 —— 键位不允许手写',
  );
});

// ── 6. bottom summary: derived from KEY_BINDINGS, covers the full set ────

test('summary: sidebar bottom renders a <details> block fed by KEY_BINDINGS', () => {
  assert.ok(masked.includes('<details'), '侧栏底部缺少 <details> 快捷键汇总块');
  assert.ok(masked.includes('全局快捷键'), '汇总块缺少「全局快捷键」标题');
  assert.ok(
    masked.includes("import { KEY_BINDINGS, keyLabelFor } from '../../shared/keymap'"),
    '侧栏必须从 shared/keymap.ts 引入 KEY_BINDINGS 与 keyLabelFor',
  );
  const mapAt = masked.indexOf('KEY_BINDINGS.map(');
  assert.ok(mapAt >= 0, '汇总块必须逐条映射 KEY_BINDINGS（单一真源），不得另抄一份列表');
  const body = masked.slice(mapAt, mapAt + 800);
  assert.ok(body.includes('{b.label}'), '汇总行必须渲染 b.label');
  assert.ok(body.includes('{b.keys}'), '汇总行必须渲染 b.keys（键位文案）');
  assert.ok(body.includes('key={b.action}'), '汇总行必须以 b.action 为 key');
});

test('summary: displayed set equals the registered set by construction', () => {
  // The summary maps over the very array the registry parser reads, and each
  // row renders that binding's keys — so the rendered key set is the
  // registered key set: no fakes (nothing outside the table is rendered) and
  // no omissions (every table row is rendered).
  assert.ok(
    /\{\s*KEY_BINDINGS\s*\.map\s*\(/.test(masked),
    '汇总块必须是 {KEY_BINDINGS.map(...)} 形态：展示集合 = 注册集合',
  );
  const body = masked.slice(masked.indexOf('KEY_BINDINGS.map('), masked.indexOf('KEY_BINDINGS.map(') + 800);
  assert.ok(/\{b\.keys\}/.test(body), '汇总的每一行都渲染该绑定自己的 b.keys');
  // Pinned: the summary really is the bottom block (after the nav, before the
  // account footer), so the shortcuts stay discoverable next to the entries.
  const navIdx = masked.indexOf('>新建任务<');
  const detailsIdx = masked.indexOf('<details');
  const accountIdx = masked.indexOf('title="移动端远程控制"');
  assert.ok(navIdx >= 0 && detailsIdx >= 0 && accountIdx >= 0, 'sidebar structure anchors not found');
  assert.ok(navIdx < detailsIdx, '汇总块应位于导航区之后');
  assert.ok(detailsIdx < accountIdx, '汇总块应位于账户区之前（侧栏底部）');
});
