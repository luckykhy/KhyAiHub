'use strict';

/**
 * records/taskEvents.js — task_event / task_checkpoint 旁路记录器。
 *
 * [DESIGN-ARCH-247] §5.2 / §6 步骤 6：任务状态迁移与检查点各成一行 JSONL。
 *
 * 关键取舍：`tasks/largeTaskRuntimeStore.js` 是 2600+ 行的存量巨石，R2b 禁止再加行。
 * 因此不改它，而是在调用侧用 Proxy 包一层 runtime 接口（orchestrator 本来就支持
 * `options.runtime` 注入）；gate 关时原样返回 target，逐字节零行为变更。
 */

const path = require('path');

const { isDualWriteEnabled, hashId, appendEntityRecord } = require('./entityLog');

const RECORDED_METHODS = new Set([
  'createTask',
  'claimTask',
  'startTask',
  'markSucceeded',
  'markFailed',
  'cancelTask',
  'updateTaskFields',
]);

function _isoNow() {
  return new Date().toISOString();
}

function _dayKey(iso) {
  return String(iso).slice(0, 10);
}

function _taskIdOf(args, result) {
  if (result && typeof result === 'object' && result.id) {
    return String(result.id);
  }
  const first = args && args[0];
  if (typeof first === 'string') {
    return first;
  }
  if (first && typeof first === 'object' && first.id) {
    return String(first.id);
  }
  return null;
}

function _payloadOf(args) {
  try {
    return JSON.stringify(args && args.length ? args : null).slice(0, 4000);
  } catch {
    return null;
  }
}

/**
 * 包装 runtime 接口：状态迁移方法成功后追加 task_event；saveCheckpoint 追加
 * task_checkpoint。gate 关或无 tasksDir 时原样返回 target。
 *
 * @param {object} target  largeTaskRuntimeStore 或同接口对象
 * @param {object} [opts]
 * @param {string} [opts.tasksDir]
 * @returns {object}
 */
function withTaskEventRecorder(target, opts = {}) {
  if (!target || !isDualWriteEnabled()) {
    return target;
  }
  const tasksDir = opts.tasksDir || require('../utils/dataHome').getDataDir('tasks');
  const sequences = new Map();

  function nextSeq(taskId) {
    const current = sequences.has(taskId) ? sequences.get(taskId) : 0;
    const next = current + 1;
    sequences.set(taskId, next);
    return next;
  }

  function recordEvent(method, args, result) {
    try {
      const taskId = _taskIdOf(args, result);
      if (!taskId) {
        return;
      }
      const at = _isoNow();
      const seq = nextSeq(taskId);
      const task = typeof target.getTask === 'function' ? target.getTask(taskId) : null;
      appendEntityRecord({
        entity: 'task_event',
        filePath: path.join(tasksDir, 'events', `${_dayKey(at)}.jsonl`),
        id: hashId('te', `${taskId}\u0000${method}\u0000${seq}\u0000${at}`),
        fields: {
          task_id: taskId,
          seq,
          type: `task.${method}`,
          at,
          payload: _payloadOf(args),
          status: task && task.status ? task.status : null,
        },
        ts: at,
      });
    } catch {
      /* 旁路失败不影响任务主路径 */
    }
  }

  function recordCheckpoint(args, result) {
    try {
      const taskId = _taskIdOf(args, result);
      if (!taskId) {
        return;
      }
      const at = _isoNow();
      const checkpointId =
        (result && (result.checkpointId || result.checkpoint_id || result.id)) ||
        hashId('ck', `${taskId}\u0000${at}`);
      appendEntityRecord({
        entity: 'task_checkpoint',
        filePath: path.join(tasksDir, 'checkpoints.jsonl'),
        id: hashId('tc', `${taskId}\u0000${checkpointId}`),
        fields: {
          checkpoint_id: String(checkpointId),
          task_id: taskId,
          step_no: result && Number.isInteger(result.stepNo) ? result.stepNo : null,
          progress_pct: result && Number.isFinite(result.progressPct) ? result.progressPct : null,
          state_blob_ref: (result && (result.stateRef || result.state_blob_ref)) || null,
          created_at: at,
        },
        ts: at,
      });
    } catch {
      /* 旁路失败不影响任务主路径 */
    }
  }

  return new Proxy(target, {
    get(obj, prop) {
      const value = obj[prop];
      if (typeof value !== 'function') {
        return value;
      }
      if (prop === 'saveCheckpoint') {
        return function recordedSaveCheckpoint(...args) {
          const result = value.apply(obj, args);
          recordCheckpoint(args, result);
          return result;
        };
      }
      if (RECORDED_METHODS.has(prop)) {
        return function recordedMutation(...args) {
          const result = value.apply(obj, args);
          recordEvent(prop, args, result);
          return result;
        };
      }
      return value.bind(obj);
    },
  });
}

module.exports = {
  RECORDED_METHODS,
  withTaskEventRecorder,
};
