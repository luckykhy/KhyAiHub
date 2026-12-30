'use strict';
// workerAttemptStore.test.js — worker 跨重启 attempt 记录与恢复（P2）。
// Run: node --require ./tests/nodeTestEnvPin.cjs --test src/coordinator/workerAttemptStore.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-attempts-'));
process.env.KHY_DATA_HOME = TMP;

// taskBoard 桩：resumeInterrupted 只依赖 getTask/requeueTask。
const TB = require.resolve('./taskBoard');
const requeueCalls = [];
require.cache[TB] = {
  id: TB,
  filename: TB,
  loaded: true,
  exports: {
    getTask: (id) => ({ id, status: 'running' }),
    requeueTask: (id, opts) => {
      requeueCalls.push({ id, opts });
      return true;
    },
  },
};

const store = require('./workerAttemptStore');

function reset() {
  try {
    fs.rmSync(store._file(), { force: true });
  } catch {
    /* ignore */
  }
  store._resetCache();
  requeueCalls.length = 0;
}

test('recordStart 落 running，recordFinish 收口', () => {
  reset();
  assert.equal(store.recordStart({ workerId: 'w-1', taskId: 't-1', task: 'do it', role: 'coder' }), true);
  let running = store.listRunning();
  assert.equal(running.length, 1);
  assert.equal(running[0].taskId, 't-1');
  assert.equal(running[0].status, 'running');

  assert.equal(store.recordFinish('w-1', 'completed'), true);
  running = store.listRunning();
  assert.equal(running.length, 0, '完成后不应再算 running');
  const all = store.listAll();
  assert.equal(all[0].status, 'completed');
  assert.ok(all[0].finishedAt, '结束时间必须落盘');
});

test('记录跨 require 缓存重建仍可读（真实落盘）', () => {
  reset();
  store.recordStart({ workerId: 'w-persist', task: 'x' });
  store._resetCache();
  const all = store.listAll();
  assert.equal(all.length, 1);
  assert.equal(all[0].workerId, 'w-persist');
});

test('resumeInterrupted：标记 interrupted 并让带 taskId 的任务回队列', () => {
  reset();
  store.recordStart({ workerId: 'w-dead', taskId: 't-dead', task: 'long job' });
  const r = store.resumeInterrupted();
  assert.equal(r.ok, true);
  assert.deepEqual(r.interrupted, ['w-dead']);
  assert.deepEqual(r.requeued, ['t-dead']);
  assert.equal(store.listRunning().length, 0, '恢复后不应再有 running');
  assert.equal(requeueCalls.length, 1);
  assert.equal(requeueCalls[0].id, 't-dead');
});

test('resumeInterrupted 幂等：第二次没有可恢复项', () => {
  reset();
  store.recordStart({ workerId: 'w-2', taskId: 't-2', task: 'job' });
  store.resumeInterrupted();
  const second = store.resumeInterrupted();
  assert.deepEqual(second.interrupted, []);
  assert.deepEqual(second.requeued, []);
});

test('MAX_ENTRIES 只保留最近 200 条', () => {
  reset();
  for (let i = 0; i < 205; i += 1) {
    store.recordStart({ workerId: `w-${i}`, task: `job ${i}` });
  }
  const all = store.listAll();
  assert.equal(all.length, store.MAX_ENTRIES);
  assert.equal(all[0].workerId, 'w-204', '最新的在最前');
});
