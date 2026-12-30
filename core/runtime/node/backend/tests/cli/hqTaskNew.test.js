'use strict';

/**
 * hqTaskNew.test.js — `khy hq task new`（T-B1）回归锁。
 *
 * 锁四件事：
 *   1. ID 分配 = tasks[] 的 max+1，且 PROGRESS.json 顶层**不新增 next_id**；
 *   2. ROADMAP.md 行必须落进该域小节、格式能被 `_syncRoadmap` 命中；
 *   3. E2E：新建 → 退出码 0、--json 给出 id/status，两份真源同时出现该 ID；
 *   4. 小节不存在时自动建小节（不静默丢行）。
 *
 * node:test 方言（与 tests/cli 下既有 hq 套件一致，jest 侧按 require('node:test') 标记排除）。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const HQH = require('../../../../../../terminal/src/cli/handlers/hq.js');

const CLI = path.resolve(__dirname, '../../../../../../terminal/bin/khy.js');

const ENUMS = {
  domains: ['cli', 'gateway', 'services', 'kernel', 'frontend', 'khyquant', 'platform', 'packaging', 'cross'],
  task_types: ['feature', 'refactor', 'performance', 'quality', 'docs'],
  task_states: ['todo', 'doing', 'review', 'done'],
  priority_order: ['P0', 'P1', 'P2', 'P3'],
};

function makeFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-task-new-'));
  const progress = {
    version: '1.0',
    last_updated: '2026-01-01',
    khy_os_version: '0.0.0',
    khy_os_path_note: '',
    schema: {},
    review_done_rule: {},
    ...ENUMS,
    tasks: [
      { id: 'T-030', title: '旧任务', domain: 'services', type: 'quality', priority: 'P2', status: 'todo', updated: '2026-01-01' },
    ],
  };
  const roadmap = [
    '# ROADMAP.md',
    '',
    '## services（服务层）',
    '',
    '| ID | 标题 | 类型 | 优先级 | 状态 |',
    '|----|------|------|--------|------|',
    '| T-030 | 旧任务 | quality | P2 | todo |',
    '',
    '---',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'PROGRESS.json'), JSON.stringify(progress, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'ROADMAP.md'), roadmap, 'utf8');
  return { dir, progress, roadmap };
}

function runCli(dir, args) {
  return spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, KHY_HQ_DIR: dir },
    encoding: 'utf8',
  });
}

test('_nextTaskId：max+1 分配，不依赖也不产出顶层 next_id', () => {
  const doc = { tasks: [{ id: 'T-001' }, { id: 'T-030' }, { id: 'not-a-task' }] };
  assert.strictEqual(HQH._nextTaskId(doc).id, 'T-031');
  assert.strictEqual(HQH._nextTaskId({ tasks: [] }).id, 'T-001');
});

test('_appendRoadmapRow：插到该域小节表格末尾，并被 _syncRoadmap 命中', () => {
  const { dir, roadmap } = makeFixture();
  try {
    const file = path.join(dir, 'ROADMAP.md');
    const r = HQH._appendRoadmapRow(file, {
      id: 'T-031',
      title: '新任务',
      type: 'feature',
      priority: 'P2',
      status: 'todo',
      domain: 'services',
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('| T-031 | 新任务 | feature | P2 | todo |'), text);
    // 行必须落在 services 小节里（T-030 行之后、分节 --- 之前）。
    const lines = text.split(/\r?\n/);
    const rowIdx = lines.findIndex((l) => l.startsWith('| T-031'));
    const sepIdx = lines.findIndex((l) => /^---\s*$/.test(l));
    assert.ok(rowIdx >= 0, text);
    assert.ok(sepIdx > rowIdx, '新行不应落到文档尾部');
    // 同步器认得出这一行（同态重写返回 true；注意 _syncRoadmap 的 `\s*$`
    // 会把行尾换行一并回写吞掉——这是既有实现行为，不在本任务范围内修）。
    assert.strictEqual(HQH._syncRoadmap(file, 'T-031', 'todo'), true);
    const afterSync = fs.readFileSync(file, 'utf8');
    assert.ok(afterSync.includes('| T-031 | 新任务 | feature | P2 | todo |'), afterSync);
    assert.ok(roadmap.includes('T-030'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('_appendRoadmapRow：小节缺失时新建小节而不是丢行', () => {
  const { dir } = makeFixture();
  try {
    const file = path.join(dir, 'ROADMAP.md');
    fs.writeFileSync(file, '# ROADMAP.md\n\n---\n', 'utf8');
    const r = HQH._appendRoadmapRow(file, {
      id: 'T-032',
      title: '跨域任务',
      type: 'quality',
      priority: 'P1',
      status: 'todo',
      domain: 'cross',
    });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.includes('## cross'), text);
    assert.ok(text.includes('| T-032 | 跨域任务 | quality | P1 | todo |'), text);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('auditAcceptancePaths：.json 路径不得被截成 .js（T-031 实测的 false positive）', () => {
  const H = require('../../../../../../terminal/src/cli/hqStore.js');
  const REPO = path.resolve(__dirname, '../../../../../..');
  const warns = H.auditAcceptancePaths(
    { acceptance: '见 `core/works/record/ai/hq/PROGRESS.json` 与 `terminal/bin/khy.js`' },
    REPO
  );
  assert.deepStrictEqual(warns, [], JSON.stringify(warns));
});

test('E2E：khy hq task new → T-031 / todo，PROGRESS 顶层键不变、ROADMAP 同步', () => {
  const { dir, progress } = makeFixture();
  try {
    const r = runCli(dir, ['hq', 'task', 'new', '自举样本任务', '--json']);
    assert.strictEqual(r.status, 0, `stdout=${r.stdout}\nstderr=${r.stderr}`);

    const out = JSON.parse(r.stdout);
    assert.strictEqual(out.id, 'T-031');
    assert.strictEqual(out.status, 'todo');

    const after = JSON.parse(fs.readFileSync(path.join(dir, 'PROGRESS.json'), 'utf8'));
    assert.deepStrictEqual(
      Object.keys(after).sort(),
      Object.keys(progress).sort(),
      '顶层键必须与建任务前一致（不得新增 next_id）'
    );
    assert.strictEqual(after.tasks.length, 2);
    const created = after.tasks.find((t) => t.id === 'T-031');
    assert.ok(created, 'T-031 应在 tasks[] 中');
    assert.strictEqual(created.status, 'todo');
    assert.strictEqual(created.domain, 'cross');

    const roadmap = fs.readFileSync(path.join(dir, 'ROADMAP.md'), 'utf8');
    assert.ok(roadmap.includes('| T-031 | 自举样本任务 | feature | P2 | todo |'), roadmap);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('E2E：标题带竖线被拒（会断 ROADMAP 表格），不写任何文件', () => {
  const { dir } = makeFixture();
  try {
    const beforeP = fs.readFileSync(path.join(dir, 'PROGRESS.json'), 'utf8');
    const beforeR = fs.readFileSync(path.join(dir, 'ROADMAP.md'), 'utf8');
    const r = runCli(dir, ['hq', 'task', 'new', '坏|标题']);
    assert.notStrictEqual(r.status, 0);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'PROGRESS.json'), 'utf8'), beforeP);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'ROADMAP.md'), 'utf8'), beforeR);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
