/**
 * aiChatContextLimit —— 上下文上限滑杆纯逻辑的不变式测试（镜像 web 端同名模块语义）。
 *
 * 后端预算解算（aiRequestAnalysis._resolveContextBudget）对客户端上限的语义是
 * 「只降不升」：Math.min(clientLimit, 模型真实窗口)，模型窗口是硬顶。这里锁四条
 * 契约：
 *   ① parseStored：只收「有限整数 ≥ 下限」，坏值/越下界一律 null（坏 localStorage 不炸）；
 *   ② reconcile：maxKnown 缩水时钳回（保住「顶格」意图）；maxKnown 退化（< 下限）整体丢弃；
 *   ③ sliderDisplay：未手动设置时 thumb 停在当前分母钳进 [min,max] 的位置，不是最小刻度；
 *   ④ effective：客户端上限与模型窗口取小，任一缺失退回另一边 —— UI 要照它如实说话。
 *
 * (Node 22.6+ type stripping; the .ts module imports cleanly without a build step.)
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const {
  CTX_LIMIT_SLIDER_MIN,
  CTX_LIMIT_STORAGE_KEY,
  parseStoredContextLimit,
  reconcileContextLimitWithMaxKnown,
  sliderDisplayLimit,
  effectiveContextLimit,
} = await import('../src/renderer/shared/aiChatContextLimit.ts');

test('CTX_LIMIT_SLIDER_MIN 与后端硬地板同源（KHY_CONTEXT_HARD_FLOOR 默认 32768）', () => {
  assert.equal(CTX_LIMIT_SLIDER_MIN, 32768);
  assert.equal(typeof CTX_LIMIT_STORAGE_KEY, 'string');
  assert.ok(CTX_LIMIT_STORAGE_KEY.length > 0);
});

test('parseStored：只收有限整数且 ≥ 下限，坏值一律 null', () => {
  assert.equal(parseStoredContextLimit('131072'), 131072);
  assert.equal(parseStoredContextLimit(1048576), 1048576);
  assert.equal(parseStoredContextLimit('32768.9'), null); // 非整数
  assert.equal(parseStoredContextLimit('32767'), null); // 越下界
  assert.equal(parseStoredContextLimit('abc'), null);
  assert.equal(parseStoredContextLimit('0'), null);
  assert.equal(parseStoredContextLimit('-5'), null);
  assert.equal(parseStoredContextLimit(null), null);
  assert.equal(parseStoredContextLimit(undefined), null);
});

test('reconcile：超天花板钳回保住顶格意图，退化天花板整体丢弃', () => {
  assert.equal(reconcileContextLimitWithMaxKnown(null, 1048576), null); // 未设置不受复检影响
  assert.equal(reconcileContextLimitWithMaxKnown(2000000, 1048576), 1048576); // 超表钳回
  assert.equal(reconcileContextLimitWithMaxKnown(131072, 1048576), 131072); // 表内原样
  assert.equal(reconcileContextLimitWithMaxKnown(131072, 0), 131072); // 天花板未就绪不动
  assert.equal(reconcileContextLimitWithMaxKnown(131072, undefined), 131072);
  assert.equal(reconcileContextLimitWithMaxKnown(131072, 16384), null); // 退化（< 下限）丢弃
});

test('sliderDisplay：未设置时 thumb 停当前分母钳进区间；设置了用设置值', () => {
  assert.equal(sliderDisplayLimit(null, 128000, 1048576), 128000);
  assert.equal(sliderDisplayLimit(null, 8000, 1048576), CTX_LIMIT_SLIDER_MIN); // 分母低于下限钳到下限
  assert.equal(sliderDisplayLimit(null, 999999999, 1048576), 1048576); // 分母异常大钳到天花板
  assert.equal(sliderDisplayLimit(null, undefined, 1048576), CTX_LIMIT_SLIDER_MIN);
  assert.equal(sliderDisplayLimit(null, 128000, 0), CTX_LIMIT_SLIDER_MIN); // 天花板未就绪
  assert.equal(sliderDisplayLimit(200000, 128000, 1048576), 200000); // 手动值优先
});

test('effective：客户端上限与模型窗口取小（只降不升），缺一边退另一边', () => {
  assert.equal(effectiveContextLimit(null, 128000), 128000);
  assert.equal(effectiveContextLimit(200000, 128000), 128000); // 模型窗口是硬顶
  assert.equal(effectiveContextLimit(65536, 128000), 65536); // 手动降档生效
  assert.equal(effectiveContextLimit(1048576, 0), 1048576); // 窗口未知退客户端值
  assert.equal(effectiveContextLimit(65536, undefined), 65536);
  assert.equal(effectiveContextLimit(null, 0), null); // 两边皆缺 → 无有效上限
});
