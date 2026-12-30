'use strict';

/**
 * taskStateStore.js — 任务状态统一收口服务（快照 + 幂等键 + 恢复）。
 *
 * 所有任务状态只经本服务写盘（dataHome 单一解析器），不再散写 ~/.khyquant。
 * 每次工具调用前写入：意图 + 幂等键 + 当前状态。进程中断后 loadLatestSnapshot /
 * resumeTask 恢复到最近快照；重放已完成步骤时直接返回记录结果，不重复执行外部调用。
 * 非幂等操作（写文件 / 执行命令）缺少幂等键时拒绝执行。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { TASK_STATUS } = require('./taskCompletionVerifier');

const SNAPSHOT_VERSION = 1;
const NON_IDEMPOTENT_RE =
  /^(write|writefile|write_file|edit|editfile|edit_file|multiedit|createfile|create_file|delete|deletefile|rm|bash|shell|exec|runshell|run_command|command|terminal|apply_patch)$/i;

function _str(v) {
  return String(v == null ? '' : v).trim();
}

function _dir(opts = {}) {
  if (opts.dir) {
    return opts.dir;
  }
  try {
    return require('../../utils/dataHome').getDataDir('taskState');
  } catch {
    return path.join(process.cwd(), '.khy', 'taskState');
  }
}

function _safeId(taskId) {
  const s = _str(taskId).replace(/[^A-Za-z0-9._-]/g, '_');
  return s || 'task';
}

function snapshotPath(taskId, opts) {
  return path.join(_dir(opts), `${_safeId(taskId)}.json`);
}

function latestPointerPath(opts) {
  return path.join(_dir(opts), 'latest.json');
}

function _stableStringify(v) {
  if (v == null || typeof v !== 'object') {
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) {
    return `[${v.map(_stableStringify).join(',')}]`;
  }
  return `{${Object.keys(v)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${_stableStringify(v[k])}`)
    .join(',')}}`;
}

function makeIdempotencyKey(taskId, stepIndex, tool, params) {
  const payload = `${_str(taskId)}|${Number(stepIndex) || 0}|${_str(tool)}|${_stableStringify(params || {})}`;
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 24);
}

function isNonIdempotentTool(tool) {
  const norm = _str(tool).toLowerCase().replace(/[_-]/g, '');
  return /^(write|writefile|edit|editfile|multiedit|createfile|delete|deletefile|rm|bash|shell|exec|runshell|runcommand|command|terminal|applypatch|executecommand)$/.test(
    norm
  );
}

function _writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

function createSnapshot(taskId, meta = {}) {
  const now = Date.now();
  return {
    version: SNAPSHOT_VERSION,
    taskId: _str(taskId) || 'task',
    goal: _str(meta.goal || meta.intent || ''),
    status: 'running',
    createdAt: now,
    updatedAt: now,
    steps: [],
    lastStepIndex: -1,
  };
}

function loadSnapshot(taskId, opts = {}) {
  try {
    const raw = fs.readFileSync(snapshotPath(taskId, opts), 'utf8');
    const obj = JSON.parse(raw);
    return obj && typeof obj === 'object' ? obj : null;
  } catch {
    return null;
  }
}

function saveSnapshot(taskId, snapshot, opts = {}) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : createSnapshot(taskId);
  snap.taskId = _str(taskId) || snap.taskId || 'task';
  snap.updatedAt = Date.now();
  _writeJson(snapshotPath(snap.taskId, opts), snap);
  try {
    _writeJson(latestPointerPath(opts), {
      taskId: snap.taskId,
      status: snap.status,
      updatedAt: snap.updatedAt,
    });
  } catch {
    /* pointer write failure must not lose snapshot */
  }
  return snap;
}

function loadLatestSnapshot(opts = {}) {
  let pointer;
  try {
    pointer = JSON.parse(fs.readFileSync(latestPointerPath(opts), 'utf8'));
  } catch {
    return null;
  }
  if (!pointer || !pointer.taskId) {
    return null;
  }
  return loadSnapshot(pointer.taskId, opts);
}

/**
 * 工具调用前写入快照：意图 + 幂等键 + pending 状态。
 * 若同一幂等键已完成，返回 replay=true 与已记录结果（不重复执行）。
 */
