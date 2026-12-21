'use strict';

const React = require('react');
const inkRuntime = require('../inkRuntime');
const _vpMetrics = require('../viewportMetrics');

function ScrollProgressBar({ height = 10, totalLines = 0, visibleLines = 1, scrollOffset = 0 }) {
  const { Box, Text } = inkRuntime.get();
  const h = React.createElement;
  const bar = _vpMetrics.buildScrollbarCells({
    totalLines,
    visibleLines,
    scrollOffset,
    height,
  });
  return h(
    Box,
    { flexDirection: 'column', width: 1, height: Math.max(1, Math.floor(Number(height) || 1)), flexShrink: 0 },
    ...bar.rows.map((row, i) =>
      h(Text, { key: i, color: row.color }, row.char)
    )
  );
}

module.exports = ScrollProgressBar;
