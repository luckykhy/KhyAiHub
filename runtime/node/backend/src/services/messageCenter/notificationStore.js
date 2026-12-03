'use strict';

const { DEFAULT_NOTIFICATION_KINDS, MessageCenterEventTypes } = require('@khy/core/contracts');

const changeFeed = require('./changeFeed');
const { notFound, conflict, validation } = require('./errors');
const { newId, now, normalizeOwnerUserId, clampLimit } = require('./utils');

function _notificationRow(db, ownerUserId, notificationId) {
  return db.prepare('SELECT * FROM notifications WHERE owner_user_id = ? AND notification_id = ?')
    .get(ownerUserId, notificationId) || null;
}

function createForMessage(db, input) {
  const ownerUserId = normalizeOwnerUserId(input.ownerUserId);
  const message = input.message;
  if (!DEFAULT_NOTIFICATION_KINDS.includes(message.kind)) return null;
  const ts = now();
  const notificationId = newId('mc_notification');
  const eventKey = `message:${message.message_id}`;
  const result = db.prepare(`
    INSERT INTO notifications (
      notification_id, owner_user_id, session_id, message_id, event_key,
      source_kind, title, body, level, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?)
    ON CONFLICT(owner_user_id, event_key) DO NOTHING
  `).run(
    notificationId,
    ownerUserId,
    message.session_id,
    message.message_id,
    eventKey,
    message.sender_kind,
    message.sender_name,
    message.body_text,
    message.kind === 'error' ? 'error' : 'info',
    ts,
    ts,
  );
  if (!result.changes) return null;
  const row = _notificationRow(db, ownerUserId, notificationId);
  const event = changeFeed.insertEvent(db, {
    ownerUserId,
    sessionId: message.session_id,
    eventType: MessageCenterEventTypes.NOTIFICATION_CREATED,
    entityId: notificationId,
    payload: { notification: row },
  });
  return { notification: row, event };
}

function listNotifications(db, ownerUserId, options = {}) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const limit = clampLimit(options.limit, 50, 200);
  const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
  const status = String(options.status || '').trim();
  const rows = status
    ? db.prepare(`
        SELECT * FROM notifications WHERE owner_user_id = ? AND status = ?
        ORDER BY created_at DESC LIMIT ? OFFSET ?
      `).all(owner, status, limit, offset)
    : db.prepare(`
        SELECT * FROM notifications WHERE owner_user_id = ?
        ORDER BY created_at DESC LIMIT ? OFFSET ?
      `).all(owner, limit, offset);
  return rows;
}

function updateNotification(db, ownerUserId, notificationId, patch) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const existing = _notificationRow(db, owner, notificationId);
  if (!existing) throw notFound('通知不存在');
  const status = String(patch.status || existing.status);
  if (!['unread', 'read', 'dismissed'].includes(status)) throw validation('无效通知状态');
  const run = db.transaction(() => {
    db.prepare('UPDATE notifications SET status = ?, updated_at = ? WHERE owner_user_id = ? AND notification_id = ?')
      .run(status, now(), owner, notificationId);
    const row = _notificationRow(db, owner, notificationId);
    const event = changeFeed.insertEvent(db, {
      ownerUserId: owner,
      sessionId: row.session_id,
      eventType: MessageCenterEventTypes.NOTIFICATION_CHANGED,
      entityId: notificationId,
      payload: { notification: row },
    });
    return { notification: row, event };
  });
  return run();
}

function getPreferences(db, ownerUserId) {
  const owner = normalizeOwnerUserId(ownerUserId);
  return db.prepare('SELECT * FROM notification_preferences WHERE owner_user_id = ? ORDER BY scope_type, scope_id, channel_mask')
    .all(owner);
}

function updatePreferences(db, ownerUserId, input) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const scopeType = String(input.scopeType || 'global');
  const scopeId = String(input.scopeId || '*');
  const channelMask = Number.isInteger(input.channelMask) ? input.channelMask : 255;
  if (!['global', 'session', 'source_kind'].includes(scopeType)) throw validation('无效偏好范围');
  const existing = db.prepare(`
    SELECT * FROM notification_preferences
    WHERE owner_user_id = ? AND scope_type = ? AND scope_id = ? AND channel_mask = ?
  `).get(owner, scopeType, scopeId, channelMask);
  if (existing && input.expectedVersion !== null && input.expectedVersion !== undefined && Number(input.expectedVersion) !== Number(existing.version)) {
    throw conflict('REVISION_CONFLICT', '通知偏好已被其它设备更新');
  }
  const version = existing ? Number(existing.version) + 1 : 1;
  const run = db.transaction(() => {
    db.prepare(`
      INSERT INTO notification_preferences (
        owner_user_id, scope_type, scope_id, channel_mask, enabled, minimum_level, version, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner_user_id, scope_type, scope_id, channel_mask) DO UPDATE SET
        enabled = excluded.enabled, minimum_level = excluded.minimum_level,
        version = excluded.version, updated_at = excluded.updated_at
    `).run(
      owner,
      scopeType,
      scopeId,
      channelMask,
      input.enabled === false ? 0 : 1,
      String(input.minimumLevel || 'info'),
      version,
      now(),
    );
    const event = changeFeed.insertEvent(db, {
      ownerUserId: owner,
      sessionId: scopeType === 'session' ? scopeId : null,
      eventType: MessageCenterEventTypes.PREFERENCES_CHANGED,
      entityId: `${scopeType}:${scopeId}:${channelMask}`,
      payload: { scopeType, scopeId, channelMask, version },
    });
    const preference = db.prepare(`
      SELECT * FROM notification_preferences
      WHERE owner_user_id = ? AND scope_type = ? AND scope_id = ? AND channel_mask = ?
    `).get(owner, scopeType, scopeId, channelMask);
    return { preference, event };
  });
  return run();
}

module.exports = {
  createForMessage,
  listNotifications,
  updateNotification,
  getPreferences,
  updatePreferences,
  _notificationRow,
};
