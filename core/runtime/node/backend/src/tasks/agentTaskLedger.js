'use strict';

/**
 * agentTaskLedger.js — Agent 任务运行账本（独立叶子，不改动既有 Runtime）。
 *
 * 为什么新增而不改既有模块：本仓已有 taskBoard(7态看板/CAS)、workerAttemptStore(跨重启
 * interrupted)、sessionPersistence(会话 JSONL)、toolLoopJournal(逐轮 trace)、
 * largeTaskRuntimeStore(11态+幂等键)，但没有任何一层以 (task_id, session_id) 为主键把
 * 「每轮模型请求 → 工具调用 → 工具结果 → 终态」串成一条可游标续传的事件流，也没有对
 * 有副作用工具做「调用级幂等收据」。页面刷新/SSE 重连后无法只凭事件游标恢复，只能整段
 * 重放或凭模型重新判断——后者会重复执行已成功的副作用。
 *
 * 本模块提供单一真源：
 *   - 每任务一个目录 <jobs>/agent-tasks/<taskId>/：task.json(状态) + events.jsonl(追加事件)
 *     + receipts.json(工具幂等收据) + cancel.flag(取消锁)。
 *   - 7 态：pending/running/waiting/success/failed/cancelled/interrupted。
 *   - 事件单调递增 seq，SSE 重连从 Last-Event-ID(seq) 之后续传，不重放已确认事件。
 *   - 工具执行前先查收据：成功 → 回放缓存结果、绝不重跑；进行中 → waiting/去重；无 → 执行。
 *
 * 边界：这是执行账本，不调度 worker、不重写 toolUseLoopCore。调用方在执行工具前后显式
 * 调用 beginTool()/finishTool()；门控 KHY_AGENT_TASK_LEDGER=0 时所有写退化为 no-op、
 * 读退化为内存视图，逐字节不影响既有行为。
 *
 * @module tasks/agentTaskLedger
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { getDataDir } = require('../utils/dataHome');
const { atomicWriteJson } = require('../utils/atomicWriteJson');

// ── 常量 ───────────────────────────────────────────────────────────────────

const STATUS = Object.freeze({
  PENDING: 'pending',
  RUNNING: 'running',
  WAITING: 'waiting',
  SUCCESS: 'success',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  INTERRUPTED: 'interrupted',
});

const TERMINAL = new Set([STATUS.SUCCESS, STATUS.FAILED, STATUS.CANCELLED, STATUS.INTERRUPTED]);
const ACTIVE = new Set([STATUS.PENDING, STATUS.RUNNING, STATUS.WAITING]);

// 只允许活动态之间的迁移 + 进入终态；终态不可逆转（取消除外：running/waiting → cancelled）。
const TRANSITIONS = Object.freeze({
  [STATUS.PENDING]: new Set([STATUS.RUNNING, STATUS.CANCELLED, STATUS.INTERRUPTED]),
  [STATUS.RUNNING]: new Set([
    STATUS.WAITING,
    STATUS.SUCCESS,
    STATUS.FAILED,
    STATUS.CANCELLED,
    STATUS.INTERRUPTED,
  ]),
  [STATUS.WAITING]: new Set([
    STATUS.RUNNING,
    STATUS.SUCCESS,
    STATUS.FAILED,
    STATUS.CANCELLED,
    STATUS.INTERRUPTED,
  ]),
  [STATUS.SUCCESS]: new Set(),
  [STATUS.FAILED]: new Set(),
  [STATUS.CANCELLED]: new Set(),
  [STATUS.INTERRUPTED]: new Set(),
});

const RECEIPT = Object.freeze({
  IN_PROGRESS: 'in_progress',
  SUCCESS: 'success',
  FAILED: 'failed',
});

const OFF = ['0', 'false', 'off', 'no'];

function _enabled(env = process.env) {
  const raw = env && env.KHY_AGENT_TASK_LEDGER;
  if (raw === undefined || raw === null || raw === '') return true;
  return !OFF.includes(String(raw).trim().toLowerCase());
}

function _falsyFlag(v, fallback = true) {
  if (v === undefined || v === null || v === '') return fallback;
  return !OFF.includes(String(v).trim().toLowerCase());
}

// ── 路径（统一走 dataHome，不硬编码） ──────────────────────────────────────

function _root() {
  return path.join(getDataDir('jobs'), 'agent-tasks');
}

function _safeId(id) {
  return String(id || '').replace(/[^a-zA-Z0-9_-]/g, '');
}

function _taskDir(taskId) {
  return path.join(_root(), _safeId(taskId));
}

function _taskPath(taskId) {
  return path.join(_taskDir(taskId), 'task.json');
}

function _eventsPath(taskId) {
  return path.join(_taskDir(taskId), 'events.jsonl');
}

function _receiptsPath(taskId) {
  return path.join(_taskDir(taskId), 'receipts.json');
}

function _cancelFlagPath(taskId) {
  return path.join(_taskDir(taskId), 'cancel.flag');
}

// ── 读（只读、fail-soft） ──────────────────────────────────────────────────

function _readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch {
    return fallback;
  }
}

function _writeJson(file, data) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    return atomicWriteJson(file, data);
  } catch {
    return false;
  }
}

function _newTaskId() {
  return 'agt_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
}

function _now() {
  return Date.now();
}

// ── 事件（append-only JSONL，seq 单调递增） ────────────────────────────────

function _appendEvent(taskId, type, payload = {}, env = process.env) {
  if (!_enabled(env)) return null;
  const file = _eventsPath(taskId);
  let seq = 1;
  try {
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, 'utf-8');
      // 末尾半行（写到一半崩溃）跳过：损坏行不能污染后续 seq。
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (Number.isFinite(obj.seq) && obj.seq >= seq) seq = obj.seq + 1;
        } catch {
          /* skip torn line */
        }
      }
    }
  } catch {
    /* new task */
  }
  const event = {
    seq,
    type,
    taskId: String(taskId),
    at: _now(),
    pid: process.pid,
    ...payload,
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(event) + '\n', 'utf-8');
    return event;
  } catch {
    return null;
  }
}

