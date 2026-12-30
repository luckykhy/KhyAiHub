'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const store = require('./taskStateStore');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'khy-state-'));
}

test('beginToolCall: 调用前写入意图 + 幂等键 + running 状态', async () => {
  const dir = tmpDir();
  const opts = { dir };
  let seenDuringCall = null;
  await store.executeTaskToolCall(
    'task-1',
    { intent: '写入 a.txt', tool: 'writeFile', params: { path: 'a.txt', content: 'hi' }, stepIndex: 0, idempotencyKey: 'key-write-1' },
    async () => {
      seenDuringCall = store.loadSnapshot('task-1', opts);
      return { success: true, path: 'a.txt' };
    },
    opts
  );
  assert.ok(seenDuringCall);
  assert.equal(seenDuringCall.status, 'running');
  assert.equal(seenDuringCall.steps.length, 1);
  assert.equal(seenDuringCall.steps[0].intent, '写入 a.txt');
  assert.equal(seenDuringCall.steps[0].key, 'key-write-1');
  assert.equal(seenDuringCall.steps[0].status, 'pending');
});

test('重放已记录结果不重复执行外部调用；resumeTask 恢复最近快照', async () => {
  const dir = tmpDir();
  const opts = { dir };
  let execCount = 0;
  const call = { intent: '写文件', tool: 'writeFile', params: { path: 'b.txt' }, stepIndex: 0 };
  const first = await store.executeTaskToolCall(
    'task-2',
    call,
    async () => {
      execCount += 1;
      return { success: true, output: 'written' };
    },
    opts
  );
  assert.equal(first._replayed, undefined);
  assert.equal(execCount, 1);

  // 同一任务同一幂等键重放：返回记录结果，执行器不再调用
  const replay = await store.executeTaskToolCall(
    'task-2',
    call,
    async () => {
      execCount += 1;
      return { success: true, output: 'should-not-run' };
    },
    opts
  );
  assert.equal(execCount, 1);
  assert.equal(replay._replayed, true);
  assert.equal(replay.output, 'written');

  const resumed = store.resumeTask('task-2', opts);
  assert.equal(resumed.found, true);
  assert.equal(resumed.completedSteps.length, 1);
  assert.equal(resumed.pendingStep, null);
});

test('非幂等操作缺少幂等键时拒绝执行', async () => {
  const dir = tmpDir();
  let execCount = 0;
  const res = await store.executeTaskToolCall(
    'task-3',
    { intent: '执行命令', tool: 'runCommand', params: { command: 'rm -rf tmp' }, stepIndex: 0 },
    async () => {
      execCount += 1;
      return { success: true };
    },
    { dir, enforceKey: true }
  );
  assert.equal(res.success, false);
  assert.equal(res.idempotencyRejected, true);
  assert.equal(execCount, 0);
  assert.equal(store.isNonIdempotentTool('writeFile'), true);
  assert.equal(store.isNonIdempotentTool('readFile'), false);
});

test('任务状态只允许四值枚举，latest 指针指向最近任务', () => {
  const dir = tmpDir();
  const opts = { dir };
  store.saveSnapshot('t-a', store.createSnapshot('t-a', { goal: 'a' }), opts);
  store.saveSnapshot('t-b', store.createSnapshot('t-b', { goal: 'b' }), opts);
  store.setTaskStatus('t-b', 'partial', opts);
  const latest = store.loadLatestSnapshot(opts);
  assert.equal(latest.taskId, 't-b');
  assert.equal(latest.status, 'partial');
  store.setTaskStatus('t-b', 'bogus', opts);
  assert.equal(store.loadSnapshot('t-b', opts).status, 'partial');
});
