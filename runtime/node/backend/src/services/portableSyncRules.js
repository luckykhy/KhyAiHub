'use strict';

/**
 * portableSyncRules.js — Rule constants for `khy portable sync`.
 *
 * Single home for every include/exclude/protection list used by the portable
 * sync engine (portableSyncService.js). Kept separate so the CLI handler,
 * the engine and the scripts/ thin wrapper all share ONE rule source and a
 * future rule tweak is a one-file edit (Zero Hardcoding / SSOT).
 *
 * Name patterns support a single leading '*' wildcard (e.g. '*.db',
 * '*_history'); everything else is an exact, case-insensitive name match.
 */

// Directories never read from the source tree (runtime data, caches, build
// artefacts, VCS). Aligned with run-portable.bat's exclusion list, PLUS the
// runtime-data directories it misses (.khy / .khyquant-data / sweeps).
// .khy-Trajectory is the 2026-11-19-removed visible alias; kept so a stale
// junction on an old machine never gets copied into the portable package.
const EXCLUDE_DIRS = [
  '.git',
  '__pycache__',
  '.tmp',
  'dist',
  'node_modules', // gated separately via package-lock hash (see service)
  '.khy',
  '.khyquant-data',
  '.khy_orphan_sweep',
  '.khy-Trajectory',
  'sessions',
  'logs',
  '.sync-state',
  'coverage',
  '.cache',
];

// Files never copied from the source tree (databases, debug logs, manifest).
const EXCLUDE_FILES = ['*.db', '*.db-shm', '*.db-wal', '_debug.log', '.sync-manifest.json'];

// Target-side protection list: paths matching these are NEVER written to and
// NEVER deleted on the portable copy, in ANY mode (including --mirror). This
// is what keeps the portable copy's local data alive across syncs.
// .khy-Trajectory stays listed for the same reason as in EXCLUDE_DIRS (a
// stale junction from before the 2026-11-19 alias removal must not be
// written through or deleted by the sync engine).
const PROTECTED_TARGET_DIRS = [
  '.khyquant-data',
  '.khy',
  '.khy-Trajectory',
  'logs',
  '*_history',
  '.env',
  '.env.local',
  'node_modules', // mirrored separately, only when the lock hash changed
];

// Lock file whose SHA256 gates the (expensive) node_modules mirror step.
// backend/package-lock.json was deliberately dropped on 2026-10-19 (commit
// ba1c8ebe4: subproject npm locks converged — the backend is a pnpm workspace
// importer, installs go through corepack pnpm --frozen-lockfile), so the gate
// now reads the ONE root lock that actually determines backend deps. Hashing
// a path that no longer exists silently forced a full node_modules mirror on
// every sync (needsNodeModulesSync treats a missing lock as "always refresh").
const DEP_LOCK_FILES = ['pnpm-lock.yaml'];

// Source-side health gate: each file must pass `node --check` before we are
// allowed to push code to the portable copy (never ship broken entrypoints).
const CRITICAL_ENTRY_FILES = ['runtime/node/backend/bin/khy.js', 'runtime/node/backend/src/cli/router.js'];

// Manifest file name written at the target root after a successful sync.
const MANIFEST_FILE = '.sync-manifest.json';

module.exports = {
  EXCLUDE_DIRS,
  EXCLUDE_FILES,
  PROTECTED_TARGET_DIRS,
  DEP_LOCK_FILES,
  CRITICAL_ENTRY_FILES,
  MANIFEST_FILE,
};