/**
 * 从 seq 之后读取事件（SSE 续传核心）。cursor=0 返回全部。
 * @returns {{task: object|null, events: object[], cursor: number, status: string|null}}
 */
function getEventsSince(taskId, cursor = 0, opts = {}) {
  const since = Number(cursor) > 0 ? Math.floor(Number(cursor)) : 0;
  const file = _eventsPath(taskId);
  const events = [];
  let last = since;
  try {
    if (!fs.existsSync(file)) {
      return { task: getTask(taskId), events, cursor: since, status: null };
    }
    for (const line of fs.readFileSync(file, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (Number.isFinite(obj.seq) && obj.seq > since) {
          events.push(obj);
          last = Math.max(last, obj.seq);
        }
      } catch {
        /* torn line */
      }
    }
  } catch {
    /* fail-soft */
  }
  const task = getTask(taskId);
  return {
    task,
    events,
    cursor: last,
    status: task ? task.status : null,
    terminal: !!(task && TERMINAL.has(task.status)),
  };
}

// ── 任务 CRUD ──────────────────────────────────────────────────────────────

function getTask(taskId) {
  return _readJson(_taskPath(taskId), null);
}

function listTasks(filter = {}) {
  let names;
  try {
    names = fs.readdirSync(_root());
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const task = _readJson(path.join(_root(), name, 'task.json'), null);
    if (!task || !task.taskId) continue;
    if (filter.sessionId && task.sessionId !== filter.sessionId) continue;
    if (filter.status && task.status !== filter.status) continue;
    out.push(task);
  }
  return out.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

/**
 * 创建任务。task_id 与 session_id 独立：一个会话可有多个任务，一个任务只属一个会话。
 */
function createTask(input = {}, opts = {}) {
  const env = opts.env || process.env;
  const taskId = input.taskId ? _safeId(input.taskId) : _newTaskId();
  if (!taskId) return null;
  const task = {
    taskId,
    sessionId: input.sessionId ? String(input.sessionId) : null,
    status: STATUS.PENDING,
    title: input.title ? String(input.title).slice(0, 500) : '',
    agent: input.agent ? String(input.agent) : null,
    model: input.model ? String(input.model) : null,
    createdAt: _now(),
    updatedAt: _now(),
    startedAt: null,
    finishedAt: null,
    cancelReason: null,
    attempt: 0,
    result: null,
    error: null,
  };
  const ok = _enabled(env) ? _writeJson(_taskPath(taskId), task) : false;
  if (!ok && _enabled(env)) return null;
  _appendEvent(taskId, 'task.created', {
    sessionId: task.sessionId,
    title: task.title,
    agent: task.agent,
  }, env);
  return task;
}

function getReceipts(taskId) {
  return _readJson(_receiptsPath(taskId), {});
}

/**
 * CAS 状态迁移。非法迁移或终态改写返回 null（调用方据此判断是否被别人抢先）。
 */
function transition(taskId, to, detail = {}, opts = {}) {
  const env = opts.env || process.env;
  const task = getTask(taskId);
  if (!task) return null;
  if (task.status === to) return task; // 幂等
  if (!TRANSITIONS[task.status] || !TRANSITIONS[task.status].has(to)) return null;
  const next = { ...task, status: to, updatedAt: _now() };
  if (to === STATUS.RUNNING) {
    next.startedAt = task.startedAt || _now();
    next.attempt = (task.attempt || 0) + 1;
    next.ownerPid = process.pid; // recoverInterrupted 据此区分「仍在跑」与「进程已死」
  }
  if (TERMINAL.has(to)) next.finishedAt = _now();
  if (detail.result !== undefined) next.result = detail.result;
  if (detail.error !== undefined) next.error = detail.error;
  if (!_enabled(env) || _writeJson(_taskPath(taskId), next)) {
    _appendEvent(taskId, 'status', {
      from: task.status,
      to,
      reason: detail.reason || null,
      attempt: next.attempt,
    }, env);
    return next;
  }
  return null;
}

// ── 每轮记录：模型请求 / 工具调用 / 工具结果 ──────────────────────────────

function recordModelRequest(taskId, info = {}, opts = {}) {
  return _appendEvent(taskId, 'model.request', {
    round: info.round ?? null,
    model: info.model || null,
    adapter: info.adapter || null,
    requestId: info.requestId || null,
  }, opts.env || process.env);
}

function _receiptKey(taskId, toolName, args) {
  // 规范化参数：键排序后哈希，避免 {a,b}/{b,a} 被当成两个调用。
  let canonical;
  try {
    canonical = JSON.stringify(args, Object.keys(args || {}).sort());
  } catch {
    canonical = String(args);
  }
  return crypto
    .createHash('sha256')
    .update(`${taskId}\u0000${toolName}\u0000${canonical}`)
    .digest('hex')
    .slice(0, 24);
}

/**
 * 工具执行前的幂等闸门。
 *   - 已有 success 收据 → decision='replay'，带缓存 result，调用方不得重跑。
 *   - 已有 in_progress 收据且 pid 存活/未过期 → 'waiting'（并发去重）。
 *   - 已有 in_progress 但 owner 进程已死 → 'retry'（安全重跑，attempt++）。
 *   - 无收据 → 'execute'。
 * 返回 { decision, key, result, receipt }；调用方只应在 'execute'/'retry' 时真正执行工具。
 */
function beginTool(taskId, toolName, args = {}, opts = {}) {
  const env = opts.env || process.env;
  const key = opts.idempotencyKey || _receiptKey(taskId, toolName, args);
  const receipts = getReceipts(taskId);
  const prev = receipts[key];
  const now = _now();

  if (prev && prev.status === RECEIPT.SUCCESS) {
    return { decision: 'replay', key, result: prev.result, receipt: prev };
  }
  if (prev && prev.status === RECEIPT.FAILED && !opts.retryFailed) {
    return { decision: 'replay', key, result: prev.result, error: prev.error, receipt: prev };
  }
  if (prev && prev.status === RECEIPT.IN_PROGRESS) {
    const ownerAlive = _pidAlive(prev.pid) && now - prev.at < (opts.staleMs || 0);
    if (opts.staleMs && !ownerAlive) {
      const rec = { ...prev, status: RECEIPT.IN_PROGRESS, at: now, pid: process.pid, attempt: (prev.attempt || 0) + 1 };
      receipts[key] = rec;
      _writeJson(_receiptsPath(taskId), receipts);
      _appendEvent(taskId, 'tool.retry', { key, tool: toolName, round: opts.round ?? null, previousPid: prev.pid }, env);
      return { decision: 'retry', key, receipt: rec };
    }
    return { decision: 'waiting', key, result: prev.result, receipt: prev };
  }

  const rec = {
    status: RECEIPT.IN_PROGRESS,
    tool: String(toolName),
    key,
    at: now,
    pid: process.pid,
    round: opts.round ?? null,
    attempt: 1,
  };
  receipts[key] = rec;
  if (_enabled(env)) {
    _writeJson(_receiptsPath(taskId), receipts);
    _appendEvent(taskId, 'tool.call', { key, tool: toolName, round: opts.round ?? null }, env);
  }
  return { decision: 'execute', key, receipt: rec };
}

/** 工具执行成功后落收据 + 结果事件。重复调用幂等（已有 success 不覆盖）。 */
function finishTool(taskId, key, result, opts = {}) {
  const env = opts.env || process.env;
  const receipts = getReceipts(taskId);
  const prev = receipts[key];
  if (prev && prev.status === RECEIPT.SUCCESS) {
    return { ok: true, replay: true, result: prev.result };
  }
  const rec = {
    ...(prev || {}),
    status: RECEIPT.SUCCESS,
    at: _now(),
    result,
    error: null,
  };
  receipts[key] = rec;
  if (_enabled(env)) {
    _writeJson(_receiptsPath(taskId), receipts);
    _appendEvent(taskId, 'tool.result', { key, tool: prev?.tool || null, ok: true, round: opts.round ?? null }, env);
  }
  return { ok: true, replay: false, result };
}

function failTool(taskId, key, error, opts = {}) {
  const env = opts.env || process.env;
  const receipts = getReceipts(taskId);
  receipts[key] = {
    ...(receipts[key] || {}),
    status: RECEIPT.FAILED,
    at: _now(),
    error: String(error || '').slice(0, 1000),
  };
  if (_enabled(env)) {
    _writeJson(_receiptsPath(taskId), receipts);
    _appendEvent(taskId, 'tool.result', { key, ok: false, round: opts.round ?? null }, env);
  }
  return receipts[key];
}

function hasSuccessfulTool(taskId, toolName, args) {
  const key = _receiptKey(taskId, toolName, args);
  const rec = getReceipts(taskId)[key];
  return rec && rec.status === RECEIPT.SUCCESS ? { executed: true, result: rec.result, key } : { executed: false, key };
}

// ── 取消：持久化 + 禁止后台继续 ───────────────────────────────────────────

function cancelTask(taskId, reason = '用户主动取消', opts = {}) {
  const env = opts.env || process.env;
  const task = getTask(taskId);
  if (!task) return null;
  if (TERMINAL.has(task.status)) return task; // 终态幂等
  // 先落 cancel.flag：即使状态写失败，checkCancelled 仍能拦住后台执行。
  if (_enabled(env)) {
    try {
      fs.mkdirSync(_taskDir(taskId), { recursive: true });
      fs.writeFileSync(_cancelFlagPath(taskId), JSON.stringify({ at: _now(), reason }), 'utf-8');
    } catch {
      /* best-effort */
    }
  }
  const next = transition(taskId, STATUS.CANCELLED, { reason }, { env });
  if (_enabled(env)) {
    _appendEvent(taskId, 'task.cancelled', { reason }, env);
  }
  return next || getTask(taskId);
}

function isCancelled(taskId) {
  if (fs.existsSync(_cancelFlagPath(taskId))) return true;
  const task = getTask(taskId);
  return !!(task && task.status === STATUS.CANCELLED);
}

/**
 * 后台执行者在每个危险点（工具执行前、每轮收尾）调用。返回 true 表示必须立即停止。
 */
function shouldStop(taskId) {
  return isCancelled(taskId);
}

// ── 崩溃恢复：识别未完成任务并按安全策略标记 interrupted ──────────────────

function _pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return !!e && e.code === 'EPERM';
  }
}

