'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Pin data home to a temp dir before loading modules that resolve it on first use.
process.env.KHY_DATA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-loop-data-'));

const { runLocalToolLoop } = require('./localToolLoop');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('localToolLoop: 验收通过才标记 completed', async () => {
  const dir = tmpDir('khy-loop-pass-');
  const artifact = path.join(dir, 'out.txt');
  fs.writeFileSync(artifact, 'content', 'utf8');
  let calls = 0;
  const res = await runLocalToolLoop('创建 out.txt', {
    taskId: 'loop-pass',
    cwd: dir,
    circuitBreaker: false,
    circuitRecordDir: tmpDir('khy-loop-rec-'),
    tests: ['node -e "process.exit(0)"'],
    expectedArtifacts: [artifact],
    generate: async () => {
      calls += 1;
      return { success: true, content: '已完成' };
    },
  });
  assert.equal(calls, 1);
  assert.equal(res.taskStatus, 'completed');
  assert.equal(res.verification.verified, true);
  assert.equal(res.stopReason, 'final_answer');
});

test('localToolLoop: 验收失败回到循环最多重验 2 次，仍失败标记 partial 并带未通过清单', async () => {
  const dir = tmpDir('khy-loop-fail-');
  let calls = 0;
  const res = await runLocalToolLoop('创建 nope.txt', {
    taskId: 'loop-fail',
    cwd: dir,
    circuitBreaker: false,
    circuitRecordDir: tmpDir('khy-loop-rec-'),
    expectedArtifacts: [path.join(dir, 'nope.txt')],
    maxIterations: 8,
    generate: async () => {
      calls += 1;
      return { success: true, content: '任务已完成' };
    },
  });
  // 首次校验 + 2 次重验 = 3 轮模型调用
  assert.equal(calls, 3);
  assert.equal(res.taskStatus, 'partial');
  assert.notEqual(res.verification.verified, true);
  assert.ok(res.verification.failed.some((f) => /nope\.txt/.test(f.reason || '')));
});
