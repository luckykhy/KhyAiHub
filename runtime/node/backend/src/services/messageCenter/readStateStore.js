'use strict';

const { MessageCenterEventTypes } = require('@khy/core/contracts');

const changeFeed = require('./changeFeed');
const { validation } = require('./errors');
const sessionRegistry = require('./sessionRegistry');
const { now, normalizeOwnerUserId } = require('./utils');

function getReadState(db, ownerUserId, sessionId) {
  const owner = normalizeOwnerUserId(ownerUserId);
  sessionRegistry.getSession(db, owner, sessionId);
  const row = db.prepare('SELECT * FROM session_read_state WHERE owner_user_id = ? AND session_id = ?')
    .get(owner, sessionId);
  return row || { owner_user_id: owner, session_id: sessionId, last_read_seq: 0, revision: 0, updated_at: null };
}

function markRead(db, ownerUserId, sessionId, throughSeq) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const session = sessionRegistry.getSession(db, owner, sessionId);
  const requested = Number.parseInt(throughSeq, 10);
  if (!Number.isFinite(requested) || requested < 0) throw validation('无效已读游标');
  if (requested > Number(session.last_message_seq || 0)) throw validation('已读游标超出最新消息');

  const run = db.transaction(() => {
    const existing = db.prepare('SELECT * FROM session_read_state WHERE owner_user_id = ? AND session_id = ?')
      .get(owner, sessionId);
    const current = Number(existing && existing.last_read_seq ? existing.last_read_seq : 0);
    const next = Math.max(current, requested);
    if (next === current && existing) return { state: existing, changed: false, event: null };
    const ts = now();
    const revision = existing ? Number(existing.revision || 0) + 1 : 1;
    db.prepare(`
      INSERT INTO session_read_state (owner_user_id, session_id, last_read_seq, revision, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_user_id, session_id) DO UPDATE SET
        last_read_seq = excluded.last_read_seq, revision = excluded.revision, updated_at = excluded.updated_at
    `).run(owner, sessionId, next, revision, ts);
    const state = db.prepare('SELECT * FROM session_read_state WHERE owner_user_id = ? AND session_id = ?')
      .get(owner, sessionId);
    const event = changeFeed.insertEvent(db, {
      ownerUserId: owner,
      sessionId,
      eventType: MessageCenterEventTypes.SESSION_READ_CHANGED,
      entityId: sessionId,
      payload: { state },
    });
    return { state, changed: true, event };
  });
  return run();
}

module.exports = {
  getReadState,
  markRead,
};
