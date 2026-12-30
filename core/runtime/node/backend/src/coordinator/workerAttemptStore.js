'use strict';

/**
 * workerAttemptStore.js — coordinator worker 的跨重启 attempt 记录。
 *
 * 为什么需要：`workerAgent` 的 worker 注册表是进程内的 Map，进程一退就没了。
 * 重启后 taskBoard 只能靠 claim 过期把任务放回 ready（见 taskBoard.recoverStaleClaims），
 * 但「上一次是谁在跑、跑到哪了、为什么断」没有任何痕迹 —— 用户看到的是任务突然
 * 重新开始，排障时连一条 attempt 都拿不出来。
 *
 * 这里只做一件事：把每次 spawn 的开始/结束落盘，启动时把「状态还是 running 但
 * 进程已经换了」的 attempt 标成 interrupted，并让带 taskId 的任务回到队列。
 *
 * **能力边界（诚实标注）**：不恢复模型上下文，不续写半截输出。跨重启的效果是
 * 「任务不卡死 + 断点可审计 + 自动重新派发」，不是 opencode 那种从 child session
 * 续跑。真正的上下文续跑需要持久化会话，成本远高于本叶子，另行评估。
 *
 * 存储：<数据家>/T1-domains/agents/jobs/worker-attempts.json（数据家路径真源
 * dataHome.resolveDataPath）。原子写 temp→rename；读/写全 best-effort，绝不抛
 * —— 记录 attempt 不能成为 worker 启动的失败点。
 */

const fs = require('fs');
const path = require('path');

const { resolveDataPath } = require('../utils/dataHome');

const SCHEMA_VERSION = 1;
// 只保留最近 N 条；attempt 是排障证据，不是永久账本。
const MAX_ENTRIES = 200;

let _cache = null;

function _file() {
  try {
    return resolveDataPath('jobs', 'worker-attempts.json');
  } catch {
    return '';
  }
}

function _load() {
  if (_cache) {
    return _cache;
  }
  const file = _file();
  if (!file) {
    _cache = { version: SCHEMA_VERSION, entries: [] };
    return _cache;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (parsed && Array.isArray(parsed.entries)) {
      _cache = { version: SCHEMA_VERSION, entries: parsed.entries };
    } else {
      _cache = { version: SCHEMA_VERSION, entries: [] };
    }
  } catch {
    _cache = { version: SCHEMA_VERSION, entries: [] };
  }
  return _cache;
}

function _save(state) {
  _cache = state;
  const file = _file();
  if (!file) {
    return;
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf-8');
    fs.renameSync(tmp, file);
  } catch {
    /* best effort —— 热路径绝不因磁盘失败而抛 */
  }
}

function _trim(entries) {
  if (entries.length <= MAX_ENTRIES) {
    return entries;
  }
  return entries.slice(entries.length - MAX_ENTRIES);
}

function _find(state, workerId) {
  return state.entries.find((e) => e && e.workerId === workerId) || null;
}

/**
 * 记一条 attempt 开始。
 * @param {{workerId:string, taskId?:string, task?:string, role?:string, processMode?:boolean}} info
 * @returns {boolean}
 */
function recordStart(info = {}) {
  const workerId = String(info.workerId || '').trim();
  if (!workerId) {
    return false;
  }
  try {
    const state = _load();
    const existing = _find(state, workerId);
    const entry = {
      workerId,
      taskId: info.taskId ? String(info.taskId) : null,
      task: info.task ? String(info.task).slice(0, 500) : '',
      role: info.role ? String(info.role) : '',
      processMode: Boolean(info.processMode),
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      error: null,
    };
    if (existing) {
      Object.assign(existing, entry);
    } else {
      state.entries.push(entry);
      state.entries = _trim(state.entries);
    }
    _save(state);
    return true;
  } catch {
    return false;
  }
}

/**
 * 记一条 attempt 结束。未开始时也写：结束记录比开始记录更有排障价值。
 * @param {string} workerId
 * @param {'completed'|'error'|'stopped'} status
 * @param {{error?:string, taskId?:string}} [extra]
 * @returns {boolean}
 */
function recordFinish(workerId, status, extra = {}) {
  const id = String(workerId || '').trim();
  if (!id) {
    return false;
  }
  try {
    const state = _load();
    const entry = _find(state, id);
    const normalized = status === 'completed' || status === 'stopped' ? status : 'error';
    if (!entry) {
      state.entries.push({
        workerId: id,
        taskId: extra && extra.taskId ? String(extra.taskId) : null,
        task: '',
        role: '',
        processMode: false,
        status: normalized,
        startedAt: null,
        finishedAt: Date.now(),
        error: extra && extra.error ? String(extra.error).slice(0, 500) : null,
      });
      state.entries = _trim(state.entries);
    } else {
      entry.status = normalized;
      entry.finishedAt = Date.now();
      if (extra && extra.error) {
        entry.error = String(extra.error).slice(0, 500);
      }
    }
    _save(state);
    return true;
  } catch {
    return false;
  }
}

/** 列出仍是 running 的 attempt（进程已死的候选）。 */
function listRunning() {
  try {
    return _load()
      .entries.filter((e) => e && e.status === 'running')
      .map((e) => ({ ...e }));
  } catch {
    return [];
  }
}

/** 列出全部 attempt（新→旧），供 CLI/排障。 */
function listAll() {
  try {
    return _load()
      .entries.slice()
      .reverse()
      .map((e) => ({ ...e }));
  } catch {
    return [];
  }
}

/**
 * 把上次进程留下的 running attempt 标成 interrupted，并对有 taskId 的任务尝试
 * 重新入队。
 *
 * 幂等：第二次调用时已没有 running 条目。taskBoard.requeueTask 只允许
 * running→ready，若 P0 的启动恢复已经把它放回 ready，这里是 no-op。
 * @returns {{ok:boolean, interrupted:string[], requeued:string[]}}
 */
function resumeInterrupted() {
  const result = { ok: true, interrupted: [], requeued: [] };
  let state;
  try {
    state = _load();
  } catch {
    return { ok: false, interrupted: [], requeued: [] };
  }
  const running = state.entries.filter((e) => e && e.status === 'running');
  if (running.length === 0) {
    return result;
  }

  let taskBoard = null;
  try {
    taskBoard = require('./taskBoard');
  } catch {
    taskBoard = null;
  }

  for (const entry of running) {
    entry.status = 'interrupted';
    entry.finishedAt = Date.now();
    entry.error = '进程重启，attempt 中断';
    result.interrupted.push(entry.workerId);

    if (entry.taskId && taskBoard && typeof taskBoard.getTask === 'function') {
      try {
        const task = taskBoard.getTask(entry.taskId);
        if (task && task.status === 'running') {
          const requeued = taskBoard.requeueTask(entry.taskId, {
            reason: 'worker interrupted by process restart',
          });
          if (requeued) {
            result.requeued.push(entry.taskId);
          }
        }
      } catch {
        /* 单个任务失败不影响其余 attempt 的恢复 */
      }
    }
  }
  _save(state);
  return result;
}

/** 测试用：清内存缓存。 */
function _resetCache() {
  _cache = null;
}

module.exports = {
  SCHEMA_VERSION,
  MAX_ENTRIES,
  recordStart,
  recordFinish,
  listRunning,
  listAll,
  resumeInterrupted,
  _file,
  _resetCache,
};
