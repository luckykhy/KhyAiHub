/**
 * 单条 AI 回复的用户点评（赞 / 踩）——反馈进化机制的唯一数据源。
 *
 * 与 `feedbacks`（工单式反馈：标题+正文+管理员回复）刻意分开建表：
 * 点评是「一行一个判断」的高频轻量事件，只用于聚合出模型口碑与回答偏好；
 * 工单是低频人工流程，带处理状态机。混在一起会让两边的索引与生命周期互相拖累。
 *
 * 一行 = 一个用户对某条回复的当前判断。同一 (user, message) 重复提交走
 * upsert（改判 / 撤销），因此不会因为用户反复点赞刷高口碑。
 *
 * `promptExcerpt` / `replyExcerpt` 只给管理员复盘用，**绝不**进入提示词注入：
 * 自动注入的偏好规则只由原因码的聚合计数推导（见 services/feedbackEvolution），
 * 不含任何自由文本，避免把某个用户的私人内容带到别人的会话里。
 *
 * @pattern Repository
 */
const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const MessageFeedback = sequelize.define('MessageFeedback', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
  },
  userId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'user_id',
    comment: '点评者；单机旁路模式下可能是哨兵 0',
  },
  conversationId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    field: 'conversation_id',
    comment: '所属 ai_conversations.id；消息被删/未持久化时为 null',
  },
  messageId: {
    type: DataTypes.STRING(64),
    allowNull: false,
    field: 'message_id',
    comment: '前端生成的消息 id（ai_conversations.messages[].id），幂等键的一半',
  },
  rating: {
    type: DataTypes.STRING(8),
    allowNull: false,
    comment: 'up(有用) / down(没用)',
  },
  reasons: {
    type: DataTypes.JSON,
    allowNull: true,
    comment: '踩的原因码数组，取自 feedbackEvolution.REASON_CODES',
  },
  comment: {
    type: DataTypes.TEXT,
    allowNull: true,
    comment: '用户补充说明（自由文本，仅供人工复盘）',
  },
  model: {
    type: DataTypes.STRING(120),
    allowNull: true,
    comment: '产生这条回复的模型 id；聚合口碑的主维度',
  },
  adapter: {
    type: DataTypes.STRING(60),
    allowNull: true,
    comment: '产生这条回复的适配器/供应商 key',
  },
  routeMode: {
    type: DataTypes.STRING(24),
    allowNull: true,
    comment: '本轮路由档位（auto/manual…），用于区分「用户选的」与「系统挑的」',
  },
  promptExcerpt: {
    type: DataTypes.TEXT,
    allowNull: true,
    comment: '触发这轮回复的用户提问摘录（≤500 字），仅管理员可见',
  },
  replyExcerpt: {
    type: DataTypes.TEXT,
    allowNull: true,
    comment: '被点评回复的摘录（≤800 字），仅管理员可见',
  },
  latencyMs: {
    type: DataTypes.INTEGER,
    allowNull: true,
    comment: '该轮首字/总耗时（前端实测），用于区分「答得差」与「等太久」',
  },
}, {
  tableName: 'ai_message_feedbacks',
  timestamps: true,
  createdAt: 'created_at',
  updatedAt: 'updated_at',
  indexes: [
    // 幂等键：同一用户对同一条消息只有一行 → upsert 而非追加。
    { unique: true, fields: ['user_id', 'message_id'] },
    { fields: ['model'] },
    { fields: ['rating'] },
    { fields: ['created_at'] },
  ],
});

module.exports = MessageFeedback;
