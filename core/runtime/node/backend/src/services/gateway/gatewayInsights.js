'use strict';

/**
 * gatewayInsights.js — Observable event store for gateway decisions (magpie parity).
 *
 * Single in-memory ring buffer feeding a future diagnostics page, tray panel,
 * or remote web view. Records routing decisions, masking events and quota
 * readings. No secrets are stored: masking events keep kind/count/placeholder,
 * never original values.
 */

const DEFAULT_CAP = 500;

function createInsightsStore(options) {
  const opts = options || {};
  const cap = (typeof opts.cap === 'number' && opts.cap > 0) ? opts.cap : DEFAULT_CAP;
  const events = [];
  const listeners = new Set();
  const maskingTotals = {};

  function emit(ev) {
    const e = { seq: events.length + 1, ts: Date.now(), ...ev };
    events.push(e);
    if (events.length > cap) events.shift();
    for (const fn of listeners) {
      try { fn(e); } catch { /* listener must not break recording */ }
    }
    return e;
  }

  function recordDecision(d) {
    return emit({
      type: 'routing',
      conversationId: d && d.conversationId,
      chosen: d && d.chosen,
      affinity: !!(d && d.affinity),
      mode: d && d.mode,
      candidates: Array.isArray(d && d.candidates) ? d.candidates.slice(0, 20) : [],
      reason: d && d.reason,
    });
  }

  function recordMasking(m) {
    const kinds = (m && m.kinds) || {};
    for (const [k, v] of Object.entries(kinds)) maskingTotals[k] = (maskingTotals[k] || 0) + v;
    return emit({
      type: 'masking',
      count: (m && m.count) || 0,
      kinds,
      // never store originals or placeholders-to-original mapping
      conversationId: m && m.conversationId,
    });
  }

  function recordQuota(q) {
    return emit({
      type: 'quota',
      accountId: q && q.accountId,
      allowed: q && q.allowed,
      remaining: q && q.remaining,
      limit: q && q.limit,
      resetAt: q && q.resetAt,
    });
  }

  function on(fn) {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function snapshot(filter) {
    let list = events.slice();
    if (filter && filter.type) list = list.filter(e => e.type === filter.type);
    if (filter && typeof filter.since === 'number') list = list.filter(e => e.ts >= filter.since);
    return {
      cap,
      count: events.length,
      maskingTotals: { ...maskingTotals },
      events: list,
    };
  }

  function reset() { events.length = 0; listeners.clear(); for (const k of Object.keys(maskingTotals)) delete maskingTotals[k]; }

  return { recordDecision, recordMasking, recordQuota, on, snapshot, reset, cap };
}

module.exports = { createInsightsStore, DEFAULT_CAP };

// Shared process-wide singleton so the HTTP admin route and the gateway
// routing wiring record/read the same event stream. Tests use the factory.
const sharedInsights = createInsightsStore();
module.exports.insights = sharedInsights;
