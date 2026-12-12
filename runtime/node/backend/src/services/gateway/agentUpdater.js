'use strict';

/**
 * agentUpdater.js — Agent version check + update command (magpie parity).
 *
 * Compares installed vs latest versions; returns the install-method-aware
 * update command. Pure with injectable version providers.
 */

function parseVersion(v) {
  return String(v || '').replace(/^v/, '').split('.').map(x => parseInt(x, 10) || 0);
}

function compareVersions(a, b) {
  const pa = parseVersion(a), pb = parseVersion(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
  }
  return 0;
}

const UPDATE_COMMANDS = {
  npm: (name) => `npm i -g ${name}@latest`,
  pip: (name) => `pip install -U ${name}`,
  brew: (name) => `brew upgrade ${name}`,
  binary: (name) => `upgrade ${name} --latest`,
};

function createAgentUpdater(options) {
  const opts = options || {};
  const getInstalled = typeof opts.getInstalled === 'function' ? opts.getInstalled : () => ({});
  const getLatest = typeof opts.getLatest === 'function' ? opts.getLatest : () => ({});

  async function check(agents) {
    const installed = (await getInstalled(agents)) || {};
    const latest = (await getLatest(agents)) || {};
    const out = [];
    for (const name of (agents || [])) {
      const cur = installed[name] || null;
      const lat = latest[name] || null;
      let status = 'unknown';
      if (!cur) status = 'not-installed';
      else if (!lat) status = 'unknown-latest';
      else if (compareVersions(cur, lat) < 0) status = 'outdated';
      else status = 'current';
      const method = (opts.methods && opts.methods[name]) || 'binary';
      out.push({
        name, installed: cur, latest: lat, status,
        updateCommand: status === 'outdated' ? (UPDATE_COMMANDS[method] ? UPDATE_COMMANDS[method](name) : `update ${name}`) : null,
      });
    }
    return out;
  }

  return { check, compareVersions };
}

module.exports = { createAgentUpdater, compareVersions, UPDATE_COMMANDS };
