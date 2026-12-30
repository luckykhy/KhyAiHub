'use strict';

function rateLimitPerMinute(env = process.env) {
  const n = Number(env.KHY_GATEWAY_RATE_LIMIT_PER_MIN);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 600;
}

/**
 * Per-token request guard: a fixed one-minute window plus an in-flight cap.
 * Keeps the data local to one gateway process; managed tokens are the key.
 */
function createTokenGuard(options = {}) {
  const clock = typeof options.now === 'function' ? options.now : Date.now;
  const inflight = new Map();
  const windows = new Map();

  return {
    acquire(token, { rateLimit = 0, inflightLimit = 0 } = {}) {
      const key = String(token || '');
      const current = inflight.get(key) || 0;
      if (inflightLimit > 0 && current >= inflightLimit) {
        return { ok: false, reason: 'inflight', retryAfterMs: 1 };
      }

      if (rateLimit > 0) {
        const now = clock();
        let window = windows.get(key);
        if (!window || now - window.startedAt >= 60_000) {
          window = { startedAt: now, count: 0 };
          windows.set(key, window);
        }
        if (window.count >= rateLimit) {
          return {
            ok: false,
            reason: 'rate',
            retryAfterMs: Math.max(1, 60_000 - (now - window.startedAt)),
          };
        }
        window.count += 1;
      }

      if (inflightLimit > 0) {
        inflight.set(key, current + 1);
      }
      return { ok: true, retryAfterMs: 0 };
    },

    release(token) {
      const key = String(token || '');
      const next = (inflight.get(key) || 1) - 1;
      if (next > 0) inflight.set(key, next);
      else inflight.delete(key);
    },

    activeCount() {
      let total = 0;
      for (const n of inflight.values()) total += n;
      return total;
    },
  };
}

module.exports = {
  rateLimitPerMinute,
  createTokenGuard,
};
