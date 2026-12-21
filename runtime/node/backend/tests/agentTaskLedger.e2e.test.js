'use strict';
// agentTaskLedger.e2e.test.js — 真实 HTTP/SSE + 跨进程重启 + 工具闸门端到端证据。
// Run: node --require ./tests/nodeTestEnvPin.cjs --test tests/agentTaskLedger.e2e.test.js

const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-ledger-e2e-'));
process.env.KHY_DATA_HOME = TMP;
process.env.KHY_AGENT_TASK_LEDGER = '1';

const ledger = require('../src/tasks/agentTaskLedger');

function httpJson(port, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = http.request(
      { host: '127.0.0.1', port, method, path: urlPath,
        headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} },
      (res) => {
        let buf = '';
        res.on('data', (c) => (buf += c));
        res.on('end', () => {
          try { resolve({ status: res.statusCode, json: JSON.parse(buf) }); }
          catch { resolve({ status: res.statusCode, raw: buf }); }
        });
      }
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

// 带 Last-Event-ID 连 SSE，收集首批事件后主动断开（模拟网络断开/页面刷新）。
function sseOnce(port, taskId, lastEventId, maxEvents = 2) {
  return new Promise((resolve, reject) => {
    const headers = lastEventId ? { 'Last-Event-ID': String(lastEventId) } : {};
    const req = http.request(
      { host: '127.0.0.1', port, path: `/api/agent-tasks/${taskId}/events`, headers },
      (res) => {
        let buf = '';
        const events = [];
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          req.destroy();
          resolve({ status: res.statusCode, events });
        };
        res.on('data', (chunk) => {
          buf += chunk.toString();
          const frames = buf.split('\n\n');
          buf = frames.pop();
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try { events.push(JSON.parse(dataLine.slice(6))); } catch { /* skip */ }
          }
          if (events.length >= maxEvents) finish();
        });
        setTimeout(finish, 2500); // 超时兜底（活动式：收到足够事件立即结束）
      }
    );
    req.on('error', reject);
    req.end();
  });
}

// ── 场景：真实 HTTP SSE 断线 → 带游标重连 → 不重放旧事件 ─────────────────
test('E2E 网络断开/页面刷新：SSE 从 Last-Event-ID 续传，不重复已确认事件', async () => {
  const task = ledger.createTask({ sessionId: 'e2e-sse' });
  ledger.claim(task.taskId);

  // 用 stub 替换 auth，使路由可在无 DB 测试环境挂载（真实鉴权在生产仍生效）
  const authPath = require.resolve('../src/middleware/auth');
  require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true,
    exports: { authenticateToken: (req, res, next) => next() },
  };
  const express = require('express');
  const app = express();
  app.use(express.json());
  app.use('/api/agent-tasks', require('../src/routes/agentTasks'));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  try {
    // 先产生 3 个事件
    ledger.recordModelRequest(task.taskId, { round: 1 });
    ledger.recordModelRequest(task.taskId, { round: 2 });
    ledger.recordModelRequest(task.taskId, { round: 3 });

    // 首次连接：收到前 2 个事件后断开
    const first = await sseOnce(port, task.taskId, null, 2);
    assert.equal(first.status, 200);
    assert.ok(first.events.length >= 2);
    const ack = Math.max(...first.events.map((e) => e.seq));

    // 断线期间又产生新事件
    ledger.recordModelRequest(task.taskId, { round: 4 });

    // 重连：带 Last-Event-ID=ack
    const resumed = await sseOnce(port, task.taskId, ack, 1);
    assert.ok(resumed.events.length >= 1, '重连必须收到断线期间的新事件');
    assert.ok(resumed.events.every((e) => e.seq > ack), '重连不得重放已确认(<=ack)事件');

    const snap = await httpJson(port, 'GET', `/api/agent-tasks/${task.taskId}`);
    assert.equal(snap.json.success, true);
    assert.equal(snap.json.data.task.taskId, task.taskId);
    assert.ok(snap.json.data.resume.lastSeq >= ack);
  } finally {
    server.close();
  }
});

// ── 场景：真实跨进程重启 → 服务启动时恢复未完成为 interrupted ────────────
test('E2E 服务重启：子进程执行启动恢复，把遗留 running 标 interrupted', () => {
  const task = ledger.createTask({ sessionId: 'e2e-restart' });
  ledger.claim(task.taskId);
  assert.equal(ledger.getTask(task.taskId).status, 'running');

  // 子进程带同样的 KHY_DATA_HOME 启动，跑 recoverInterrupted（ownerPid 是父进程，已≠子进程视角）
  const script = `
    process.env.KHY_DATA_HOME = ${JSON.stringify(TMP)};
    const L = require(${JSON.stringify(path.join(__dirname, '../src/tasks/agentTaskLedger.js'))});
    const r = L.recoverInterrupted({ pidAlive: () => false });
    process.stdout.write(JSON.stringify(r));
  `;
  const out = spawnSync(process.execPath, ['-e', script], { encoding: 'utf-8', timeout: 20000 });
  assert.equal(out.status, 0, `子进程失败: ${out.stderr}`);
  const result = JSON.parse(out.stdout.trim());
  assert.ok(result.interrupted.includes(task.taskId), '子进程恢复应标记该任务');
  assert.equal(ledger.getTask(task.taskId).status, 'interrupted', '父进程视角也应看到落盘的终态');
});

