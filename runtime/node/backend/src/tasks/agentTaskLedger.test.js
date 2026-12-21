'use strict';
// agentTaskLedger.test.js — Agent 任务账本：9 目标 + 6 场景契约。
// Run: node --require ./tests/nodeTestEnvPin.cjs --test src/tasks/agentTaskLedger.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-task-ledger-'));
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_AGENT_TASK_LEDGER = '1';

const L = require('./agentTaskLedger');

function freshId(prefix = 't') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function reset() {
  try {
    fs.rmSync(L._root(), { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

// ── 目标 1：task_id / session_id / 状态 / 执行记录独立 ────────────────────
test('G1 每个任务独立 task_id / session_id / 状态 / 执行记录', () => {
  reset();
  const a = L.createTask({ sessionId: 'sess-A', title: 'task A' });
  const b = L.createTask({ sessionId: 'sess-B', title: 'task B' });
  assert.notEqual(a.taskId, b.taskId);
  assert.equal(a.sessionId, 'sess-A');
  assert.equal(b.sessionId, 'sess-B');
  assert.equal(a.status, 'pending');
  assert.equal(L.getTask(a.taskId).title, 'task A');
  assert.equal(L.listTasks({ sessionId: 'sess-A' }).length, 1);
});

// ── 目标 2：模型请求 / 工具调用 / 结果 / 终态全部持久化 ──────────────────
test('G2 每轮模型请求、工具调用、结果、终态落到 events.jsonl', () => {
  reset();
  const t = L.createTask({ sessionId: 'sess-log' });
  L.claim(t.taskId);
  L.recordModelRequest(t.taskId, { round: 1, model: 'm1' });
  const g = L.beginTool(t.taskId, 'WriteFile', { path: 'a.txt' });
  L.finishTool(t.taskId, g.key, { written: true });
  L.transition(t.taskId, L.STATUS.SUCCESS, { result: 'done' });
  const { events } = L.getEventsSince(t.taskId, 0);
  const types = events.map((e) => e.type);
  for (const required of ['task.created', 'status', 'model.request', 'tool.call', 'tool.result']) {
    assert.ok(types.includes(required), `事件流必须含 ${required}`);
  }
  assert.ok(events.every((e, i) => i === 0 || e.seq > events[i - 1].seq), 'seq 必须单调递增');
  const resultEvent = events.find((e) => e.type === 'tool.result');
  assert.equal(resultEvent.ok, true);
});

// ── 目标 6：七态区分与终态不可逆 ─────────────────────────────────────────
test('G6 七态区分；终态不可被改写；waiting 可逆回 running', () => {
  reset();
  const t = L.createTask({ sessionId: 's-states' });
  L.claim(t.taskId); // pending → running
  assert.equal(L.getTask(t.taskId).status, 'running');
  assert.ok(L.transition(t.taskId, L.STATUS.WAITING));
  assert.equal(L.getTask(t.taskId).status, 'waiting');
  assert.ok(L.transition(t.taskId, L.STATUS.RUNNING)); // waiting → running 合法
  assert.ok(L.transition(t.taskId, L.STATUS.SUCCESS));
  assert.equal(L.transition(t.taskId, L.STATUS.RUNNING), null, 'success 不可回退');
  assert.equal(L.getTask(t.taskId).status, 'success');
  const names = Object.values(L.STATUS);
  assert.deepEqual(names.sort(), [
    'cancelled', 'failed', 'interrupted', 'pending', 'running', 'success', 'waiting',
  ]);
});

// ── 目标 4/5/9：工具级幂等；成功结果回放；恢复以历史记录为准 ─────────────
test('G4/G9 工具成功后重放：beginTool 返回 replay，绝不重跑', () => {
  reset();
  const t = L.createTask({ sessionId: 's-idem' });
  L.claim(t.taskId);
  let realExecutions = 0;
  const args = { path: 'report.md', content: 'x' };

  const first = L.beginTool(t.taskId, 'WriteFile', args);
  assert.equal(first.decision, 'execute');
  realExecutions += 1;
  L.finishTool(t.taskId, first.key, { ok: true, bytes: 1 });

  // 模拟断线重连 / 重复提交：相同 task + 工具 + 参数
  const replay = L.beginTool(t.taskId, 'WriteFile', args);
  assert.equal(replay.decision, 'replay');
  assert.deepEqual(replay.result, { ok: true, bytes: 1 });
  assert.ok(L.hasSuccessfulTool(t.taskId, 'WriteFile', args).executed);
  assert.equal(realExecutions, 1, '幂等命中时不应再次真实执行');

  // 恢复摘要只依据落盘收据，不依赖模型记忆
  const summary = L.summarizeResume(t.taskId);
  assert.equal(summary.executedTools.length, 1);
  assert.equal(summary.executedTools[0].tool, 'WriteFile');
});

test('G5 参数顺序不同视为同一调用（规范化哈希）', () => {
  reset();
  const t = L.createTask({ sessionId: 's-canon' });
  const k1 = L.beginTool(t.taskId, 'Submit', { a: 1, b: 2 });
  const k2 = L.beginTool(t.taskId, 'Submit', { b: 2, a: 1 });
  assert.equal(k1.key, k2.key, '键顺序不同的等价参数必须同 key');
});

test('G5 进行中调用的去重：并发重复提交返回 waiting 而非 execute', () => {
  reset();
  const t = L.createTask({ sessionId: 's-conc' });
  const p = L.beginTool(t.taskId, 'Delete', { id: 'x' });
  assert.equal(p.decision, 'execute');
  const dup = L.beginTool(t.taskId, 'Delete', { id: 'x' });
  assert.equal(dup.decision, 'waiting', '进行中时重复提交必须去重');
});

// ── 目标 3：SSE 断线从游标续传，不重复推送 ────────────────────────────────
test('G3 游标续传：断线后只返回 cursor 之后的新事件', () => {
  reset();
  const t = L.createTask({ sessionId: 's-sse' });
  L.recordModelRequest(t.taskId, { round: 1 });
  const before = L.getEventsSince(t.taskId, 0);
  const cursor = before.cursor;
  assert.ok(cursor >= 2);

  // 断线期间又产生了新事件
  L.recordModelRequest(t.taskId, { round: 2 });
  L.beginTool(t.taskId, 'Search', { q: 'k' });
  const resumed = L.getEventsSince(t.taskId, cursor);
  assert.ok(resumed.events.length >= 2);
  assert.ok(resumed.events.every((e) => e.seq > cursor), '续传不得包含已确认事件');
  assert.equal(resumed.cursor > cursor, true);

  // 页面刷新后再连：cursor 相同 → 无重复
  const again = L.getEventsSince(t.taskId, resumed.cursor);
  assert.equal(again.events.length, 0, '游标之后无新事件时不应重放');
});

// ── 目标 7：进程异常退出 → 识别未完成 → 标 interrupted ────────────────────
test('G7 崩溃恢复：owner 进程已死的活动任务标 interrupted，幂等', () => {
  reset();
  const t = L.createTask({ sessionId: 's-crash' });
  L.claim(t.taskId);
  // 模拟 owner 已死：注入 pidAlive 恒 false
  const r1 = L.recoverInterrupted({ pidAlive: () => false });
  assert.ok(r1.interrupted.includes(t.taskId));
  assert.equal(L.getTask(t.taskId).status, 'interrupted');
  const r2 = L.recoverInterrupted({ pidAlive: () => false });
  assert.equal(r2.interrupted.length, 0, '恢复必须幂等');
});

test('G7 owner 存活的任务不被误标中断', () => {
  reset();
  const t = L.createTask({ sessionId: 's-live' });
  L.claim(t.taskId);
  const r = L.recoverInterrupted({ pidAlive: () => true });
  assert.equal(r.interrupted.length, 0);
  assert.equal(L.getTask(t.taskId).status, 'running');
});

test('G7 从未认领的 pending 是正常排队，不算中断', () => {
  reset();
  const t = L.createTask({ sessionId: 's-queue' });
  const r = L.recoverInterrupted({ pidAlive: () => false });
  assert.equal(r.interrupted.length, 0);
  assert.equal(L.getTask(t.taskId).status, 'pending');
});

// ── 目标 8：用户取消 → 持久化 → 禁止后台继续 ─────────────────────────────
test('G8 取消持久化：cancel.flag 落盘，shouldStop 拦截后台执行', () => {
  reset();
  const t = L.createTask({ sessionId: 's-cancel' });
  L.claim(t.taskId);
  assert.equal(L.shouldStop(t.taskId), false);
  L.cancelTask(t.taskId, '用户点了停止');
  assert.equal(L.getTask(t.taskId).status, 'cancelled');
  assert.equal(L.isCancelled(t.taskId), true);
  assert.equal(L.shouldStop(t.taskId), true, '取消后后台必须在危险点停下');
  // 即使状态文件被回滚，cancel.flag 仍能独立拦截
  const flag = path.join(L._taskDir(t.taskId), 'cancel.flag');
  assert.equal(fs.existsSync(flag), true);
  assert.equal(JSON.parse(fs.readFileSync(flag, 'utf-8')).reason, '用户点了停止');
});

// ── 场景 6：多会话并发互不干扰 ────────────────────────────────────────────
test('场景6 多会话并发：多个 task/session 并行，状态与收据互不串', async () => {
  reset();
  const N = 12;
  const tasks = await Promise.all(
    Array.from({ length: N }, (_, i) =>
      Promise.resolve().then(() => {
        const t = L.createTask({ sessionId: `sess-${i}` });
        L.claim(t.taskId);
        return t;
      }))
  );
  const sessions = new Set(tasks.map((t) => t.sessionId));
  assert.equal(sessions.size, N, '每个任务应属独立会话');

  await Promise.all(
    tasks.map((t, i) =>
      Promise.resolve().then(() => {
        L.recordModelRequest(t.taskId, { round: i + 1, model: `m${i}` });
        const g = L.beginTool(t.taskId, 'Write', { slot: i });
        L.finishTool(t.taskId, g.key, { slot: i });
        L.transition(t.taskId, L.STATUS.SUCCESS, { result: `r${i}` });
      }))
  );

  for (let i = 0; i < N; i += 1) {
    const t = L.getTask(tasks[i].taskId);
    assert.equal(t.status, 'success');
    assert.equal(t.result, `r${i}`);
    assert.equal(L.hasSuccessfulTool(t.taskId, 'Write', { slot: i }).executed, true);
    assert.equal(L.hasSuccessfulTool(t.taskId, 'Write', { slot: (i + 1) % N }).executed, false);
  }
});

// ── 门控：关闭 → 无副作用 ─────────────────────────────────────────────────
test('门控 KHY_AGENT_TASK_LEDGER=0 时写退化为 no-op', () => {
  reset();
  const env = { KHY_AGENT_TASK_LEDGER: '0' };
  const t = L.createTask({ sessionId: 's-off' }, { env });
  assert.ok(t, '返回值结构保持不变');
  assert.equal(fs.existsSync(L._taskPath(t.taskId)), false, '关闭时不得落盘');
  assert.equal(L._enabled({ KHY_AGENT_TASK_LEDGER: '0' }), false);
});
