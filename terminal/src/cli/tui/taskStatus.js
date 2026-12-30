'use strict';

/**
 * taskStatus — single task-status source for the TUI main area, sidebar and
 * footer. No surface may derive its own status from a hand-picked field.
 *
 * TASK_STATUS: running | waiting_permission | succeeded | partial | failed | cancelled
 * Contract: pure decision leaf (reads only arguments), never throws.
 */

const {
  classifyFailureResult,
  classifyError,
} = require('../../../../core/runtime/node/backend/src/services/gateway/taskErrorClassifier');

const TASK_STATUS = Object.freeze({
  RUNNING: 'running',
  WAITING_PERMISSION: 'waiting_permission',
  SUCCEEDED: 'succeeded',
  PARTIAL: 'partial',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
});

const _BUSY = new Set([
  'thinking',
  'streaming',
  'tool',
  'compacting',
  'local',
  'memory-recall',
  'request',
  'generating',
  'waiting',
  'running',
]);

function _norm(s) {
  return String(s == null ? '' : s).trim().toLowerCase();
}

function deriveOutcomeStatus(outcome) {
  const o = outcome && typeof outcome === 'object' ? outcome : null;
  if (!o) return null;
  if (Object.values(TASK_STATUS).includes(o.status)) return o.status;
  const result = o.result && typeof o.result === 'object' ? o.result : null;
  if (result && result.taskStatus && Object.values(TASK_STATUS).includes(String(result.taskStatus).toLowerCase())) {
    const explicit = String(result.taskStatus).toLowerCase();
    if (explicit === TASK_STATUS.SUCCEEDED || explicit === TASK_STATUS.PARTIAL || explicit === TASK_STATUS.FAILED || explicit === TASK_STATUS.CANCELLED) {
      return explicit;
    }
  }
  if (o.error != null) {
    const c = classifyError(o.error, {
      abortReason: _norm(o.abortReason),
      timedOut: o.timedOut === true,
      userInitiated: o.userInitiated === true || o.aborted === true,
    });
    return c.code === 'user_cancelled' ? TASK_STATUS.CANCELLED : TASK_STATUS.FAILED;
  }
  if (o.aborted === true) return TASK_STATUS.CANCELLED;
  if (result) {
    const cls = result.taskErrorClass
      ? { code: result.taskErrorClass }
      : classifyFailureResult(result, {
          abortReason: result.abortReason || o.abortReason || '',
          timedOut: o.timedOut === true,
          userInitiated: o.userInitiated === true,
        });
    const failed =
      result.success === false ||
      !!result.failureCode ||
      !!result.failureEnvelope ||
      !!result.failureDetails ||
      result.cancelled === true ||
      !!result.errorType ||
      result.taskErrorClass === 'user_cancelled';
    if (failed) {
      if (cls.code === 'user_cancelled') return TASK_STATUS.CANCELLED;
      if (result.partial === true || result.loopStoppedByLimit === true || result.taskStatus === 'partial') return TASK_STATUS.PARTIAL;
      return TASK_STATUS.FAILED;
    }
    // Failure blocks / attachment failures can arrive as a reply body without
    // structured error fields when a loop wrapper drops them; never label such
    // a turn as "✓ 本轮完成".
    const _replyBody = String(result.reply || result.content || result.text || '');
    if (
      /^\s*本轮未成功/m.test(_replyBody) ||
      _replyBody.includes('我暂时无法直接读取') ||
      _replyBody.includes('附件没有解析成功')
    ) {
      if (result.partial === true || result.loopStoppedByLimit === true || result.taskStatus === 'partial') return TASK_STATUS.PARTIAL;
      return TASK_STATUS.FAILED;
    }
    if (
      result.success === true ||
      (!result.errorType && (result.reply || result.content || result.text || result.toolCallLog))
    ) {
      return TASK_STATUS.SUCCEEDED;
    }
  }
  if (o.ok === true) return TASK_STATUS.SUCCEEDED;
  if (o.ok === false) return TASK_STATUS.FAILED;
  return null;
}

