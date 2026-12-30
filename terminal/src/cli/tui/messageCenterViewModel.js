'use strict';

const { displayWidth, truncateToWidth } = require('../../../../core/runtime/node/backend/src/utils/text/width');

const SOURCE_LABELS = Object.freeze({
  cli: 'CLI',
  web: 'Web',
  mobile: 'Mobile',
  teammate: 'Teammate',
  worker: 'Worker',
});

function clip(text, width) {
  const value = String(text === null || text === undefined ? '' : text);
  const w = Math.max(4, Math.floor(Number(width) || 4));
  if (displayWidth(value) <= w) return value;
  return truncateToWidth(value, w).replace(/\.{3}$/, '…');
}

function line(key, text, tone = 'idle', width = 1000) {
  return { key, text: clip(text, width), tone };
}

function filterSessions(sessions, search) {
  const query = String(search || '').trim().toLowerCase();
  if (!query) return sessions;
  return sessions.filter((session) => {
    const haystack = `${session.title || ''} ${session.lastMessage || ''} ${session.source_kind || ''}`.toLowerCase();
    return haystack.includes(query);
  });
}

function buildSessionRows(sessions, selectedSessionId, width) {
  const inner = Math.max(8, width - 6);
  return sessions.map((session) => {
    const selected = session.session_id === selectedSessionId;
    const unread = Number(session.unreadCount || 0);
    const badge = unread > 0 ? ` [${unread}]` : '';
    const source = SOURCE_LABELS[session.source_kind] || session.source_kind || 'Khy';
    const preview = session.lastMessage ? ` — ${session.lastMessage}` : '';
    return line(
      `session:${session.session_id}`,
      `${selected ? '›' : ' '} ${source}${badge}  ${session.title || session.session_id}${preview}`,
      selected ? 'info' : unread > 0 ? 'warning' : 'idle',
      inner,
    );
  });
}

function buildThreadRows(messages, width) {
  const inner = Math.max(8, width - 6);
  return messages.map((message) => {
    const sender = message.sender_name || message.sender_id || 'Khy';
    const time = message.created_at ? new Date(message.created_at).toLocaleTimeString() : '';
    const head = `${sender}${time ? ` · ${time}` : ''}`;
    return [
      line(`message-head:${message.message_id}`, head, message.kind === 'error' ? 'error' : 'info', inner),
      ...String(message.body_text || '').split('\n').map((text, index) => line(
        `message-body:${message.message_id}:${index}`,
        `  ${text}`,
        'idle',
        inner,
      )),
    ];
  }).flat();
}

function buildNotificationRows(notifications, width) {
  const inner = Math.max(8, width - 6);
  return notifications.map((notification) => line(
    `notification:${notification.notification_id}`,
    `${notification.status === 'unread' ? '●' : '○'} ${notification.title} — ${notification.body}`,
    notification.status === 'unread' ? 'warning' : 'idle',
    inner,
  ));
}

function buildPreferenceRows(preferences, width) {
  const inner = Math.max(8, width - 6);
  if (!preferences.length) return [line('prefs-empty', '尚未设置通知偏好', 'idle', inner)];
  return preferences.map((preference) => line(
    `pref:${preference.scope_type}:${preference.scope_id}:${preference.channel_mask}`,
    `${preference.scope_type}:${preference.scope_id}  ${preference.enabled ? '开启' : '关闭'}  ≥${preference.minimum_level}`,
    preference.enabled ? 'success' : 'idle',
    inner,
  ));
}

function buildMessageCenterRows(snapshot, options = {}) {
  const width = Math.max(20, Number(options.width) || 80);
  const view = options.view || 'sessions';
  if (view === 'thread') return buildThreadRows(snapshot.messages || [], width);
  if (view === 'notifications') return buildNotificationRows(snapshot.notifications || [], width);
  if (view === 'preferences') return buildPreferenceRows(snapshot.preferences || [], width);
  return buildSessionRows(filterSessions(snapshot.sessions || [], options.search), snapshot.activeSessionId, width);
}

module.exports = {
  SOURCE_LABELS,
  displayWidth,
  clip,
  filterSessions,
  buildSessionRows,
  buildThreadRows,
  buildNotificationRows,
  buildPreferenceRows,
  buildMessageCenterRows,
};
