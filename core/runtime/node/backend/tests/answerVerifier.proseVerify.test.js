'use strict';

/**
 * T-020: 数学自由散文复核(高置信模式有限解析,零假阳性优先)— node:test 套件。
 *
 * 锁定:
 *  ① 正确的线性解声称 → 不报错,并入既有正向确认通道;
 *  ② 错误的线性解声称 → 报证伪,并入既有 VERIFY_MARKER 注记 math 段(不新起段);
 *  ③ 散文里没有可提取方程 / 多变量 / 非线性多解 / 段内歧义 → 一律不动作(零假阳性);
 *  ④ 门控 KHY_MATH_PROSE_VERIFY 默认开;关 → 逐字节回退「只认 khy-check 块」;
 *     KHY_MATH_SOLVE 关 → 散文通道随通道一起关;
 *  ⑤ 与 khy-check 块结果按键去重,同一方程不重复点名;
 *  ⑥ 裸变量防护:声称尾巴("x=5"/"x=5/2")不得被误读为方程(平凡式不碰)。
 *
 * 备注:派工单样例「由 2x+3=7 得 x=5 → 不报错 / 得 x=2 → 报证伪」的预期写反了
 * (2x+3=7 的解是 x=2);本套件按数学事实锁定双向用例(2x-3=7 与 2x+3=7 各一对)。
 */

const test = require('node:test');
const assert = require('node:assert');

const av = require('../src/services/answerVerifier');

const ON = undefined; // 全部门控默认开
const PROSE_OFF = { KHY_MATH_PROSE_VERIFY: '0' };
const SOLVE_OFF = { KHY_MATH_SOLVE: '0' };

// ── ① 正确解:不报错 + 正向确认 ────────────────────────────────────────────────

test('正确线性解 → confirmed 1 条,不进证伪段', () => {
  const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=5。', actions: false, env: ON });
  assert.strictEqual(v.math.ran, true);
  assert.deepStrictEqual(v.math.falsified, []);
  assert.strictEqual(v.math.confirmed.length, 1);
  assert.match(v.math.confirmed[0].eqText, /2x-3=7/);
  assert.match(v.math.confirmed[0].eqText, /x=5/);
});

test('任务书字面样例(数学事实版):2x+3=7 得 x=2 → 确认;x=5 → 证伪', () => {
  const ok = av.verifyAnswer({ answer: '由 2x+3=7 得 x=2。', actions: false, env: ON });
  assert.strictEqual(ok.math.falsified.length, 0);
  assert.strictEqual(ok.math.confirmed.length, 1);

  const bad = av.verifyAnswer({ answer: '由 2x+3=7 得 x=5。', actions: false, env: ON });
  assert.strictEqual(bad.math.falsified.length, 1);
  assert.strictEqual(bad.math.falsified[0].lhs, '13');
  assert.strictEqual(bad.math.falsified[0].rhs, '7');
});

test('正确解 → note 为正向确认(解题复核标记,不新起段)', () => {
  const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=5。', actions: false, env: ON });
  assert.ok(v.note);
  assert.ok(v.note.includes('解题复核'));
  assert.ok(v.note.includes('精确满足'));
  assert.ok(!v.note.includes(av.VERIFY_MARKER));
});

test('隐式乘法/括号:3(x+1)=9 得 x=2 → 确认(求值前补显式 *)', () => {
  const v = av.verifyAnswer({ answer: '由 3(x+1)=9 得 x=2。', actions: false, env: ON });
  assert.strictEqual(v.math.falsified.length, 0);
  assert.strictEqual(v.math.confirmed.length, 1);
});

test('分数解:2x=3 得 x=3/2 → 确认(精确有理数代入)', () => {
  const v = av.verifyAnswer({ answer: '由 2x=3 得 x=3/2。', actions: false, env: ON });
  assert.strictEqual(v.math.confirmed.length, 1);
  assert.match(v.math.confirmed[0].eqText, /x=3\/2/);
});

