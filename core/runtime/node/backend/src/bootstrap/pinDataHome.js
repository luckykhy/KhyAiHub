'use strict';

/**
 * pinDataHome.js — B8 entry-point guard (validation only).
 *
 * The shared database config falls back to `<backendRoot>/.khy/khyquant/data/`
 * when no data-home environment variable is present. With the external data
 * layout, the canonical source is APP_DATA_DIR (validated by dataLayoutGuard),
 * so this helper only verifies consistency and never assigns KHY_DATA_HOME.
 *
 * Established legacy DBs are reported rather than switched silently — merging
 * an old shadow database is a human decision.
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

  const legacy = path.join(path.resolve(opts.legacyRoot), LEGACY_REL);
  if (exists(legacy)) {
    warn(
      `[B8] legacy shadow database exists at ${legacy}; not switching data home automatically. Merge/archive it first.`
    );
  }

  const home = opts.getDataHome();
  if (EXPLICIT_ENV.some((key) => env[key])) {
    if (env.KHY_DATA_HOME && path.resolve(env.KHY_DATA_HOME) !== path.resolve(home)) {
      throw new Error(
        `[DATA_HOME_CONFLICT] KHY_DATA_HOME=${env.KHY_DATA_HOME} 与解析器返回值 ${home} 不一致；` +
          '请核对 APP_DATA_DIR / KHY_DATA_HOME 注入'
      );
    }
    return { pinned: false, reason: 'explicit-env', home };
  }

  return { pinned: false, reason: 'validated', home };
}

module.exports = { pinDataHome, EXPLICIT_ENV, LEGACY_REL };
