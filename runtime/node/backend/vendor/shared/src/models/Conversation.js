/**
 * Per-user AI chat conversation (multi-tenant).
 *
 * One row = one persisted Web chat session owned by a user. The full message
 * transcript is the single source of truth, stored verbatim as a JSON array in
 * `messages` (TEXT, JSON get/set). The sidebar list view reads only lightweight
 * projected fields (title + timestamps + counts); the transcript is fetched on
 * demand when a conversation is opened. Carries no model capabilities or runtime
 * state — purely the editable chat document (zero-hardcoding rule).
 *
 * @pattern Strategy
 */
const { DataTypes } = require('sequelize');
const { sequelize } = require('../config/database');

const Conversation = sequelize.define('Conversation', {
  id: {
    type: DataTypes.INTEGER,
    primaryKey: true,
    autoIncrement: true,
  },
  userId: {
    type: DataTypes.INTEGER,
    allowNull: false,
    field: 'user_id',
    comment: 'Owner of this conversation',
  },
  projectId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    field: 'project_id',
    comment: 'Optional owning coding project (UserProject.id); null = ungrouped, always visible',
  },
  groupId: {
    type: DataTypes.INTEGER,
    allowNull: true,
    field: 'group_id',
    comment: 'Optional custom sidebar folder (ConversationGroup.id); null = not in a custom group',
  },
  sortOrder: {
    type: DataTypes.INTEGER,
    allowNull: true,
    field: 'sort_order',
    comment: 'Manual sidebar position (smaller = higher); null = fall back to updatedAt sort',
  },
  // Denormalized sidebar projection. `list()` selects these instead of `messages`:
  // the transcript is a TEXT column that JSON.parses on every read (see the getter
  // below), so `SELECT *` over MAX_PER_USER rows cost O(rows × transcript bytes) on
  // every sidebar refresh. Measured 2026-11-27: ~22 KB/row today, but persisting
  // tool steps / thinking would push it to hundreds of KB per row. Maintained by
  // conversationStore's create()/update(); additive column, see
  // ensureConversationColumns() for the migration. Neither field is rendered by any
  // template — useChatConversations.summaryOf recomputes them locally from the
  // create/update response.
  messageCount: {
    type: DataTypes.INTEGER,
    allowNull: true,
    field: 'message_count',
    comment: 'Denormalized messages.length for the sidebar list',
  },
  preview: {
    type: DataTypes.STRING(120),
    allowNull: true,
    field: 'preview',
    comment: 'Denormalized last-user-message snippet (≤60 chars) for the sidebar list',
  },
  title: {
    type: DataTypes.STRING(200),
    defaultValue: '新对话',
    comment: 'Human-friendly conversation title (derived from first user message)',
  },
  messages: {
    type: DataTypes.TEXT,
    defaultValue: '[]',
    comment: 'Canonical chat transcript as a JSON array (single source of truth)',
    set(value) {
      this.setDataValue('messages', JSON.stringify(Array.isArray(value) ? value : []));
    },
    get() {
      const raw = this.getDataValue('messages');
      try {
        const parsed = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    },
  },
}, {
  tableName: 'ai_conversations',
  timestamps: true,
  indexes: [
    { fields: ['user_id'] },
    { fields: ['project_id'] },
    { fields: ['group_id'] },
  ],
});

module.exports = Conversation;
