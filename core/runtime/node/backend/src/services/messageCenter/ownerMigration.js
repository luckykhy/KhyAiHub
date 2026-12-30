'use strict';

/**
 * ownerMigration.js — 把历史本地 owner（'user:local' / 'local'）迁到 canonical
 * 本地 owner（local:<sha256(projectDataHome)前24位>），按 messageCenter/schema.js
 * 的真实表名与列做冲突合并。
 *
 * 顺序（每一步失败都留痕且不阻断启动）：
 *   1. migration_state 已 done → 跳过（force 可重跑）
 *   2. PRAGMA wal_checkpoint(TRUNCATE) 把 WAL 内容并回主库
 *   3. VACUUM INTO 唯一备份（绝不覆盖已有目标）+ 对备份 PRAGMA integrity_check
 *   4. 单事务：逐表迁移/合并，冲突策略见各 _migrate* 注释
 *   5. 成功写 migration_state('owner-unify-v1','done',backupPath,report)；
 *      失败由事务回滚保留旧数据，写 'failed' 状态 + 失败报告文件
 *
 * 调用方：messageCenterService.getDb() 首次初始化前（以及 server.js 启动链）。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const dbManager = require('./db');
const schema = require('./schema');
const { resolveLocalOwnerId, LEGACY_LOCAL_OWNERS } = require('./owner');

const MIGRATION_ID = 'owner-unify-v1';

function _now() {
  return Date.now();
}

function _ensureStateTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migration_state (
      migration_id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      backup_path TEXT,
      report_json TEXT,
      updated_at INTEGER NOT NULL
    )
  `);
}

function _readState(db) {
  try {
    return db.prepare('SELECT * FROM migration_state WHERE migration_id = ?').get(MIGRATION_ID) || null;
  } catch {
    return null;
  }
}

function _writeState(db, status, backupPath, report) {
  const ts = _now();
  db.prepare(`
    INSERT INTO migration_state (migration_id, status, backup_path, report_json, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(migration_id) DO UPDATE SET
      status = excluded.status,
      backup_path = excluded.backup_path,
      report_json = excluded.report_json,
      updated_at = excluded.updated_at
  `).run(MIGRATION_ID, status, backupPath || null, JSON.stringify(report || {}), ts);
}

function _dbPathOf(db, options) {
  if (options && options.dbPath) return options.dbPath;
  try {
    if (db && typeof db.name === 'string' && db.name && db.name !== ':memory:') return db.name;
  } catch { /* not exposed */ }
  try {
    return dbManager._dbPath();
  } catch {
    return path.join(os.tmpdir(), 'khy-message-center.db');
  }
}

