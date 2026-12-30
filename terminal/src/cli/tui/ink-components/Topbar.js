'use strict';

/**
 * Topbar — status-line title (DESIGN-ARCH-102 §10 / P2).
 * Single calm row: `Khy · <title>` left, optional collapsed-sidebar summary and
 * YOLO badge right; clipped in display columns so Ink never wraps the row.
 */

const React = require('react');
const inkRuntime = require('../inkRuntime');
const { truncateCjk, cjkWidth } = require('../wrapCjk');

function Topbar(props = {}) {
  const { title = 'khy-os TUI', summary = '', badge = '', width = 0 } = props;
  const { Box, Text } = inkRuntime.get();
  const h = React.createElement;
  const cols = Number(width) > 0 ? Math.floor(Number(width)) : 0;
  const badgeText = typeof badge === 'string' ? badge : badge ? 'YOLO' : '';
  const leftText = `Khy · ${title}`;
  const avail = cols > 0 ? Math.max(4, cols - 6 - cjkWidth(leftText) - (badgeText ? cjkWidth(badgeText) + 2 : 0)) : 120;
  const right = [badgeText ? h(Text, { key: 'badge', color: '#f85149', bold: true }, badgeText) : null, summary ? h(Text, { key: 'summary', color: '#8b949e' }, (badgeText ? '  ' : '') + truncateCjk(String(summary), avail)) : null].filter(Boolean);
  const row = right.length ? h(Box, { flexDirection: 'row' }, ...right) : null;
  const box = { height: 1, backgroundColor: '#161b22', paddingX: 2, alignItems: 'center', flexShrink: 0, flexDirection: 'row', justifyContent: row ? 'space-between' : 'flex-start' };
  return h(Box, box, h(Box, { flexDirection: 'row' }, h(Text, { bold: true, color: '#58a6ff' }, 'Khy'), h(Text, { color: '#8b949e' }, ' · ' + title)), row);
}

module.exports = Topbar;
