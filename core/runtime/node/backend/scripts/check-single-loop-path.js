'use strict';

/**
 * check-single-loop-path.js — 薄封装：把 CI 守卫的判定逻辑暴露给 node:test。
 *
 * 权威实现：core/scripts/ci/check-single-loop-path.js（仓库根）。
 * 本文件只做「让契约测试能直接断言守卫的判定函数」，不重复实现任何规则。
 *
 * 真正的契约测试：src/cli/aiChatCore.singleLoopPath.test.js
 *
 * 用法：node core/scripts/check-single-loop-path.js [--json]
 */

const path = require('path');

const GUARD = path.resolve(__dirname, '..', '..', '..', 'scripts', 'ci', 'check-single-loop-path.js');

let guard = null;
try {
  guard = require(GUARD);
} catch (err) {
  process.stderr.write(
    `check-single-loop-path: 无法加载权威守卫 ${GUARD}: ${err && err.message}\n`
  );
  process.exitCode = 1;
}

if (guard) {
  const root = path.resolve(__dirname, '..', '..', '..');
  const state = guard.collect(root);
  const metric = guard.buildMetric
    ? guard.buildMetric(state)
    : { status: state.activations.length <= guard.TARGET_ACTIVATION_POINTS ? 'PASS' : 'GAP' };

  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ stage: guard.STAGE, root, metrics: [metric] }, null, 2) + '\n');
  } else {
    process.stdout.write(`[${metric.status}] ${metric.label}\n`);
    process.stdout.write(`         ${metric.current}\n`);
  }

  if (metric.status !== 'PASS') {
    process.exitCode = 1;
  }
}
