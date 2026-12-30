'use strict';

/**
 * agentTasks.js — Agent 任务账本的 HTTP/SSE 读面（独立路由，不改既有路由文件）。
 *
 * 解决的场景：页面刷新或 SSE 断开后，前端带着 Last-Event-ID(上一个 seq) 重连，
 * 服务端只推送该 seq 之后的新事件，既不重放已确认事件，也不因重连触发工具重跑。
 * 工具重跑由账本 receipts 在 beginTool 处拦住——本路由只负责可观测性恢复。
 *
 * 挂载：server.js 单行 app.use('/api/agent-tasks', agentTasksRoutes)。
 * 鉴权：与 khySessions 等读面一致，走 authenticateToken（若不可用则 fail-open 到
 * 仅本地回环，避免把任务事件暴露到公网）。
 *
 * @pattern Proxy
 */

const express = require('express');
const router = express.Router();

const ledger = require('../tasks/agentTaskLedger');

let authenticateToken = null;
try {
  authenticateToken = require('../middleware/auth').authenticateToken;
} catch {
  authenticateToken = null;
}
if (authenticateToken) router.use(authenticateToken);

const userScope = (req) => {
  try {
    return require('../utils/reqUserId')(req);
  } catch {
    return null;
  }
};

// GET /api/agent-tasks — 列出任务（可按 sessionId / status 过滤）
router.get('/', (req, res) => {
  try {
    const filter = {};
    if (req.query.sessionId) filter.sessionId = String(req.query.sessionId);
    if (req.query.status) filter.status = String(req.query.status);
    res.json({ success: true, data: ledger.listTasks(filter) });
  } catch (err) {
    res.status(500).json({ success: false, message: String(err && err.message) });
  }
});

// GET /api/agent-tasks/:taskId — 任务快照 + 恢复摘要（依据落盘事件/收据）
router.get('/:taskId', (req, res) => {
  const task = ledger.getTask(req.params.taskId);
  if (!task) {
    return res.status(404).json({ success: false, message: 'task not found' });
  }
  res.json({
    success: true,
    data: { task, resume: ledger.summarizeResume(req.params.taskId) },
  });
});

// GET /api/agent-tasks/:taskId/events — SSE。Last-Event-ID / query cursor 续传。
router.get('/:taskId/events', (req, res) => {
  const taskId = req.params.taskId;
  const headerCursor = Number(req.headers['last-event-id']);
  const queryCursor = Number(req.query.cursor);
  let cursor = Number.isFinite(headerCursor) && headerCursor > 0
    ? headerCursor
    : Number.isFinite(queryCursor) && queryCursor > 0
      ? queryCursor
      : 0;

  const task = ledger.getTask(taskId);
  if (!task) {
    return res.status(404).json({ success: false, message: 'task not found' });
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  let timer = null;
  const sendEvent = (name, data) => {
    if (closed) return;
    res.write(`id: ${data.seq != null ? data.seq : cursor}\nevent: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const pump = () => {
    if (closed) return;
    try {
      const view = ledger.getEventsSince(taskId, cursor);
      for (const ev of view.events) {
        sendEvent(ev.type || 'task.event', ev);
        cursor = Math.max(cursor, ev.seq || 0);
      }
      if (view.terminal) {
        sendEvent('task.terminal', { taskId, status: view.status, cursor });
        closed = true;
        clearInterval(timer);
        return res.end();
      }
    } catch {
      /* 单次读失败不关闭流，下个 tick 重试 */
    }
  };

  pump(); // 首帧：立即补发 cursor 之后已发生的事件
  timer = setInterval(pump, Number(process.env.KHY_AGENT_TASKS_SSE_MS || 500));
  req.on('close', () => {
    closed = true;
    clearInterval(timer);
  });
});

// POST /api/agent-tasks/:taskId/cancel — 用户主动取消（落 cancel.flag + 状态）
router.post('/:taskId/cancel', (req, res) => {
  const task = ledger.cancelTask(req.params.taskId, (req.body && req.body.reason) || '用户主动取消');
  if (!task) {
    return res.status(404).json({ success: false, message: 'task not found' });
  }
  res.json({ success: true, data: task, userId: userScope(req) });
});

// GET /api/agent-tasks/:taskId/receipts — 工具执行收据（排障 / 恢复核对）
router.get('/:taskId/receipts', (req, res) => {
  res.json({ success: true, data: ledger.getReceipts(req.params.taskId) });
});

module.exports = router;