/**
 * 扫描所有任务，把「活动态且 owner 进程已死」的标成 interrupted。
 * 安全策略：绝不猜测续跑（不恢复模型上下文），只标记中断 + 让调用方决定是否重新派发。
 * 幂等：重复调用不重复标记。
 */
function recoverInterrupted(opts = {}) {
  const env = opts.env || process.env;
  const alive = opts.pidAlive || _pidAlive;
  const tasks = listTasks();
  const interrupted = [];
  for (const task of tasks) {
    if (!ACTIVE.has(task.status)) continue;
    // 当前进程仍在跑的任务不动：owner pid 存活即视为活跃。
    if (task.status !== STATUS.PENDING && alive(task.ownerPid || task.pid)) continue;
    if (task.status === STATUS.PENDING && !task.ownerPid) {
      // 从未被认领的 pending 是正常排队，不算中断。
      continue;
    }
    const next = transition(task.taskId, STATUS.INTERRUPTED, { reason: '进程异常退出，任务未完成' }, { env });
    if (next) {
      _appendEvent(task.taskId, 'task.interrupted', { from: task.status, pid: task.ownerPid || task.pid || null }, env);
      interrupted.push(task.taskId);
    }
  }
  return { ok: true, interrupted };
}

/** 把任务绑定到当前进程（认领），供 recoverInterrupted 判定 owner 存活。 */
function claim(taskId, opts = {}) {
  const task = getTask(taskId);
  if (!task) return null;
  return transition(taskId, STATUS.RUNNING, { reason: opts.reason }, { env: opts.env });
}

