'use strict';

/**
 * protocol.cjs — Node-facing copy of the cross-platform protocol.
 * Must stay shape-equivalent with protocol.js and the backend protocol module.
 *
 * @module services/crossPlatform/protocol
 */

// ── Message types (Client → Server) ─────────────────────────────────
const ClientMessageTypes = Object.freeze({
  AUTH: 'auth',
  PING: 'ping',
  SESSION_JOIN: 'session:join',
  SESSION_LEAVE: 'session:leave',
  SESSION_UPDATE: 'session:update',
  MESSAGE_SEND: 'message:send',
  COMMAND_ROUTE: 'command:route',
  DEVICE_LIST: 'device:list',
  MESSAGE_CENTER_SEND: 'message:center:send',
  MESSAGE_CENTER_READ: 'message:center:read',
  MESSAGE_CENTER_REPLAY: 'message:center:replay',
  MESSAGE_CENTER_ACK: 'message:center:ack',
  MESSAGE_CENTER_NOTIFICATION_UPDATE: 'message:center:notification:update',
  MESSAGE_CENTER_PREFERENCES_UPDATE: 'message:center:preferences:update',
});

// ── Message types (Server → Client) ─────────────────────────────────
const ServerMessageTypes = Object.freeze({
  HELLO: 'hello',
  AUTH_OK: 'auth:ok',
  AUTH_ERROR: 'auth:error',
  PONG: 'pong',
  SESSION_UPDATED: 'session:updated',
  SESSION_JOINED: 'session:joined',
  MESSAGE: 'message',
  COMMAND: 'command',
  PRESENCE: 'presence',
  DEVICE_LIST: 'device:list',
  NOTIFICATION: 'notification',
  ERROR: 'error',
  MESSAGE_CENTER_ACK: 'message:center:ack',
  MESSAGE_CENTER_EVENT: 'message:center:event',
  MESSAGE_CENTER_REPLAY: 'message:center:replay',
  MESSAGE_CENTER_SNAPSHOT: 'message:center:snapshot',
  MESSAGE_CENTER_RESET: 'message:center:reset',
  MESSAGE_CENTER_ERROR: 'message:center:error',
});

// ── Platform identifiers ─────────────────────────────────────────────
const PLATFORMS = Object.freeze({
  TERMINAL: 'terminal',
  WEB: 'web',
  DESKTOP: 'desktop',
  MOBILE: 'mobile',
});

// ── Connection states ────────────────────────────────────────────────
const ConnectionState = Object.freeze({
  DISCONNECTED: 'disconnected',
  CONNECTING: 'connecting',
  AUTHENTICATING: 'authenticating',
  CONNECTED: 'connected',
  RECONNECTING: 'reconnecting',
  ERROR: 'error',
});

// ── Protocol version ────────────────────────────────────────────────
const PROTOCOL_VERSION = 2;
const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([1, PROTOCOL_VERSION]);

// ── Envelope builders ────────────────────────────────────────────────

function authMessage({ token, deviceId, platform, deviceName, userId, capabilities }) {
  return {
    type: ClientMessageTypes.AUTH,
    token,
    deviceId,
    platform,
    deviceName,
    userId,
    capabilities,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
}

function pingMessage() {
  return {
    type: ClientMessageTypes.PING,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
}

function sessionJoinMessage(sessionId) {
  return {
    type: ClientMessageTypes.SESSION_JOIN,
    sessionId,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
}

function sessionLeaveMessage(sessionId) {
  return {
    type: ClientMessageTypes.SESSION_LEAVE,
    sessionId,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
}

function sessionUpdateMessage(sessionId, delta) {
  return {
    type: ClientMessageTypes.SESSION_UPDATE,
    sessionId,
    delta,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
}

function messageSendMessage({ targetDeviceId, targetPlatform, payload }) {
  return {
    type: ClientMessageTypes.MESSAGE_SEND,
    targetDeviceId,
    targetPlatform,
    payload,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
}

function commandRouteMessage({ targetPlatform, command, payload }) {
  return {
    type: ClientMessageTypes.COMMAND_ROUTE,
    targetPlatform,
    command,
    payload,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
}

function deviceListMessage() {
  return {
    type: ClientMessageTypes.DEVICE_LIST,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
  };
}

function messageCenterFrame(type, payload = {}) {
  return {
    type,
    protocol: PROTOCOL_VERSION,
    timestamp: Date.now(),
    ...payload,
  };
}

function messageCenterSendMessage(input) {
  return messageCenterFrame(ClientMessageTypes.MESSAGE_CENTER_SEND, input);
}

function messageCenterReadMessage(input) {
  return messageCenterFrame(ClientMessageTypes.MESSAGE_CENTER_READ, input);
}

function messageCenterReplayMessage(input) {
  return messageCenterFrame(ClientMessageTypes.MESSAGE_CENTER_REPLAY, input);
}

function messageCenterAckMessage(input) {
  return messageCenterFrame(ClientMessageTypes.MESSAGE_CENTER_ACK, input);
}

function messageCenterNotificationUpdate(input) {
  return messageCenterFrame(ClientMessageTypes.MESSAGE_CENTER_NOTIFICATION_UPDATE, input);
}

function messageCenterPreferencesUpdate(input) {
  return messageCenterFrame(ClientMessageTypes.MESSAGE_CENTER_PREFERENCES_UPDATE, input);
}

// ── Message parser ──────────────────────────────────────────────────

function parseMessage(data) {
  let msg;
  try {
    msg = typeof data === 'string' ? JSON.parse(data) : data;
  } catch {
    return { type: 'error', error: 'Invalid JSON' };
  }
  if (!msg || !msg.type) {
    return { type: 'error', error: 'Missing message type' };
  }
  return msg;
}

function isServerMessage(msg) {
  return Object.values(ServerMessageTypes).includes(msg.type);
}

function isClientMessage(msg) {
  return Object.values(ClientMessageTypes).includes(msg.type);
}

module.exports = {
  ClientMessageTypes,
  ServerMessageTypes,
  PLATFORMS,
  ConnectionState,
  PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  authMessage,
  pingMessage,
  sessionJoinMessage,
  sessionLeaveMessage,
  sessionUpdateMessage,
  messageSendMessage,
  commandRouteMessage,
  deviceListMessage,
  messageCenterSendMessage,
  messageCenterReadMessage,
  messageCenterReplayMessage,
  messageCenterAckMessage,
  messageCenterNotificationUpdate,
  messageCenterPreferencesUpdate,
  parseMessage,
  isServerMessage,
  isClientMessage,
};