test('小数解:4x=2 得 x=0.5 → 确认', () => {
  const v = av.verifyAnswer({ answer: '由 4x=2 得 x=0.5。', actions: false, env: ON });
  assert.strictEqual(v.math.confirmed.length, 1);
});

test('负数解:x+3=2 得 x=-1 → 确认', () => {
  const v = av.verifyAnswer({ answer: '由 x+3=2 得 x=-1。', actions: false, env: ON });
  assert.strictEqual(v.math.confirmed.length, 1);
});

test('跨句推导(句号桥接):解方程 2x-3=7。解得 x=5。 → 确认', () => {
  const v = av.verifyAnswer({ answer: '解方程 2x-3=7。解得 x=5。', actions: false, env: ON });
  assert.strictEqual(v.math.confirmed.length, 1);
});

// ── ② 错误解:报证伪,并入 VERIFY_MARKER math 段 ───────────────────────────────

test('错误线性解 → 证伪 1 条,note 含 VERIFY_MARKER 与代入值', () => {
  const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=2。', actions: false, env: ON });
  assert.strictEqual(v.math.ran, true);
  assert.strictEqual(v.math.falsified.length, 1);
  assert.strictEqual(v.math.falsified[0].lhs, '1');
  assert.strictEqual(v.math.falsified[0].rhs, '7');
  assert.ok(v.note.includes(av.VERIFY_MARKER));
  assert.match(v.note, /2x-3=7/);
  assert.match(v.note, /不满足该方程/);
  // eqText 带上声称值,便于用户定位是哪个解被证伪
  assert.match(v.math.falsified[0].eqText, /x=2/);
});

test('证伪与正向确认互斥:有证伪时不出解题复核确认', () => {
  const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=2。', actions: false, env: ON });
  assert.ok(!v.note.includes('精确满足'));
});

// ── ③ 不动作面(零假阳性)───────────────────────────────────────────────────────

test('散文无可提取方程 → 不动作(不误报)', () => {
  const v = av.verifyAnswer({ answer: '所以 x=5，因此很好。', actions: false, env: ON });
  assert.strictEqual(v.math.ran, false);
  assert.deepStrictEqual(v.math.confirmed, []);
  assert.deepStrictEqual(v.math.falsified, []);
  assert.strictEqual(v.note, null);
});

test('声称前无紧邻方程(方程后置引用)→ 不动作', () => {
  // 推导方向必须向前:声称在前、方程在后属引用语义,语义不明不碰
  const v = av.verifyAnswer({
    answer: '解得 x=5，代回原方程 2x-3=7 验证成立。',
    actions: false,
    env: ON,
  });
  assert.deepStrictEqual(v.math.falsified, []);
  assert.deepStrictEqual(v.math.confirmed, []);
});

test('多变量方程 → 不碰', () => {
  const v = av.verifyAnswer({ answer: '由 2x+3y=7 得 x=2。', actions: false, env: ON });
  assert.strictEqual(v.math.ran, false);
  assert.deepStrictEqual(v.math.confirmed, []);
  assert.deepStrictEqual(v.math.falsified, []);
});

test('非线性(二次,多解)→ 不碰:证伪不给,确认也不给', () => {
  for (const answer of ['由 x^2-5x+6=0 得 x=2。', '由 x^2=4 得 x=2。']) {
    const v = av.verifyAnswer({ answer, actions: false, env: ON });
    assert.strictEqual(v.math.ran, false, answer);
    assert.deepStrictEqual(v.math.confirmed, [], answer);
    assert.deepStrictEqual(v.math.falsified, [], answer);
  }
});

test('段内两条同变量方程 → 歧义不碰', () => {
  const v = av.verifyAnswer({
    answer: '解方程 x+1=3 和 x+2=5。所以 x=2。',
    actions: false,
    env: ON,
  });
  assert.strictEqual(v.math.ran, false);
  assert.deepStrictEqual(v.math.confirmed, []);
  assert.deepStrictEqual(v.math.falsified, []);
});

