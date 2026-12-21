'use strict';

/**
 * useCardUiState — React hook bundle for ThinkCard expansion/summary-only and
 * the YOLO startup card → topbar badge auto-collapse (3s after detection).
 */

const React = require('react');

function hasYoloStartupInQuery(query, sysEvents) {
  if (!query) return false;
  const streamText = query.streaming ? String(query.streaming.text || '') : '';
  if (streamText && sysEvents.extractStartupEvents(streamText).events.some((e) => e.yolo)) {
    return true;
  }
  const list = Array.isArray(query.messages) ? query.messages : [];
  for (const m of list) {
    if (!m || typeof m !== 'object') continue;
    const texts = [];
    if (typeof m.content === 'string') texts.push(m.content);
    if (Array.isArray(m.timeline)) {
      for (const e of m.timeline) {
        if (e && e.type === 'text' && typeof e.text === 'string') texts.push(e.text);
      }
    }
    if (texts.some((t) => sysEvents.extractStartupEvents(t).events.some((e) => e.yolo))) {
      return true;
    }
  }
  return false;
}

function useCardUiState(query, sysEvents) {
  const [thinkingCardExpanded, setThinkingCardExpanded] = React.useState(false);
  const [thinkingCardSummaryOnly, setThinkingCardSummaryOnly] = React.useState(false);
  const [yoloStartupCollapsed, setYoloStartupCollapsed] = React.useState(false);
  const hasYoloStartup = React.useMemo(
    () => hasYoloStartupInQuery(query, sysEvents),
    [query && query.streaming, query && query.messages]
  );
  React.useEffect(() => {
    if (!hasYoloStartup || yoloStartupCollapsed) return undefined;
    const timer = setTimeout(() => setYoloStartupCollapsed(true), 3000);
    return () => clearTimeout(timer);
  }, [hasYoloStartup, yoloStartupCollapsed]);
  return {
    thinkingCardExpanded,
    setThinkingCardExpanded,
    thinkingCardSummaryOnly,
    setThinkingCardSummaryOnly,
    yoloStartupCollapsed,
    hasYoloStartup,
  };
}

module.exports = { useCardUiState, hasYoloStartupInQuery };
