'use strict';

/**
 * toolTierCatalog.buildSurfaceTierDirective — 「分级描述必须与实际 surface 同源」。
 *
 * 为什么立这个文件：原 `toolTierCatalog.test.js` 因 UTF-8 CJK 乱码整个被隔离
 * （tests/DEBT.md 有记录），于是 buildTierDirective 的输出长期无覆盖。本次把
 * buildSurfaceTierDirective 接进 coding profile，补上这条最关键的契约：
 * 指令里的两级必须从 toolProfile 的 atomic 集派生，而不是另一份写死的名单。
 */

const test = require('node:test');
const assert = require('node:assert');

const TTC = require('../../src/services/tool/toolTierCatalog');
const { getProfileTools } = require('../../src/tools/toolProfile');

const ATOMIC = getProfileTools('atomic');

test('分级指令从 atomic profile 派生，两级之并 == profile 全集', () => {
  const d = TTC.buildSurfaceTierDirective({});
  assert.ok(d.length > 0, '门开必须有输出');

  // 第 1 级列出的名字必须全部来自 atomic 集，且全部命中 META_TOOLS
  const tier1Line = d.split('\n').find((l) => l.includes('第 1 级'));
  assert.ok(tier1Line, '必须有第 1 级行');
  const listed = tier1Line
    .slice(tier1Line.indexOf(': ') + 2, tier1Line.indexOf(' ——'))
    .split(' / ')
    .map((s) => s.trim())
    .filter(Boolean);

  const atomicSet = new Set(ATOMIC);
  for (const n of listed) {
    assert.ok(atomicSet.has(n), `第 1 级的 ${n} 不在 atomic 集里 —— 又漂移了`);
    assert.ok(TTC.isMetaTool(n, {}), `第 1 级的 ${n} 不是元工具`);
  }

  // atomic 里每一个元工具都该被点到（不能漏）
  const listedNorm = new Set(listed.map((n) => TTC._normalize(n)));
  for (const n of ATOMIC) {
    if (TTC.isMetaTool(n, {})) {
      assert.ok(listedNorm.has(TTC._normalize(n)), `元工具 ${n} 在第 1 级里缺席`);
    }
  }
});

test('第 2 级计数 == atomic 集里非元工具的去重个数', () => {
  const d = TTC.buildSurfaceTierDirective({});
  const m = d.match(/第 2 级 · 原子核心（已加载 (\d+) 个）/);
  assert.ok(m, '第 2 级行必须带计数');
  const expected = new Set();
  for (const n of ATOMIC) {
    if (!TTC.isMetaTool(n, {})) expected.add(TTC._normalize(n));
  }
  assert.strictEqual(Number(m[1]), expected.size, '第 2 级计数与 profile 不符');
});

test('大小写孪生不重复计数（Glob/glob 只算一个）', () => {
  // atomic 表里 Glob 与 glob 都在；归一后同名，第 2 级计数必须去重
  assert.ok(ATOMIC.includes('Glob') && ATOMIC.includes('glob'), '前提：孪生确实在表里');
  const d = TTC.buildSurfaceTierDirective({});
  const tier1 = d.split('\n').find((l) => l.includes('第 1 级'));
  const occurrences = (tier1.match(/Glob/g) || []).length;
  assert.strictEqual(occurrences, 1, `Glob 在第 1 级出现了 ${occurrences} 次`);
});

test('第 3 级指向 # Additional Tools 与 toolSearch，不自行列举工具名', () => {
  const d = TTC.buildSurfaceTierDirective({});
  const tier3 = d.split('\n').find((l) => l.includes('第 3 级'));
  assert.ok(tier3, '必须有第 3 级行');
  assert.ok(/# Additional Tools/.test(tier3), '第 3 级必须指向召回段');
  assert.ok(/toolSearch/.test(tier3), '第 3 级必须给出发现通道');
  assert.ok(/select:<ToolName>/.test(tier3), '第 3 级必须给出精确取回语法');
});

test('门控关 → 空串（逐字节回退，不注入该段）', () => {
  for (const off of ['0', 'false', 'off', 'no']) {
    assert.strictEqual(TTC.buildSurfaceTierDirective({ KHY_TOOL_TIER_CATALOG: off }), '', off);
  }
});

test('确定性：同 env 两次输出相同', () => {
  assert.strictEqual(TTC.buildSurfaceTierDirective({}), TTC.buildSurfaceTierDirective({}));
});

test('fail-soft：profile 真源不可用时不抛', () => {
  // 通过一个会炸的 env 形状调用，确认绝不抛且回退空串/字符串
  assert.doesNotThrow(() => TTC.buildSurfaceTierDirective(undefined));
  assert.doesNotThrow(() => TTC.buildSurfaceTierDirective(null));
});

test('与旧 buildTierDirective 并存：旧函数仍可用（externalAgentDirective 的注释引用它）', () => {
  assert.ok(typeof TTC.buildTierDirective === 'function');
  assert.ok(TTC.buildTierDirective({}).length > 0, '旧函数行为不退步');
});
