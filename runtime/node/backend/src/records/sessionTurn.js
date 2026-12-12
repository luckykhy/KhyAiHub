'use strict';

/**
 * records/sessionTurn.js — session_turn 轮头 writer。
 *
 * [DESIGN-ARCH-247] §5.2：一个 turn 只落轮头与结果；工具调用拆到
 * tool_call_event（既有 trace-events 事件流），不把 toolChain 塞回轮头。
 *
 * 目标：T1-domains/sessions/turns/<sessionId>/<turnId>.json
 * 写入用 tmp+rename，避免半写；receipt 仍是主路径，本文件只是旁路。
 */

const fs = require('fs');
const path = require('path');

const { createRecord } = require('./envelope');

function safeSegment(value, fallback) {
  const text = String(value == null ? '' : value);
  const cleaned = text.replace(/[^0-9A-Za-z._-]+/g, '_').slice(0, 120);
  if (cleaned && cleaned !== '.' && cleaned !== '..') {
    return cleaned;
  }
  return fallback;
}

/**
 * 把一张已 finalize 的 receipt 投影成 session_turn 轮头并原子落盘。
 *
 * @param {object} input
 * @param {string} input.dir     轮头目录（调用方用 dataHome 解析）
 * @param {object} input.receipt receiptService 的收据对象
 * @returns {string|null} 写入的文件路径；入参不完整时 null
 */
function writeSessionTurn(input) {
  const { dir, receipt } = input || {};
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new TypeError('sessionTurn: dir must be a non-empty string');
  }
  if (!receipt || typeof receipt !== 'object' || !receipt.id) {
    return null;
  }

  const record = createRecord(
    'session_turn',
    {
      id: String(receipt.id),
      session_id: receipt.sessionId || null,
      trace_id: receipt.traceId || null,
      request_id: receipt.requestId || null,
      status: receipt.status || null,
      goal: receipt.goal || '',
      plan: receipt.plan || '',
      started_at: receipt.startedAt || null,
      finalized_at: receipt.finalizedAt || null,
      duration_ms: Number.isFinite(receipt.durationMs) ? receipt.durationMs : null,
      outcome: receipt.outcome || null,
      finalize_reason: receipt.finalizeReason || null,
      counts: receipt.counts || null,
      artifacts_summary: receipt.artifacts && receipt.artifacts.summary ? receipt.artifacts.summary : '',
      error: receipt.error || null,
    },
    { ts: receipt.finalizedAt || receipt.startedAt || undefined }
  );

  const turnId = safeSegment(record.id, 'turn');
  const filePath = path.join(dir, `${turnId}.json`);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
  return filePath;
}

module.exports = {
  safeSegment,
  writeSessionTurn,
};
