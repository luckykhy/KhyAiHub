#!/usr/bin/env node
/**
 * @pattern Template Method, Visitor
 *
 * Version-sync gate. Three version tracks must stay in group-integrity; this
 * enforces it OUTSIDE of publish (pre-commit / CI / bootstrap).
 *
 * Pure-function design (KHY_VERSION_SYNC_ROOT): the whole check resolves files
 * against a configurable repo root so a caller (or a test fixture) can point
 * it at a synthetic tree without touching process.cwd(). This mirrors the
 * `opa test` fixture-root convention and `KHY_GOV_RULES_ROOT` already used by
 * check-gov-rules.js.
 *
 * Semver validity (P0, borrowed from semantic-release / Lerna): each parsed
 * version string is validated against strict semver before the group-equality
 * check runs. Nine sources agreeing on "abc" or "1.0.." is still a silent
 * drift until it explodes downstream at publish; rejecting malformed values
 * here closes that gap.
 */

const fs = require('fs');
const path = require('path');

/**
 * Version-declaration specs. These are the real single sources of truth; every
 * other version string in the repo derives from them. publish-dual.sh syncs
 * all three tracks from one --version input at release time; this gate
 * enforces the same invariant OUTSIDE of publish so a manual edit, partial
 * bump, or merge conflict cannot let one channel's manifest drift silently.
 *
 * NOTE: this array plus {@link VERSION_GROUPS} are exported so the aggregate
 * governance-status view (check-gov-status.js) can render its per-source table
 * from the same list instead of maintaining a hand-copied second one — a copy
 * that silently drifts the moment a fourth track is added here.
 *
 * @type {Array<{file: string, regex: RegExp}>}
 */
const VERSION_SPECS = [
  // ── Main khy-os package (pip + npm + modules) ───────────────────────────
  {
    file: 'pyproject.toml',
    regex: /^version\s*=\s*"([^"]+)"/m,
  },
  {
    file: 'core/works/ship/npm/package.json',
    regex: /"version"\s*:\s*"([^"]+)"/m,
  },
  {
    file: 'core/runtime/node/backend/package.json',
    regex: /"version"\s*:\s*"([^"]+)"/m,
  },
  {
    file: 'core/works/ship/modules/modules.json',
    regex: /"version"\s*:\s*"([^"]+)"/m,
  },
  // ── ai-backend ecosystem (independent version track) ────────────────────
  {
    file: 'core/runtime/node/ai-backend/package.json',
    regex: /"version"\s*:\s*"([^"]+)"/m,
  },
  {
    file: 'core/runtime/substrate/platform/packages/shared/package.json',
    regex: /"version"\s*:\s*"([^"]+)"/m,
  },
  {
    file: 'core/runtime/substrate/platform/packages/plugin-sdk/package.json',
    regex: /"version"\s*:\s*"([^"]+)"/m,
  },
  // ── Browser UI shared package (independent version track) ───────────────
  {
    file: 'core/runtime/substrate/platform/packages/ui-shared/package.json',
    regex: /"version"\s*:\s*"([^"]+)"/m,
  },
  {
    file: 'web/ai-frontend/package.json',
    regex: /"@khy\/ui-shared"\s*:\s*"([^"]+)"/m,
  },
  {
    file: 'core/delivery/channel/khyquant/frontend/package.json',
    regex: /"@khy\/ui-shared"\s*:\s*"([^"]+)"/m,
  },
];

/**
 * The three independent version tracks, as ordered groups over
 * {@link VERSION_SPECS}. Group members must be byte-identical; groups are
 * deliberately allowed to differ from each other.
 *
 * @type {Array<{id: string, label: string, files: string[]}>}
 */
const VERSION_GROUPS = [
  {
    id: 'main-khy-os',
    label: 'Main package version',
    files: [
      'pyproject.toml',
      'core/works/ship/npm/package.json',
      'core/runtime/node/backend/package.json',
      'core/works/ship/modules/modules.json',
    ],
  },
  {
    id: 'ai-backend',
    label: 'AI-backend ecosystem version',
    files: [
      'core/runtime/node/ai-backend/package.json',
      'core/runtime/substrate/platform/packages/shared/package.json',
      'core/runtime/substrate/platform/packages/plugin-sdk/package.json',
    ],
  },
  {
    id: 'browser-ui',
    label: 'Browser UI shared package version',
    files: [
      'core/runtime/substrate/platform/packages/ui-shared/package.json',
      'web/ai-frontend/package.json',
      'core/delivery/channel/khyquant/frontend/package.json',
    ],
  },
];