// ── 场景：工具执行成功后断线 → 真实 beginTool 闸门回放，不重复副作用 ──────
test('E2E 工具成功后断线：重放命中 success 收据，副作用执行次数仍为 1', () => {
  const task = ledger.createTask({ sessionId: 'e2e-tool-replay' });
  ledger.claim(task.taskId);
  let realSideEffects = 0;

  function executeWithLedger(params) {
    const gate = ledger.beginTool(task.taskId, 'WriteFile', params);
    if (gate.decision === 'replay') return { success: true, result: gate.result, replay: true };
    assert.equal(gate.decision, 'execute');
    realSideEffects += 1; // 真实副作用只在此发生
    const result = { written: params.path, v: 1 };
    ledger.finishTool(task.taskId, gate.key, result);
    return { success: true, result, replay: false };
  }

  const r1 = executeWithLedger({ path: 'a.md' });
  assert.equal(r1.replay, false);
  assert.equal(realSideEffects, 1);

  // 模拟断线重连后的重复提交
  const r2 = executeWithLedger({ path: 'a.md' });
  assert.equal(r2.replay, true);
  assert.deepEqual(r2.result, r1.result);
  assert.equal(realSideEffects, 1, '断线重连不得让副作用工具再跑一次');

  // 恢复时以历史为准（不是模型重新判断）
  const summary = ledger.summarizeResume(task.taskId);
  assert.equal(summary.executedTools.length, 1);
});

// ── 场景：重复提交（并发 in_progress 去重） ───────────────────────────────
test('E2E 重复提交：进行中调用返回 waiting，不产生第二个执行', () => {
  const task = ledger.createTask({ sessionId: 'e2e-dedup' });
  const p = ledger.beginTool(task.taskId, 'SubmitOrder', { id: 'ord-1' });
  const dup = ledger.beginTool(task.taskId, 'SubmitOrder', { id: 'ord-1' });
  assert.equal(p.decision, 'execute');
  assert.equal(dup.decision, 'waiting');
  ledger.finishTool(task.taskId, p.key, { ok: true });
  const after = ledger.beginTool(task.taskId, 'SubmitOrder', { id: 'ord-1' });
  assert.equal(after.decision, 'replay');
});

// ── 场景：真实 executeTool 漏斗的幂等闸门（回放优先于权限网关）──────────────
test('E2E 真实 executeTool：命中收据时回放，工具 handler 零次执行', async () => {
  const task = ledger.createTask({ sessionId: 'e2e-real-gate' });
  ledger.claim(task.taskId);
  let handlerRuns = 0;
  const fakeTool = {
    name: 'Write', risk: 'low', alwaysLoad: true, category: 'filesystem', aliases: ['write_file'],
    isReadOnly: () => false,
    execute: async (p) => { handlerRuns += 1; return { success: true, result: 'fresh:' + p.file_path }; },
  };
  const reg = {
    get: (n) => (n === 'Write' || n === 'write_file') ? fakeTool : null,
    getAll: () => new Map([['Write', fakeTool]]),
    has: () => true,
  };
  const tp = require.resolve('../src/tools');
  const saved = require.cache[tp];
  require.cache[tp] = { id: tp, filename: tp, loaded: true, exports: reg };

  const tc = require('../src/services/tool/toolCalling');
  const p = { file_path: path.join(TMP, 'gate.txt') };
  const callId = 'toolu_gate_001';
  const ctx = { ledgerTaskId: task.taskId, sessionId: 'e2e-real-gate', callId };
  // 预置上次成功收据（模拟"工具执行成功后断线"）
  const pre = ledger.beginTool(task.taskId, 'Write', p, { idempotencyKey: `${task.taskId}:${callId}` });
  ledger.finishTool(task.taskId, pre.key, { success: true, result: 'cached-write' });

  try {
    const r = await tc.executeTool('Write', p, ctx);
    assert.equal(r.success, true);
    assert.equal(r._idempotentReplay, true, '必须走幂等回放');
    assert.equal(r.result, 'cached-write');
    assert.equal(handlerRuns, 0, '回放时工具 handler 绝不能执行');
  } finally {
    if (saved) require.cache[tp] = saved; else delete require.cache[tp];
  }
});
