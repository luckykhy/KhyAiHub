'use strict';

/**
 * gatewayBackendAvailability — summarize why the cascade could not switch:
 * how many backends are actually usable vs disabled vs circuit-open.
 *
 * Pure-ish leaf: reads only injected adapters + sync fast-fail accessor,
 * never throws, zero IO of its own.
 */

function _key(a) {
  return String((a && (a.key || a.adapterKey || a.name)) || '').trim();
}

function summarizeBackendAvailability(input = {}) {
  try {
    const o = input && typeof input === 'object' ? input : {};
    const adapters = Array.isArray(o.adapters) ? o.adapters : [];
    const getRecentFastFail =
      typeof o.getRecentFastFail === 'function' ? o.getRecentFastFail : () => null;
    const seen = new Set();
    const usableNames = [];
    let disabledCount = 0;
    let circuitOpenCount = 0;
    for (const entry of adapters) {
      if (!entry || typeof entry !== 'object') continue;
      const key = _key(entry);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const enabled = entry.enabled !== false;
      const available = entry.available !== false;
      let recent = null;
      try {
        recent = getRecentFastFail(key);
      } catch {
        recent = null;
      }
      const circuitOpen = !!(recent && recent.circuitOpen === true);
      if (!enabled || !available) {
        disabledCount += 1;
        continue;
      }
      if (circuitOpen) {
        circuitOpenCount += 1;
        continue;
      }
      usableNames.push(key);
    }
    // Attempts can carry adapters absent from the adapter registry (tests/timeouts).
    if (seen.size === 0 && Array.isArray(o.attempts)) {
      for (const a of o.attempts) {
        if (!a || typeof a !== 'object' || a.virtualSkip !== true) continue;
        const key = _key({ key: a.adapterKey || a.provider });
        if (!key || seen.has(key)) continue;
        seen.add(key);
        disabledCount += 1;
      }
    }
    const usableCount = usableNames.length;
    const total = seen.size;
    let line = '';
    if (usableCount <= 1) {
      const who = usableCount === 1 ? `（${usableNames[0]}）` : '';
      line =
        `可用后端：仅 ${usableCount} 个${who}；` +
        `未启用 ${disabledCount} 个；熔断中 ${circuitOpenCount} 个`;
    }
    return {
      total,
      usableCount,
      usableNames,
      disabledCount,
      circuitOpenCount,
      line,
    };
  } catch {
    return { total: 0, usableCount: 0, usableNames: [], disabledCount: 0, circuitOpenCount: 0, line: '' };
  }
}

module.exports = { summarizeBackendAvailability };
