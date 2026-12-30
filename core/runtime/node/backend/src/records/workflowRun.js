'use strict';

/**
 * records/workflowRun.js — workflow_run 事件旁路（[DESIGN-ARCH-247] §6 步骤 7）。
 *
 * `workflow_runs.log_json` 仍是 T0/T1 数据库里的运行状态；本模块只把每个
 * 节点日志事件追加到 `T1-domains/_unsorted/khyquant/runs/<runId>/events.jsonl`，
 * 供按序重放与跨运行查询。数据库行与 JSONL 事件是同一事实的两个视图，事件流
 * 不反向驱动执行。
 */

const crypto = require('crypto');
const path = require('path');

const { appendEntityRecord, isDualWriteEnabled } = require('./entityLog');

const ENTITY = 'workflow_run';

function eventId(runId, entry) {
  const seed =
    String(runId) +
    ':' +
    String((entry && entry.nodeId) || '') +
    ':' +
    String((entry && entry.status) || '') +
    ':' +
    Date.now() +
    ':' +
    crypto.randomBytes(4).toString('hex');
  return 'wr_' + crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
}

/**
 * Append one workflow run event.
 *
 * @param {object} input
 * @param {string} input.runsDir   directory that holds <runId>/events.jsonl
 * @param {string|number} input.runId
 * @param {object} input.entry     node log entry (or a run-status synthetic entry)
 * @param {string} [input.ts]
 * @returns {object|null} record, or null when the dual-write gate is off
 */
function appendWorkflowRunEvent(input) {
  const { runsDir, runId, entry, ts } = input || {};
  if (typeof runsDir !== 'string' || runsDir.trim() === '') {
    throw new TypeError('workflowRun: runsDir must be a non-empty string');
  }
  if (runId === undefined || runId === null || String(runId) === '') {
    throw new TypeError('workflowRun: runId is required');
  }
  if (!isDualWriteEnabled()) return null;
  return appendEntityRecord({
    entity: ENTITY,
    filePath: path.join(runsDir, String(runId), 'events.jsonl'),
    id: eventId(runId, entry),
    fields: {
      run_id: String(runId),
      node_id: (entry && entry.nodeId) || null,
      status: (entry && entry.status) || null,
      seq: Number.isFinite(entry && entry.seq) ? entry.seq : null,
      summary: (entry && entry.summary) || null,
      payload: entry || {},
    },
    ts,
  });
}

module.exports = {
  ENTITY,
  eventId,
  appendWorkflowRunEvent,
};
