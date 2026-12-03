'use strict';

const { MessageCenterEventTypes } = require('@khy/core/contracts');

const changeFeed = require('./changeFeed');
const { notFound, conflict } = require('./errors');
const { newId, now, parseJson, stringifyJson, normalizeOwnerUserId, clampLimit } = require('./utils');

const RUNTIME_LEASE_MS = 120000;
const IDENTITY_KIND_TO_SOURCE = Object.freeze({
  cli_session: 'cli',
  trace_session: 'cli',
  ai_conversation: 'web',
  mobile_conversation: 'mobile',
  teammate: 'teammate',
  worker: 'worker',
});

function _sessionRow(db, ownerUserId, sessionId) {
  return db.prepare('SELECT * FROM canonical_sessions WHERE owner_user_id = ? AND session_id = ?')
    .get(ownerUserId, sessionId) || null;
}

function _mapSession(row) {
  if (!row) return null;
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
  };
}

function resolveSession(db, input) {
  const ownerUserId = normalizeOwnerUserId(input.ownerUserId);
  const identityKind = String(input.identityKind || '').trim();
  const identityValue = String(input.identityValue === null || input.identityValue === undefined ? '' : input.identityValue).trim();
  if (!identityKind || !identityValue) throw new Error('identityKind and identityValue are required');

  const alias = db.prepare(`
    SELECT session_id FROM session_identity_map
    WHERE owner_user_id = ? AND identity_kind = ? AND identity_value = ? AND retired_at IS NULL
  `).get(ownerUserId, identityKind, identityValue);
  if (alias) {
    const existing = _sessionRow(db, ownerUserId, alias.session_id);
    if (existing) return _mapSession(existing);
  }
  if (!input.createIfMissing) throw notFound('会话不存在');

  const descriptor = input.descriptor || {};
  const ts = now();
  const sessionId = String(descriptor.sessionId || newId('mc_session'));
  const sourceKind = descriptor.sourceKind || IDENTITY_KIND_TO_SOURCE[identityKind] || 'cli';
  const title = String(descriptor.title || identityValue).slice(0, 160);
  const existing = _sessionRow(db, ownerUserId, sessionId);
  if (existing) {
    registerAlias(db, { ownerUserId, identityKind, identityValue, sessionId });
    return _mapSession(existing);
  }

  const run = db.transaction(() => {
    db.prepare(`
      INSERT INTO canonical_sessions (
        session_id, owner_user_id, source_kind, title, ai_conversation_id,
        created_at, updated_at, last_activity_at, metadata_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionId,
      ownerUserId,
      sourceKind,
      title,
      descriptor.aiConversationId === null || descriptor.aiConversationId === undefined ? null : Number(descriptor.aiConversationId),
      ts,
      ts,
      ts,
      stringifyJson(descriptor.metadata || {}),
    );
    db.prepare(`
      INSERT INTO session_identity_map (
        owner_user_id, identity_kind, identity_value, session_id, created_at
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner_user_id, identity_kind, identity_value) DO UPDATE SET
        session_id = excluded.session_id, retired_at = NULL
    `).run(ownerUserId, identityKind, identityValue, sessionId, ts);
    const created = _sessionRow(db, ownerUserId, sessionId);
    changeFeed.insertEvent(db, {
      ownerUserId,
      sessionId,
      eventType: MessageCenterEventTypes.SESSION_UPSERTED,
      entityId: sessionId,
      payload: { session: created },
    });
  });
  run();
  return _sessionRow(db, ownerUserId, sessionId);
}

function registerAlias(db, input) {
  const ownerUserId = normalizeOwnerUserId(input.ownerUserId);
  const session = _sessionRow(db, ownerUserId, input.sessionId);
  if (!session) throw notFound('会话不存在');
  db.prepare(`
    INSERT INTO session_identity_map (
      owner_user_id, identity_kind, identity_value, session_id, created_at
    ) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(owner_user_id, identity_kind, identity_value) DO UPDATE SET
      session_id = excluded.session_id, retired_at = NULL
  `).run(
    ownerUserId,
    String(input.identityKind || '').trim(),
    String(input.identityValue === null || input.identityValue === undefined ? '' : input.identityValue).trim(),
    input.sessionId,
    now(),
  );
  changeFeed.insertEvent(db, {
    ownerUserId,
    sessionId: input.sessionId,
    eventType: MessageCenterEventTypes.SESSION_UPSERTED,
    entityId: input.sessionId,
    payload: { session },
  });
  return _mapSession(session);
}

function getSession(db, ownerUserId, sessionId) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const row = _sessionRow(db, owner, sessionId);
  if (!row) throw notFound('会话不存在');
  return _mapSession(row);
}

function listSessions(db, ownerUserId, options = {}) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const limit = clampLimit(options.limit, 50, 200);
  const offset = Math.max(0, Number.parseInt(options.offset, 10) || 0);
  const rows = db.prepare(`
    SELECT s.*,
      (SELECT m.body_text FROM messages m WHERE m.session_id = s.session_id ORDER BY m.seq DESC LIMIT 1) AS last_message,
      (SELECT m.created_at FROM messages m WHERE m.session_id = s.session_id ORDER BY m.seq DESC LIMIT 1) AS last_message_at,
      (SELECT COUNT(*) FROM messages m LEFT JOIN session_read_state r
        ON r.session_id = m.session_id AND r.owner_user_id = m.owner_user_id
        WHERE m.session_id = s.session_id AND m.seq > COALESCE(r.last_read_seq, 0)) AS unread_count
    FROM canonical_sessions s
    WHERE s.owner_user_id = ?
    ORDER BY s.last_activity_at DESC, s.session_id ASC
    LIMIT ? OFFSET ?
  `).all(owner, limit, offset);
  return rows.map((row) => ({
    ..._mapSession(row),
    lastMessage: row.last_message || '',
    lastMessageAt: row.last_message_at || null,
    unreadCount: Number(row.unread_count || 0),
  }));
}

function touchSession(db, ownerUserId, sessionId, at = now()) {
  db.prepare('UPDATE canonical_sessions SET last_activity_at = ?, updated_at = ? WHERE owner_user_id = ? AND session_id = ?')
    .run(at, at, ownerUserId, sessionId);
}

function claimRuntime(db, ownerUserId, sessionId, runtimeId) {
  const owner = normalizeOwnerUserId(ownerUserId);
  const session = getSession(db, owner, sessionId);
  const ts = now();
  const leaseFresh = session.runtime_id && session.runtime_id !== runtimeId
    && Number(session.runtime_lease_at || 0) > ts - RUNTIME_LEASE_MS;
  if (leaseFresh) throw conflict('RUNTIME_STALE', '会话正由另一个运行时占用');
  const run = db.transaction(() => {
    db.prepare(`
      UPDATE canonical_sessions
      SET runtime_id = ?, runtime_generation = runtime_generation + 1,
          runtime_lease_at = ?, state = 'active', updated_at = ?
      WHERE owner_user_id = ? AND session_id = ?
    `).run(runtimeId, ts, ts, owner, sessionId);
  });
  run();
  return getSession(db, owner, sessionId);
}

function refreshRuntime(db, ownerUserId, sessionId, runtimeId, generation) {
  const result = db.prepare(`
    UPDATE canonical_sessions SET runtime_lease_at = ?, updated_at = ?
    WHERE owner_user_id = ? AND session_id = ? AND runtime_id = ? AND runtime_generation = ?
  `).run(now(), now(), normalizeOwnerUserId(ownerUserId), sessionId, runtimeId, generation);
  if (!result.changes) throw conflict('RUNTIME_STALE', '运行时租约已失效');
}

function releaseRuntime(db, ownerUserId, sessionId, runtimeId, generation) {
  db.prepare(`
    UPDATE canonical_sessions SET runtime_id = NULL, runtime_lease_at = NULL, state = 'idle', updated_at = ?
    WHERE owner_user_id = ? AND session_id = ? AND runtime_id = ? AND runtime_generation = ?
  `).run(now(), normalizeOwnerUserId(ownerUserId), sessionId, runtimeId, generation);
}

module.exports = {
  RUNTIME_LEASE_MS,
  resolveSession,
  registerAlias,
  getSession,
  listSessions,
  touchSession,
  claimRuntime,
  refreshRuntime,
  releaseRuntime,
  _mapSession,
};