function resolveTaskStatus(input = {}) {
  try {
    const o = input && typeof input === 'object' ? input : {};
    const pending =
      o.pendingPermission === true ||
      !!o.controlRequest ||
      (o.outcome && o.outcome.pendingPermission === true);
    if (pending) return TASK_STATUS.WAITING_PERMISSION;
    if (o.streaming === true) return TASK_STATUS.RUNNING;
    if (_BUSY.has(_norm(o.status))) return TASK_STATUS.RUNNING;
    return deriveOutcomeStatus(o.outcome);
  } catch {
    return null;
  }
}

/** Error code carried by an outcome/result, for labels like 失败（timeout）. */
function outcomeErrorCode(outcome) {
  const o = outcome && typeof outcome === 'object' ? outcome : {};
  const r = o.result && typeof o.result === 'object' ? o.result : {};
  const raw = String(r.errorType || '').trim();
  if (raw) return raw;
  if (r.taskErrorClass) return r.taskErrorClass;
  if (o.errorCode) return o.errorCode;
  const thisClass = o.classification && o.classification.code;
  if (thisClass) return thisClass;
  try {
    if (o.error != null) {
      const ec = classifyError(o.error, {
        abortReason: o.abortReason || '',
        timedOut: o.timedOut === true,
        userInitiated: o.userInitiated === true || o.aborted === true,
      });
      return ec.code;
    }
    const cls = classifyFailureResult(r, { abortReason: o.abortReason || r.abortReason || '' });
    return cls.code;
  } catch {
    return 'unknown';
  }
}

/** Current-turn title used in the sidebar notification list. */
function taskStatusLabel(status, errorCode) {
  const s = _norm(status);
  const c = _norm(errorCode);
  if (s === TASK_STATUS.SUCCEEDED) return '✓ 本轮完成';
  if (s === TASK_STATUS.PARTIAL) return '◐ 本轮部分完成';
  if (s === TASK_STATUS.CANCELLED) return '✗ 本轮失败（cancelled）';
  if (s === TASK_STATUS.FAILED) return c ? `✗ 本轮失败（${c}）` : '✗ 本轮失败';
  if (s === TASK_STATUS.RUNNING) return '◐ 本轮进行中';
  if (s === TASK_STATUS.WAITING_PERMISSION) return '⏸ 等待授权';
  return '';
}

/** Collapsed label for previous turns in the sidebar. */
function previousTurnLabel(status) {
  const s = _norm(status);
  if (!s) return '';
  if (s === TASK_STATUS.SUCCEEDED) return '上一轮 ✓ 完成';
  if (s === TASK_STATUS.PARTIAL) return '上一轮 ◐ 部分完成';
  if (s === TASK_STATUS.CANCELLED || s === TASK_STATUS.FAILED) return '上一轮 ✗ 失败';
  if (s === TASK_STATUS.WAITING_PERMISSION) return '上一轮 ⏸ 等待授权';
  return '上一轮 ◐ 进行中';
}

/** Unified elapsed ms for turn start/end/now (all three surfaces use this). */
function turnElapsedMs(input = {}) {
  const o = input && typeof input === 'object' ? input : {};
  const start = Number(o.startedAt) || 0;
  if (!start) return 0;
  const endRaw = Number(o.endedAt) || 0;
  const end = endRaw > 0 ? endRaw : Number(o.nowTick) > 0 ? Number(o.nowTick) : Date.now();
  return Math.max(0, end - start);
}

/** Unified short duration label (e.g. 8s / 1m30s / 3.2s). */
function formatElapsed(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (n < 10000) return n > 0 ? `${(n / 1000).toFixed(1)}s` : '0s';
  const totalSec = Math.round(n / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s ? `${m}m ${s}s` : `${m}m`;
}

function isFailureStatus(status) {
  return status === TASK_STATUS.FAILED || status === TASK_STATUS.CANCELLED;
}

function isTerminalStatus(status) {
  return (
    status === TASK_STATUS.SUCCEEDED ||
    status === TASK_STATUS.PARTIAL ||
    status === TASK_STATUS.FAILED ||
    status === TASK_STATUS.CANCELLED
  );
}

module.exports = {
  TASK_STATUS,
  resolveTaskStatus,
  deriveOutcomeStatus,
  taskStatusLabel,
  previousTurnLabel,
  outcomeErrorCode,
  turnElapsedMs,
  formatElapsed,
  isFailureStatus,
  isTerminalStatus,
};
