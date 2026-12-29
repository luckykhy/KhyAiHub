'use strict';

/**
 * dualBrain/taskCapsule.js — 统一任务胶囊投影（纯函数，零 IO）。
 *
 * 同一份 durable task 记录投影成多个表面（capsule / widget / notification / line），
 * 语义进度用自然语言而非裸状态码。对标 RokBot 把 Task Capsule、Smart Widget、
 * Live Activity 统一成一套任务模型、各端只做投影的做法。
 */

const { stripWorkerRoutingAnchor } = require('./hiddenRoutingAnchor');

const STATUS_LABELS = Object.freeze({
  queued: '排队中',
  pending: '排队中',
  claimed: '已认领',
  running: '执行中',
  retry_wait: '等待重试',
  pausing: '暂停中',
  paused: '已暂停',
  cancelling: '取消中',
  cancelled: '已取消',
  killed: '已取消',
  succeeded: '已完成',
  completed: '已完成',
  failed: '失败',
  dead_letter: '失败（已停止重试）',
});

const ACTIONS_BY_STATUS = Object.freeze({
  queued: ['cancel'],
  pending: ['cancel'],
  claimed: ['pause', 'cancel', 'logs'],
  running: ['pause', 'cancel', 'logs'],
  retry_wait: ['cancel', 'logs'],
  pausing: ['cancel', 'logs'],
  paused: ['resume', 'cancel', 'logs'],
  cancelling: ['logs'],
  succeeded: ['logs'],
  completed: ['logs'],
  failed: ['retry', 'cancel', 'logs'],
  dead_letter: ['logs'],
  cancelled: ['logs'],
  killed: ['logs'],
});

function _normStatus(raw) {
  const s = String(raw == null ? '' : raw)
    .trim()
    .toLowerCase();
  if (!s) {
    return 'queued';
  }
  if (s === 'in_progress') {
    return 'running';
  }
  if (s === 'done') {
    return 'succeeded';
  }
  return s;
}

function _progressPct(task, status) {
  const raw = Number(task && task.progress_pct);
  if (Number.isFinite(raw)) {
    return Math.max(0, Math.min(100, Math.round(raw)));
  }
  if (status === 'succeeded' || status === 'completed') {
    return 100;
  }
  return 0;
}

function _titleOf(task) {
  const payload = (task && task.payload_json) || {};
  const raw = String(payload.prompt || payload.title || payload.command || payload.goal || '').trim();
  const cleaned = stripWorkerRoutingAnchor(raw).replace(/\s+/g, ' ');
  const title = cleaned || String((task && (task.title || task.type)) || '').trim() || '(未命名任务)';
  return title.length > 64 ? `${title.slice(0, 61)}...` : title;
}

function _errorOf(task) {
  const raw = task && (task.last_error || task.error || task.last_error_message);
  if (!raw) {
    return '';
  }
  if (typeof raw === 'string') {
    return raw.length > 120 ? `${raw.slice(0, 117)}...` : raw;
  }
  return String(raw.message || raw.error || raw.type || JSON.stringify(raw)).slice(0, 120);
}

function _semanticProgress(status, title, pct, error) {
  switch (status) {
    case 'queued':
    case 'pending':
      return `排队中，等待执行：${title}`;
    case 'claimed':
      return `已认领，准备开始：${title}`;
    case 'running':
      return pct > 0 ? `执行中（${pct}%）：${title}` : `执行中：${title}`;
    case 'retry_wait':
      return `等待重试：${title}`;
    case 'pausing':
      return `暂停中，等待当前步骤收尾：${title}`;
    case 'paused':
      return `已暂停，可恢复继续：${title}`;
    case 'cancelling':
      return `取消中，等待进程收尾：${title}`;
    case 'succeeded':
    case 'completed':
      return `已完成：${title}`;
    case 'failed':
      return error ? `失败：${error}` : `失败：${title}`;
    case 'dead_letter':
      return error ? `失败（已停止重试）：${error}` : '失败（已停止重试）';
    case 'cancelled':
    case 'killed':
      return `已取消：${title}`;
    default:
      return `${status}：${title}`;
  }
}

/**
 * 把 durable task 投影成统一任务胶囊。
 * @param {object} task
 * @param {object} [opts] { surface }
 * @returns {object|null}
 */
function buildTaskCapsule(task, opts = {}) {
  if (!task || typeof task !== 'object') {
    return null;
  }
  const status = _normStatus(task.status);
  const payload = task.payload_json && typeof task.payload_json === 'object' ? task.payload_json : {};
  const title = _titleOf(task);
  const progressPct = _progressPct(task, status);
  const error = _errorOf(task);
  const statusLabel = STATUS_LABELS[status] || status;
  const semanticProgress = _semanticProgress(status, title, progressPct, error);
  const actions = ACTIONS_BY_STATUS[status] ? ACTIONS_BY_STATUS[status].slice() : [];
  const capsule = {
    taskId: String(task.id || task.taskId || ''),
    title,
    kind: String(payload.kind || task.type || 'task'),
    status,
    statusLabel,
    progressPct,
    semanticProgress,
    error: error || null,
    actions,
    updatedAt: task.updated_at || task.updatedAt || null,
  };
  const surface = String(opts.surface || 'capsule');
  if (surface === 'widget') {
    return {
      ...capsule,
      surface: 'widget',
      badge: statusLabel,
      subtitle: semanticProgress,
      deepLink: `khy://tasks/${capsule.taskId}`,
    };
  }
  if (surface === 'notification') {
    return {
      ...capsule,
      surface: 'notification',
      body: semanticProgress,
      actionButtons: actions,
    };
  }
  if (surface === 'line') {
    return {
      ...capsule,
      surface: 'line',
      line: formatCapsuleLine(capsule),
    };
  }
  return capsule;
}

/** 单行文本投影（TUI/日志/终端用）。 */
function formatCapsuleLine(capsule) {
  if (!capsule || typeof capsule !== 'object') {
    return '';
  }
  const label = capsule.statusLabel || STATUS_LABELS[_normStatus(capsule.status)] || capsule.status || '';
  const detail = capsule.semanticProgress || capsule.title || '';
  return `[${label}] ${detail}`;
}

/** 批量投影，过滤空项。 */
function buildTaskCapsules(tasks, opts = {}) {
  return (Array.isArray(tasks) ? tasks : [])
    .map((t) => buildTaskCapsule(t, opts))
    .filter(Boolean);
}

module.exports = {
  STATUS_LABELS,
  ACTIONS_BY_STATUS,
  buildTaskCapsule,
  buildTaskCapsules,
  formatCapsuleLine,
  _internals: { _normStatus, _progressPct, _titleOf, _errorOf, _semanticProgress },
};
