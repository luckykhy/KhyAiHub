'use strict';

/**
 * ThinkCard — blue-bar "思考 · N 步 · X.Xs · 已完成" card placed above an
 * assistant reply. Renders plain-text rows built by thinkingSteps so the same
 * rows can be consumed both by the Ink tree and by the line transcript
 * projection (single source of truth).
 */

const React = require('react');
const inkRuntime = require('../inkRuntime');
const { buildThinkCardLines } = require('../thinkingSteps');

function ThinkCard(props) {
  const { Box, Text } = inkRuntime.get();
  const h = React.createElement;
  const rows = buildThinkCardLines(props || {});
  return h(
    Box,
    { flexDirection: 'column' },
    ...rows.map((line, i) => h(Text, { key: `think-${i}`, color: '#58a6ff' }, line))
  );
}

const MemoThinkCard = React.memo(ThinkCard);
MemoThinkCard.buildThinkCardLines = buildThinkCardLines;
module.exports = MemoThinkCard;
module.exports.ThinkCard = ThinkCard;
module.exports.buildThinkCardLines = buildThinkCardLines;
