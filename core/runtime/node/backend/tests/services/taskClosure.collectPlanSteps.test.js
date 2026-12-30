'use strict';

/**
 * taskClosure.collectPlanSteps.test.js — 「未完成步骤」收集叶子（node:test）。
 *
 * 覆盖 collectPlanSteps / taskBoardLiveThisTurn，以及它们灌进 decideClosure 后的
 * 端到端效果。这一组测的是**「任务没真做完就中断」**的根治面：
 *   - toolUseLoopCore 曾把 planSteps 硬编码成 null → 仲裁器结构上看不到任何
 *     未完成步骤，「还有 N 个 todo 没做」从未进入完成判定；
 *   - 任务看板跨会话持久化，所以只有本轮真写过看板时才采信它（否则上个会话
 *     遗留的 pending 会让每一轮收尾都多撞一次再驱动）。
 */

const { test } = require('node:test');
const assert = require('node:assert');

const {
  collectPlanSteps,
  taskBoardLiveThisTurn,
  incompleteSteps,
  decideClosure,
} = require('../../src/services/taskClosure');

// ── taskBoardLiveThisTurn ────────────────────────────────────────────────
test('看板存活判定：本轮写过 TaskCreate/TaskUpdate/TodoWrite/TaskStop → true', () => {
  assert.equal(taskBoardLiveThisTurn([{ tool: 'TaskCreate', ok: true }]), true);
  // canonical 名是 PascalCase；下划线/连字符变体同样必须命中（归一剥分隔符）
  assert.equal(taskBoardLiveThisTurn([{ tool: 'task_update', ok: true }]), true);
  assert.equal(taskBoardLiveThisTurn([{ tool: 'task-update', ok: true }]), true);
  assert.equal(taskBoardLiveThisTurn([{ tool: 'TodoWrite', ok: true }]), true);
  assert.equal(taskBoardLiveThisTurn([{ tool: 'TaskStop', ok: true }]), true);
});

test('看板存活判定：只读 TaskList / 普通工具 / 空日志 → false', () => {
  assert.equal(taskBoardLiveThisTurn([{ tool: 'TaskList' }]), false);
  assert.equal(taskBoardLiveThisTurn([{ tool: 'readFile' }, { tool: 'shell_command' }]), false);
  assert.equal(taskBoardLiveThisTurn([]), false);
  assert.equal(taskBoardLiveThisTurn(null), false);
  assert.equal(taskBoardLiveThisTurn(undefined), false);
  // 名字字段兼容（toolCallLog 早期形状用 name）
  assert.equal(taskBoardLiveThisTurn([{ name: 'TodoWrite' }]), true);
});

// ── collectPlanSteps：执行计划 ─────────────────────────────────────────
// 契约：collectPlanSteps 只做「收集 + 归一 + 去重」，**不做**完成性判定 ——
// 哪些算未完成由 incompleteSteps 单一裁决。故此处断言归一结果，未完成子集
// 由 incompleteSteps(collectPlanSteps(...)) 复合断言（避免第二套状态词表）。
test('执行计划：全量收集 + 状态归一成 incompleteSteps 认得的三档', () => {
  const steps = collectPlanSteps(
    {
      steps: [
        { label: '读源码', status: 'completed' },
        { label: '改核心', status: undefined },
        { label: '跑测试', status: 'pending' },
        { label: '跳过项', status: 'skipped' },
        { label: '已成功项', status: 'succeeded' },
      ],
    },
    [],
    () => []
  );
  assert.deepEqual(
    steps.map((s) => s.label),
    ['读源码', '改核心', '跑测试', '跳过项', '已成功项']
  );
  assert.deepEqual(
    steps.map((s) => s.status),
    ['completed', 'pending', 'pending', 'skipped', 'completed']
  );
  // 复合断言：未完成子集正是「改核心 / 跑测试」
  assert.deepEqual(
    incompleteSteps(steps).map((s) => s.label),
    ['改核心', '跑测试']
  );
});

test('执行计划：标题字段回退链 label→title→name→text→step→description', () => {
  const steps = collectPlanSteps(
    { steps: [{ title: 'A' }, { name: 'B' }, { text: 'C' }, { step: 'D' }, { description: 'E' }] },
    [],
    () => []
  );
  assert.deepEqual(
    steps.map((s) => s.label),
    ['A', 'B', 'C', 'D', 'E']
  );
});

test('执行计划：description 只在旧字段之后回退，真实 parser 形状可收集', () => {
  const steps = collectPlanSteps(
    {
      steps: [
        { label: '优先', title: '旧标题', description: '描述', status: 'pending' },
        { label: '', title: '', name: '', text: '', step: '', description: '仅描述', status: 'completed' },
      ],
    },
    [],
    () => []
  );
  assert.deepEqual(steps, [
    { label: '优先', status: 'pending' },
    { label: '仅描述', status: 'completed' },
  ]);
});

test('执行计划：failed 归一为 skipped，不会把收尾卡死在永久失败步上', () => {
  const steps = collectPlanSteps({ steps: [{ label: '失败步', status: 'failed' }] }, [], () => []);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].status, 'skipped');
  // 而 incompleteSteps 依同一词表判「不阻塞」——两处不能漂移
  assert.deepEqual(incompleteSteps(steps), []);
});

test('执行计划：无计划 / 非数组 steps → 空数组，绝不抛', () => {
  assert.deepEqual(collectPlanSteps(null, [], () => []), []);
  assert.deepEqual(collectPlanSteps(undefined, [], () => []), []);
  assert.deepEqual(collectPlanSteps({ steps: null }, [], () => []), []);
  assert.deepEqual(collectPlanSteps({}, [], () => []), []);
});

