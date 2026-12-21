'use strict';

/**
 * completionMetrics.js — 任务完成状态落盘与「真实完成率」统计。
 *
 * 口径: 真实完成率 = completed / (completed + partial + failed)；cancelled 不计入分母。
 * 状态枚举来自 taskCompletionVerifier.TASK_STATUS，不接受布尔 success。
 */

const fs = require('fs');
const path = require('path');
const { TASK_STATUS_VALUES } = require('./taskCompletionVerifier');

const FILE_NAME = 'outcomes.jsonl';

function _dataDir() {
  try {
    const { getDataDir } = require('../../utils/dataHome');
    return getDataDir('taskOutcomes');
  } catch {
    return path.join(process.cwd(), '.khy', 'taskOutcomes');
  }
}

function outcomesPath() {
  return path.join(_dataDir(), FILE_NAME);
}

function _normalizeStatus(status) {
  return TASK_STATUS_VALUES.includes(status) ? status : TASK_STATUS_VALUES[1]; // partial default
}

function readOutcomes(file) {
  const target = file || outcomesPath();
  let text = '';
  try {
    text = fs.readFileSync(target, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) {
      continue;
    }
    try {
      const rec = JSON.parse(s);
      if (rec && typeof rec === 'object') {
        out.push(rec);
      }
    } catch {
      /* skip corrupt line */
    }
  }
  return out;
}

function recordTaskOutcome(meta = {}, file) {
  const rec = {
    taskId: String(meta.taskId || meta.sessionId || 'unknown'),
    status: _normalizeStatus(meta.status),
    at: Number.isFinite(Number(meta.at)) ? Number(meta.at) : Date.now(),
    reason: String(meta.reason || ''),
    iterations: Number.isFinite(Number(meta.iterations)) ? Number(meta.iterations) : 0,
    failedCount: Array.isArray(meta.failed) ? meta.failed.length : 0,
  };
  try {
    const target = file || outcomesPath();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.appendFileSync(target, JSON.stringify(rec) + '\n', 'utf8');
    return rec;
  } catch {
    return rec;
  }
}

function computeCompletionRate(records, opts = {}) {
  const now = Number.isFinite(Number(opts.now)) ? Number(opts.now) : Date.now();
  const days = Number(opts.days) > 0 ? Number(opts.days) : 7;
  const from = now - days * 24 * 60 * 60 * 1000;
  const counts = { completed: 0, partial: 0, failed: 0, cancelled: 0, total: 0 };
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec !== 'object') {
      continue;
    }
    const at = Number(rec.at);
    if (Number.isFinite(at) && at < from) {
      continue;
    }
    const status = _normalizeStatus(rec.status);
    counts[status] += 1;
  }
  const denom = counts.completed + counts.partial + counts.failed;
  counts.total = denom;
  const rate = denom > 0 ? counts.completed / denom : null;
  return { rate, counts, days };
}

function recentCompletionRate(opts = {}) {
  return computeCompletionRate(readOutcomes(opts.file), opts);
}

function buildDoctorCheck(opts = {}) {
  const stat = recentCompletionRate(opts);
  const pct = stat.rate == null ? null : Math.round(stat.rate * 1000) / 10;
  const warnBelow = Number(opts.warnBelow) > 0 ? Number(opts.warnBelow) : 0.8;
  const ok = stat.rate == null ? true : stat.rate >= warnBelow;
  const summary =
    stat.rate == null
      ? '暂无任务样本'
      : `近${stat.days}日真实完成率 ${pct}% (${stat.counts.completed}/${stat.counts.total})`;
  return {
    category: '任务质量',
    label: '近 7 日真实完成率',
    ok,
    level: ok ? 'ok' : 'warn',
    detail: `completed=${stat.counts.completed} partial=${stat.counts.partial} failed=${stat.counts.failed} cancelled=${stat.counts.cancelled}`,
    summary,
    note: '口径：completed / (completed + partial + failed)；验证未通过或未声明验收条件的任务记 partial',
    ...(ok ? {} : { fix: '查看最近 partial/failed 任务的未通过项清单并补齐验收条件' }),
  };
}

module.exports = {
  FILE_NAME,
  outcomesPath,
  readOutcomes,
  recordTaskOutcome,
  computeCompletionRate,
  recentCompletionRate,
  buildDoctorCheck,
};
