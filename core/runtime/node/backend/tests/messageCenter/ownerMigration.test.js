'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-owner-mig-'));
process.env.KHY_PROJECT_DATA_HOME = path.join(TMP, 'project');
process.env.KHY_DATA_HOME = path.join(TMP, 'data');
const dataHome = require('../../src/utils/dataHome');
dataHome._resetStorageCaches();

const Database = require('../../src/config/sqlite-adapter');
const schema = require('../../src/services/messageCenter/schema');
const { migrateLegacyLocalOwnerPrincipals, MIGRATION_ID } = require('../../src/services/messageCenter/ownerMigration');
const { resolveLocalOwnerId } = require('../../src/services/messageCenter/owner');

const CANON = resolveLocalOwnerId();

test.after(() => {
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

function openDb(name) {
  const dir = fs.mkdtempSync(path.join(TMP, `${name}-`));
  const file = path.join(dir, `${name}.db`);
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  schema.ensureSchema(db);
  return { db, file, dir };
}

function withDb(file, fn) {
  const db = new Database(file, { readonly: true });
  try { return fn(db); } finally { try { db.close(); } catch { /* ignore */ } }
}

function integrityOk(db) {
  const rows = db.pragma('integrity_check');
  return Array.isArray(rows) && rows.length > 0
    && rows.every((row) => Object.values(row || {}).some((v) => String(v).toLowerCase() === 'ok'));
}

function insSession(db, { id, owner, ai = null, updated = 1000 }) {
  db.prepare(`
    INSERT INTO canonical_sessions (
      session_id, owner_user_id, source_kind, title, ai_conversation_id,
      created_at, updated_at, last_activity_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, owner, 'cli', id, ai, updated, updated, updated, '{}');
}

function insMessage(db, { id, owner, session, seq, body = 'body', origin = null, client = null, created = 1000 }) {
  db.prepare(`
    INSERT INTO messages (
      message_id, owner_user_id, session_id, seq, kind, sender_kind, sender_id,
      sender_name, body_text, reply_to_message_id, client_message_id, payload_hash,
      origin_device_id, metadata_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, owner, session, seq, 'user', 'user', 'u1', 'U', body, null, client, null, origin, '{}', created);
}

function insEvent(db, { eventId, owner, session = null, type = 'message.created', created = 1000 }) {
  db.prepare(`
    INSERT INTO owner_replay_events (event_id, owner_user_id, session_id, event_type, entity_id, payload_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(eventId, owner, session, type, eventId, '{}', created);
}

function insNotification(db, { id, owner, eventKey, status = 'unread', updated = 1000 }) {
  db.prepare(`
    INSERT INTO notifications (
      notification_id, owner_user_id, session_id, message_id, event_key,
      source_kind, title, body, level, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, owner, null, null, eventKey, 'user', 'title', 'body', 'info', status, updated, updated);
}

test('WAL 活跃时备份可恢复；迁移后历史 user:local 消息可见；二次运行跳过', () => {
  const { db, file, dir } = openDb('wal');
  try {
    db.pragma('wal_autocheckpoint = 0');
    insSession(db, { id: 's1', owner: 'user:local' });
    insMessage(db, { id: 'm1', owner: 'local', session: 's1', seq: 1, body: 'history from local' });
    insEvent(db, { eventId: 'ev1', owner: 'local', session: 's1' });

    const r = migrateLegacyLocalOwnerPrincipals({ db, dbPath: file, backupDir: dir });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.skipped, false);
    assert.ok(r.backupPath && fs.existsSync(r.backupPath));
    assert.equal(r.report.backupIntegrity.ok, true);

    assert.equal(db.prepare('SELECT owner_user_id FROM canonical_sessions WHERE session_id = ?').get('s1').owner_user_id, CANON);
    const msg = db.prepare('SELECT owner_user_id, body_text FROM messages WHERE message_id = ?').get('m1');
    assert.equal(msg.owner_user_id, CANON);
    assert.equal(msg.body_text, 'history from local');
    assert.equal(db.prepare('SELECT owner_user_id FROM owner_replay_events WHERE event_id = ?').get('ev1').owner_user_id, CANON);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages WHERE owner_user_id IN (?,?)').get('local', 'user:local').n, 0);

    const state = db.prepare('SELECT * FROM migration_state WHERE migration_id = ?').get(MIGRATION_ID);
    assert.equal(state.status, 'done');
    assert.equal(state.backup_path, r.backupPath);

    const backup = withDb(r.backupPath, (bdb) => ({
      integ: integrityOk(bdb),
      messages: bdb.prepare('SELECT owner_user_id, body_text FROM messages').all(),
    }));
    assert.equal(backup.integ, true);
    assert.equal(backup.messages.length, 1);
    assert.equal(backup.messages[0].owner_user_id, 'local');
    assert.equal(backup.messages[0].body_text, 'history from local');

    const r2 = migrateLegacyLocalOwnerPrincipals({ db, dbPath: file, backupDir: dir });
    assert.equal(r2.ok, true);
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, 'already_done');
  } finally {
    db.close();
  }
});

test('逐表冲突合并：sessions ai_conversation_id 置 NULL、messages client_message_id 置 NULL、其余按既定策略合并', () => {
  const { db, file, dir } = openDb('conflicts');
  try {
    insSession(db, { id: 'sCanon', owner: CANON, ai: 10 });
    insSession(db, { id: 'sLegacy', owner: 'user:local', ai: 10 });
    insMessage(db, { id: 'mCanon', owner: CANON, session: 'sCanon', seq: 1, origin: 'dev1', client: 'c1' });
    insMessage(db, { id: 'mLegacy', owner: 'local', session: 'sLegacy', seq: 1, origin: 'dev1', client: 'c1', body: 'legacy' });

    insNotification(db, { id: 'nCanon', owner: CANON, eventKey: 'ek1', status: 'read' });
    insNotification(db, { id: 'nLegacy', owner: 'local', eventKey: 'ek1', status: 'unread' });
    insNotification(db, { id: 'nLegacyOnly', owner: 'user:local', eventKey: 'ek2', status: 'unread' });

    db.prepare(`
      INSERT INTO session_identity_map (owner_user_id, identity_kind, identity_value, session_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(CANON, 'ai_conversation', '10', 'sCanon', 1000);
    db.prepare(`
      INSERT INTO session_identity_map (owner_user_id, identity_kind, identity_value, session_id, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('local', 'ai_conversation', '10', 'sLegacy', 900);

    db.prepare(`
      INSERT INTO session_read_state (owner_user_id, session_id, last_read_seq, revision, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(CANON, 'sCanon', 5, 3, 100);
    db.prepare(`
      INSERT INTO session_read_state (owner_user_id, session_id, last_read_seq, revision, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('local', 'sCanon', 8, 2, 50);

    db.prepare(`
      INSERT INTO device_replay_cursors (owner_user_id, device_id, last_event_seq, snapshot_generation, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(CANON, 'dev1', 10, 2, 100);
    db.prepare(`
      INSERT INTO device_replay_cursors (owner_user_id, device_id, last_event_seq, snapshot_generation, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run('local', 'dev1', 15, 4, 50);

    db.prepare(`
      INSERT INTO notification_preferences (owner_user_id, scope_type, scope_id, channel_mask, enabled, minimum_level, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(CANON, 'global', '*', 255, 1, 'info', 5, 100);
    db.prepare(`
      INSERT INTO notification_preferences (owner_user_id, scope_type, scope_id, channel_mask, enabled, minimum_level, version, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('local', 'global', '*', 255, 0, 'info', 1, 50);

    db.prepare(`
      INSERT INTO runtime_message_consumption (owner_user_id, session_id, runtime_generation, turn_id, message_id, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(CANON, 'sCanon', 1, 't1', 'mCanon', 'pending', 10, 100);
    db.prepare(`
      INSERT INTO runtime_message_consumption (owner_user_id, session_id, runtime_generation, turn_id, message_id, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('local', 'sCanon', 1, 't1', 'mCanon', 'consumed', 10, 50);

    db.prepare(`
      INSERT INTO message_center_tombstones (owner_user_id, entity_type, entity_id, event_seq, created_at, reason)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(CANON, 'session', 'sCanon', 5, 100, 'old');
    db.prepare(`
      INSERT INTO message_center_tombstones (owner_user_id, entity_type, entity_id, event_seq, created_at, reason)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('local', 'session', 'sCanon', 9, 50, 'newer');

    insEvent(db, { eventId: 'eCanon', owner: CANON, session: 'sCanon' });
    insEvent(db, { eventId: 'eLegacy', owner: 'user:local', session: 'sLegacy' });

    const r = migrateLegacyLocalOwnerPrincipals({ db, dbPath: file, backupDir: dir });
    assert.equal(r.ok, true, JSON.stringify(r));

    const sessions = db.prepare('SELECT session_id, owner_user_id, ai_conversation_id FROM canonical_sessions ORDER BY session_id').all();
    assert.deepEqual(sessions.map((s) => ({ ...s })), [
      { session_id: 'sCanon', owner_user_id: CANON, ai_conversation_id: 10 },
      { session_id: 'sLegacy', owner_user_id: CANON, ai_conversation_id: null },
    ]);

    const messages = db.prepare('SELECT message_id, owner_user_id, client_message_id FROM messages ORDER BY message_id').all();
    assert.deepEqual(messages.map((m) => ({ ...m })), [
      { message_id: 'mCanon', owner_user_id: CANON, client_message_id: 'c1' },
      { message_id: 'mLegacy', owner_user_id: CANON, client_message_id: null },
    ]);

    const notifs = db.prepare('SELECT notification_id, owner_user_id, event_key, status FROM notifications ORDER BY notification_id').all();
    assert.deepEqual(notifs.map((n) => ({ ...n })), [
      { notification_id: 'nCanon', owner_user_id: CANON, event_key: 'ek1', status: 'unread' },
      { notification_id: 'nLegacyOnly', owner_user_id: CANON, event_key: 'ek2', status: 'unread' },
    ]);

    const aliases = db.prepare('SELECT owner_user_id, session_id FROM session_identity_map').all();
    assert.equal(aliases.length, 1);
    assert.equal(aliases[0].owner_user_id, CANON);
    assert.equal(aliases[0].session_id, 'sCanon');

    const read = db.prepare('SELECT owner_user_id, last_read_seq, revision, updated_at FROM session_read_state').all();
    assert.equal(read.length, 1);
    assert.deepEqual({ ...read[0] }, { owner_user_id: CANON, last_read_seq: 8, revision: 3, updated_at: 100 });

    const cursors = db.prepare('SELECT owner_user_id, device_id, last_event_seq, snapshot_generation, updated_at FROM device_replay_cursors').all();
    assert.equal(cursors.length, 1);
    assert.deepEqual({ ...cursors[0] }, { owner_user_id: CANON, device_id: 'dev1', last_event_seq: 15, snapshot_generation: 4, updated_at: 100 });

    const prefs = db.prepare('SELECT owner_user_id, enabled, version FROM notification_preferences').all();
    assert.equal(prefs.length, 1);
    assert.deepEqual({ ...prefs[0] }, { owner_user_id: CANON, enabled: 1, version: 5 });

    const consumption = db.prepare('SELECT owner_user_id, status, updated_at FROM runtime_message_consumption').all();
    assert.equal(consumption.length, 1);
    assert.deepEqual({ ...consumption[0] }, { owner_user_id: CANON, status: 'consumed', updated_at: 100 });

    const tombstones = db.prepare('SELECT owner_user_id, event_seq FROM message_center_tombstones').all();
    assert.equal(tombstones.length, 1);
    assert.deepEqual({ ...tombstones[0] }, { owner_user_id: CANON, event_seq: 9 });

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM owner_replay_events WHERE owner_user_id = ?').get(CANON).n, 2);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM owner_replay_events WHERE owner_user_id IN (?,?)').get('local', 'user:local').n, 0);

    assert.equal(r.report.tables.canonical_sessions.conflicts, 1);
    assert.equal(r.report.tables.messages.conflicts, 1);
    assert.equal(r.report.tables.notifications.conflicts, 1);
  } finally {
    db.close();
  }
});

test('失败注入：事务回滚保留旧数据与有效备份；重试生成新备份不覆盖旧备份；成功后跳过', () => {
  const { db, file, dir } = openDb('rollback');
  try {
    insSession(db, { id: 's1', owner: 'user:local' });
    insMessage(db, { id: 'm1', owner: 'local', session: 's1', seq: 1, body: 'keep' });
    db.exec(`
      CREATE TRIGGER inject_fail BEFORE UPDATE ON messages
      BEGIN SELECT RAISE(ABORT, 'injected failure'); END
    `);

    const failed = migrateLegacyLocalOwnerPrincipals({ db, dbPath: file, backupDir: dir });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'migration_failed');
    assert.match(String(failed.error), /injected failure/);
    assert.ok(failed.backupPath && fs.existsSync(failed.backupPath));
    assert.ok(failed.reportFile && fs.existsSync(failed.reportFile));

    // 事务已回滚：旧 owner 原样保留
    assert.equal(db.prepare('SELECT owner_user_id FROM canonical_sessions WHERE session_id = ?').get('s1').owner_user_id, 'user:local');
    assert.equal(db.prepare('SELECT owner_user_id FROM messages WHERE message_id = ?').get('m1').owner_user_id, 'local');
    const failedState = db.prepare('SELECT status, backup_path FROM migration_state WHERE migration_id = ?').get(MIGRATION_ID);
    assert.equal(failedState.status, 'failed');
    assert.equal(failedState.backup_path, failed.backupPath);

    // 失败时的备份是迁移前快照且完整
    const backupView = withDb(failed.backupPath, (bdb) => ({
      integ: integrityOk(bdb),
      owner: bdb.prepare('SELECT owner_user_id FROM messages WHERE message_id = ?').get('m1').owner_user_id,
    }));
    assert.equal(backupView.integ, true);
    assert.equal(backupView.owner, 'local');

    db.exec('DROP TRIGGER inject_fail');
    const retried = migrateLegacyLocalOwnerPrincipals({ db, dbPath: file, backupDir: dir });
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.ok(retried.backupPath && fs.existsSync(retried.backupPath));
    assert.notEqual(retried.backupPath, failed.backupPath);
    assert.ok(fs.existsSync(failed.backupPath), '旧备份不能被覆盖或删除');
    const oldBackupOwner = withDb(failed.backupPath, (bdb) => bdb.prepare('SELECT owner_user_id FROM messages WHERE message_id = ?').get('m1').owner_user_id);
    assert.equal(oldBackupOwner, 'local');
    const doneState = db.prepare('SELECT status, backup_path FROM migration_state WHERE migration_id = ?').get(MIGRATION_ID);
    assert.equal(doneState.status, 'done');
    assert.equal(doneState.backup_path, retried.backupPath);

    const third = migrateLegacyLocalOwnerPrincipals({ db, dbPath: file, backupDir: dir });
    assert.equal(third.skipped, true);
    assert.equal(third.reason, 'already_done');
  } finally {
    db.close();
  }
});

test('备份目标路径已存在时不失败也不覆盖已有文件', () => {
  const { db, file, dir } = openDb('preexisting');
  try {
    insSession(db, { id: 's1', owner: 'local' });
    const sentinel = path.join(dir, 'sentinel.bak');
    fs.writeFileSync(sentinel, 'do-not-overwrite', 'utf8');
    const r = migrateLegacyLocalOwnerPrincipals({ db, dbPath: file, backupDir: dir, backupPath: sentinel });
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.notEqual(r.backupPath, sentinel);
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-overwrite');
    assert.ok(fs.existsSync(r.backupPath));
    assert.equal(withDb(r.backupPath, (bdb) => integrityOk(bdb)), true);
  } finally {
    db.close();
  }
});

test('无 legacy owner 时不创建备份，只记迁移完成', () => {
  const { db, file, dir } = openDb('clean');
  try {
    insSession(db, { id: 's1', owner: CANON });
    const r = migrateLegacyLocalOwnerPrincipals({ db, dbPath: file, backupDir: dir });
    assert.equal(r.ok, true);
    assert.equal(r.skipped, true);
    assert.equal(r.reason, 'no_legacy_principals');
    assert.equal(r.backupPath, null);
    assert.equal(db.prepare('SELECT status FROM migration_state WHERE migration_id = ?').get(MIGRATION_ID).status, 'done');
  } finally {
    db.close();
  }
});