/** The runtime-resolved Python version source (carries no comparable literal). */
const INIT_FILE = 'core/runtime/substrate/platform/khy_platform/__init__.py';

/**
 * Strict semver validator (no leading "v", no pre-release/build metadata —
 * the khy-os version tracks use plain X.Y[.Z] numeric cores). Kept local so
 * the gate has zero runtime dependencies.
 * @param {string} v
 * @returns {boolean}
 */
function isSemver(v) {
  return /^\d+\.\d+(?:\.\d+)?$/.test(String(v).trim());
}

/**
 * Resolve a version source's file against the repo root.
 * @param {string} repoRoot
 * @param {object} [opts]
 * @param {boolean} [opts.quiet] - suppress per-group success lines (used by
 *   the aggregate status view, which renders its own table).
 */
function makeReaders(repoRoot, opts = {}) {
  const quiet = opts.quiet === true;
  return {
    readText(filePath) {
      const absPath = path.resolve(repoRoot, filePath);
      if (!fs.existsSync(absPath)) {
        throw new Error(`File not found: ${filePath} (root: ${repoRoot})`);
      }
      return fs.readFileSync(absPath, 'utf8');
    },
    readVersion(filePath, regex) {
      const text = this.readText(filePath);
      const match = text.match(regex);
      if (!match || !match[1]) {
        throw new Error(`Failed to parse version from ${filePath}`);
      }
      return match[1];
    },
    log(line) {
      if (!quiet) console.log(line);
    },
    error(line) {
      console.error(line);
    },
  };
}

