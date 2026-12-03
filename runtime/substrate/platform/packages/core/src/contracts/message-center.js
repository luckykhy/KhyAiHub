'use strict';

/**
 * Canonical message-center contract shared by backend, web, and mobile.
 * Keep this module dependency-free so every client can mechanically mirror it.
 */

const MESSAGE_CENTER_PROTOCOL_VERSION = 2;

const MessageCenterClientTypes = Object.freeze({
  SEND: 'message:center:send',
  READ: 'message:center:read',
  REPLAY: 'message:center:replay',
  ACK: 'message:center:ack',
  NOTIFICATION_UPDATE: 'message:center:notification:update',
  PREFERENCES_UPDATE: 'message:center:preferences:update',
});

const MessageCenterServerTypes = Object.freeze({
  ACK: 'message:center:ack',
  EVENT: 'message:center:event',
  REPLAY: 'message:center:replay',
  SNAPSHOT: 'message:center:snapshot',
  RESET: 'message:center:reset',
  ERROR: 'message:center:error',
});

const MessageCenterSessionSources = Object.freeze({
  CLI: 'cli',
  WEB: 'web',
  MOBILE: 'mobile',
  TEAMMATE: 'teammate',
  WORKER: 'worker',
});

const MessageCenterSessionStates = Object.freeze({
  ACTIVE: 'active',
  IDLE: 'idle',
  CLOSED: 'closed',
  ARCHIVED: 'archived',
});

const MessageCenterKinds = Object.freeze({
  AGENT: 'agent',
  USER: 'user',
  SYSTEM: 'system',
  COMPLETION: 'completion',
  ERROR: 'error',
  MENTION: 'mention',
});

const MessageCenterSenderKinds = Object.freeze({
  USER: 'user',
  AGENT: 'agent',
  DEVICE: 'device',
  SYSTEM: 'system',
});

const MessageCenterNotificationStatuses = Object.freeze({
  UNREAD: 'unread',
  READ: 'read',
  DISMISSED: 'dismissed',
});

const MessageCenterEventTypes = Object.freeze({
  SESSION_UPSERTED: 'session.upserted',
  SESSION_STATE_CHANGED: 'session.state_changed',
  MESSAGE_CREATED: 'message.created',
  SESSION_READ_CHANGED: 'session.read_changed',
  NOTIFICATION_CREATED: 'notification.created',
  NOTIFICATION_CHANGED: 'notification.changed',
  PREFERENCES_CHANGED: 'preferences.changed',
  SESSION_DELETED: 'session.deleted',
  MESSAGE_PURGED: 'message.purged',
});

const MessageCenterErrorCodes = Object.freeze({
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  REPLAY_RESET_REQUIRED: 'REPLAY_RESET_REQUIRED',
  RUNTIME_STALE: 'RUNTIME_STALE',
  INTERNAL: 'INTERNAL',
});

const MESSAGE_CENTER_LIMITS = Object.freeze({
  defaultSessions: 50,
  defaultMessages: 100,
  defaultEvents: 100,
  maxPage: 200,
  maxBodyLength: 16000,
  maxMetadataBytes: 8192,
});

const MESSAGE_CENTER_RETENTION = Object.freeze({
  messagesMs: 90 * 24 * 60 * 60 * 1000,
  inactiveSessionsMs: 180 * 24 * 60 * 60 * 1000,
  notificationsMs: 30 * 24 * 60 * 60 * 1000,
  changeEventsMs: 30 * 24 * 60 * 60 * 1000,
  tombstonesMs: 30 * 24 * 60 * 60 * 1000,
});

const DEFAULT_NOTIFICATION_KINDS = Object.freeze([
  MessageCenterKinds.USER,
  MessageCenterKinds.AGENT,
  MessageCenterKinds.MENTION,
  MessageCenterKinds.COMPLETION,
  MessageCenterKinds.ERROR,
]);

function messageCenterFrame(type, payload = {}) {
  return {
    type,
    protocol: MESSAGE_CENTER_PROTOCOL_VERSION,
    timestamp: Date.now(),
    ...payload,
  };
}

function messageCenterSendMessage(input) {
  return messageCenterFrame(MessageCenterClientTypes.SEND, input);
}

function messageCenterReadMessage(input) {
  return messageCenterFrame(MessageCenterClientTypes.READ, input);
}

function messageCenterReplayMessage(input) {
  return messageCenterFrame(MessageCenterClientTypes.REPLAY, input);
}

function messageCenterAckMessage(input) {
  return messageCenterFrame(MessageCenterClientTypes.ACK, input);
}

function messageCenterNotificationUpdate(input) {
  return messageCenterFrame(MessageCenterClientTypes.NOTIFICATION_UPDATE, input);
}

function messageCenterPreferencesUpdate(input) {
  return messageCenterFrame(MessageCenterClientTypes.PREFERENCES_UPDATE, input);
}

function isMessageCenterClientMessage(message) {
  return Boolean(message && Object.values(MessageCenterClientTypes).includes(message.type));
}

function isMessageCenterServerMessage(message) {
  return Boolean(message && Object.values(MessageCenterServerTypes).includes(message.type));
}

module.exports = {
  MESSAGE_CENTER_PROTOCOL_VERSION,
  MessageCenterClientTypes,
  MessageCenterServerTypes,
  MessageCenterSessionSources,
  MessageCenterSessionStates,
  MessageCenterKinds,
  MessageCenterSenderKinds,
  MessageCenterNotificationStatuses,
  MessageCenterEventTypes,
  MessageCenterErrorCodes,
  MESSAGE_CENTER_LIMITS,
  MESSAGE_CENTER_RETENTION,
  DEFAULT_NOTIFICATION_KINDS,
  messageCenterFrame,
  messageCenterSendMessage,
  messageCenterReadMessage,
  messageCenterReplayMessage,
  messageCenterAckMessage,
  messageCenterNotificationUpdate,
  messageCenterPreferencesUpdate,
  isMessageCenterClientMessage,
  isMessageCenterServerMessage,
};
