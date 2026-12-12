/**
 * 回答点评的持久化与聚合（每用户隔离）。
 *
 * 表 `ai_message_feedbacks` 由共享模型 MessageFeedback 定义；这里只做读写与聚合，
 * 不含任何提示词逻辑 —— 「点评怎么变成回答偏好」在 feedbackEvolution 里，
 * 两者分开是为了让聚合口径能被单测直接喂数据验证，不必起 HTTP。
 *
 * 表创建沿用 conversationStore 的懒 sync 策略：守护进程可能先于全局 sequelize.sync
 * 启动，模型级 sync 只触碰本表，boot 顺序无关。
 *
 * @pattern Repository
 */
'use strict';

const { Op, fn, col } = require('sequelize');

const DEFAULT_WINDOW_DAYS = 90;
const MAX_SAMPLE_ROWS = 5000;
const EXCERPT_PROMPT_MAX = 500;
const EXCERPT_REPLY_MAX = 800;

let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    const { MessageFeedback } = require('../models');
    tableReady = MessageFeedback.sync().catch((err) => {
      tableReady = null; // 允许下次重试
      throw err;
    });
  }
  return tableReady;
}

function _model() {
  return require('../models').MessageFeedback;
}

function _since(days) {
  const windowDays = Number(days) > 0 ? Number(days) : DEFAULT_WINDOW_DAYS;
  return new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
}

function _clip(value, max) {
  const text = String(value == null ? '' : value);
  return text.length > max ? text.slice(0, max) : text;
}

function _normalizeRating(raw) {
  const value = String(raw || '').trim().toLowerCase();
  if (value === 'up' || value === 'down') return value;
  return null;
}

function _normalizeReasons(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const code = String(item || '').trim().toLowerCase();
    if (!code || seen.has(code)) continue;
    seen.add(code);
    out.push(code);
  }
  return out.slice(0, 8);
}

/**
 * 写入 / 改判 / 撤销一条点评。
 *
 * @param {number} userId
 * @param {object} payload
 * @param {string} payload.messageId 必填，前端消息 id
 * @param {'up'|'down'|null} payload.rating null 或 'none' = 撤销
 * @returns {Promise<object|null>} 撤销时返回 null
 */
async function upsert(userId, payload = {}) {
  await ensureTable();
  const messageId = String(payload.messageId || '').trim();
  if (!messageId) {
    const err = new Error('messageId 不能为空');
    err.status = 400;
    throw err;
  }

  const MessageFeedback = _model();
  const rating = _normalizeRating(payload.rating);
  const existing = await MessageFeedback.findOne({ where: { userId, messageId } });

  if (!rating) {
    if (existing) await existing.destroy();
    return null;
  }

  const fields = {
    rating,
    reasons: rating === 'down' ? _normalizeReasons(payload.reasons) : [],
    comment: rating === 'down' ? _clip(payload.comment, 2000).trim() || null : null,
    conversationId: Number.isFinite(Number(payload.conversationId))
      ? Number(payload.conversationId)
      : null,
    model: _clip(payload.model, 120).trim() || null,
    adapter: _clip(payload.adapter, 60).trim() || null,
    routeMode: _clip(payload.routeMode, 24).trim() || null,
    promptExcerpt: _clip(payload.promptExcerpt, EXCERPT_PROMPT_MAX) || null,
    replyExcerpt: _clip(payload.replyExcerpt, EXCERPT_REPLY_MAX) || null,
    latencyMs: Number.isFinite(Number(payload.latencyMs)) ? Number(payload.latencyMs) : null,
  };

  if (existing) {
    await existing.update(fields);
    return _toWire(existing);
  }

  try {
    const row = await MessageFeedback.create({ userId, messageId, ...fields });
    return _toWire(row);
  } catch (err) {
    // 并发双击：唯一索引挡下第二条，退化成改判而不是 500。
    if (err && /unique|duplicate/i.test(String(err.message || ''))) {
      const row = await MessageFeedback.findOne({ where: { userId, messageId } });
      if (row) {
        await row.update(fields);
        return _toWire(row);
      }
    }
    throw err;
  }
}

function _toWire(row) {
  if (!row) return null;
  const data = typeof row.toJSON === 'function' ? row.toJSON() : row;
  return {
    messageId: data.messageId,
    conversationId: data.conversationId,
    rating: data.rating,
    reasons: Array.isArray(data.reasons) ? data.reasons : [],
    comment: data.comment || '',
    model: data.model || '',
    updatedAt: data.updated_at || data.updatedAt || null,
  };
}

/** 某对话里我已点评过的消息（前端回显用，只读轻量投影）。 */
async function listByConversation(userId, conversationId) {
  await ensureTable();
  const where = { userId };
  if (Number.isFinite(Number(conversationId))) {
    where.conversationId = Number(conversationId);
  }
  const rows = await _model().findAll({
    where,
    order: [['updated_at', 'DESC']],
    limit: 500,
  });
  return rows.map(_toWire);
}

