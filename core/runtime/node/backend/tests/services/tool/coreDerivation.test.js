'use strict';

/**
 * coreDerivation.test.js — 「受治理派生」的单测。
 *
 * 锁死的契约：
 *   ① **两级同源**：Tier A 必须只由仓库自己已声明的语义构成（toolSearch / alwaysLoad /
 *      META_TOOLS / 守卫耦合名），不许引入新的排序键——三个被驳倒的设计共同死因就是
 *      发明了不存在的"必要性"信号。
 *   ② **确定性**：同 Map 重复 + 反向插入序，逐字节相同。
 *   ③ **规范化孪生只收一个**：收超过一个会让"哪个名字上线"退化成 readdirSync 顺序。
 *   ④ **矛盾要报出来**：Tier A 里同时声明 shouldDefer 的必须进 contradictions，不许静默保留。
 *   ⑤ **人工尾部是人工**：H = atomic \ Tier A，且保持 profile 声明序（diff 稳定）。
 *
 * 背景（为什么形态是"受治理"而不是一个算法）：2026-11-25 三个范式各设计过选集算法并各自
 * 实现到 live registry 上，三个全被驳倒。共同根因是这个仓里没有可计算的"必要性"信号——
 * 使用遥metry 不是运行时输入、risk 与常驻性负相关、category 分不出常用与领域。详见
 * coreDerivation.js 头部注释。
 */

const test = require('node:test');
const assert = require('node:assert');

const path = require('path');
// 本文件在 tests/services/tool/ 下，上三级才是 backend 根
const BACKEND = path.join(__dirname, '..', '..', '..');
const CD = require(path.join(BACKEND, 'src/services/tool/coreDerivation'));
const reg = require(path.join(BACKEND, 'src/tools/index'));
const TTC = require(path.join(BACKEND, 'src/services/tool/toolTierCatalog'));
const { GUARD_COUPLED_NAMES } = require(path.join(BACKEND, 'src/services/tool/guardCoupledTools'));
const { getProfileTools } = require(path.join(BACKEND, 'src/tools/toolProfile'));

if (reg.loadTools) reg.loadTools();
const MAP = reg.getAll();
const D = CD.deriveAlwaysOnCore(MAP, { env: {} });

test('派生可用，且 names = Tier A ∪ H', () => {
  assert.strictEqual(D.enabled, true);
  assert.deepStrictEqual([...D.names].sort(), [...new Set([...D.tierA, ...D.tail])].sort());
});

test('Tier A 只由仓库已声明的语义构成', () => {
  // 逐个核对 Tier A 的每个成员都能追溯到一个既有声明，而不是新发明的排序键。
  //
  // 注意必须**归一化后**比对：`addTierA` 会取规范化组的规范名（字典序最小的原始名），
  // 所以 Tier A 成员的原始名可能与声明名大小写不同——META_TOOLS 里写的是 `powershell`，
  // 进 Tier A 的是 `PowerShell`。这不是新发明，是同一个能力的规范代表。
  const norm = (n) =>
    String(n || '')
      .trim()
      .toLowerCase()
      .replace(/_/g, '');
  const alwaysLoad = new Set([...MAP.entries()].filter(([, t]) => t.alwaysLoad).map(([n]) => n));
  const alwaysLoadNorms = new Set([...alwaysLoad].map(norm));
  const metaNorms = new Set(TTC.META_TOOLS.map(norm));
  const guardNorms = new Set(GUARD_COUPLED_NAMES.map(norm));

  for (const n of D.tierA) {
    const k = norm(n);
    const why =
      k === 'toolsearch'
        ? 'escape-hatch'
        : alwaysLoadNorms.has(k)
          ? 'alwaysLoad'
          : metaNorms.has(k)
            ? 'META_TOOLS'
            : guardNorms.has(k)
              ? 'guard-coupled'
              : null;
    assert.ok(why, `Tier A 成员 ${n} 没有任何既有声明支撑 —— 这是新的排序键，正是被驳倒的东西`);
  }
});

test('toolSearch 与全部 alwaysLoad 工具必在 Tier A', () => {
  assert.ok(D.tierA.includes('toolSearch'), 'toolSearch 是端点无关的逃生舱，必须常驻');
  for (const [n, t] of MAP) {
    if (t && t.alwaysLoad) {
      assert.ok(D.tierA.includes(n), `alwaysLoad 工具 ${n} 必须在 Tier A`);
    }
  }
});

