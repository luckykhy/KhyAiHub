/**
 * 回答点评的 HTTP 处理器（每用户已认证 REST）。
 *
 * 与 aiManagementMessageCenter 同构：宿主经 setDeps 注入 sendJson / parseBody /
 * authenticateRequest / requireManagerAccess，模块自身不持有响应工具与鉴权实现。
 *
 * 端点（挂 /api/ai 命名空间，外层已有 authMiddleware + 限流）：
 *   POST /api/ai/messages/feedback        写入 / 改判 / 撤销一条点评
 *   GET  /api/ai/messages/feedback        回显：某对话里我点评过的消息
 *   GET  /api/ai/feedback/stats           我的口碑统计 + 当前生效的回答偏好
 *   POST /api/ai/feedback/learned/reset   清空已学到的偏好，从此刻重新计数
 *   GET  /api/ai/feedback/admin/stats     全平台按模型口碑 + 最近负反馈样本（管理员）
 *
 * 写入后 fire-and-forget 重算偏好快照：用户点完不必等，规则在下一次刷新后生效。
 * 重算失败只吞掉 —— 点评本身已经落库，不该因为聚合失败给用户报错。
 *
 * @pattern Adapter
 */
'use strict';

let sendJson = null;
let parseBody = null;
let authenticateRequest = null;
let requireManagerAccess = null;

function setMessageFeedbackDeps(deps = {}) {
  if (typeof deps.sendJson === 'function') sendJson = deps.sendJson;
  if (typeof deps.parseBody === 'function') parseBody = deps.parseBody;
  if (typeof deps.authenticateRequest === 'function') authenticateRequest = deps.authenticateRequest;
  if (typeof deps.requireManagerAccess === 'function') requireManagerAccess = deps.requireManagerAccess;
}

function _store() {
  return require('./messageFeedbackStore');
}

function _evolution() {
  return require('./feedbackEvolution');
}

async function _auth(req, res) {
  const auth = req.authContext || (await authenticateRequest(req));
  if (!auth || !auth.ok) {
    sendJson(res, 401, { success: false, code: 'UNAUTHENTICATED', message: '请先登录' });
    return null;
  }
  return auth.user?.id ?? 0;
}

function _ok(res, data, status = 200) {
  sendJson(res, status, { success: true, data });
}

function _fail(res, error, fallbackMessage) {
  const status = Number(error && error.status) || 500;
  sendJson(res, status, {
    success: false,
    code: (error && error.code) || 'INTERNAL',
    message: (error && error.message) || fallbackMessage || '内部错误',
  });
}

function _refreshInBackground() {
  try {
    const pending = _evolution().refreshSnapshot();
    if (pending && typeof pending.catch === 'function') {
      pending.catch(() => {});
    }
  } catch {
    /* 聚合是尽力而为，失败不影响点评本身 */
  }
}

function _knownReasons(raw) {
  const allowed = new Set(_evolution().REASON_CODE_LIST);
  if (!Array.isArray(raw)) return [];
  return raw
    .map((code) => String(code || '').trim().toLowerCase())
    .filter((code) => allowed.has(code));
}

async function _handleUpsert(req, res, userId) {
  const body = await parseBody(req);
  const rating = String((body && body.rating) || '').trim().toLowerCase();
  if (!['up', 'down', 'none'].includes(rating)) {
    return _fail(res, { status: 400, message: 'rating 只能是 up / down / none' }, '参数不合法');
  }

  const row = await _store().upsert(userId, {
    messageId: body.messageId,
    conversationId: body.conversationId,
    rating: rating === 'none' ? null : rating,
    reasons: _knownReasons(body.reasons),
    comment: body.comment,
    model: body.model,
    adapter: body.adapter,
    routeMode: body.routeMode,
    promptExcerpt: body.promptExcerpt,
    replyExcerpt: body.replyExcerpt,
    latencyMs: body.latencyMs,
  });

  _refreshInBackground();
  return _ok(res, row);
}

async function handleMessageFeedbackRequest(req, res, pathname, searchParams) {
  const userId = await _auth(req, res);
  if (userId === null) return;

  const method = req.method;
  const query = searchParams || new URLSearchParams();

  try {
    if (method === 'POST' && pathname === '/api/ai/messages/feedback') {
      return await _handleUpsert(req, res, userId);
    }

    if (method === 'GET' && pathname === '/api/ai/messages/feedback') {
      const data = await _store().listByConversation(userId, query.get('conversationId'));
      return _ok(res, data);
    }

    if (method === 'GET' && pathname === '/api/ai/feedback/stats') {
      _refreshInBackground();
      const [totals, models, mine, learned] = await Promise.all([
        _store().totals({ userId }),
        _store().aggregateByModel({ userId }),
        _store().listMine(userId, { limit: 20 }),
        _evolution().getState(),
      ]);
      return _ok(res, { totals, models, mine, learned });
    }

    if (method === 'POST' && pathname === '/api/ai/feedback/learned/reset') {
      const snapshot = await _evolution().reset();
      return _ok(res, { resetAt: snapshot.resetAt, rules: [] });
    }

    if (method === 'GET' && pathname === '/api/ai/feedback/admin/stats') {
      const admin = typeof requireManagerAccess === 'function' ? requireManagerAccess(req, res) : null;
      if (!admin) return; // requireManagerAccess 已自行写出 403
      const [totals, models, recentDown, learned] = await Promise.all([
        _store().totals({ userId: null }),
        _store().aggregateByModel({ userId: null }),
        _store().listRecentDown({ userId: null, limit: 20 }),
        _evolution().getState(),
      ]);
      return _ok(res, { totals, models, recentDown, learned });
    }

    return _fail(res, { status: 404, message: '接口不存在' }, '接口不存在');
  } catch (error) {
    return _fail(res, error, '点评服务内部错误');
  }
}

module.exports = {
  setMessageFeedbackDeps,
  handleMessageFeedbackRequest,
};