// ── collectPlanSteps：任务看板 ─────────────────────────────────────────
test('看板：仅当本轮真写过才采信；未写则一个条目都不进来', () => {
  const board = [{ subject: '遗留待办', status: 'pending' }];
  // 本轮没写过看板 → 跨会话遗留 pending 不得污染本轮判定
  assert.deepEqual(collectPlanSteps(null, [{ tool: 'readFile' }], () => board), []);
  // 本轮写过 → 全量收集，未完成子集由 incompleteSteps 判
  const live = collectPlanSteps(null, [{ tool: 'TaskCreate' }], () => board);
  assert.deepEqual(
    incompleteSteps(live).map((s) => s.label),
    ['遗留待办']
  );
});

test('看板：全量收集 + 归一，completed/failed/cancelled 经 incompleteSteps 排除', () => {
  const board = [
    { subject: '待办A', status: 'pending' },
    { activeForm: '正在做B', subject: 'B', status: 'in_progress' },
    { subject: '已完成C', status: 'completed' },
    { subject: '失败D', status: 'failed' },
    { subject: '取消E', status: 'cancelled' },
  ];
  const steps = collectPlanSteps(null, [{ tool: 'TodoWrite' }], () => board);
  assert.deepEqual(
    steps.map((s) => s.label),
    ['待办A', '正在做B', '已完成C', '失败D', '取消E']
  );
  assert.deepEqual(
    incompleteSteps(steps).map((s) => s.label),
    ['待办A', '正在做B']
  );
});

test('看板：in_progress 优先显示 activeForm（CC present-continuous 对齐）', () => {
  const steps = collectPlanSteps(null, [{ tool: 'TaskUpdate' }], () => [
    { subject: '修复登录', activeForm: 'Fixing auth bug', status: 'in_progress' },
  ]);
  assert.equal(steps[0].label, 'Fixing auth bug');
});

test('看板：读取抛错 → 视作无待办，绝不阻断收尾判定', () => {
  const steps = collectPlanSteps(null, [{ tool: 'TaskCreate' }], () => {
    throw new Error('store unavailable');
  });
  assert.deepEqual(steps, []);
});

test('看板：listTasks 不是函数 → 跳过，绝不抛', () => {
  assert.deepEqual(collectPlanSteps(null, [{ tool: 'TaskCreate' }], null), []);
  assert.deepEqual(collectPlanSteps(null, [{ tool: 'TaskCreate' }], undefined), []);
});

test('合并：执行计划与看板按标签去重，计划在前', () => {
  const steps = collectPlanSteps(
    { steps: [{ label: '跑测试', status: 'pending' }] },
    [{ tool: 'TaskCreate' }],
    () => [{ subject: '跑测试', status: 'in_progress' }, { subject: '写文档', status: 'pending' }]
  );
  assert.deepEqual(
    steps.map((s) => s.label),
    ['跑测试', '写文档']
  );
});

test('标签截断到 140 字符；空标签被丢弃', () => {
  const steps = collectPlanSteps(
    { steps: [{ label: 'x'.repeat(500), status: 'pending' }, { label: '   ', status: 'pending' }] },
    [],
    () => []
  );
  assert.equal(steps.length, 1);
  assert.equal(steps[0].label.length, 140);
});

// ── 端到端：灌进 decideClosure ────────────────────────────────────────
test('端到端：还有未完成 todo 时，一句「已完成」不再被放行 → redrive', () => {
  const steps = collectPlanSteps(null, [{ tool: 'TaskCreate' }], () => [
    { subject: '补测试', status: 'pending' },
  ]);
  const verdict = decideClosure({
    reply: '任务已完成，全部搞定。',
    planSteps: steps,
    toolCallLog: [{ tool: 'TaskCreate', ok: true }],
    redriveCount: 0,
    taskDescription: '重构模块并补测试',
  });
  assert.equal(verdict.action, 'redrive');
  assert.equal(verdict.reason, 'steps-incomplete');
  assert.match(verdict.message, /补测试/);
});

test('端到端：redrive 预算耗尽 → close_partial 且诚实列出未完成步骤', () => {
  const steps = collectPlanSteps(null, [{ tool: 'TaskCreate' }], () => [
    { subject: '补测试', status: 'pending' },
    { subject: '更新文档', status: 'pending' },
  ]);
  const verdict = decideClosure({
    reply: '任务已完成。',
    planSteps: steps,
    toolCallLog: [{ tool: 'TaskCreate', ok: true }],
    redriveCount: 1, // 默认预算 maxRedrives=1 → 已耗尽
    taskDescription: '重构模块',
  });
  assert.equal(verdict.action, 'close_partial');
  assert.equal(verdict.reason, 'established-but-unclean-exhausted');
  assert.match(verdict.note, /未能完整闭环/);
  assert.match(verdict.note, /补测试/);
  assert.match(verdict.note, /更新文档/);
});

test('端到端：todo 全部完成 → close（不再被计划卡住）', () => {
  const steps = collectPlanSteps(null, [{ tool: 'TaskUpdate' }], () => [
    { subject: '补测试', status: 'completed' },
  ]);
  const verdict = decideClosure({
    reply: '任务已完成，12 个测试全部通过。',
    planSteps: steps,
    toolCallLog: [{ tool: 'TaskUpdate', ok: true }],
    redriveCount: 0,
  });
  assert.equal(verdict.action, 'close');
});

test('端到端：硬编码 null（旧行为）下同样的回复会直接 close —— 证明本修复堵住了缺口', () => {
  const verdict = decideClosure({
    reply: '任务已完成。',
    planSteps: null,
    toolCallLog: [{ tool: 'TaskCreate', ok: true }],
    redriveCount: 0,
  });
  assert.equal(verdict.action, 'close');
});
