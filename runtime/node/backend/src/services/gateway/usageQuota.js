'use strict';

/**
 * usageQuota.js — Usage tracking, quota windows, OTLP export (magpie parity).
 *
 * Pure, in-memory tracker. Records per (account/provider/model). Quota windows
 * are per account with limit + window duration + reset timestamp.
 */

function createUsageTracker() {
  const records = []; // { ts, accountId, provider, model, tokens, cost }
  const quotas = new Map(); // accountId -> { limit, windowMs, resetAt, used }

  function recordUsage(entry) {
    const e = {
      ts: (entry && typeof entry.ts === 'number') ? entry.ts : Date.now(),
      accountId: entry && entry.accountId,
      provider: entry && entry.provider,
      model: entry && entry.model,
      tokens: (entry && typeof entry.tokens === 'number') ? entry.tokens : 0,
      cost: (entry && typeof entry.cost === 'number') ? entry.cost : 0,
    };
    records.push(e);
    // update quota used
    const q = quotas.get(e.accountId);
    if (q) q.used = (q.used || 0) + e.tokens;
    return e;
  }

  function getTotals(filter) {
    const f = filter || {};
    let tokens = 0, cost = 0, count = 0;
    for (const r of records) {
      if (f.provider && r.provider !== f.provider) continue;
      if (f.accountId && r.accountId !== f.accountId) continue;
      if (f.model && r.model !== f.model) continue;
      if (typeof f.since === 'number' && r.ts < f.since) continue;
      tokens += r.tokens; cost += r.cost; count++;
    }
    return { tokens, cost, count };
  }

  function setQuota(accountId, q) {
    quotas.set(accountId, {
      limit: q.limit,
      windowMs: q.windowMs,
      resetAt: q.resetAt || (Date.now() + (q.windowMs || 0)),
      used: 0,
    });
  }

  function checkQuota(accountId, now) {
    const q = quotas.get(accountId);
    if (!q) return { allowed: true, remaining: Infinity, resetAt: null };
    const t = (typeof now === 'number') ? now : Date.now();
    if (t >= q.resetAt) { q.used = 0; q.resetAt = t + q.windowMs; }
    const remaining = Math.max(0, q.limit - q.used);
    return { allowed: remaining > 0, remaining, resetAt: q.resetAt, used: q.used, limit: q.limit };
  }

  function toOtlpMetrics() {
    // Minimal OTLP-ish JSON: resourceMetrics with one metric (gen_ai.usage.tokens)
    const dataPoints = records.map(r => ({
      timeUnixNano: String(r.ts * 1e6),
      asInt: String(r.tokens),
      attributes: [
        { key: 'gen_ai.system', value: { stringValue: r.provider || '' } },
        { key: 'gen_ai.request.model', value: { stringValue: r.model || '' } },
        { key: 'account.id', value: { stringValue: r.accountId || '' } },
      ],
    }));
    return {
      resourceMetrics: [{
        scopeMetrics: [{
          scope: { name: 'khyaihub.usage', version: '1.0.0' },
          metrics: [{
            name: 'gen_ai.client.token.usage',
            sum: { dataPoints, aggregationTemporality: 2, isMonotonic: true },
          }],
        }],
      }],
    };
  }

  function reset() { records.length = 0; quotas.clear(); }

  return { recordUsage, getTotals, setQuota, checkQuota, toOtlpMetrics, reset, records, quotas };
}

module.exports = { createUsageTracker };
