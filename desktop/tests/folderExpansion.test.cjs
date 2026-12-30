'use strict';

// folderExpansion.test.cjs — 分组折叠判定（src/renderer/shared/folderExpansion.ts）
// 的钉住用例。
//
// runner 纪律（见 tests/sidebarProjectClassify.test.cjs 头部）：用 node:test，
// 放在 tests/ 下；被 import 的模块是纯 TS 叶子（零 import），用仓里现成的
// TypeScript 转译加载，不靠正则剥类型注解。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const modPath = join(__dirname, '..', 'src', 'renderer', 'shared', 'folderExpansion.ts');
const src = readFileSync(modPath, 'utf-8');

const ts = require('typescript');
function loadModule() {
  const js = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const module = { exports: {} };
  new Function('exports', 'module', 'require', js)(module.exports, module, require);
  return module.exports;
}

const M = loadModule();

const items = (n) => Array.from({ length: n }, (_, i) => ({ id: `s${i}` }));

// ── 默认可见条数 ─────────────────────────────────────────────────

test('默认折叠：只露前 5 条，其余收起并给出剩余数', () => {
  const r = M.resolveFolderItems({ items: items(9) });
  assert.strictEqual(r.visible.length, 5);
  assert.strictEqual(r.visible[0].id, 's0');
  assert.strictEqual(r.visible[4].id, 's4');
  assert.strictEqual(r.hiddenCount, 4);
  assert.strictEqual(r.canToggle, true);
  assert.strictEqual(r.toggleLabel, '展开更多 (4)');
  assert.strictEqual(r.isExpanded, false);
});

test('默认可见条数是 5（FOLDER_VISIBLE_ITEM_LIMIT）', () => {
  assert.strictEqual(M.FOLDER_VISIBLE_ITEM_LIMIT, 5);
});

test('limit 可调：limit=2 时只露 2 条', () => {
  const r = M.resolveFolderItems({ items: items(5), limit: 2 });
  assert.strictEqual(r.visible.length, 2);
  assert.strictEqual(r.hiddenCount, 3);
});

test('条目数不超过 limit：全展示且没有按钮', () => {
  const r = M.resolveFolderItems({ items: items(5) });
  assert.strictEqual(r.visible.length, 5);
  assert.strictEqual(r.hiddenCount, 0);
  assert.strictEqual(r.canToggle, false);
  assert.strictEqual(r.toggleLabel, '');
});

// ── 展开 / 收起 ───────────────────────────────────────────────────

test('expanded=true：全展示，按钮变「收起」', () => {
  const r = M.resolveFolderItems({ items: items(9), expanded: true });
  assert.strictEqual(r.visible.length, 9);
  assert.strictEqual(r.hiddenCount, 0);
  assert.strictEqual(r.canToggle, true);
  assert.strictEqual(r.toggleLabel, '收起');
  assert.strictEqual(r.isExpanded, true);
});

// ── 搜索态 ───────────────────────────────────────────────────────

test('forceExpand（搜索激活）：全量展示，且不给「收起」按钮', () => {
  const r = M.resolveFolderItems({ items: items(30), forceExpand: true });
  assert.strictEqual(r.visible.length, 30);
  assert.strictEqual(r.hiddenCount, 0);
  assert.strictEqual(r.canToggle, false);
  assert.strictEqual(r.toggleLabel, '');
  assert.strictEqual(r.isExpanded, true);
});

test('搜索态优先于展开态：两者同时为真也只展示匹配到的全部', () => {
  const r = M.resolveFolderItems({ items: items(3), expanded: true, forceExpand: true });
  assert.strictEqual(r.visible.length, 3);
  assert.strictEqual(r.canToggle, false);
});

// ── 选中项可见（红线：不得出现「选中项被折叠消失」）──────────────

test('选中项排在前 N 之外：钉到可见区末尾，不消失', () => {
  const r = M.resolveFolderItems({ items: items(9), pinnedId: 's8' });
  assert.strictEqual(r.visible.length, 6);
  assert.strictEqual(r.visible[5].id, 's8');
  // 钉住一条之后，剩余数要相应减一（否则按钮会骗人）
  assert.strictEqual(r.hiddenCount, 3);
  assert.strictEqual(r.toggleLabel, '展开更多 (3)');
});

test('选中项本来就在前 N 里：不重复出现', () => {
  const r = M.resolveFolderItems({ items: items(9), pinnedId: 's2' });
  assert.strictEqual(r.visible.length, 5);
  assert.strictEqual(r.visible.filter((i) => i.id === 's2').length, 1);
  assert.strictEqual(r.hiddenCount, 4);
});

test('选中项不在本分组里：不做任何钉住', () => {
  const r = M.resolveFolderItems({ items: items(9), pinnedId: 'zzz' });
  assert.strictEqual(r.visible.length, 5);
  assert.strictEqual(r.hiddenCount, 4);
});

// ── 自动展开判据 ─────────────────────────────────────────────────

test('pinnedOutsideLimit：选中项排在可见区之外才算需要展开', () => {
  assert.strictEqual(M.pinnedOutsideLimit(items(9), 5, 's8'), true);
  assert.strictEqual(M.pinnedOutsideLimit(items(9), 5, 's4'), false);
  assert.strictEqual(M.pinnedOutsideLimit(items(9), 5, 'nope'), false);
  assert.strictEqual(M.pinnedOutsideLimit(items(9), 5, null), false);
});

// ── 持久化形状 ───────────────────────────────────────────────────

test('parseExpansionMap：坏输入一律降级为空表', () => {
  assert.deepStrictEqual(M.parseExpansionMap(null), {});
  assert.deepStrictEqual(M.parseExpansionMap(''), {});
  assert.deepStrictEqual(M.parseExpansionMap('{bad json'), {});
  assert.deepStrictEqual(M.parseExpansionMap('[1,2,3]'), {});
  assert.deepStrictEqual(M.parseExpansionMap('"str"'), {});
  assert.deepStrictEqual(M.parseExpansionMap('null'), {});
});

test('parseExpansionMap：只认布尔决定（true 展开 / false 明确收起）', () => {
  const map = M.parseExpansionMap('{"project:D:\\\\a":true,"group:g1":false,"":true,"x":1}');
  assert.deepStrictEqual(map, { 'project:D:\\a': true, 'group:g1': false });
});

test('serializeExpansionMap：true 与 false 都要留住', () => {
  assert.strictEqual(
    M.serializeExpansionMap({ a: true, b: false }),
    '{"a":true,"b":false}',
  );
});

test('展开表往返：parse(serialize(x)) 等于 x', () => {
  const map = { 'project:D:\\Portable\\1-code\\Khyaihub': true };
  assert.deepStrictEqual(M.parseExpansionMap(M.serializeExpansionMap(map)), map);
});
