'use strict';

const service = require('../../../../core/runtime/node/backend/src/services/messageCenter/messageCenterService');
const { resolveOwnerPrincipal } = require('../../../../core/runtime/node/backend/src/services/messageCenter/owner');

const DEFAULT_POLL_MS = 3000;

function isMessageCenterEnabled(env = process.env) {
  return !['0', 'false', 'off', 'no'].includes(String(env.KHY_MESSAGE_CENTER ?? '1').trim().toLowerCase());
}

function resolveDefaultOwner() {
  const explicit = String(process.env.KHY_MESSAGE_CENTER_OWNER || '').trim();
  if (explicit) return explicit;
  return resolveOwnerPrincipal({ ok: true, user: { id: 0 } });
}

function createMessageCenterProvider(options = {}) {
  const ownerUserId = options.ownerUserId || resolveDefaultOwner();
  const deviceId = String(options.deviceId || `tui-${process.pid}`);
  const pollMs = Math.max(1000, Number(options.pollMs) || DEFAULT_POLL_MS);
  let snapshot = {
    ownerUserId,
    deviceId,
    sessions: [],
    activeSessionId: null,
    messages: [],
    notifications: [],
    preferences: [],
    unreadCount: 0,
    loading: true,
    lastError: null,
    lastEvent: null,
  };
  let unsubscribe = null;
  let timer = null;
  let lastEvent = null;

  function publish(patch = {}) {
    snapshot = { ...snapshot, ...patch };
    options.onChange?.(snapshot);
  }

  function refresh() {
    try {
      const sessions = service.listSessions(ownerUserId, { limit: 200 });
      const notifications = service.listNotifications(ownerUserId, { limit: 200 });
      const preferences = service.getPreferences(ownerUserId);
      const active = snapshot.activeSessionId && sessions.some((s) => s.session_id === snapshot.activeSessionId)
        ? snapshot.activeSessionId
        : (sessions[0]?.session_id || null);
      const messages = active ? service.listMessages(ownerUserId, active, { limit: 200 }) : [];
      publish({
        sessions,
        notifications,
        preferences,
        activeSessionId: active,
        messages,
        unreadCount: sessions.reduce((sum, session) => sum + Number(session.unreadCount || 0), 0),
        loading: false,
        lastError: null,
        lastEvent,
      });
    } catch (error) {
      publish({ loading: false, lastError: error.message || String(error) });
    }
  }

  function openSession(sessionId) {
    publish({ activeSessionId: sessionId, messages: [] });
    try {
      const session = service.getSession(ownerUserId, sessionId);
      const messages = service.listMessages(ownerUserId, sessionId, { limit: 200 });
      if (Number(session.last_message_seq || 0) > 0) {
        service.markRead(ownerUserId, sessionId, session.last_message_seq);
      }
      publish({ messages });
      refresh();
    } catch (error) {
      publish({ lastError: error.message || String(error) });
    }
  }

  function sendMessage(body, extra = {}) {
    if (!snapshot.activeSessionId) throw new Error('请先选择会话');
    const result = service.sendMessage({
      ownerUserId,
      sessionId: snapshot.activeSessionId,
      kind: 'user',
      senderKind: 'user',
      senderId: ownerUserId,
      senderName: 'You',
      body,
      replyToMessageId: extra.replyToMessageId,
      clientMessageId: extra.clientMessageId,
      originDeviceId: deviceId,
      metadata: extra.metadata,
    });
    refresh();
    return result;
  }

  function markAllRead() {
    for (const session of snapshot.sessions) {
      if (Number(session.last_message_seq || 0) > 0) {
        service.markRead(ownerUserId, session.session_id, session.last_message_seq);
      }
    }
    refresh();
  }

  function updateNotification(notificationId, status) {
    service.updateNotification(ownerUserId, notificationId, { status });
    refresh();
  }

  function updatePreferences(input) {
    service.updatePreferences(ownerUserId, input);
    refresh();
  }

  function start() {
    if (unsubscribe || timer) return;
    refresh();
    unsubscribe = service.subscribe((event) => {
      lastEvent = event;
      refresh();
    });
    timer = setInterval(refresh, pollMs);
    timer.unref?.();
  }

  function stop() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    if (timer) clearInterval(timer);
    timer = null;
  }

  return {
    start,
    stop,
    refresh,
    openSession,
    sendMessage,
    markAllRead,
    updateNotification,
    updatePreferences,
    getSnapshot: () => snapshot,
  };
}

module.exports = {
  createMessageCenterProvider,
  resolveDefaultOwner,
  isMessageCenterEnabled,
};
