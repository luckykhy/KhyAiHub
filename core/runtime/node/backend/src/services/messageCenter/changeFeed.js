'use strict';

const { newId, now, parseJson, stringifyJson, normalizeOwnerUserId, clampLimit } = require('./utils');

function insertEvent(db, input) {
  const ownerUserId = normalizeOwnerUserId(input.ownerUserId);
  const ts = now();
  const eventId = newId('mc_event');
  db.prepare(`
    INSERT INTO owner_replay_events (
      event_id, owner_user_id, session_id, event_type, entity_id, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    eventId,
    ownerUserId,
    input.sessionId || null,
    input.eventType,
    input.entityId || null,
    stringifyJson(input.payload || {}),
    ts,
  );
  return db.prepare('SELECT * FROM owner_replay_events WHERE event_id = ?').get(eventId);
}

function mapEvent(row) {
  return {
    ...row,
    payload: parseJson(row.payload_json, {}),
  };
}

function listEvents(db, ownerUserId, options = {}) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const after = Math.max(0, Number.parseInt(options.afterEventSeq, 10) || 0);
  const limit = clampLimit(options.limit, 100, 200);
  const rows = db.prepare(`
    SELECT * FROM owner_replay_events
    WHERE owner_user_id = ? AND event_seq > ?
    ORDER BY event_seq ASC LIMIT ?
  `).all(owner, after, limit);
  return rows.map(mapEvent);
}

function oldestEventSeq(db, ownerUserId) {
  const row = db.prepare('SELECT MIN(event_seq) AS seq FROM owner_replay_events WHERE owner_user_id = ?')
    .get(normalizeOwnerUserId(ownerUserId));
  return row && row.seq !== null && row.seq !== undefined ? Number(row.seq) : 0;
}

function latestEvent(db, ownerUserId) {
  const row = db.prepare(`
    SELECT * FROM owner_replay_events WHERE owner_user_id = ? ORDER BY event_seq DESC LIMIT 1
  `).get(normalizeOwnerUserId(ownerUserId));
  return row ? mapEvent(row) : null;
}

module.exports = {
  insertEvent,
  mapEvent,
  listEvents,
  oldestEventSeq,
  latestEvent,
};
