'use strict';

const { MESSAGE_CENTER_LIMITS, MessageCenterEventTypes } = require('@khy/core/contracts');

const changeFeed = require('./changeFeed');
const { conflict, validation } = require('./errors');
const notificationStore = require('./notificationStore');
const sessionRegistry = require('./sessionRegistry');
const { newId, now, parseJson, stringifyJson, hashPayload, normalizeOwnerUserId, clampLimit, requireText } = require('./utils');

function _messageRow(db, ownerUserId, messageId) {
  return db.prepare('SELECT * FROM messages WHERE owner_user_id = ? AND message_id = ?')
    .get(ownerUserId, messageId) || null;
}

function mapMessage(row) {
  return {
    ...row,
    metadata: parseJson(row.metadata_json, {}),
  };
}

function sendMessage(db, input) {
  const ownerUserId = normalizeOwnerUserId(input.ownerUserId);
  const session = sessionRegistry.getSession(db, ownerUserId, input.sessionId);
  const body = requireText(input.body, '消息正文', MESSAGE_CENTER_LIMITS.maxBodyLength);
  const metadata = input.metadata && typeof input.metadata === 'object' ? input.metadata : {};
  if (Buffer.byteLength(stringifyJson(metadata), 'utf8') > MESSAGE_CENTER_LIMITS.maxMetadataBytes) {
    throw validation('消息元数据超限');
  }
  const kind = String(input.kind || 'agent');
  const payloadHash = hashPayload({ kind, body, replyToMessageId: input.replyToMessageId || null, metadata });
  const clientMessageId = input.clientMessageId ? String(input.clientMessageId) : null;
  const originDeviceId = input.originDeviceId ? String(input.originDeviceId) : null;

  if (clientMessageId && originDeviceId) {
    const existing = db.prepare(`
      SELECT * FROM messages
      WHERE owner_user_id = ? AND origin_device_id = ? AND client_message_id = ?
    `).get(ownerUserId, originDeviceId, clientMessageId);
    if (existing) {
      if (existing.payload_hash !== payloadHash) throw conflict('IDEMPOTENCY_CONFLICT', '同一 clientMessageId 对应了不同内容');
      return { message: mapMessage(existing), event: null, notification: null, deduped: true };
    }
  }

  const ts = now();
  const messageId = newId('mc_message');
  const run = db.transaction(() => {
    const current = db.prepare('SELECT last_message_seq FROM canonical_sessions WHERE owner_user_id = ? AND session_id = ?')
      .get(ownerUserId, session.session_id);
    const nextSeq = Number(current && current.last_message_seq ? current.last_message_seq : 0) + 1;
    db.prepare(`
      INSERT INTO messages (
        message_id, owner_user_id, session_id, seq, kind, sender_kind, sender_id,
        sender_name, body_text, reply_to_message_id, client_message_id, payload_hash,
        origin_device_id, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      messageId,
      ownerUserId,
      session.session_id,
      nextSeq,
      kind,
      String(input.senderKind || 'agent'),
      input.senderId === null || input.senderId === undefined ? null : String(input.senderId),
      String(input.senderName || input.senderId || 'Khy'),
      body,
      input.replyToMessageId || null,
      clientMessageId,
      payloadHash,
      originDeviceId,
      stringifyJson(metadata),
      ts,
    );
    db.prepare(`
      UPDATE canonical_sessions
      SET last_message_seq = ?, last_activity_at = ?, updated_at = ?
      WHERE owner_user_id = ? AND session_id = ?
    `).run(nextSeq, ts, ts, ownerUserId, session.session_id);
    const message = _messageRow(db, ownerUserId, messageId);
    const event = changeFeed.insertEvent(db, {
      ownerUserId,
      sessionId: session.session_id,
      eventType: MessageCenterEventTypes.MESSAGE_CREATED,
      entityId: messageId,
      payload: { message },
    });
    const notification = notificationStore.createForMessage(db, { ownerUserId, message });
    return { message: mapMessage(message), event, notification, deduped: false };
  });
  return run();
}

function listMessages(db, ownerUserId, sessionId, options = {}) {
  const owner = normalizeOwnerUserId(ownerUserId);
  sessionRegistry.getSession(db, owner, sessionId);
  const limit = clampLimit(options.limit, MESSAGE_CENTER_LIMITS.defaultMessages, MESSAGE_CENTER_LIMITS.maxPage);
  const after = Math.max(0, Number.parseInt(options.afterSeq, 10) || 0);
  const beforeRaw = Number.parseInt(options.beforeSeq, 10);
  let rows;
  if (Number.isFinite(beforeRaw) && beforeRaw > 0) {
    rows = db.prepare(`
      SELECT * FROM messages
      WHERE owner_user_id = ? AND session_id = ? AND seq < ?
      ORDER BY seq DESC LIMIT ?
    `).all(owner, sessionId, beforeRaw, limit);
    rows.reverse();
  } else {
    rows = db.prepare(`
      SELECT * FROM messages
      WHERE owner_user_id = ? AND session_id = ? AND seq > ?
      ORDER BY seq ASC LIMIT ?
    `).all(owner, sessionId, after, limit);
  }
  return rows.map(mapMessage);
}

function getMessage(db, ownerUserId, messageId) {
  const row = _messageRow(db, normalizeOwnerUserId(ownerUserId), messageId);
  if (!row) throw new Error('message not found');
  return mapMessage(row);
}

module.exports = {
  sendMessage,
  listMessages,
  getMessage,
  mapMessage,
  _messageRow,
};
