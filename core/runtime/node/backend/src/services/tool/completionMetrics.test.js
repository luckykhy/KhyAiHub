'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { computeCompletionRate, recordTaskOutcome, recentCompletionRate, buildDoctorCheck } = require('./completionMetrics');

test('computeCompletionRate: completed/(completed+partial+failed)，cancelled 不入分母', () => {
  const now = 1_700_000_000_000;
  const day = 24 * 60 * 60 * 1000;
  const records = [
    { status: 'completed', at: now - day },
    { status: 'completed', at: now - 2 * day },
    { status: 'partial', at: now - 3 * day },
    { status: 'failed', at: now - 4 * day },
    { status: 'cancelled', at: now - day },
    { status: 'completed', at: now - 10 * day },
  ];
  const res = computeCompletionRate(records, { now, days: 7 });
  assert.equal(res.counts.completed, 2);
  assert.equal(res.counts.partial, 1);
  assert.equal(res.counts.failed, 1);
  assert.equal(res.counts.cancelled, 1);
  assert.equal(res.counts.total, 4);
  assert.equal(res.rate, 0.5);
});

test('computeCompletionRate: 无样本 rate=null', () => {
  const res = computeCompletionRate([], { now: Date.now() });
  assert.equal(res.rate, null);
  const doc = buildDoctorCheck({ file: path.join(os.tmpdir(), 'nonexistent-khy-outcomes.jsonl') });
  assert.match(doc.summary, /暂无任务样本/);
});

test('recordTaskOutcome + recentCompletionRate 往返与 doctor 展示', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-metrics-'));
  const file = path.join(dir, 'outcomes.jsonl');
  recordTaskOutcome({ taskId: 't1', status: 'completed', iterations: 2 }, file);
  recordTaskOutcome({ taskId: 't2', status: 'partial', iterations: 3, failed: [{ id: 'c1' }] }, file);
  recordTaskOutcome({ taskId: 't3', status: 'failed', iterations: 1 }, file);
  const stat = recentCompletionRate({ file });
  assert.equal(stat.counts.completed, 1);
  assert.equal(stat.counts.total, 3);
  assert.ok(Math.abs(stat.rate - 1 / 3) < 1e-9);
  const doc = buildDoctorCheck({ file, warnBelow: 0.8 });
  assert.equal(doc.ok, false);
  assert.match(doc.summary, /近7日真实完成率/);
  assert.match(doc.summary, /33\.3%/);
});
