'use strict';

const { MESSAGE_CENTER_RETENTION, MessageCenterEventTypes } = require('@khy/core/contracts');

const changeFeed = require('./changeFeed');
const { now } = require('./utils');

function sweep(db, at = now()) {
  const messageCutoff = at - MESSAGE_CENTER_RETENTION.messagesMs;
  const notificationCutoff = at - MESSAGE_CENTER_RETENTION.notificationsMs;
  const eventCutoff = at - MESSAGE_CENTER_RETENTION.changeEventsMs;
  const sessionCutoff = at - MESSAGE_CENTER_RETENTION.inactiveSessionsMs;

  const run = db.transaction(() => {
    const expiredEvents = db.prepare('DELETE FROM owner_replay_events WHERE created_at < ?').run(eventCutoff);
    const expiredNotifications = db.prepare('DELETE FROM notifications WHERE created_at < ?').run(notificationCutoff);
    const expiredTombstones = db.prepare('DELETE FROM message_center_tombstones WHERE created_at < ?')
      .run(at - MESSAGE_CENTER_RETENTION.tombstonesMs);

    const purgedSessions = db.prepare(`
      SELECT session_id, owner_user_id, MAX(seq) AS max_seq
      FROM messages WHERE created_at < ? GROUP BY session_id, owner_user_id
    `).all(messageCutoff);
    let purgedMessages = 0;
    for (const row of purgedSessions) {
      const result = db.prepare('DELETE FROM messages WHERE session_id = ? AND owner_user_id = ? AND created_at < ?')
        .run(row.session_id, row.owner_user_id, messageCutoff);
      purgedMessages += Number(result.changes || 0);
      db.prepare(`
        UPDATE canonical_sessions SET purged_before_seq = MAX(purged_before_seq, ?), updated_at = ?
        WHERE session_id = ? AND owner_user_id = ?
      `).run(Number(row.max_seq || 0), at, row.session_id, row.owner_user_id);
      db.prepare(`
        INSERT INTO message_center_tombstones (owner_user_id, entity_type, entity_id, event_seq, created_at, reason)
        VALUES (?, 'message_range', ?, 0, ?, ?)
        ON CONFLICT(owner_user_id, entity_type, entity_id) DO UPDATE SET event_seq = excluded.event_seq, created_at = excluded.created_at
      `).run(row.owner_user_id, row.session_id, at, 'retention');
      changeFeed.insertEvent(db, {
        ownerUserId: row.owner_user_id,
        sessionId: row.session_id,
        eventType: MessageCenterEventTypes.MESSAGE_PURGED,
        entityId: row.session_id,
        payload: { purgedBeforeSeq: Number(row.max_seq || 0) },
      });
    }

    const archivedSessions = db.prepare(`
      UPDATE canonical_sessions SET state = 'archived', updated_at = ?
      WHERE state IN ('idle', 'closed') AND last_activity_at < ?
    `).run(at, sessionCutoff);
    return {
      expiredEvents: Number(expiredEvents.changes || 0),
      expiredNotifications: Number(expiredNotifications.changes || 0),
      expiredTombstones: Number(expiredTombstones.changes || 0),
      purgedMessages,
      archivedSessions: Number(archivedSessions.changes || 0),
    };
  });
  return run();
}

module.exports = {
  sweep,
};
