'use strict';

const SCHEMA_VERSION = 1;

const TABLES = [
  `CREATE TABLE IF NOT EXISTS canonical_sessions (
    session_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    ai_conversation_id INTEGER,
    runtime_id TEXT,
    runtime_generation INTEGER NOT NULL DEFAULT 1,
    runtime_lease_at INTEGER,
    state TEXT NOT NULL DEFAULT 'idle',
    last_message_seq INTEGER NOT NULL DEFAULT 0,
    purged_before_seq INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_activity_at INTEGER NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}'
  )`,
  `CREATE TABLE IF NOT EXISTS session_identity_map (
    owner_user_id TEXT NOT NULL,
    identity_kind TEXT NOT NULL,
    identity_value TEXT NOT NULL,
    session_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    retired_at INTEGER,
    PRIMARY KEY (owner_user_id, identity_kind, identity_value),
    FOREIGN KEY (session_id) REFERENCES canonical_sessions(session_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    message_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    kind TEXT NOT NULL,
    sender_kind TEXT NOT NULL,
    sender_id TEXT,
    sender_name TEXT NOT NULL,
    body_text TEXT NOT NULL,
    reply_to_message_id TEXT,
    client_message_id TEXT,
    payload_hash TEXT,
    origin_device_id TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    UNIQUE (session_id, seq),
    UNIQUE (owner_user_id, origin_device_id, client_message_id),
    FOREIGN KEY (session_id) REFERENCES canonical_sessions(session_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS session_read_state (
    owner_user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    last_read_seq INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_user_id, session_id),
    FOREIGN KEY (session_id) REFERENCES canonical_sessions(session_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS owner_replay_events (
    event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    event_id TEXT NOT NULL UNIQUE,
    owner_user_id TEXT NOT NULL,
    session_id TEXT,
    event_type TEXT NOT NULL,
    entity_id TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS device_replay_cursors (
    owner_user_id TEXT NOT NULL,
    device_id TEXT NOT NULL,
    last_event_seq INTEGER NOT NULL DEFAULT 0,
    snapshot_generation INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_user_id, device_id)
  )`,
  `CREATE TABLE IF NOT EXISTS notifications (
    notification_id TEXT PRIMARY KEY,
    owner_user_id TEXT NOT NULL,
    session_id TEXT,
    message_id TEXT,
    event_key TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    status TEXT NOT NULL DEFAULT 'unread',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    expires_at INTEGER,
    UNIQUE (owner_user_id, event_key)
  )`,
  `CREATE TABLE IF NOT EXISTS notification_preferences (
    owner_user_id TEXT NOT NULL,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    channel_mask INTEGER NOT NULL DEFAULT 255,
    enabled INTEGER NOT NULL DEFAULT 1,
    minimum_level TEXT NOT NULL DEFAULT 'info',
    version INTEGER NOT NULL DEFAULT 1,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_user_id, scope_type, scope_id, channel_mask)
  )`,
  `CREATE TABLE IF NOT EXISTS runtime_message_consumption (
    owner_user_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    runtime_generation INTEGER NOT NULL,
    turn_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (owner_user_id, session_id, runtime_generation, turn_id, message_id),
    FOREIGN KEY (session_id) REFERENCES canonical_sessions(session_id) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS message_center_tombstones (
    owner_user_id TEXT NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    event_seq INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    reason TEXT NOT NULL,
    PRIMARY KEY (owner_user_id, entity_type, entity_id)
  )`,
];

const INDEXES = [
  'CREATE INDEX IF NOT EXISTS idx_mc_sessions_owner_activity ON canonical_sessions(owner_user_id, last_activity_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_mc_sessions_owner_state ON canonical_sessions(owner_user_id, state)',
  'CREATE UNIQUE INDEX IF NOT EXISTS idx_mc_sessions_owner_conversation ON canonical_sessions(owner_user_id, ai_conversation_id) WHERE ai_conversation_id IS NOT NULL',
  'CREATE INDEX IF NOT EXISTS idx_mc_identity_session ON session_identity_map(session_id)',
  'CREATE INDEX IF NOT EXISTS idx_mc_messages_owner_session_seq ON messages(owner_user_id, session_id, seq DESC)',
  'CREATE INDEX IF NOT EXISTS idx_mc_messages_owner_created ON messages(owner_user_id, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_mc_events_owner_seq ON owner_replay_events(owner_user_id, event_seq DESC)',
  'CREATE INDEX IF NOT EXISTS idx_mc_events_owner_session_seq ON owner_replay_events(owner_user_id, session_id, event_seq DESC)',
  'CREATE INDEX IF NOT EXISTS idx_mc_notifications_owner_status ON notifications(owner_user_id, status, created_at DESC)',
  'CREATE INDEX IF NOT EXISTS idx_mc_tombstones_owner_seq ON message_center_tombstones(owner_user_id, event_seq DESC)',
];

function _userVersion(db) {
  const row = db.prepare('PRAGMA user_version').get();
  return Number(row && row.user_version ? row.user_version : 0);
}

function ensureSchema(db) {
  if (!db) throw new Error('message-center database is unavailable');
  const version = _userVersion(db);
  if (version >= SCHEMA_VERSION) return;

  const run = db.transaction(() => {
    for (const sql of TABLES) db.exec(sql);
    for (const sql of INDEXES) db.exec(sql);
    db.prepare(`PRAGMA user_version = ${SCHEMA_VERSION}`).run();
  });
  run();
}

module.exports = {
  SCHEMA_VERSION,
  ensureSchema,
  _userVersion,
};
