'use strict';

const changeFeed = require('./changeFeed');
const dbManager = require('./db');
const { conflict } = require('./errors');
const events = require('./messageCenterEvents');
const messageStore = require('./messageStore');
const notificationStore = require('./notificationStore');
const readStateStore = require('./readStateStore');
const replayStore = require('./replayStore');
const retention = require('./retention');
const schema = require('./schema');
const sessionRegistry = require('./sessionRegistry');
const { now, normalizeOwnerUserId, clampLimit } = require('./utils');

let _initialized = false;

function getDb() {
  const db = dbManager.getDb();
  if (!db) throw new Error('message-center database is unavailable');
  if (!_initialized) {
    schema.ensureSchema(db);
    // 历史本地 owner（user:local/local）在服务首次可读写前迁到 canonical
    // local:<hash>：迁移失败不阻断启动（返回报告，旧数据保留）。
    try {
      require('./ownerMigration').migrateLegacyLocalOwnerPrincipals({ db });
    } catch {
      /* migration is best-effort and never takes the service down */
    }
    _initialized = true;
  }
  return db;
}

function resolveSession(input) {
  const ownerUserId = normalizeOwnerUserId(input.ownerUserId);
  const session = sessionRegistry.resolveSession(getDb(), input);
  const event = changeFeed.latestEvent(getDb(), ownerUserId);
  if (event) events.publish(event);
  return session;
}

function registerAlias(input) {
  const ownerUserId = normalizeOwnerUserId(input.ownerUserId);
  const session = sessionRegistry.registerAlias(getDb(), input);
  const event = changeFeed.latestEvent(getDb(), ownerUserId);
  if (event) events.publish(event);
  return session;
}

function getSession(ownerUserId, sessionId) {
  return sessionRegistry.getSession(getDb(), ownerUserId, sessionId);
}

function listSessions(ownerUserId, options = {}) {
  return sessionRegistry.listSessions(getDb(), ownerUserId, options);
}

function sendMessage(input) {
  const result = messageStore.sendMessage(getDb(), input);
  if (result.event) events.publish(result.event);
  if (result.notification && result.notification.event) events.publish(result.notification.event);
  return result;
}

function listMessages(ownerUserId, sessionId, options = {}) {
  return messageStore.listMessages(getDb(), ownerUserId, sessionId, options);
}

function markRead(ownerUserId, sessionId, throughSeq) {
  const result = readStateStore.markRead(getDb(), ownerUserId, sessionId, throughSeq);
  if (result.event) events.publish(result.event);
  return result;
}

function listNotifications(ownerUserId, options = {}) {
  return notificationStore.listNotifications(getDb(), ownerUserId, options);
}

function updateNotification(ownerUserId, notificationId, patch) {
  const result = notificationStore.updateNotification(getDb(), ownerUserId, notificationId, patch);
  if (result.event) events.publish(result.event);
  return result.notification;
}

function getPreferences(ownerUserId) {
  return notificationStore.getPreferences(getDb(), ownerUserId);
}

function updatePreferences(ownerUserId, input) {
  const result = notificationStore.updatePreferences(getDb(), ownerUserId, input);
  if (result.event) events.publish(result.event);
  return result.preference;
}

function replay(ownerUserId, deviceId, options = {}) {
  return replayStore.replay(getDb(), ownerUserId, deviceId, options);
}

function acknowledge(ownerUserId, deviceId, throughEventSeq) {
  return replayStore.acknowledge(getDb(), ownerUserId, deviceId, throughEventSeq);
}

function latestEvent(ownerUserId) {
  return changeFeed.latestEvent(getDb(), ownerUserId);
}

function claimRuntime(ownerUserId, sessionId, runtimeId) {
  return sessionRegistry.claimRuntime(getDb(), ownerUserId, sessionId, runtimeId);
}

function refreshRuntime(ownerUserId, sessionId, runtimeId, generation) {
  return sessionRegistry.refreshRuntime(getDb(), ownerUserId, sessionId, runtimeId, generation);
}

function releaseRuntime(ownerUserId, sessionId, runtimeId, generation) {
  return sessionRegistry.releaseRuntime(getDb(), ownerUserId, sessionId, runtimeId, generation);
}

function consumeMessages(input) {
  const db = getDb();
  const ownerUserId = normalizeOwnerUserId(input.ownerUserId);
  const session = sessionRegistry.getSession(db, ownerUserId, input.sessionId);
  if (session.runtime_id !== input.runtimeId || Number(session.runtime_generation) !== Number(input.runtimeGeneration)) {
    throw conflict('RUNTIME_STALE', '运行时租约已失效');
  }
  const limit = clampLimit(input.limit, 100, 200);
  const run = db.transaction(() => {
    const row = db.prepare(`
      SELECT MAX(m.seq) AS seq
      FROM runtime_message_consumption c
      JOIN messages m ON m.message_id = c.message_id AND m.owner_user_id = c.owner_user_id
      WHERE c.owner_user_id = ? AND c.session_id = ? AND c.runtime_generation = ? AND c.status = 'consumed'
    `).get(ownerUserId, input.sessionId, Number(input.runtimeGeneration));
    const after = Number(row && row.seq ? row.seq : 0);
    const rows = db.prepare(`
      SELECT * FROM messages
      WHERE owner_user_id = ? AND session_id = ? AND seq > ?
      ORDER BY seq ASC LIMIT ?
    `).all(ownerUserId, input.sessionId, after, limit);
    const ts = now();
    for (const message of rows) {
      db.prepare(`
        INSERT INTO runtime_message_consumption (
          owner_user_id, session_id, runtime_generation, turn_id, message_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
        ON CONFLICT(owner_user_id, session_id, runtime_generation, turn_id, message_id) DO UPDATE SET
          status = 'pending', updated_at = excluded.updated_at
      `).run(
        ownerUserId,
        input.sessionId,
        Number(input.runtimeGeneration),
        String(input.turnId),
        message.message_id,
        ts,
        ts,
      );
    }
    return { messages: rows.map(messageStore.mapMessage), throughSeq: rows.length ? Number(rows[rows.length - 1].seq) : after };
  });
  return run();
}

function completeConsumption(input) {
  const db = getDb();
  const result = db.prepare(`
    UPDATE runtime_message_consumption SET status = 'consumed', updated_at = ?
    WHERE owner_user_id = ? AND session_id = ? AND runtime_generation = ? AND turn_id = ? AND status = 'pending'
  `).run(
    now(),
    normalizeOwnerUserId(input.ownerUserId),
    input.sessionId,
    Number(input.runtimeGeneration),
    String(input.turnId),
  );
  return { changed: Number(result.changes || 0) };
}

function retentionSweep() {
  return retention.sweep(getDb());
}

function subscribe(listener) {
  return events.subscribe(listener);
}

function _resetForTest() {
  _initialized = false;
  events._resetForTest();
  dbManager._resetForTest();
}

module.exports = {
  getDb,
  resolveSession,
  registerAlias,
  getSession,
  listSessions,
  sendMessage,
  listMessages,
  markRead,
  listNotifications,
  updateNotification,
  getPreferences,
  updatePreferences,
  replay,
  acknowledge,
  latestEvent,
  claimRuntime,
  refreshRuntime,
  releaseRuntime,
  consumeMessages,
  completeConsumption,
  retentionSweep,
  subscribe,
  _resetForTest,
};