/** 我最近的点评（用户侧概览）。 */
async function listMine(userId, { limit = 50 } = {}) {
  await ensureTable();
  const rows = await _model().findAll({
    where: { userId },
    order: [['updated_at', 'DESC']],
    limit: Math.min(Math.max(Number(limit) || 50, 1), 200),
  });
  return rows.map(_toWire);
}

function _emptyBucket(key) {
  return {
    key,
    up: 0,
    down: 0,
    total: 0,
    approvalRate: null,
    reasons: {},
    lastAt: null,
  };
}

function _finishBucket(bucket) {
  bucket.total = bucket.up + bucket.down;
  // 拉普拉斯平滑：1 个踩不至于让新模型直接 0 分，样本少时收敛到 0.5。
  bucket.approvalRate = bucket.total > 0 ? (bucket.up + 1) / (bucket.total + 2) : null;
  return bucket;
}

/**
 * 按模型聚合口碑。userId 传 null = 全平台（管理端）。
 *
 * JSON 原因列在 SQLite / PostgreSQL 上的展开语义不一致，故只取 `reasons` 一列回
 * JS 里计数；点评是低频轻量事件，一窗口几千行以内不构成压力，换来两端行为一致。
 */
async function aggregateByModel({ userId = null, days = DEFAULT_WINDOW_DAYS } = {}) {
  await ensureTable();
  const where = { created_at: { [Op.gte]: _since(days) } };
  if (userId != null) where.userId = userId;

  const rows = await _model().findAll({
    where,
    attributes: ['model', 'adapter', 'rating', 'reasons', 'created_at'],
    limit: MAX_SAMPLE_ROWS,
    raw: true,
  });

  const buckets = new Map();
  for (const row of rows) {
    const key = String(row.model || '').trim() || '（未记录模型）';
    if (!buckets.has(key)) buckets.set(key, _emptyBucket(key));
    const bucket = buckets.get(key);
    if (row.rating === 'up') bucket.up += 1;
    else if (row.rating === 'down') bucket.down += 1;
    if (row.rating === 'down') {
      const reasons = Array.isArray(row.reasons) ? row.reasons : [];
      for (const code of reasons) {
        const key2 = String(code || '').trim();
        if (key2) bucket.reasons[key2] = (bucket.reasons[key2] || 0) + 1;
      }
    }
    const at = row.created_at ? new Date(row.created_at).toISOString() : null;
    if (at && (!bucket.lastAt || at > bucket.lastAt)) bucket.lastAt = at;
  }

  return [...buckets.values()]
    .map(_finishBucket)
    .sort((a, b) => b.total - a.total);
}

/** 原因码总计数（进化规则推导的唯一输入）。 */
async function countReasons({ userId = null, days = DEFAULT_WINDOW_DAYS } = {}) {
  const models = await aggregateByModel({ userId, days });
  const totals = {};
  for (const bucket of models) {
    for (const [code, count] of Object.entries(bucket.reasons || {})) {
      totals[code] = (totals[code] || 0) + count;
    }
  }
  return totals;
}

/** 总体计数（好评率卡片）。 */
async function totals({ userId = null, days = DEFAULT_WINDOW_DAYS } = {}) {
  await ensureTable();
  const where = { created_at: { [Op.gte]: _since(days) } };
  if (userId != null) where.userId = userId;

  const MessageFeedback = _model();
  const [up, down, users] = await Promise.all([
    MessageFeedback.count({ where: { ...where, rating: 'up' } }),
    MessageFeedback.count({ where: { ...where, rating: 'down' } }),
    MessageFeedback.count({ where, distinct: true, col: 'user_id' }),
  ]);
  return _finishBucket({ key: 'all', up, down, total: 0, reasons: {}, lastAt: null, users });
}

/** 最近的负反馈样本（管理端复盘：带摘录与补充说明）。 */
async function listRecentDown({ userId = null, days = DEFAULT_WINDOW_DAYS, limit = 20 } = {}) {
  await ensureTable();
  const where = { rating: 'down', created_at: { [Op.gte]: _since(days) } };
  if (userId != null) where.userId = userId;

  const rows = await _model().findAll({
    where,
    order: [['created_at', 'DESC']],
    limit: Math.min(Math.max(Number(limit) || 20, 1), 100),
  });
  return rows.map((row) => {
    const data = typeof row.toJSON === 'function' ? row.toJSON() : row;
    return {
      messageId: data.messageId,
      conversationId: data.conversationId,
      model: data.model || '',
      reasons: Array.isArray(data.reasons) ? data.reasons : [],
      comment: data.comment || '',
      promptExcerpt: data.promptExcerpt || '',
      replyExcerpt: data.replyExcerpt || '',
      latencyMs: data.latencyMs,
      createdAt: data.created_at || data.createdAt || null,
    };
  });
}

module.exports = {
  DEFAULT_WINDOW_DAYS,
  ensureTable,
  upsert,
  listByConversation,
  listMine,
  aggregateByModel,
  countReasons,
  totals,
  listRecentDown,
};
