'use strict';

/**
 * remoteSync.js — Multi-source config sync (magpie parity: remote magpie).
 *
 * Merges providers/settings/groups from multiple remote sources. Pure
 * orchestration with injectable fetch fns; sources are file/webdav/s3/github
 * in production, memory in tests.
 */

function createRemoteSync(options) {
  const opts = options || {};
  const sources = Array.isArray(opts.sources) ? opts.sources : [];
  // sources: [{ id, type, fetch: async () => ({ providers, groups, settings }) }]

  async function pull() {
    const merged = { providers: [], groups: [], settings: {} };
    const seenProviders = new Set();
    const seenGroups = new Set();
    const perSource = [];
    for (const s of sources) {
      if (typeof s.fetch !== 'function') continue;
      try {
        const data = await s.fetch();
        if (!data) { perSource.push({ id: s.id, ok: false }); continue; }
        for (const p of (data.providers || [])) {
          if (p && p.id && !seenProviders.has(p.id)) { seenProviders.add(p.id); merged.providers.push(p); }
        }
        for (const g of (data.groups || [])) {
          if (g && g.id && !seenGroups.has(g.id)) { seenGroups.add(g.id); merged.groups.push(g); }
        }
        Object.assign(merged.settings, data.settings || {});
        perSource.push({ id: s.id, ok: true });
      } catch (e) {
        perSource.push({ id: s.id, ok: false, error: String(e && e.message ? e.message : e) });
      }
    }
    return { merged, perSource };
  }

  function conflictPolicy(policy) {
    return policy === 'merge-union' ? 'merge-union' : 'first-wins';
  }

  return { pull, conflictPolicy, sources };
}

module.exports = { createRemoteSync };