test('规范化孪生组在派生集里不超过一个成员（否则 wire 名取决于 readdirSync 序）', () => {
  const norm = (n) =>
    String(n || '')
      .trim()
      .toLowerCase()
      .replace(/_/g, '');
  const byNorm = new Map();
  for (const [n] of MAP) {
    const k = norm(n);
    if (!k) continue;
    if (!byNorm.has(k)) byNorm.set(k, new Set());
    byNorm.get(k).add(n);
  }
  const core = new Set(D.names);
  let checked = 0;
  for (const [, group] of byNorm) {
    if (group.size < 2) continue;
    checked++;
    const inside = [...group].filter((n) => core.has(n));
    assert.ok(inside.length <= 1, `撞名组 ${[...group].join('/')} 收了 ${inside.length} 个`);
  }
  assert.ok(checked > 0, '本仓应存在多成员撞名组，否则这条测试是空转的');
});

test('确定性：同 Map 20 次 + 反向插入序，逐字节相同', () => {
  const first = JSON.stringify(D.names);
  for (let i = 0; i < 20; i++) {
    assert.strictEqual(JSON.stringify(CD.deriveAlwaysOnCore(MAP, { env: {} }).names), first);
  }
  const reversed = new Map([...MAP.entries()].reverse());
  assert.strictEqual(JSON.stringify(CD.deriveAlwaysOnCore(reversed, { env: {} }).names), first);
});

test('memo 以 Map 身份为键：注册表一变（新 Map）自动重算', () => {
  const a = CD.tierASet(MAP);
  assert.ok(a instanceof Set);
  // 同一个 Map → 同一个 Set 实例（memo 命中）
  assert.strictEqual(CD.tierASet(MAP), a);
  // 换一个 Map 身份 → 重算出等价内容
  const copy = new Map(MAP);
  const b = CD.tierASet(copy);
  assert.ok(b instanceof Set);
  assert.deepStrictEqual([...b].sort(), [...a].sort());
});

test('矛盾报告：Tier A 里同时声明 shouldDefer 的必须被列出，不许静默保留', () => {
  const flagged = new Set(D.contradictions.map((c) => c.name));
  let expected = 0;
  for (const n of D.tierA) {
    const t = MAP.get(n);
    if (t && t.shouldDefer && !t.alwaysLoad) {
      expected++;
      assert.ok(flagged.has(n), `${n} 同时声明 shouldDefer 却没进矛盾报告`);
    }
  }
  assert.strictEqual(D.contradictions.length, expected, '矛盾报告数量与实测不符');
});

test('人工尾部 = atomic \ Tier A，且保持 profile 声明序', () => {
  const atomic = getProfileTools('atomic');
  const tierASet = new Set(D.tierA);
  const norm = (n) =>
    String(n || '')
      .trim()
      .toLowerCase()
      .replace(/_/g, '');
  const tierANorms = new Set([...tierASet].map(norm));
  const expected = atomic.filter((n) => !tierASet.has(n) && !tierANorms.has(norm(n)));
  // 尾部应是期望集合的子集（孪生名会被去掉，属正常）
  for (const n of D.tail) {
    assert.ok(expected.includes(n), `尾部成员 ${n} 不在 atomic\\TierA 里`);
  }
  // 声明序稳定：尾部在 atomic 里的相对次序必须保持（diff 稳定）
  const idxInAtomic = D.tail.map((n) => atomic.indexOf(n));
  for (let i = 1; i < idxInAtomic.length; i++) {
    assert.ok(
      idxInAtomic[i] > idxInAtomic[i - 1],
      '尾部次序与 profile 声明序不一致 —— 会让每次改动都产生无意义 diff'
    );
  }
});

test('坏输入 → EMPTY，绝不抛', () => {
  assert.doesNotThrow(() => CD.deriveAlwaysOnCore(null));
  assert.doesNotThrow(() => CD.deriveAlwaysOnCore(undefined));
  assert.doesNotThrow(() => CD.deriveAlwaysOnCore({}));
  assert.strictEqual(CD.deriveAlwaysOnCore(null, { env: {} }).enabled, false);
  assert.strictEqual(CD.tierASet(null), null);
  assert.strictEqual(CD.tierASet({}), null);
});

test('派生集是注册表名的子集（不改名、不造合成名）', () => {
  for (const n of D.names) {
    assert.ok(MAP.has(n), `派生集里的 ${n} 不是注册表名`);
  }
});