function beginToolCall(taskId, call = {}, opts = {}) {
  const snap = loadSnapshot(taskId, opts) || createSnapshot(taskId, { goal: call.intent });
  if (!Array.isArray(snap.steps)) {
    snap.steps = [];
  }
  const tool = _str(call.tool) || 'unknown';
  const params = call.params && typeof call.params === 'object' ? call.params : {};
  const stepIndex = Number.isInteger(call.stepIndex) ? call.stepIndex : snap.steps.length;
  const key =
    _str(call.idempotencyKey) || makeIdempotencyKey(snap.taskId, stepIndex, tool, params);
  if (isNonIdempotentTool(tool) && !key) {
    return { ok: false, error: 'missing_idempotency_key', tool };
  }
  const existing = snap.steps.find((s) => s && s.key === key);
  if (existing && existing.status === 'done') {
    return { ok: true, replay: true, key, result: existing.result, step: existing };
  }
  const step = existing || {
    key,
    stepIndex,
    tool,
    params,
    intent: _str(call.intent),
    status: 'pending',
    createdAt: Date.now(),
  };
  step.intent = _str(call.intent) || step.intent;
  step.status = 'pending';
  step.startedAt = Date.now();
  if (!existing) {
    snap.steps.push(step);
  }
  snap.lastStepIndex = stepIndex;
  snap.status = 'running';
  if (call.goal) {
    snap.goal = _str(call.goal);
  }
  saveSnapshot(snap.taskId, snap, opts);
  return { ok: true, replay: false, key, step, snapshot: snap };
}

function completeToolCall(taskId, data = {}, opts = {}) {
  const snap = loadSnapshot(taskId, opts) || createSnapshot(taskId);
  if (!Array.isArray(snap.steps)) {
    snap.steps = [];
  }
  const key = _str(data.key) || _str(data.idempotencyKey);
  let step = snap.steps.find((s) => s && s.key === key);
  if (!step) {
    step = { key, tool: _str(data.tool), status: 'pending', createdAt: Date.now() };
    snap.steps.push(step);
  }
  step.status = data.success === false ? 'failed' : 'done';
  step.result = data.result;
  step.completedAt = Date.now();
  saveSnapshot(snap.taskId, snap, opts);
  return { ok: true, key, step, snapshot: snap };
}

function setTaskStatus(taskId, status, opts = {}) {
  const allowed = Object.values(TASK_STATUS);
  const snap = loadSnapshot(taskId, opts) || createSnapshot(taskId);
  snap.status = allowed.includes(status) ? status : TASK_STATUS.PARTIAL;
  saveSnapshot(snap.taskId, snap, opts);
  return snap;
}

/**
 * 幂等执行包装：先落快照再执行；重放返回记录结果；非幂等无键拒绝。
 */
async function executeTaskToolCall(taskId, call, executor, opts = {}) {
  const tool = _str(call && call.tool);
  if (isNonIdempotentTool(tool) && !_str(call && call.idempotencyKey) && opts.enforceKey) {
    return { success: false, error: '缺失幂等键，禁止重复执行非幂等操作', idempotencyRejected: true };
  }
  const begun = beginToolCall(taskId, call, opts);
  if (!begun.ok) {
    return { success: false, error: `状态快照失败: ${begun.error}` };
  }
  if (begun.replay) {
    return Object.assign({}, begun.result, { _replayed: true, _idempotencyKey: begun.key });
  }
  let result;
  try {
    result = await executor();
  } catch (e) {
    result = { success: false, error: e && e.message ? e.message : String(e) };
  }
  completeToolCall(taskId, { key: begun.key, result, success: result && result.success !== false && !result.denied }, opts);
  return Object.assign({}, result, { _idempotencyKey: begun.key });
}

function resumeTask(taskId, opts = {}) {
  const snap = taskId ? loadSnapshot(taskId, opts) : loadLatestSnapshot(opts);
  if (!snap) {
    return { found: false, snapshot: null, completedSteps: [], pendingStep: null };
  }
  const steps = Array.isArray(snap.steps) ? snap.steps : [];
  const completed = steps.filter((s) => s && s.status === 'done');
  const pendingStep = steps.find((s) => s && s.status === 'pending') || null;
  return {
    found: true,
    snapshot: snap,
    completedSteps: completed,
    pendingStep,
    summary: `任务 ${snap.taskId} 状态=${snap.status} 已完成 ${completed.length}/${steps.length} 步`,
  };
}

module.exports = {
  SNAPSHOT_VERSION,
  snapshotPath,
  latestPointerPath,
  makeIdempotencyKey,
  isNonIdempotentTool,
  createSnapshot,
  loadSnapshot,
  saveSnapshot,
  loadLatestSnapshot,
  beginToolCall,
  completeToolCall,
  setTaskStatus,
  executeTaskToolCall,
  resumeTask,
};
