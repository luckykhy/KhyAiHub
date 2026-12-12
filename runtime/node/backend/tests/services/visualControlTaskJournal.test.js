'use strict';

/**
 * visualControlTaskJournal.test.js — 任务身份日志（T-V5/T-V9 的 journal 半）。
 *
 * 锁：
 *   1. 写入 → 读取回环，owner 摘要目录隔离；
 *   2. 跨 owner 读不到（「找不到任务」语义）；
 *   3. 重复写合并（保留 createdAt、刷新 updatedAt）；
 *   4. 损坏文件 fail-soft（list 丢该条不抛）。
 *
 * node:test 方言；getDataDir 注入临时目录，不碰真实 dataHome。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const journal = require('../../src/services/domain/visualControl/taskJournal');

function tempResolver() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-vjournal-'));
  const calls = [];
  const getDataDir = (...parts) => {
    calls.push(parts);
    return path.join(root, ...parts);
  };
  return { root, getDataDir, calls, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('recordTask → getTask 回环；重复写合并保留 createdAt', () => {
  const fx = tempResolver();
  try {
    const owner = 'user-a:sess-1';
    const first = journal.recordTask(owner, { taskId: 'phone-1', line: 'phone', status: 'running', goal: '打开设置', serial: 'emulator-5554' }, { getDataDir: fx.getDataDir });
    assert.strictEqual(first.ok, true, JSON.stringify(first));
    const t1 = journal.getTask(owner, 'phone-1', { getDataDir: fx.getDataDir });
    assert.ok(t1);
    assert.strictEqual(t1.status, 'running');
    assert.strictEqual(t1.line, 'phone');
    assert.strictEqual(t1.goalHash.length, 16);
    assert.ok(!('goal' in t1), '任务目标原文不落日志（只存指纹）');

    const again = journal.recordTask(owner, { taskId: 'phone-1', status: 'completed', lastEvent: 'completed' }, { getDataDir: fx.getDataDir });
    assert.strictEqual(again.ok, true);
    const t2 = journal.getTask(owner, 'phone-1', { getDataDir: fx.getDataDir });
    assert.strictEqual(t2.status, 'completed');
    assert.strictEqual(t2.createdAt, t1.createdAt, 'createdAt 不被覆盖');
    assert.strictEqual(t2.serial, 'emulator-5554', '未提供的字段沿用旧值');
  } finally {
    fx.cleanup();
  }
});

test('跨 owner 读不到（隔离边界）；listForOwner 只列自己的', () => {
  const fx = tempResolver();
  try {
    journal.recordTask('user-a:s1', { taskId: 'phone-1', status: 'running' }, { getDataDir: fx.getDataDir });
    assert.strictEqual(journal.getTask('user-b:s1', 'phone-1', { getDataDir: fx.getDataDir }), null);
    assert.strictEqual(journal.getTask('user-a:s2', 'phone-1', { getDataDir: fx.getDataDir }), null, '同 user 不同 session 也不可见');

    journal.recordTask('user-a:s1', { taskId: 'phone-2', status: 'failed' }, { getDataDir: fx.getDataDir });
    const mine = journal.listForOwner('user-a:s1', { getDataDir: fx.getDataDir });
    assert.strictEqual(mine.tasks.length, 2);
    assert.ok(!('note' in mine));
    const other = journal.listForOwner('user-b:s1', { getDataDir: fx.getDataDir });
    assert.deepStrictEqual(other.tasks, []);
  } finally {
    fx.cleanup();
  }
});

test('mirrorGuiEvalRun：注入 runStore 成功；未注入/抛错 fail-soft 到 JSONL 语义', async () => {
  let captured = null;
  const store = {
    createRun: async (data) => {
      captured = data;
      return { id: 'run-1' };
    },
  };
  const ok = await journal.mirrorGuiEvalRun(store, { taskId: 'desktop-1', status: 'completed', verdict: 'pass' });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.id, 'run-1');
  assert.strictEqual(captured.task_id, 'desktop-1');
  assert.strictEqual(captured.verdict, 'pass');

  const none = await journal.mirrorGuiEvalRun(null, {});
  assert.strictEqual(none.ok, false);
  assert.ok(none.error.includes('未注入'));

  const broken = await journal.mirrorGuiEvalRun({ createRun: async () => { throw new Error('db down'); } }, {});
  assert.strictEqual(broken.ok, false);
  assert.ok(broken.error.includes('db down'));
});

test('损坏文件 fail-soft：list 丢该条、getTask 返回 null、recordTask 重建', () => {
  const fx = tempResolver();
  try {
    const dir = path.join(fx.root, 'visualControl', 'tasks', journal.ownerDigest('u:s'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'broken.json'), '{ not json', 'utf8');
    assert.strictEqual(journal.getTask('u:s', 'broken', { getDataDir: fx.getDataDir }), null);
    assert.deepStrictEqual(journal.listForOwner('u:s', { getDataDir: fx.getDataDir }).tasks, []);
    const r = journal.recordTask('u:s', { taskId: 'broken', status: 'running' }, { getDataDir: fx.getDataDir });
    assert.strictEqual(r.ok, true, '损坏文件按首次写入重建');
  } finally {
    fx.cleanup();
  }
});
