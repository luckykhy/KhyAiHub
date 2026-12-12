'use strict';

/**
 * webSearchOrchestrator.js — Ordered search API orchestration with multi-key rotation.
 *
 * Tries providers in the given order (user-dragged). Each provider may hold
 * several keys; keys rotate (pick=rotate) or go in order (pick=order). A key
 * refused recently is asked last. Pure orchestration with injectable search fn.
 */

function createSearchOrchestrator(options) {
  const opts = options || {};
  let providers = (Array.isArray(opts.providers) ? opts.providers : []).map(p => ({
    id: p.id,
    enabled: p.enabled !== false,
    pick: p.pick === 'order' ? 'order' : 'rotate',
    keys: Array.isArray(p.keys) ? p.keys.slice() : [],
    search: typeof p.search === 'function' ? p.search : null,
    cursor: 0,
    usedByKey: {},
    refusedAt: {},
  }));

  function setProviders(next) {
    providers = (Array.isArray(next) ? next : []).map(p => {
      const prev = providers.find(x => x.id === p.id);
      return {
        id: p.id,
        enabled: p.enabled !== false,
        pick: p.pick === 'order' ? 'order' : 'rotate',
        keys: Array.isArray(p.keys) ? p.keys.slice() : [],
        search: typeof p.search === 'function' ? p.search : (prev && prev.search),
        cursor: prev ? prev.cursor : 0,
        usedByKey: prev ? prev.usedByKey : {},
        refusedAt: prev ? prev.refusedAt : {},
      };
    });
  }

  function pickKey(p) {
    if (!p.keys.length) return null;
    const now = Date.now();
    const ordered = p.keys.map((k, i) => ({ k, i, refused: (now - (p.refusedAt[k] || 0)) < 60000 ? 1 : 0 }));
    ordered.sort((a, b) => a.refused - b.refused || a.i - b.i);
    if (p.pick === 'order') return ordered[0].k;
    const key = p.keys[p.cursor % p.keys.length];
    p.cursor++;
    return key;
  }

  async function search(query) {
    const attempts = [];
    for (const p of providers) {
      if (!p.enabled || typeof p.search !== 'function') continue;
      const key = pickKey(p);
      p.usedByKey[key] = (p.usedByKey[key] || 0) + 1;
      try {
        const results = await p.search(query, key);
        if (results && (Array.isArray(results) ? results.length : true)) {
          return { ok: true, provider: p.id, key, results, attempts };
        }
        attempts.push({ provider: p.id, key, ok: false, error: 'empty' });
      } catch (e) {
        p.refusedAt[key] = Date.now();
        attempts.push({ provider: p.id, key, ok: false, error: String(e && e.message ? e.message : e) });
      }
    }
    return { ok: false, results: [], attempts };
  }

  function stats() {
    const out = [];
    for (const p of providers) out.push({ id: p.id, enabled: p.enabled, usedByKey: { ...p.usedByKey } });
    return out;
  }

  return { search, setProviders, stats };
}

module.exports = { createSearchOrchestrator };
