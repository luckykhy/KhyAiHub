'use strict';

/**
 * pluginMiddleware.js — Plugin middleware chain (magpie parity, fail-safe).
 *
 * Middlewares expose onRequest(body, ctx), onEvent(event, ctx), onResponse(body, ctx).
 * A hook that throws or returns undefined leaves the value unchanged. Timeouts
 * are enforced per hook; on timeout the original value is kept.
 */

function withTimeout(fn, ms) {
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => { if (!done) { done = true; resolve(undefined); } }, ms);
    try {
      const r = fn();
      if (r && typeof r.then === 'function') {
        r.then((v) => { if (!done) { done = true; clearTimeout(timer); resolve(v); } })
         .catch(() => { if (!done) { done = true; clearTimeout(timer); resolve(undefined); } });
      } else {
        done = true; clearTimeout(timer); resolve(r);
      }
    } catch {
      done = true; clearTimeout(timer); resolve(undefined);
    }
  });
}

function createMiddlewareChain(options) {
  const opts = options || {};
  const timeoutMs = (typeof opts.timeoutMs === 'number') ? opts.timeoutMs : 1000;
  const middlewares = [];

  function use(mw) { if (mw) middlewares.push(mw); return chain; }
  const chain = { use, middlewares };

  async function runOnRequest(body, ctx) {
    let cur = body;
    for (const mw of middlewares) {
      if (typeof mw.onRequest !== 'function') continue;
      const res = await withTimeout(() => mw.onRequest(cur, ctx), timeoutMs);
      if (res && typeof res === 'object') cur = res;
    }
    return cur;
  }

  async function runOnEvent(event, ctx) {
    for (const mw of middlewares) {
      if (typeof mw.onEvent !== 'function') continue;
      try { await withTimeout(() => mw.onEvent(event, ctx), timeoutMs); } catch { /* ignore */ }
    }
    return event;
  }

  async function runOnResponse(body, ctx) {
    let cur = body;
    for (const mw of middlewares) {
      if (typeof mw.onResponse !== 'function') continue;
      const res = await withTimeout(() => mw.onResponse(cur, ctx), timeoutMs);
      if (res && typeof res === 'object') cur = res;
    }
    return cur;
  }

  return { use, runOnRequest, runOnEvent, runOnResponse, middlewares };
}

module.exports = { createMiddlewareChain };
