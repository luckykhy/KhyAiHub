'use strict';

const changeFeed = require('./changeFeed');
const { now, normalizeOwnerUserId, clampLimit } = require('./utils');

function getCursor(db, ownerUserId, deviceId) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const row = db.prepare('SELECT * FROM device_replay_cursors WHERE owner_user_id = ? AND device_id = ?')
    .get(owner, String(deviceId || ''));
  return row || { owner_user_id: owner, device_id: String(deviceId || ''), last_event_seq: 0, snapshot_generation: 1, updated_at: null };
}

function acknowledge(db, ownerUserId, deviceId, throughEventSeq) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const device = String(deviceId || '');
  if (!device) throw new Error('deviceId is required');
  const requested = Math.max(0, Number.parseInt(throughEventSeq, 10) || 0);
  const run = db.transaction(() => {
    const existing = getCursor(db, owner, device);
    const next = Math.max(Number(existing.last_event_seq || 0), requested);
    const ts = now();
    db.prepare(`
      INSERT INTO device_replay_cursors (owner_user_id, device_id, last_event_seq, snapshot_generation, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_user_id, device_id) DO UPDATE SET
        last_event_seq = excluded.last_event_seq, updated_at = excluded.updated_at
    `).run(owner, device, next, Number(existing.snapshot_generation || 1), ts);
    return getCursor(db, owner, device);
  });
  return run();
}

function replay(db, ownerUserId, deviceId, options = {}) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const cursor = getCursor(db, owner, deviceId);
  const oldest = changeFeed.oldestEventSeq(db, owner);
  const after = Number(cursor.last_event_seq || 0);
  const resetRequired = oldest > 0 && after > 0 && after < oldest - 1;
  const limit = clampLimit(options.limit, 100, 200);
  const events = resetRequired ? [] : changeFeed.listEvents(db, owner, { afterEventSeq: after, limit });
  return {
    events,
    cursor,
    oldestAvailableEventSeq: oldest,
    resetRequired,
    snapshotRequired: resetRequired,
  };
}

module.exports = {
  getCursor,
  acknowledge,
  replay,
};
