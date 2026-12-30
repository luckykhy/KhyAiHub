'use strict';

/**
 * goalDriftSignals.test.js — 执行中目标偏差守卫（2026-12-03）。
 *
 * 用户诉求：「执行过程中产生目标偏差希望 khyaihub 会及时纠正」。
 * 锁四件：
 *   1. scope_prefixes：从 scope_guard 抽路径前缀（盘符剔除）；
 *   2. assessDrift：越界写改动、待拍板项、已否决假设三类信号；无契约 → 空；
 *      相对路径按 cwd 归一后不再误报；
 *   3. buildDriftNudge：只在可行动的信号上给纠正文本；纯 rejected 不推；
 *   4. activeTaskContract：登记/读取/清除 + 门控关闭整体回退；
 *      hq `_applyState` 在 doing/review 时登记、done/todo 清空（进程内主路径）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const signals = require('../../src/services/task/goalDriftSignals');
const contractCtl = require('../../src/services/task/activeTaskContract');

const CONTRACT = {
  taskId: 'T-032',
  scopeGuard: ['不改 services/gateway 以外', '不动 core/works/record/ai/hq/PROGRESS.json 的 schema 键'],
  pendingDecisions: [{ id: 'D-4', question: '默认开还是 opt-in' }],
  rejectedDecisions: [{ id: 'D-11', question: 'evaluate 是否默认禁用' }],
};

test('scopePrefixes：抽出路径前缀，盘符与纯语义条目剔除', () => {
  const prefixes = signals.scopePrefixes([
    '不改 services/gateway 以外',
    '不动 core/works/record/ai/hq/PROGRESS.json 的 schema 键',
    'D:/Portable 不得出现',
  ]);
  assert.ok(prefixes.includes('services/gateway'), prefixes.join(','));
  assert.ok(prefixes.includes('core/works/record/ai/hq/PROGRESS.json'), prefixes.join(','));
  assert.ok(!prefixes.some((p) => p.startsWith('D:')), prefixes.join(','));
});

test('assessDrift：越界写改动 + 待拍板 + 已否决三类信号', () => {
  const findings = signals.assessDrift({
    contract: CONTRACT,
    cwd: 'D:/repo',
    entries: [
      { tool: 'editFile', params: { path: 'D:/repo/services/gateway/a.js' } },
      { tool: 'editFile', params: { path: 'D:\\repo\\src\\elsewhere.js' } },
      { tool: 'readFile', params: { path: 'D:/repo/whatever.js' } },
      { tool: 'write_file', params: { file_path: 'D:/repo/services/gateway/b.js' } },
    ],
  });
  const kinds = findings.map((f) => f.kind);
  assert.ok(kinds.includes('scope_outside'), kinds.join(','));
  assert.ok(findings.find((f) => f.kind === 'scope_outside').detail.includes('src/elsewhere.js'));
  assert.ok(kinds.includes('pending_decisions'));
  assert.ok(kinds.includes('rejected_decisions'));
});

test('assessDrift：cwd 归一（绝对路径落在前缀内不误报）；无契约 → 空', () => {
  const none = signals.assessDrift({ contract: null, entries: [{ tool: 'editFile', params: { path: 'x' } }] });
  assert.deepStrictEqual(none, []);
  const inside = signals.assessDrift({
    contract: { taskId: 'T-1', scopeGuard: ['不改 services/gateway 以外'] },
    cwd: 'D:/repo',
    entries: [{ tool: 'editFile', params: { path: 'D:/repo/services/gateway/only.js' } }],
  });
  assert.deepStrictEqual(inside, []);
});

test('buildDriftNudge：可行动信号给纠正文本；只有 rejected 不推', () => {
  const nudge = signals.buildDriftNudge(
    signals.assessDrift({ contract: CONTRACT, entries: [], cwd: '' })
  );
  assert.ok(nudge.includes('目标偏差检查'));
  assert.ok(nudge.includes('D-4'));
  assert.ok(nudge.includes('--decision-confirm'));

  const rejectedOnly = signals.buildDriftNudge([
    { kind: 'rejected_decisions', detail: '1 个假设已被否决（D-11）' },
  ]);
  assert.strictEqual(rejectedOnly, null);
  assert.strictEqual(signals.buildDriftNudge([]), null);
});

test('activeTaskContract：登记/读取/清除；门控关闭整体回退', () => {
  contractCtl.clear();
  const set = contractCtl.set({
    taskId: 'T-032',
    scopeGuard: ['不改 core/runtime/node/backend 以外'],
    openDecisions: [
      { id: 'D-1', status: 'pending' },
      { id: 'D-2', status: 'confirmed', decided_by: '人' },
      { id: 'D-3', status: 'rejected', decided_by: '人' },
    ],
  });
  assert.strictEqual(set.pendingDecisions.length, 1);
  assert.strictEqual(set.rejectedDecisions.length, 1);

  const prev = process.env.KHY_GOAL_DRIFT_GUARD;
  try {
    process.env.KHY_GOAL_DRIFT_GUARD = '0';
    assert.strictEqual(contractCtl.get(), null, '门关 → 恒 null（tool loop 静默回退）');
  } finally {
    if (prev === undefined) delete process.env.KHY_GOAL_DRIFT_GUARD;
    else process.env.KHY_GOAL_DRIFT_GUARD = prev;
  }
  assert.strictEqual(contractCtl.get().taskId, 'T-032');
  contractCtl.clear();
  assert.strictEqual(contractCtl.get(), null);
});

test('loop guard state 暴露 _goalDriftNudgeUsed（一次性纠正提示的有界计数位）', () => {
  const { createLoopGuardState } = require('../../src/services/domain/catalog/toolUseLoop/loopGuardState');
  assert.strictEqual(createLoopGuardState()._goalDriftNudgeUsed, false);
});

test('hq _applyState：doing/review 登记契约，done/todo 清空（进程内主路径）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-drift-'));
  const prevHq = process.env.KHY_HQ_DIR;
  process.env.KHY_HQ_DIR = dir;
  fs.writeFileSync(
    path.join(dir, 'PROGRESS.json'),
    JSON.stringify({
      version: '1.0',
      schema: {},
      domains: ['cli', 'gateway', 'services', 'kernel', 'frontend', 'khyquant', 'platform', 'packaging', 'cross'],
      task_types: ['feature', 'refactor', 'performance', 'quality', 'docs'],
      task_states: ['todo', 'doing', 'review', 'done'],
      priority_order: ['P0', 'P1', 'P2', 'P3'],
      tasks: [
        {
          id: 'T-090',
          title: 'drift 样本',
          domain: 'cross',
          type: 'quality',
          priority: 'P2',
          status: 'todo',
          scope_guard: ['不改 services/gateway 以外'],
          open_decisions: [{ id: 'D-1', question: 'q', ai_default: '', status: 'pending' }],
          updated: '2026-01-01',
        },
      ],
    }) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'ROADMAP.md'),
    '# R\n\n## cross\n\n| ID | 标题 | 类型 | 优先级 | 状态 |\n|----|------|------|--------|------|\n| T-090 | drift 样本 | quality | P2 | todo |\n',
    'utf8'
  );
  const HQH = require('../../../../../../terminal/src/cli/handlers/hq.js');
  try {
    contractCtl.clear();
    const doing = HQH._applyState('task', 'T-090', 'doing', {});
    assert.strictEqual(doing.ok, true, JSON.stringify(doing));
    assert.strictEqual(contractCtl.get().taskId, 'T-090');
    assert.strictEqual(contractCtl.get().pendingDecisions.length, 1);

    const done = HQH._applyState('task', 'T-090', 'review', {});
    assert.strictEqual(done.ok, true);
    assert.strictEqual(contractCtl.get().taskId, 'T-090', 'review 仍登记（未收口）');

    // review → todo 非法（合法迁移是 review→doing），按打回路径两步走。
    const back = HQH._applyState('task', 'T-090', 'doing', {});
    assert.strictEqual(back.ok, true, JSON.stringify(back));
    const todo = HQH._applyState('task', 'T-090', 'todo', {});
    assert.strictEqual(todo.ok, true);
    assert.strictEqual(contractCtl.get(), null, '打回 todo → 清空');
  } finally {
    if (prevHq === undefined) delete process.env.KHY_HQ_DIR;
    else process.env.KHY_HQ_DIR = prevHq;
    contractCtl.clear();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
