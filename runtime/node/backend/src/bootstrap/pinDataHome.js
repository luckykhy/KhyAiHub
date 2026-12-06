'use strict';

/**
 * pinDataHome.js — B8 entry-point guard.
 *
 * The shared database config falls back to `<backendRoot>/.khy/khyquant/data/`
 * when no data-home environment variable is present. That fallback is anchored
 * on __dirname (not cwd), but any entry point which bypasses bin/khy.js —
 * `node server.js`, migrations, seed scripts — then forks a second state tree
 * inside the source checkout (CLAUDE.md §二 B8).
 *
 * The normal `khy` CLI already pins KHY_DATA_HOME during bootstrap. This helper
 * covers the direct-entry paths: call it after dotenv, before the first require
 * that can reach @khy/shared/config/database.
 *
 * Established-wins: if a legacy `<legacyRoot>/.khy/khyquant/data/khy-quant.db`
 * already exists, do NOT switch homes silently — that could hide the only copy
 * of a user's data. Warn instead; a human must merge/archive the shadow first.
 */

const path = require('path');

const EXPLICIT_ENV = [
  'SQLITE_DB_PATH',
  'DB_PATH',
  'KHY_APP_HOME',
  'KHY_DATA_HOME',
  'KHYQUANT_DATA_HOME',
];

const LEGACY_REL = path.join('.khy', 'khyquant', 'data', 'khy-quant.db');

/**
 * @param {object} [opts]
 * @param {object} [opts.env]          environment object (default process.env)
 * @param {string} opts.legacyRoot     root whose `.khy` would be the legacy tree
 * @param {() => string} opts.getDataHome  canonical resolver
 * @param {(p: string) => boolean} [opts.exists]
 * @param {(msg: string) => void} [opts.warn]
 * @returns {{pinned: boolean, reason: string, home?: string, legacy?: string}}
 */
function pinDataHome(opts = {}) {
  const env = opts.env || process.env;
  const exists = opts.exists || require('fs').existsSync;
  const warn = opts.warn || (() => {});

  if (!opts.legacyRoot || typeof opts.getDataHome !== 'function') {
    throw new TypeError('pinDataHome requires legacyRoot and getDataHome');
  }

  if (EXPLICIT_ENV.some((key) => env[key])) {
    return { pinned: false, reason: 'explicit-env' };
  }

  const legacy = path.join(path.resolve(opts.legacyRoot), LEGACY_REL);
  if (exists(legacy)) {
    warn(`[B8] legacy shadow database exists at ${legacy}; not switching data home automatically. Merge/archive it first.`);
    return { pinned: false, reason: 'legacy-exists', legacy };
  }

  const home = opts.getDataHome();
  env.KHY_DATA_HOME = home;
  return { pinned: true, reason: 'pinned', home };
}

module.exports = { pinDataHome, EXPLICIT_ENV, LEGACY_REL };
