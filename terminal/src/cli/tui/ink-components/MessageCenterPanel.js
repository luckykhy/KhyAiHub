'use strict';

const React = require('react');

const { Box, Text } = require('../inkRuntime').get();
const { buildMessageCenterRows } = require('../messageCenterViewModel');
const { CC_COLORS } = require('../theme/ccTheme');

const ccOverlayLayout = require('./ccOverlayLayout');

const TONE_COLORS = Object.freeze({
  idle: CC_COLORS.dimColor,
  info: CC_COLORS.info,
  warning: CC_COLORS.warning,
  error: CC_COLORS.error,
  success: CC_COLORS.success,
});

const VIEW_LABELS = Object.freeze({
  sessions: '会话',
  notifications: '通知',
  preferences: '偏好',
});

function MessageCenterPanel({
  snapshot,
  view = 'sessions',
  search = '',
  scroll = 0,
  cols = 80,
  rows = 24,
  composer = '',
  statusLine = '',
}) {
  const width = Math.max(20, Number(cols) || 80);
  const allRows = buildMessageCenterRows(snapshot, { view, search, width });
  const chrome = search ? 6 : 5;
  const budget = ccOverlayLayout.rowBudget(rows, chrome, { minChrome: 2 });
  const maxStart = Math.max(0, allRows.length - budget);
  const start = Math.min(Math.max(0, Number(scroll) || 0), maxStart);
  const visible = allRows.slice(start, start + budget);
  const tabs = Object.entries(VIEW_LABELS).map(([key, label]) => `${key === view ? `[${label}]` : label}`).join('  ');

  return React.createElement(
    Box,
    { flexDirection: 'column', width, flexShrink: 0 },
    React.createElement(Text, { bold: true, color: CC_COLORS.brand }, '消息中心'),
    React.createElement(Text, { color: CC_COLORS.dimColor }, tabs),
    React.createElement(Text, { color: CC_COLORS.dimColor }, '─'.repeat(Math.max(1, width))),
    search
      ? React.createElement(Text, { color: CC_COLORS.textSecondary }, `/${search}`)
      : null,
    ...visible.map((row) => React.createElement(
      Text,
      { key: row.key, color: TONE_COLORS[row.tone] || TONE_COLORS.idle },
      row.text,
    )),
    composer
      ? React.createElement(Text, { color: CC_COLORS.text }, `> ${composer}`)
      : statusLine
        ? React.createElement(Text, { color: CC_COLORS.warning }, statusLine)
        : null,
    React.createElement(
      Text,
      { color: CC_COLORS.dimColor },
      start > 0 || start + budget < allRows.length
        ? `↑↓ 滚动 · Enter 打开 · / 搜索 · M 全部已读 · Esc 关闭  (${start + 1}-${Math.min(start + budget, allRows.length)}/${allRows.length})`
        : '↑↓ 选择 · Enter 打开 · / 搜索 · M 全部已读 · Esc 关闭',
    ),
  );
}

module.exports = {
  MessageCenterPanel: React.memo(MessageCenterPanel),
};
