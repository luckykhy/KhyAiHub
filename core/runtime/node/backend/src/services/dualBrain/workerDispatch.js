'use strict';

/**
 * dualBrain/workerDispatch.js — 双脑编排：前台对话 + 后台 worker 派发。
 *
 * khy 的后台 worker 沿用既有 backgroundTaskLauncher（detached `khy ai -p <prompt>` 进程）：
 * 每个 worker 天然拥有独立进程与独立上下文，派发后前台对话无需等待即可继续。
 * 本模块只补三件事（不新建第二套任务运行时）：
 *   1) 隐藏路由锚点只注入 worker prompt，不污染主对话前缀；
 *   2) 统一任务胶囊投影（语义进度/可用动作，供 TUI/桌面/通知共用）；
 *   3) 独立上下文探查（诚实说明为独立进程上下文，不假装能热压缩别进程的上下文）。
 *
 * 门控：KHY_DUAL_BRAIN_DISPATCH（默认开）；底层仍受 KHY_BG_TASKS 管辖。
 */

const anchor = require('./hiddenRoutingAnchor');
const taskCapsule = require('./taskCapsule');

function _flagEnabled(env, key, defaultOn = true) {
  const e = env || process.env;
  const raw = String(e[key] == null ? '' : e[key]).trim().toLowerCase();
  if (raw === '') {
    return defaultOn;
  }
  return !['0', 'false', 'off', 'no'].includes(raw);
}

function isEnabled(env) {
  return _flagEnabled(env, 'KHY_DUAL_BRAIN_DISPATCH', true);
}

function _isWorkerTask(task) {
  const payload = (task && task.payload_json) || {};
  return payload.source === 'bg_task' && payload.kind === 'agent';
}

function _launcher(deps) {
  return deps && deps.launcher ? deps.launcher : require('../backgroundTaskLauncher');
}

function _store(deps) {
  return deps && deps.store ? deps.store : require('../../tasks/largeTaskRuntimeStore');
}

/**
 * 把重任务派发到后台 worker，立即返回任务胶囊（不阻塞前台）。
 * @param {string} prompt worker 目标
 * @param {object} [opts] { cwd }
 * @param {object} [deps] { launcher, env }
 */
function dispatchWorker(prompt, opts = {}, deps = {}) {
  const text = String(prompt == null ? '' : prompt).trim();
  if (!text) {
    return { ok: false, error: 'worker 目标 prompt 不能为空。' };
  }
  const dualBrainEnabled = isEnabled(deps.env);
  const launcher = _launcher(deps);
  if (launcher && typeof launcher.isEnabled === 'function' && !launcher.isEnabled()) {
    return { ok: false, error: '后台任务已禁用（KHY_BG_TASKS=off）。' };
  }
  if (!launcher || typeof launcher.launch !== 'function') {
    return { ok: false, error: 'backgroundTaskLauncher 不可用。' };
  }
  // 门控只关新行为（锚点/双脑标记），不关既有后台 agent 派发能力（向后兼容）。
  const anchoredPrompt = dualBrainEnabled ? anchor.injectWorkerRoutingAnchor(text) : text;
  let launched;
  try {
    launched = launcher.launch({
      kind: 'agent',
      prompt: anchoredPrompt,
      cwd: opts.cwd || process.cwd(),
    });
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
  if (!launched || !launched.ok) {
    return { ok: false, error: (launched && launched.error) || '后台 worker 派发失败。' };
  }
  const task = launched.task || null;
  const capsule = taskCapsule.buildTaskCapsule(task);
  return {
    ok: true,
    taskId: task ? task.id : null,
    task,
    capsule,
    dualBrain: dualBrainEnabled,
    // 派发后前台可继续对话：单轮无需等待 worker 完成（对标双脑自动收尾）。
    frontdesk: {
      mode: dualBrainEnabled ? 'non_blocking' : 'legacy_dispatch',
      message: '已派发到后台 worker，前台可继续对话；进度见任务胶囊。',
      waitForWorker: false,
    },
  };
}

/** 列出 worker 任务（只取 bg_task/agent），按更新时间倒序投影为胶囊。 */
function listWorkers(filter = {}, deps = {}) {
  const store = _store(deps);
  let tasks = [];
  try {
    tasks = store.listTasks(filter || {}) || [];
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err), workers: [] };
  }
  const workers = tasks
    .filter(_isWorkerTask)
    .sort((a, b) => String((b && b.updated_at) || '').localeCompare(String((a && a.updated_at) || '')));
  return {
    ok: true,
    count: workers.length,
    workers: workers.map((t) => ({ taskId: t.id, ...taskCapsule.buildTaskCapsule(t) })),
  };
}

/**
 * 探查某个 worker 的独立上下文与胶囊状态。
 * 诚实边界：worker 运行在 detached 子进程里，其模型上下文不可由宿主热读取/压缩；
 * 宿主只能看到 durable 任务记录、输出日志与胶囊投影。
 */
function inspectWorker(taskId, deps = {}) {
  const id = String(taskId == null ? '' : taskId).trim();
  if (!id) {
    return { ok: false, error: 'taskId 为必填项。' };
  }
  const store = _store(deps);
  let task = null;
  try {
    task = store.getTask(id);
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
  if (!task) {
    return { ok: false, error: `未找到任务 ${id}。` };
  }
  const payload = task.payload_json && typeof task.payload_json === 'object' ? task.payload_json : {};
  const capsule = taskCapsule.buildTaskCapsule(task);
  return {
    ok: true,
    worker: _isWorkerTask(task),
    taskId: id,
    capsule,
    context: {
      isolated: true,
      mode: 'detached-process',
      threadId: `worker:${id}`,
      promptPreview: anchor.stripWorkerRoutingAnchor(String(payload.prompt || '')).slice(0, 200),
      note: 'worker 为独立进程/独立上下文；宿主无法热压缩它，进度以任务胶囊与日志为准。',
    },
  };
}

/** 停止 worker（委派 backgroundTaskLauncher.stop）。 */
function stopWorker(taskId, deps = {}) {
  const id = String(taskId == null ? '' : taskId).trim();
  if (!id) {
    return { ok: false, error: 'taskId 为必填项。' };
  }
  const launcher = _launcher(deps);
  if (!launcher || typeof launcher.stop !== 'function') {
    return { ok: false, error: 'backgroundTaskLauncher.stop 不可用。' };
  }
  try {
    return launcher.stop(id);
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

module.exports = {
  isEnabled,
  dispatchWorker,
  listWorkers,
  inspectWorker,
  stopWorker,
  _internals: { _isWorkerTask },
};