test('声称尾巴不得被误读为方程:前解正确+后续声称平凡 → 只确认前解,不误报', () => {
  // claim2 "故 x=10" 的回走只能捞到上一条声称尾巴 "x=5"(平凡式,不碰) → 不产生证伪
  const v = av.verifyAnswer({
    answer: '由 2x-3=7 得 x=5，故 x=10。',
    actions: false,
    env: ON,
  });
  assert.strictEqual(v.math.confirmed.length, 1);
  assert.deepStrictEqual(v.math.falsified, []);
});

test('裸变量平凡式方程(x=5)本身 → 不碰', () => {
  const v = av.verifyAnswer({ answer: '化简即 x=5。', actions: false, env: ON });
  assert.strictEqual(v.math.ran, false);
});

test('代码块里的方程/声称不是散文 → 不动作', () => {
  const v = av.verifyAnswer({
    answer: '示例代码：\n```text\n由 2x-3=7 得 x=2\n```\n以上。',
    actions: false,
    env: ON,
  });
  assert.strictEqual(v.math.ran, false);
  assert.deepStrictEqual(v.math.falsified, []);
});

// ── ④ 门控 ────────────────────────────────────────────────────────────────────

test('KHY_MATH_PROSE_VERIFY=0 → 散文通道不动作,逐字节回退「只认 khy-check 块」', () => {
  const v = av.verifyAnswer({
    answer: '由 2x-3=7 得 x=2。',
    actions: false,
    env: PROSE_OFF,
  });
  assert.deepStrictEqual(v.math, { ran: false, confirmed: [], falsified: [] });
  assert.strictEqual(v.note, null);
});

test('KHY_MATH_SOLVE=0 → 散文通道随 math 通道一起关', () => {
  const v = av.verifyAnswer({ answer: '由 2x-3=7 得 x=5。', actions: false, env: SOLVE_OFF });
  assert.deepStrictEqual(v.math, { ran: false, confirmed: [], falsified: [] });
  assert.strictEqual(v.note, null);
});

// ── ⑤ 与 khy-check 块去重 ─────────────────────────────────────────────────────

test('块已确认同一方程时,散文复核不重复点名', () => {
  const answer = [
    '```khy-check',
    'vars: x=5',
    'eq: 2*x-3=7',
    '```',
    '由 2x-3=7 得 x=5。',
  ].join('\n');
  const v = av.verifyAnswer({ answer, actions: false, env: ON });
  assert.strictEqual(v.math.confirmed.length, 1);
  assert.deepStrictEqual(v.math.falsified, []);
});

test('块已证伪同一方程+同一解时,散文证伪同样去重', () => {
  const answer = [
    '```khy-check',
    'vars: x=2',
    'eq: 2*x-3=7',
    '```',
    '由 2x-3=7 得 x=2。',
  ].join('\n');
  const v = av.verifyAnswer({ answer, actions: false, env: ON });
  assert.strictEqual(v.math.confirmed.length, 0);
  assert.strictEqual(v.math.falsified.length, 1);
});

test('块未覆盖的散文声称仍然并入(块+散文并存)', () => {
  const answer = [
    '```khy-check',
    'vars: x=5',
    'eq: 2*x-3=7',
    '```',
    '另解:由 4x=2 得 x=0.5。',
  ].join('\n');
  const v = av.verifyAnswer({ answer, actions: false, env: ON });
  assert.strictEqual(v.math.confirmed.length, 2);
});

// ── ⑥ 畸形输入 ────────────────────────────────────────────────────────────────

test('畸形输入不抛、返回形态不变', () => {
  assert.doesNotThrow(() => av.verifyAnswer({ answer: null, actions: false, env: ON }));
  assert.doesNotThrow(() => av.verifyAnswer({ answer: '', actions: false, env: ON }));
  assert.doesNotThrow(() =>
    av.verifyAnswer({ answer: '得 x=，即 x==5，所以 x=5/2/3。', actions: false, env: ON })
  );
  const v = av.verifyAnswer({ answer: 123, actions: false, env: ON });
  assert.ok('math' in v);
});
