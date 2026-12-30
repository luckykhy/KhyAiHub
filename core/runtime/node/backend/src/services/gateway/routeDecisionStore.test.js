'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const store = require('./routeDecisionStore');

function withEnv(env, fn) {
  const keys = Object.keys(env);
  const prev = {};
  for (const k of keys) {
    prev[k] = process.env[k];
    process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = prev[k];
      }
    }
  }
}

test('recordDecision/recordOutcome 写 JSONL（可注入路径）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-route-decision-'));
  const file = path.join(dir, 'route-decision.jsonl');
  try {
    withEnv({ KHY_ROUTE_DECISION_OBSERVE: '1', KHY_ROUTE_DECISION_FILE: file }, () => {
      assert.strictEqual(store._resolveFile(process.env), path.resolve(file));
      assert.strictEqual(store.recordDecision({ ticketId: 'rt_x', ev: 'decision' }), true);
      assert.strictEqual(
        store.recordOutcome({ ticketId: 'rt_x', success: true, actualAdapter: 'claude' }),
        true
      );
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      assert.strictEqual(lines.length, 2);
      const first = JSON.parse(lines[0]);
      const second = JSON.parse(lines[1]);
      assert.strictEqual(first.ev, 'decision');
      assert.strictEqual(first.ticketId, 'rt_x');
      assert.strictEqual(second.ev, 'outcome');
      assert.strictEqual(second.success, true);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('门控关闭时不建目录、不写盘', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-route-decision-off-'));
  const file = path.join(dir, 'route-decision.jsonl');
  try {
    withEnv({ KHY_ROUTE_DECISION_OBSERVE: '0', KHY_ROUTE_DECISION_FILE: file }, () => {
      assert.strictEqual(store.recordDecision({ ticketId: 'rt_y' }), false);
      assert.strictEqual(fs.existsSync(file), false);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recordRerank 保留 from/to/reason', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-route-decision-rerank-'));
  const file = path.join(dir, 'route-decision.jsonl');
  try {
    withEnv({ KHY_ROUTE_DECISION_OBSERVE: '1', KHY_ROUTE_DECISION_FILE: file }, () => {
      store.recordRerank({
        ticketId: 'rt_z',
        from: ['claude|opus-5-5'],
        to: { adapter: 'api', model: 'step-5-preview' },
        reason: 'ranked_order',
      });
      const row = JSON.parse(fs.readFileSync(file, 'utf8').trim());
      assert.strictEqual(row.ev, 'rerank');
      assert.strictEqual(row.ticketId, 'rt_z');
      assert.strictEqual(row.reason, 'ranked_order');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