function runMain(repoRoot, opts = {}) {
  const readers = makeReaders(repoRoot, opts);
  const specs = VERSION_SPECS;

  const versions = {};
  for (const spec of specs) {
    versions[spec.file] = readers.readVersion(spec.file, spec.regex);
  }

  // ── P0: semver validity across ALL sources ───────────────────────────────
  // A malformed value ("abc", "v1.0", "1.0..") is a silent drift even when
  // every source agrees on it. Fail fast, naming each offending file.
  const malformed = specs
    .filter((spec) => !isSemver(versions[spec.file]))
    .map((spec) => `${spec.file}: "${versions[spec.file]}"`);
  if (malformed.length) {
    readers.error('Non-semver version values detected (must be X.Y[.Z]):');
    for (const line of malformed) readers.error(`  ${line}`);
    throw new Error(`${malformed.length} version source(s) carry non-semver values`);
  }

  // core/runtime/substrate/platform/khy_platform/__init__.py intentionally resolves __version__ at
  // runtime from pyproject.toml / installed metadata (single source of truth),
  // so it carries no literal to compare. Guard against a regression that
  // re-hardcodes a literal here and silently reintroduces version drift.
  const initFile = INIT_FILE;
  const hardcoded = readers.readText(initFile).match(/^__version__\s*=\s*["']([^"']+)["']/m);
  if (hardcoded) {
    throw new Error(
      `${initFile} hard-codes __version__ = "${hardcoded[1]}"; it must resolve ` +
      'dynamically from pyproject.toml to stay drift-free',
    );
  }

  // ── Group integrity: one pass per declared track ──────────────────────────
  // Failure wording stays per-track so the operator sees WHICH track drifted;
  // the group table above is the only place tracks are declared.
  const mismatchMessage = {
    'main-khy-os': 'Version mismatch detected in main khy-os package group',
    'ai-backend': 'Version mismatch detected in ai-backend ecosystem group',
    'browser-ui': 'Version mismatch detected in browser UI shared package group',
  };
  for (const group of VERSION_GROUPS) {
    const groupVersions = new Set(group.files.map((f) => versions[f]));
    if (groupVersions.size !== 1) {
      for (const f of group.files) readers.error(`${f}: ${versions[f]}`);
      throw new Error(mismatchMessage[group.id] || `Version mismatch detected in ${group.id} group`);
    }
    readers.log(`${group.label}: ${[...groupVersions][0]}`);
  }

  readers.log(`\n${initFile}: <dynamic from pyproject.toml>`);

  // ── Bundled runtime markers (P2) ─────────────────────────────────────────
  // Wheel/npm installs execute a build snapshot (`bundle.mjs`); source checkouts
  // prefer the source tree. A stale snapshot is otherwise silent: the package
  // ships old code while the repo looks green. There are several copies on disk
  // (substrate wheel payload, npm payload, executables, pip build tree); check
  // every one that exists. Marker format (emitted by the bundler):
  //   /* KHY OS Module: khy vX.Y.Z | YYYY-MM-DD */
  const BUNDLE_PATHS = [
    'core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs',
    'core/works/ship/npm/bundled/runtime/khy/bundle.mjs',
    'core/entries/executables/modules/khy/bundle.mjs',
    'core/entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs',
  ];
  const packageVersion = versions['pyproject.toml'];
  const newest = (() => {
    const roots = [
      path.join(repoRoot, 'core/runtime/node/backend/src'),
      path.join(repoRoot, 'core/runtime/node/ai-backend/src'),
      path.join(repoRoot, 'core/runtime/substrate/platform/khy_platform'),
    ];
    const skip = new Set(['node_modules', '.git', 'bundled', 'dist', '__pycache__']);
    let max = 0;
    const walk = (dir, depth) => {
      if (depth > 12) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (skip.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(full, depth + 1);
        } else if (ent.isFile()) {
          try {
            const m = fs.statSync(full).mtimeMs;
            if (m > max) max = m;
          } catch {
            /* ignore */
          }
        }
      }
    };
    for (const root of roots) {
      if (fs.existsSync(root)) walk(root, 0);
    }
    return max;
  })();

  let bundlesChecked = 0;
  for (const rel of BUNDLE_PATHS) {
    const bundlePath = path.join(repoRoot, rel);
    if (!fs.existsSync(bundlePath)) {
      continue;
    }
    bundlesChecked += 1;
    const head = fs.readFileSync(bundlePath, 'utf8').slice(0, 4096);
    const marker = head.match(/KHY OS Module:\s*\S+\s+v([0-9][^\s|]*)/);
    const bundleVersion = marker ? marker[1] : null;
    if (!bundleVersion) {
      throw new Error(
        `bundled runtime has no version marker (${rel}); cannot prove it matches pyproject.toml`
      );
    }
    if (bundleVersion !== packageVersion) {
      throw new Error(
        `bundled runtime v${bundleVersion} != package v${packageVersion} (${rel}) — the package would ship a stale CLI snapshot; rebuild the bundle`
      );
    }
    const bundleMtime = fs.statSync(bundlePath).mtimeMs;
    if (newest > bundleMtime) {
      const msg =
        `${rel} is stale: bundle ${new Date(bundleMtime).toISOString()}, ` +
        `source ${new Date(newest).toISOString()}`;
      if (process.env.KHY_BUNDLE_STRICT === '1') {
        throw new Error(msg);
      }
      readers.error(`[bundle] WARNING: ${msg}; set KHY_BUNDLE_STRICT=1 to fail instead`);
    } else {
      readers.log(`bundled runtime: v${bundleVersion} (${rel}, fresh)`);
    }
  }
  if (bundlesChecked === 0) {
    readers.log('bundled runtime: <absent in this tree>');
  }

  readers.log('All version sync checks passed.');
}

// ── Entry point ──────────────────────────────────────────────────────────────
// KHY_VERSION_SYNC_ROOT lets a test fixture or a monorepo sub-checkout point the
// gate at a different tree without mutating process.cwd(). Defaults to the
// process working directory (the conventional invocation: `npm run
// check:version-sync` from the repo root).
if (require.main === module) {
  const repoRoot = process.env.KHY_VERSION_SYNC_ROOT
    ? path.resolve(process.env.KHY_VERSION_SYNC_ROOT)
    : process.cwd();
  try {
    runMain(repoRoot);
  } catch (error) {
    console.error(`[version-sync] ${error.message || error}`);
    process.exit(1);
  }
}

module.exports = {
  runMain,
  isSemver,
  makeReaders,
  VERSION_SPECS,
  VERSION_GROUPS,
  INIT_FILE,
};
