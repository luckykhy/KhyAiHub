'use strict';

/**
 * Persistent per-device outbox for family usage events.
 *
 * The cloud ledger deduplicates by eventId. This queue deliberately keeps the
 * event body immutable: retrying an event must never change its metrics.
 */

const crypto = require('crypto');
const path = require('path');

const { getDataDir } = require('../utils/dataHome');

const DEFAULT_LIMIT = 500;
const DEFAULT_BATCH_SIZE = 100;

function _openDatabase(filePath) {
  // 驱动选择统一走 config/sqlite-adapter（node:sqlite 优先、better-sqlite3 兜底）；
  // 在本文件内联 require('better-sqlite3') 会让独立 bundle 在未装该原生模块的机器上
  // 被 esbuild 静态解析判为缺失而打包失败（与 modelRegistry / traeOfficialArtifacts 同入口）。
  const Database = require('../config/sqlite-adapter');
  const db = new Database(filePath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS family_usage_outbox (
      event_id TEXT PRIMARY KEY,
      payload_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_family_usage_outbox_state
      ON family_usage_outbox(state, next_attempt_at, created_at);
  `);
  return db;
}

function _payloadHash(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

class FamilyUsageOutbox {
  constructor(options = {}) {
    this.filePath =
      options.filePath || path.join(getDataDir('gateway', 'family-usage'), 'outbox.db');
    this.batchSize = Math.max(1, Number(options.batchSize) || DEFAULT_BATCH_SIZE);
    this.db = options.db || _openDatabase(this.filePath);
    this._closed = false;
  }

  enqueue(event) {
    const eventId = String(event && event.eventId ? event.eventId : '').trim();
    if (!eventId) throw new TypeError('family usage event requires eventId');
    const payloadJson = JSON.stringify(event);
    const hash = _payloadHash(event);
    const now = Date.now();
    const existing = this.db
      .prepare('SELECT payload_hash FROM family_usage_outbox WHERE event_id = ?')
      .get(eventId);
    if (existing) {
      if (existing.payload_hash !== hash) {
        throw new Error(`family usage event payload conflict: ${eventId}`);
      }
      return { inserted: false, eventId };
    }
    this.db
      .prepare(
        `INSERT INTO family_usage_outbox
          (event_id, payload_hash, payload_json, state, attempts, next_attempt_at,
           last_error, created_at, updated_at)
         VALUES (?, ?, ?, 'pending', 0, 0, '', ?, ?)`
      )
      .run(eventId, hash, payloadJson, now, now);
    return { inserted: true, eventId };
  }

  pending(options = {}) {
    const limit = Math.max(1, Number(options.limit) || DEFAULT_LIMIT);
    const now = Number(options.now) || Date.now();
    return this.db
      .prepare(
        `SELECT event_id, payload_json, attempts
           FROM family_usage_outbox
          WHERE state IN ('pending', 'retry')
            AND next_attempt_at <= ?
          ORDER BY created_at ASC
          LIMIT ?`
      )
      .all(now, limit)
      .map((row) => ({
        eventId: row.event_id,
        event: JSON.parse(row.payload_json),
        attempts: row.attempts,
      }));
  }

  markSynced(eventIds) {
    if (!Array.isArray(eventIds) || eventIds.length === 0) return 0;
    const statement = this.db.prepare(
      `UPDATE family_usage_outbox
          SET state = 'synced', updated_at = ?, last_error = ''
        WHERE event_id = ? AND state != 'synced'`
    );
    const now = Date.now();
    let changed = 0;
    for (const eventId of eventIds) changed += statement.run(now, String(eventId)).changes;
    return changed;
  }

  markFailed(eventId, error, options = {}) {
    const attempts = Math.max(1, Number(options.attempts) || 1);
    const baseDelay = Math.max(1000, Number(options.baseDelayMs) || 5000);
    const maxDelay = Math.max(baseDelay, Number(options.maxDelayMs) || 300000);
    const delay = Math.min(maxDelay, baseDelay * 2 ** Math.min(10, attempts - 1));
    const jitter = Math.floor(Math.random() * Math.min(1000, delay * 0.2));
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE family_usage_outbox
            SET state = 'retry', attempts = ?, next_attempt_at = ?,
                last_error = ?, updated_at = ?
          WHERE event_id = ?`
      )
      .run(attempts, now + delay + jitter, String(error || 'unknown error'), now, eventId);
  }

  async flush(sendBatch, options = {}) {
    if (typeof sendBatch !== 'function') throw new TypeError('sendBatch is required');
    const limit = Math.max(1, Number(options.limit) || this.batchSize);
    const pending = this.pending({ limit });
    if (pending.length === 0) return { sent: 0, remaining: 0 };

    const result = await sendBatch(pending.map((item) => item.event));
    const accepted = new Set(
      Array.isArray(result && result.acceptedEventIds) ? result.acceptedEventIds : []
    );
    const duplicates = new Set(
      Array.isArray(result && result.duplicateEventIds) ? result.duplicateEventIds : []
    );
    const rejected = new Map(
      Array.isArray(result && result.rejected)
        ? result.rejected.map((item) => [String(item.eventId), item.error || 'rejected'])
        : []
    );

    for (const item of pending) {
      if (accepted.has(item.eventId) || duplicates.has(item.eventId)) {
        this.markSynced([item.eventId]);
        continue;
      }
      const error = rejected.get(item.eventId) || 'batch response did not acknowledge event';
      this.markFailed(item.eventId, error, { attempts: item.attempts + 1 });
    }
    return {
      sent: accepted.size + duplicates.size,
      remaining: this.pending({ limit: 1 }).length,
    };
  }

  stats() {
    return this.db
      .prepare(
        `SELECT state, COUNT(*) AS count
           FROM family_usage_outbox
          GROUP BY state`
      )
      .all();
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    this.db.close();
  }
}

module.exports = {
  FamilyUsageOutbox,
  DEFAULT_BATCH_SIZE,
};
