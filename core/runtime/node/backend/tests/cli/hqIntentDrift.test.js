'use strict';

/**
 * hqIntentDrift.test.js — 意图-实际偏差门（2026-12-03）。
 *
 * 背景：用户指出「khyaihub 对人的意图和实际情况的偏差无法准确调整判断」。
 * 本次实现的根因是：任务书列了 17 个拍板点，AI 按默认档自行决定后照常 done，
 * 没有任何机器可读的「这是你的意图还是我的假设」这一层。
 *
 * 本文件锁三条：
 *   1. open_decisions 的形状校验（已裁决必须有人签名，AI 不代签）；
 *   2. reviewDoneBlockers：任一 pending → 拒绝翻 done（且不被前置 early-return 吞掉）；
 *      已否决 → warning（提示回滚/补记）；
 *   3. `hq task note` 的登记/确认/否决三条写入路径。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const H = require('../../../../../../terminal/src/cli/hqStore.js');
const HQH = require('../../../../../../terminal/src/cli/handlers/hq.js');

function withHqDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-intent-'));
  const prev = process.env.KHY_HQ_DIR;
  process.env.KHY_HQ_DIR = dir;
  fs.writeFileSync(
    path.join(dir, 'PROGRESS.json'),
    JSON.stringify(
      {
        version: '1.0',
        last_updated: '2026-01-01',
        schema: {},
        review_done_rule: {},
        domains: ['cli', 'gateway', 'services', 'kernel', 'frontend', 'khyquant', 'platform', 'packaging', 'cross'],
        task_types: ['feature', 'refactor', 'performance', 'quality', 'docs'],
        task_states: ['todo', 'doing', 'review', 'done'],
        priority_order: ['P0', 'P1', 'P2', 'P3'],
        tasks: [
          { id: 'T-001', title: '样本任务', domain: 'cross', type: 'feature', priority: 'P2', status: 'doing', updated: '2026-01-01' },
        ],
      },
      null,
      2
    ) + '\n',
    'utf8'
  );
  try {
    return fn(dir);
  } finally {
    if (prev === undefined) delete process.env.KHY_HQ_DIR;
    else process.env.KHY_HQ_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('validateTask：open_decisions 形状与签名纪律', () => {
  const base = { id: 'T-001', domain: 'cross', type: 'feature', priority: 'P2', status: 'doing' };
  assert.deepStrictEqual(
    H.validateTask({ ...base, open_decisions: [{ id: 'D-1', question: '用哪种默认？', status: 'pending' }] }),
    []
  );
  const noSigner = H.validateTask({
    ...base,
    open_decisions: [{ id: 'D-1', question: '用哪种默认？', status: 'confirmed' }],
  });
  assert.ok(noSigner.some((e) => e.includes('decided_by')), noSigner.join('\n'));
  const badStatus = H.validateTask({
    ...base,
    open_decisions: [{ id: 'D-1', question: 'q', status: 'later' }],
  });
  assert.ok(badStatus.some((e) => e.includes('status')));
});

test('reviewDoneBlockers：pending 拒绝 done（不被缺证据的 early-return 吞掉）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-intent-rb-'));
  try {
    const task = {
      id: 'T-001',
      acceptance: '有判据',
      open_decisions: [
        { id: 'D-1', question: '是否默认开？', ai_default: '默认开', status: 'pending' },
      ],
    };
    const r = H.reviewDoneBlockers(task, dir, path.join(dir, 'feedback'));
    assert.ok(r.blockers.some((b) => b.includes('待拍板项') && b.includes('D-1')), r.blockers.join('\n'));
    // 缺 evidence 的阻断也还在（两条互不覆盖）。
    assert.ok(r.blockers.some((b) => b.includes('evidence')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('reviewDoneBlockers：已否决的假设只 warn（提示回滚/补记）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-intent-rj-'));
  try {
    const task = {
      id: 'T-001',
      acceptance: '有判据',
      open_decisions: [
        { id: 'D-2', question: '是否关闭 evaluate？', status: 'rejected', decided_by: '孔浩原', decided_at: '2026-12-03' },
      ],
    };
    const r = H.reviewDoneBlockers(task, dir, path.join(dir, 'feedback'));
    assert.ok(!r.blockers.some((b) => b.includes('待拍板项')));
    assert.ok(r.warnings.some((w) => w.includes('D-2') && w.includes('被否决')), r.warnings.join('\n'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hq task note：登记 → 确认需签名 → 否决留理由', () => {
  withHqDir(() => {
    const add = HQH._applyNote('task', 'T-001', { decision: '拆分默认开还是 opt-in？', 'ai-default': '默认开' });
    assert.strictEqual(add.ok, true, JSON.stringify(add));
    assert.strictEqual(add.item.open_decisions.length, 1);
    assert.strictEqual(add.item.open_decisions[0].id, 'D-1');
    assert.strictEqual(add.item.open_decisions[0].status, 'pending');

    const noBy = HQH._applyNote('task', 'T-001', { 'decision-confirm': 'D-1' });
    assert.strictEqual(noBy.ok, false);
    assert.ok(noBy.error.includes('--by'));

    const ok = HQH._applyNote('task', 'T-001', { 'decision-confirm': 'D-1', by: '孔浩原' });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.item.open_decisions[0].status, 'confirmed');
    assert.strictEqual(ok.item.open_decisions[0].decided_by, '孔浩原');

    const second = HQH._applyNote('task', 'T-001', { decision: '第二个假设' });
    assert.strictEqual(second.item.open_decisions[1].id, 'D-2');
    const rejected = HQH._applyNote('task', 'T-001', {
      'decision-reject': 'D-2',
      by: '孔浩原',
      note: '不符合意图',
    });
    assert.strictEqual(rejected.ok, true);
    assert.strictEqual(rejected.item.open_decisions[1].status, 'rejected');
    assert.strictEqual(rejected.item.open_decisions[1].decision_note, '不符合意图');
  });
});
