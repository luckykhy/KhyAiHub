'use strict';

/**
 * DB-02：任务看板的状态迁移守卫。
 *
 * 修复前：requeue / deadLetterOne / complete / fail 的 UPDATE 没有状态守卫，
 * 终态可被逆转 —— done→ready（重复执行）、done→dead_letter（产出被丢弃）、
 * blocked→ready（绕过重试预算）；updateTask 是全列读-改-写，并发写会互相覆盖。
 *
 * 本用例把 dataHome 指到**文件**路径（生产里 getDataDir('taskboard.db') 会把末段
 * 建成目录，SQL 路径因此静默退到 JSON 存储 —— 见审计 DB-02 的附带发现），
 * 从而真正测到 SQL 路径的守卫。JSON 回退路径的守卫见 tasks/taskBoard.jsonFallback 用例
 * （若后续补；本文件只覆盖 SQL）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const mockTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-taskboard-guards-'));
const mockDbFile = path.join(mockTmpDir, 'taskboard.db');

// 注意：原 mock 是 `getDataDir: () => mockDbFile` —— 对 `getDataDir('taskboard.db')`
// 成立（SQLite 要文件路径），但**违反了 getDataDir 的契约**（真身返回目录并创建它）。
// ownerLease.leaseDir() 会调 `getDataDir('runtime-owner-leases')`，拿到文件路径后
// mkdir 必然 ENOTDIR → 租约 fail-closed → _initDb 返 false → 整条 SQL 路径退回文件
// 模式，本套件 6 条全红。这里按真身语义补全：'taskboard.db' 仍返文件路径（保持原
// 意图），其余段按「建目录并返回目录」处理。
// （fs/path 必须在工厂内 require：jest.mock 的工厂不许引用工厂外的变量，除非以
//   `mock` 开头——mockTmpDir/mockDbFile 正好符合，fs/path 不符合。）
jest.mock('../../src/utils/dataHome', () => {
  const fsMock = require('fs');
  const pathMock = require('path');
  return {
    getDataDir: (...segments) => {
      if (segments.length === 1 && segments[0] === 'taskboard.db') {
        fsMock.mkdirSync(mockTmpDir, { recursive: true });
        return mockDbFile;
      }
      const dir = segments.length ? pathMock.join(mockTmpDir, ...segments) : mockTmpDir;
      fsMock.mkdirSync(dir, { recursive: true });
      return dir;
    },
    getDataHome: () => mockTmpDir,
  };
});

const taskBoard = require('../../src/coordinator/taskBoard');

describe('DB-02 任务看板状态守卫（SQL 路径）', () => {
  beforeAll(() => {
    taskBoard.initDb();
  });

  afterAll(() => {
    try {
      taskBoard.closeDb();
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(mockTmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  });

  function makeRunningTask(title) {
    const created = taskBoard.createTask({ title, description: 'demo' });
    const claimed = taskBoard.claimTask(created.id, 'worker-1');
    expect(claimed).toBeTruthy();
    const rec = taskBoard.getTask(created.id);
    expect(rec.status).toBe('running');
    return rec;
  }

  test('done 的任务不能被 requeue（终态不得逆转）', () => {
    const t = makeRunningTask('requeue-done');
    const done = taskBoard.completeTask(t.id, '完成证据');
    expect(done.status).toBe('done');

    expect(taskBoard.requeueTask(t.id, { reason: 'zombie reap' })).toBeNull();
    const after = taskBoard.getTask(t.id);
    expect(after.status).toBe('done');
    expect(after.result).toBe('完成证据');
  });

  test('done 的任务不能被改写成 dead_letter（产出不得被丢弃）', () => {
    const t = makeRunningTask('deadletter-done');
    taskBoard.completeTask(t.id, '产出');
    expect(taskBoard.deadLetterTask(t.id, 'give up')).toBeNull();
    expect(taskBoard.getTask(t.id).status).toBe('done');
  });

  test('running 的任务可以正常 requeue（既有路径不变）', () => {
    const t = makeRunningTask('requeue-running');
    const rec = taskBoard.requeueTask(t.id, { reason: 'zombie' });
    expect(rec).toBeTruthy();
    expect(rec.status).toBe('ready');
  });

  test('done 的任务不能再被 complete（重复完成被拒，结果不被覆盖）', () => {
    const t = makeRunningTask('double-complete');
    expect(taskBoard.completeTask(t.id, '第一次').status).toBe('done');
    expect(taskBoard.completeTask(t.id, '第二次')).toBeNull();
    expect(taskBoard.getTask(t.id).result).toBe('第一次');
  });

  test('done 的任务不能被 failTask 改写', () => {
    const t = makeRunningTask('fail-done');
    taskBoard.completeTask(t.id, 'ok');
    expect(taskBoard.failTask(t.id, 'boom')).toBeNull();
    expect(taskBoard.getTask(t.id).status).toBe('done');
  });

  test('连续两次 updateTask 都生效（CAS 不丢更新）', () => {
    const created = taskBoard.createTask({ title: 'cas-1', description: 'd1' });
    taskBoard.updateTask(created.id, { title: 'cas-2' });
    taskBoard.updateTask(created.id, { description: 'd2' });
    const rec = taskBoard.getTask(created.id);
    expect(rec.title).toBe('cas-2');
    expect(rec.description).toBe('d2');
  });
});