/** 恢复摘要：只依据落盘的事件与收据，不依赖模型记忆。 */
function summarizeResume(taskId) {
  const task = getTask(taskId);
  if (!task) return null;
  const { events } = getEventsSince(taskId, 0);
  const executed = [];
  for (const e of events) {
    if (e.type === 'tool.result' && e.ok === true) executed.push({ key: e.key, tool: e.tool });
  }
  const receipts = getReceipts(taskId);
  const succeeded = Object.keys(receipts)
    .filter((k) => receipts[k].status === RECEIPT.SUCCESS)
    .map((k) => ({ key: k, tool: receipts[k].tool, result: receipts[k].result }));
  const cancelled = isCancelled(taskId);
  return {
    taskId,
    sessionId: task.sessionId,
    status: task.status,
    cancelled,
    terminal: TERMINAL.has(task.status),
    lastSeq: events.reduce((m, e) => Math.max(m, e.seq || 0), 0),
    executedTools: succeeded,
    events,
  };
}

module.exports = {
  STATUS,
  TERMINAL,
  ACTIVE,
  RECEIPT,
  TRANSITIONS,
  _enabled,
  _receiptKey,
  createTask,
  getTask,
  listTasks,
  transition,
  claim,
  getEventsSince,
  recordModelRequest,
  beginTool,
  finishTool,
  failTool,
  hasSuccessfulTool,
  getReceipts,
  cancelTask,
  isCancelled,
  shouldStop,
  recoverInterrupted,
  summarizeResume,
  // test hooks
  _root,
  _taskDir,
  _taskPath,
  _eventsPath,
};
