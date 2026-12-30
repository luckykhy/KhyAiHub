/**
 * Migration System — version-driven idempotent migrations.
 *
 * Each migration runs once per version bump.  State is persisted to
 * ~/.khyquant/bootstrap_version.json (via dataHome utility).
 *
 * Migrations are idempotent and individually try/caught: a single failure
 * does not block startup or prevent later migrations from running.
 *
 * Usage:
 *   const { runMigrations } = require('./migrations');
 *   const result = await runMigrations();
 *   // result = { ran: ['1.0.0', '1.0.1'], skipped: [] }
 */

const fs = require('fs');
const path = require('path');

/**
 * Compare two semver strings.  Returns -1, 0, or 1.
 */
function compareVersions(a, b) {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const va = pa[i] || 0;
    const vb = pb[i] || 0;
    if (va < vb) {
      return -1;
    }
    if (va > vb) {
      return 1;
    }
  }
  return 0;
}

// ── Migration definitions ────────────────────────────────────────────────
// Each migration must be idempotent (safe to re-run).

const MIGRATIONS = [
  {
    version: '1.0.0',
    description: 'Initialize data directory structure',
    up: async () => {
      const { getDataDir } = require('../utils/dataHome');
      // Ensure standard subdirectories exist
      getDataDir('cache');
      getDataDir('logs');
      getDataDir('conversations');
      getDataDir('backups');
    },
  },
  {
    version: '1.0.1',
    description: 'Clean up stale cache files',
    up: async () => {
      const { getDataDir } = require('../utils/dataHome');
      const cacheDir = getDataDir('cache');
      try {
        const now = Date.now();
        const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
        const entries = fs.readdirSync(cacheDir);
        for (const entry of entries) {
          const full = path.join(cacheDir, entry);
          try {
            const stat = fs.statSync(full);
            if (stat.isFile() && now - stat.mtimeMs > MAX_AGE_MS) {
              fs.unlinkSync(full);
            }
          } catch {
            /* skip individual file errors */
          }
        }
      } catch {
        /* cache dir may not exist yet */
      }
    },
  },
  {
    version: '1.1.0',
    description:
      'Register GUI Eval models (GuiEvalTask, GuiEvalRun) — DB tables created by sequelize.sync()',
    up: async () => {
      // No-op at the filesystem level. The two new Sequelize models are registered
      // in core/runtime/substrate/platform/packages/shared/src/models/index.js and re-exported by the backend.
      // sequelize.sync({alter:false}) at startup will CREATE TABLE IF NOT EXISTS for
      // gui_eval_tasks and gui_eval_runs automatically.
    },
  },
  {
    version: '1.2.0',
    description:
      'Register Web Frontend Eval models (WebFrontendEvalTask, WebFrontendEvalRun) — DB tables created by sequelize.sync()',
    up: async () => {
      // No-op at the filesystem level. The two new Sequelize models are registered
      // in core/runtime/substrate/platform/packages/shared/src/models/index.js. sequelize.sync() at startup
      // will CREATE TABLE IF NOT EXISTS for web_frontend_eval_tasks and web_frontend_eval_runs.
    },
  },
  {
    version: '1.3.0',
    description: 'Add centralized membership tier for OAuth and StepX phone identities',
    up: async () => {
      const { sequelize } = require('../config/database');
      const queryInterface = sequelize.getQueryInterface();
      let columns;
      try {
        columns = await queryInterface.describeTable('users');
      } catch (error) {
        const message = String(error.message || '').toLowerCase();
        if (message.includes('no such table') || message.includes('does not exist')) return;
        throw error;
      }
      if (columns.membership_tier) return;
      await sequelize.query(
        'ALTER TABLE "users" ADD COLUMN "membership_tier" VARCHAR(16) NOT NULL DEFAULT \'normal\''
      );
    },
  },
  {
    version: '1.3.1',
    description: 'Enforce unique StepX phone and subject identity bindings',
    up: async () => {
      const { sequelize } = require('../config/database');
      await sequelize.query(
        'CREATE UNIQUE INDEX IF NOT EXISTS "user_auth_states_stepx_phone_unique" ON "user_auth_states" ("stepx_phone") WHERE "stepx_phone" IS NOT NULL'
      );
      await sequelize.query(
        'CREATE UNIQUE INDEX IF NOT EXISTS "user_auth_states_stepx_subject_unique" ON "user_auth_states" ("stepx_subject") WHERE "stepx_subject" IS NOT NULL'
      );
    },
  },
  {
    version: '1.3.2',
    description: 'Persist OAuth scopes on auth sessions',
    up: async () => {
      const { sequelize } = require('../config/database');
      const queryInterface = sequelize.getQueryInterface();
      let columns;
      try {
        columns = await queryInterface.describeTable('auth_sessions');
      } catch (error) {
        const message = String(error.message || '').toLowerCase();
        if (message.includes('no such table') || message.includes('does not exist')) return;
        throw error;
      }
      if (columns.scope) return;
      await sequelize.query(
        'ALTER TABLE "auth_sessions" ADD COLUMN "scope" VARCHAR(500) NOT NULL DEFAULT \'\''
      );
    },
  },
];

// ── Version file I/O ─────────────────────────────────────────────────────

function _getVersionFilePath() {
  const { getDataHome } = require('../utils/dataHome');
  return path.join(getDataHome(), 'bootstrap_version.json');
}

function _readVersionFile() {
  try {
    const raw = fs.readFileSync(_getVersionFilePath(), 'utf-8');
    return JSON.parse(raw);
  } catch {
    return { version: '0.0.0', migrations: [] };
  }
}

function _writeVersionFile(data) {
  try {
    fs.writeFileSync(_getVersionFilePath(), JSON.stringify(data, null, 2));
  } catch {
    /* non-critical */
  }
}

// ── Public API ───────────────────────────────────────────────────────────

/**
 * Run all pending migrations.
 * @returns {Promise<{ ran: string[], skipped: string[] }>}
 */
async function runMigrations() {
  const state = require('./state');
  const versionData = _readVersionFile();
  const currentVersion = versionData.version || '0.0.0';

  const pending = MIGRATIONS.filter((m) => compareVersions(m.version, currentVersion) > 0).sort(
    (a, b) => compareVersions(a.version, b.version)
  );

  if (pending.length === 0) {
    state.set('bootstrapVersion', currentVersion);
    return { ran: [], skipped: [] };
  }

  const ran = [];
  const skipped = [];

  for (const migration of pending) {
    try {
      await migration.up();
      ran.push(migration.version);
      versionData.migrations = versionData.migrations || [];
      versionData.migrations.push({
        version: migration.version,
        description: migration.description,
        appliedAt: new Date().toISOString(),
      });
      versionData.version = migration.version;
    } catch (err) {
      skipped.push(migration.version);
      try {
        const logger = require('../utils/logger');
        logger.warn(`Migration ${migration.version} failed`, {
          description: migration.description,
          error: err.message,
        });
      } catch {
        /* logger not available */
      }
    }
  }

  _writeVersionFile(versionData);
  state.set('bootstrapVersion', versionData.version);

  return { ran, skipped };
}

/**
 * Get the current bootstrap version without running migrations.
 */
function getCurrentVersion() {
  return _readVersionFile().version || '0.0.0';
}

module.exports = { runMigrations, getCurrentVersion, MIGRATIONS, compareVersions };
