'use strict';

/**
 * repoTaskEntryIntegrity.test.js — 真实仓库 npm run 任务入口引用完整性守卫
 *
 *   node --test core/scripts/tests/repoTaskEntryIntegrity.test.js
 *
 * 与 check-repo-layout.test.js 的分工：后者用 fixture 验证守卫判定逻辑；
 * 本测试把守卫对准真实仓库，钉死 [DESIGN-LAY-005] §5.1：
 * 被引用的每个 npm run 目标都必须有对应脚本定义（dangling-task 基线棘轮
 * 只允许下降，当前基线 87）。文档新增 `npm run x` 引用而未定义脚本、
 * 或改名漏改引用时，本测试变红。
 *
 * HOW-TO-EXTEND：无需改本文件。新增任务引用时同步在 package.json（或对应
 * workspace）定义脚本；确属外部工具的引用改为行内命令而非 npm run 目标。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const ROOT = path.resolve(__dirname, '../../..');
const BASELINE_PATH = path.join(ROOT, 'core', 'scripts', 'ci', 'repo-layout-baseline.json');

test('dangling npm run targets do not exceed the ratchet baseline', (t) => {
  let stdout = '';
  try {
    stdout = execFileSync(process.execPath,
      [path.join(ROOT, 'core', 'scripts', 'ci', 'check-repo-layout.js')],
      { cwd: ROOT, encoding: 'utf8', timeout: 300000 });
  } catch (err) {
    stdout = `${err.stdout || ''}${err.stderr || ''}`;
  }
  const counts = stdout.match(/counts: (\{.*\})/);
  assert.ok(counts, `guard did not emit a counts line:\n${stdout}`);
  const parsed = JSON.parse(counts[1]);
  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  assert.ok(Number.isInteger(baseline.counts['dangling-task']),
    'baseline missing dangling-task entry');
  // git 缺席时守卫按 fail-closed **不写读数**（counts 里没有这一项）——
  // 「没测」不等于「测过是 0」（BUG-024：假零曾让台账条目被误关）。
  // 这种机器上本次没有读数可比，标 skip 而不是把 undefined 当 0 判绿，
  // 也不是把「没测」判成红 —— 守卫自己会为这件事亮 error。
  if (parsed['dangling-task'] === undefined) {
    assert.match(stdout, /扫描未成功|没有读数/,
      '守卫既没给读数也没说明原因 —— 这本身就是一条真缺口');
    t.skip('git 不可用：本次没有读数可比（守卫已按 fail-closed 亮 error）');
    return;
  }
  assert.ok(parsed['dangling-task'] <= baseline.counts['dangling-task'],
    `dangling-task ${parsed['dangling-task']} > baseline ${baseline.counts['dangling-task']}`);
  for (const key of ['unresolved-require', 'docs-index-complete']) {
    if (parsed[key] === undefined) continue; // 同上：没读数 ≠ 读数是 0
    assert.equal(parsed[key], 0,
      `${key} must stay 0; details:\n${
        stdout.split('\n').filter((l) => l.includes('（不存在）') || l.includes('漏链')).join('\n')}`);
  }
});