function _uniqueBackupPath(dbPath, options) {
  if (options && options.backupPath) {
    const preferred = path.resolve(options.backupPath);
    fs.mkdirSync(path.dirname(preferred), { recursive: true });
    if (!fs.existsSync(preferred)) return preferred;
    const stem = preferred.endsWith('.bak') ? preferred.slice(0, -4) : preferred;
    for (let i = 1; i < 100; i++) {
      const candidate = `${stem}.${i}.bak`;
      if (!fs.existsSync(candidate)) return candidate;
    }
  }
  const dir = (options && options.backupDir)
    || (path.dirname(dbPath) === '.' ? path.join(os.tmpdir(), 'khy-message-center-backup') : path.dirname(dbPath));
  fs.mkdirSync(dir, { recursive: true });
  const base = path.basename(dbPath) || 'message-center.db';
  for (let i = 0; i < 20; i++) {
    const stamp = new Date((options && options.now) || Date.now()).toISOString().replace(/[:.]/g, '-');
    const rand = crypto.randomBytes(6).toString('hex');
    const candidate = path.join(dir, `${base}.pre-owner-unify.${stamp}-${rand}${i ? `-${i}` : ''}.bak`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  throw new Error('无法生成唯一的备份文件名');
}

function _vacuumInto(db, target) {
  let lastErr = null;
  try {
    db.prepare('VACUUM INTO ?').run(target);
    return;
  } catch (err) {
    lastErr = err;
  }
  try {
    const quoted = String(target).replace(/'/g, "''");
    db.exec(`VACUUM INTO '${quoted}'`);
    return;
  } catch (err) {
    lastErr = err;
  }
  throw lastErr || new Error('VACUUM INTO 失败');
}

function _checkBackupIntegrity(backupPath) {
  const Database = require('../../config/sqlite-adapter');
  let bdb = null;
  try {
    bdb = new Database(backupPath, { readonly: true });
    const rows = bdb.pragma('integrity_check');
    if (!Array.isArray(rows) || rows.length === 0) return { ok: false, detail: 'no integrity_check rows' };
    const ok = rows.every((row) => {
      const values = row && typeof row === 'object' ? Object.values(row) : [row];
      return values.some((v) => String(v).toLowerCase() === 'ok');
    });
    return { ok, detail: ok ? 'ok' : JSON.stringify(rows).slice(0, 200) };
  } catch (err) {
    return { ok: false, detail: (err && err.message) || String(err) };
  } finally {
    try { if (bdb) bdb.close(); } catch { /* ignore */ }
  }
}

function _writeReportFile(backupPath, report) {
  try {
    if (!backupPath) return null;
    const file = `${backupPath}.report.json`;
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf8');
    return file;
  } catch {
    return null;
  }
}

const TABLES_WITH_OWNER = [
  'canonical_sessions',
  'messages',
  'owner_replay_events',
  'session_identity_map',
  'session_read_state',
  'device_replay_cursors',
  'notifications',
  'notification_preferences',
  'runtime_message_consumption',
  'message_center_tombstones',
];

function _countLegacyRows(db, legacyOwners) {
  let total = 0;
  for (const table of TABLES_WITH_OWNER) {
    const placeholders = legacyOwners.map(() => '?').join(',');
    try {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE owner_user_id IN (${placeholders})`)
        .get(...legacyOwners);
      total += Number(row && row.n ? row.n : 0);
    } catch {
      /* table missing: schema handler below reports */
    }
  }
  return total;
}

function _migrateCanonicalSessions(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM canonical_sessions WHERE owner_user_id = ? ORDER BY updated_at ASC, session_id ASC').all(legacy);
    for (const row of rows) {
      if (row.ai_conversation_id !== null && row.ai_conversation_id !== undefined) {
        const clash = db.prepare(`
          SELECT session_id FROM canonical_sessions
          WHERE owner_user_id = ? AND ai_conversation_id = ? AND session_id <> ?
        `).get(canonicalOwner, row.ai_conversation_id, row.session_id);
        if (clash) {
          db.prepare('UPDATE canonical_sessions SET ai_conversation_id = NULL WHERE session_id = ?').run(row.session_id);
          stats.conflicts++;
          report.conflicts.push({
            table: 'canonical_sessions',
            sessionId: row.session_id,
            field: 'ai_conversation_id',
            value: row.ai_conversation_id,
            keptSessionId: clash.session_id,
          });
        }
      }
      db.prepare('UPDATE canonical_sessions SET owner_user_id = ? WHERE session_id = ?').run(canonicalOwner, row.session_id);
      stats.migrated++;
    }
  }
  return stats;
}

function _migrateMessages(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM messages WHERE owner_user_id = ? ORDER BY created_at ASC, message_id ASC').all(legacy);
    for (const row of rows) {
      if (row.client_message_id !== null && row.client_message_id !== undefined
        && row.origin_device_id !== null && row.origin_device_id !== undefined) {
        const clash = db.prepare(`
          SELECT message_id FROM messages
          WHERE owner_user_id = ? AND origin_device_id = ? AND client_message_id = ? AND message_id <> ?
        `).get(canonicalOwner, row.origin_device_id, row.client_message_id, row.message_id);
        if (clash) {
          db.prepare('UPDATE messages SET client_message_id = NULL WHERE message_id = ?').run(row.message_id);
          stats.conflicts++;
          report.conflicts.push({
            table: 'messages',
            messageId: row.message_id,
            field: 'client_message_id',
            value: row.client_message_id,
            keptMessageId: clash.message_id,
          });
        }
      }
      db.prepare('UPDATE messages SET owner_user_id = ? WHERE message_id = ?').run(canonicalOwner, row.message_id);
      stats.migrated++;
    }
  }
  return stats;
}

function _migrateNotifications(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM notifications WHERE owner_user_id = ? ORDER BY created_at ASC, notification_id ASC').all(legacy);
    for (const row of rows) {
      const existing = db.prepare('SELECT * FROM notifications WHERE owner_user_id = ? AND event_key = ?')
        .get(canonicalOwner, row.event_key);
      if (existing) {
        stats.merged++;
        stats.conflicts++;
        if (existing.status !== 'unread' && row.status === 'unread') {
          db.prepare('UPDATE notifications SET status = ?, updated_at = ? WHERE notification_id = ?')
            .run('unread', Math.max(Number(existing.updated_at) || 0, Number(row.updated_at) || 0), existing.notification_id);
        }
        db.prepare('DELETE FROM notifications WHERE notification_id = ?').run(row.notification_id);
        stats.deleted++;
        report.conflicts.push({
          table: 'notifications',
          notificationId: row.notification_id,
          eventKey: row.event_key,
          keptNotificationId: existing.notification_id,
        });
        continue;
      }
      db.prepare('UPDATE notifications SET owner_user_id = ? WHERE notification_id = ?').run(canonicalOwner, row.notification_id);
      stats.migrated++;
    }
  }
  return stats;
}

function _migrateIdentityMap(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM session_identity_map WHERE owner_user_id = ? ORDER BY created_at ASC').all(legacy);
    for (const row of rows) {
      const clash = db.prepare(`
        SELECT * FROM session_identity_map
        WHERE owner_user_id = ? AND identity_kind = ? AND identity_value = ?
      `).get(canonicalOwner, row.identity_kind, row.identity_value);
      if (clash) {
        db.prepare(`
          DELETE FROM session_identity_map
          WHERE owner_user_id = ? AND identity_kind = ? AND identity_value = ?
        `).run(legacy, row.identity_kind, row.identity_value);
        stats.deleted++;
        stats.conflicts++;
        report.conflicts.push({
          table: 'session_identity_map',
          identityKind: row.identity_kind,
          identityValue: row.identity_value,
          keptSessionId: clash.session_id,
          droppedSessionId: row.session_id,
        });
        continue;
      }
      db.prepare(`
        UPDATE session_identity_map SET owner_user_id = ?
        WHERE owner_user_id = ? AND identity_kind = ? AND identity_value = ?
      `).run(canonicalOwner, legacy, row.identity_kind, row.identity_value);
      stats.migrated++;
    }
  }
  return stats;
}

function _migrateReadState(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM session_read_state WHERE owner_user_id = ?').all(legacy);
    for (const row of rows) {
      const clash = db.prepare('SELECT * FROM session_read_state WHERE owner_user_id = ? AND session_id = ?')
        .get(canonicalOwner, row.session_id);
      if (clash) {
        db.prepare(`
          UPDATE session_read_state SET last_read_seq = ?, revision = ?, updated_at = ?
          WHERE owner_user_id = ? AND session_id = ?
        `).run(
          Math.max(Number(clash.last_read_seq) || 0, Number(row.last_read_seq) || 0),
          Math.max(Number(clash.revision) || 0, Number(row.revision) || 0),
          Math.max(Number(clash.updated_at) || 0, Number(row.updated_at) || 0),
          canonicalOwner,
          row.session_id,
        );
        db.prepare('DELETE FROM session_read_state WHERE owner_user_id = ? AND session_id = ?').run(legacy, row.session_id);
        stats.merged++;
        stats.deleted++;
        report.conflicts.push({ table: 'session_read_state', sessionId: row.session_id });
        continue;
      }
      db.prepare(`
        UPDATE session_read_state SET owner_user_id = ?
        WHERE owner_user_id = ? AND session_id = ?
      `).run(canonicalOwner, legacy, row.session_id);
      stats.migrated++;
    }
  }
  return stats;
}

function _migrateCursors(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM device_replay_cursors WHERE owner_user_id = ?').all(legacy);
    for (const row of rows) {
      const clash = db.prepare('SELECT * FROM device_replay_cursors WHERE owner_user_id = ? AND device_id = ?')
        .get(canonicalOwner, row.device_id);
      if (clash) {
        db.prepare(`
          UPDATE device_replay_cursors SET last_event_seq = ?, snapshot_generation = ?, updated_at = ?
          WHERE owner_user_id = ? AND device_id = ?
        `).run(
          Math.max(Number(clash.last_event_seq) || 0, Number(row.last_event_seq) || 0),
          Math.max(Number(clash.snapshot_generation) || 1, Number(row.snapshot_generation) || 1),
          Math.max(Number(clash.updated_at) || 0, Number(row.updated_at) || 0),
          canonicalOwner,
          row.device_id,
        );
        db.prepare('DELETE FROM device_replay_cursors WHERE owner_user_id = ? AND device_id = ?').run(legacy, row.device_id);
        stats.merged++;
        stats.deleted++;
        report.conflicts.push({ table: 'device_replay_cursors', deviceId: row.device_id });
        continue;
      }
      db.prepare(`
        UPDATE device_replay_cursors SET owner_user_id = ?
        WHERE owner_user_id = ? AND device_id = ?
      `).run(canonicalOwner, legacy, row.device_id);
      stats.migrated++;
    }
  }
  return stats;
}

function _migratePreferences(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM notification_preferences WHERE owner_user_id = ?').all(legacy);
    for (const row of rows) {
      const clash = db.prepare(`
        SELECT * FROM notification_preferences
        WHERE owner_user_id = ? AND scope_type = ? AND scope_id = ? AND channel_mask = ?
      `).get(canonicalOwner, row.scope_type, row.scope_id, row.channel_mask);
      if (clash) {
        db.prepare(`
          DELETE FROM notification_preferences
          WHERE owner_user_id = ? AND scope_type = ? AND scope_id = ? AND channel_mask = ?
        `).run(legacy, row.scope_type, row.scope_id, row.channel_mask);
        stats.deleted++;
        stats.conflicts++;
        report.conflicts.push({
          table: 'notification_preferences',
          scope: `${row.scope_type}:${row.scope_id}:${row.channel_mask}`,
        });
        continue;
      }
      db.prepare(`
        UPDATE notification_preferences SET owner_user_id = ?
        WHERE owner_user_id = ? AND scope_type = ? AND scope_id = ? AND channel_mask = ?
      `).run(canonicalOwner, legacy, row.scope_type, row.scope_id, row.channel_mask);
      stats.migrated++;
    }
  }
  return stats;
}

function _migrateConsumption(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM runtime_message_consumption WHERE owner_user_id = ?').all(legacy);
    for (const row of rows) {
      const clash = db.prepare(`
        SELECT * FROM runtime_message_consumption
        WHERE owner_user_id = ? AND session_id = ? AND runtime_generation = ? AND turn_id = ? AND message_id = ?
      `).get(canonicalOwner, row.session_id, row.runtime_generation, row.turn_id, row.message_id);
      if (clash) {
        if (row.status === 'consumed' && clash.status !== 'consumed') {
          db.prepare(`
            UPDATE runtime_message_consumption SET status = 'consumed', updated_at = ?
            WHERE owner_user_id = ? AND session_id = ? AND runtime_generation = ? AND turn_id = ? AND message_id = ?
          `).run(
            Math.max(Number(clash.updated_at) || 0, Number(row.updated_at) || 0),
            canonicalOwner, row.session_id, row.runtime_generation, row.turn_id, row.message_id,
          );
        }
        db.prepare(`
          DELETE FROM runtime_message_consumption
          WHERE owner_user_id = ? AND session_id = ? AND runtime_generation = ? AND turn_id = ? AND message_id = ?
        `).run(legacy, row.session_id, row.runtime_generation, row.turn_id, row.message_id);
        stats.merged++;
        stats.deleted++;
        report.conflicts.push({ table: 'runtime_message_consumption', messageId: row.message_id });
        continue;
      }
      db.prepare(`
        UPDATE runtime_message_consumption SET owner_user_id = ?
        WHERE owner_user_id = ? AND session_id = ? AND runtime_generation = ? AND turn_id = ? AND message_id = ?
      `).run(canonicalOwner, legacy, row.session_id, row.runtime_generation, row.turn_id, row.message_id);
      stats.migrated++;
    }
  }
  return stats;
}

function _migrateTombstones(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const rows = db.prepare('SELECT * FROM message_center_tombstones WHERE owner_user_id = ?').all(legacy);
    for (const row of rows) {
      const clash = db.prepare(`
        SELECT * FROM message_center_tombstones
        WHERE owner_user_id = ? AND entity_type = ? AND entity_id = ?
      `).get(canonicalOwner, row.entity_type, row.entity_id);
      if (clash) {
        db.prepare(`
          UPDATE message_center_tombstones SET event_seq = ?
          WHERE owner_user_id = ? AND entity_type = ? AND entity_id = ?
        `).run(
          Math.max(Number(clash.event_seq) || 0, Number(row.event_seq) || 0),
          canonicalOwner, row.entity_type, row.entity_id,
        );
        db.prepare(`
          DELETE FROM message_center_tombstones
          WHERE owner_user_id = ? AND entity_type = ? AND entity_id = ?
        `).run(legacy, row.entity_type, row.entity_id);
        stats.merged++;
        stats.deleted++;
        report.conflicts.push({ table: 'message_center_tombstones', entityType: row.entity_type, entityId: row.entity_id });
        continue;
      }
      db.prepare(`
        UPDATE message_center_tombstones SET owner_user_id = ?
        WHERE owner_user_id = ? AND entity_type = ? AND entity_id = ?
      `).run(canonicalOwner, legacy, row.entity_type, row.entity_id);
      stats.migrated++;
    }
  }
  return stats;
}

function _migrateReplayEvents(db, canonicalOwner, legacyOwners, report) {
  const stats = { migrated: 0, merged: 0, deleted: 0, conflicts: 0 };
  for (const legacy of legacyOwners) {
    const res = db.prepare('UPDATE owner_replay_events SET owner_user_id = ? WHERE owner_user_id = ?')
      .run(canonicalOwner, legacy);
    const n = Number(res && res.changes ? res.changes : 0);
    stats.migrated += n;
  }
  return stats;
}

function _applyMigrations(db, canonicalOwner, legacyOwners, report) {
  const steps = [
    ['canonical_sessions', _migrateCanonicalSessions],
    ['messages', _migrateMessages],
    ['notifications', _migrateNotifications],
    ['session_identity_map', _migrateIdentityMap],
    ['session_read_state', _migrateReadState],
    ['device_replay_cursors', _migrateCursors],
    ['notification_preferences', _migratePreferences],
    ['runtime_message_consumption', _migrateConsumption],
    ['message_center_tombstones', _migrateTombstones],
    ['owner_replay_events', _migrateReplayEvents],
  ];
  for (const [name, fn] of steps) {
    report.tables[name] = fn(db, canonicalOwner, legacyOwners, report);
  }
}

/**
 * @param {object} [options] {db?, dbPath?, canonicalOwner?, backupDir?, now?, force?}
 * @returns {{ok:boolean, skipped?:boolean, code?:string, reason?:string,
 *            backupPath?:string|null, report?:object, error?:string}}
 */
function migrateLegacyLocalOwnerPrincipals(options = {}) {
  let db = options.db || null;
  if (!db) {
    try { db = dbManager.getDb(); } catch { db = null; }
  }
  if (!db) return { ok: false, code: 'db_unavailable', error: 'message-center database is unavailable' };

  try {
    schema.ensureSchema(db);
  } catch (err) {
    return { ok: false, code: 'schema_failed', error: (err && err.message) || String(err) };
  }
  _ensureStateTable(db);

  const canonicalOwner = options.canonicalOwner || resolveLocalOwnerId();
  const legacyOwners = LEGACY_LOCAL_OWNERS.slice();
  const existing = _readState(db);
  if (existing && existing.status === 'done' && options.force !== true) {
    let parsed = null;
    try { parsed = JSON.parse(existing.report_json || 'null'); } catch { parsed = null; }
    return {
      ok: true,
      skipped: true,
      reason: 'already_done',
      backupPath: existing.backup_path || null,
      report: parsed,
    };
  }

  const dbPath = _dbPathOf(db, options);
  const report = {
    migrationId: MIGRATION_ID,
    status: 'running',
    canonicalOwner,
    legacyOwners,
    startedAt: _now(),
    tables: {},
    conflicts: [],
    backupPath: null,
  };

  let legacyCount = 0;
  try {
    legacyCount = _countLegacyRows(db, legacyOwners);
  } catch (err) {
    return { ok: false, code: 'count_failed', error: (err && err.message) || String(err), report };
  }
  if (legacyCount === 0) {
    report.status = 'done';
    report.legacyRows = 0;
    report.finishedAt = _now();
    try {
      _writeState(db, 'done', null, report);
    } catch { /* best effort */ }
    return { ok: true, skipped: true, reason: 'no_legacy_principals', backupPath: null, report };
  }
  report.legacyRows = legacyCount;

  // 1) 把 WAL 内容并回主库后再做一致性快照。
  try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch {
    try { db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch { /* best effort */ }
  }

  // 2) 唯一备份 + 完整性校验（不覆盖已有目标，失败可安全重试）。
  let backupPath = null;
  try {
    backupPath = _uniqueBackupPath(dbPath, options);
    report.backupPath = backupPath;
    _vacuumInto(db, backupPath);
    const integrity = _checkBackupIntegrity(backupPath);
    report.backupIntegrity = integrity;
    if (!integrity.ok) {
      throw new Error(`备份 integrity_check 失败：${integrity.detail}`);
    }
  } catch (err) {
    const error = (err && err.message) || String(err);
    report.status = 'failed';
    report.error = error;
    report.finishedAt = _now();
    const reportFile = _writeReportFile(backupPath, report);
    try { _writeState(db, 'failed', backupPath, report); } catch { /* best effort */ }
    return { ok: false, code: 'backup_failed', error, backupPath, report, reportFile };
  }

  // 3) 单事务迁移：任何失败整批回滚，旧数据原样保留。
  try {
    const run = db.transaction(() => {
      _applyMigrations(db, canonicalOwner, legacyOwners, report);
    });
    run();
    report.status = 'done';
    report.finishedAt = _now();
    const reportFile = _writeReportFile(backupPath, report);
    _writeState(db, 'done', backupPath, report);
    return { ok: true, skipped: false, backupPath, report, reportFile };
  } catch (err) {
    const error = (err && err.message) || String(err);
    report.status = 'failed';
    report.error = error;
    report.finishedAt = _now();
    const reportFile = _writeReportFile(backupPath, report);
    try { _writeState(db, 'failed', backupPath, report); } catch { /* best effort */ }
    return { ok: false, code: 'migration_failed', error, backupPath, report, reportFile };
  }
}

module.exports = {
  MIGRATION_ID,
  migrateLegacyLocalOwnerPrincipals,
};
