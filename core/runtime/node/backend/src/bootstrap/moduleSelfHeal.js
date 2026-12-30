'use strict';

/**
 * moduleSelfHeal.js — Self-healing require hook for MODULE_NOT_FOUND errors.
 *
 * ── The problem ────────────────────────────────────────────────────────────
 * When a require path is wrong (e.g. `../../../services/foo` but the file is
 * actually at `../../../utils/foo`), Node throws MODULE_NOT_FOUND with no
 * recovery path. The CLI crashes and the user must manually trace the error
 * to the correct location.
 *
 * ── The fix ────────────────────────────────────────────────────────────────
 * Install a Module._resolveFilename hook that:
 *   1. Lets Node try normal resolution first (zero overhead on happy path).
 *   2. On MODULE_NOT_FOUND, extracts the basename from the failed path.
 *   3. Searches the backend src/ tree for a file with that basename.
 *   4. If exactly one match is found, resolves to it (self-heal).
 *   5. If multiple matches, tries to find one whose relative path from the
 *      caller is closest to the original intent (partial directory match).
 *
 * Design constraints (same as other bootstrap modules):
 *   - Fail-soft: any internal error silently falls through to the original
 *     MODULE_NOT_FOUND (no加重致命路径).
 *   - Zero overhead on happy path: the hook only runs the search on failure.
 *   - Idempotent: calling install() twice is safe (only hooks once).
 *   - Controlled by KHY_MODULE_SELF_HEAL env (default-on, off: 0/false/off/no).
 *   - Transparent: logs self-heal actions to stderr for debuggability.
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');

// ── Gate ───────────────────────────────────────────────────────────────────
const _FALSY = new Set(['0', 'false', 'off', 'no']);

function isEnabled(env = process.env) {
  const v = env.KHY_MODULE_SELF_HEAL;
  return !(v !== undefined && v !== null && _FALSY.has(String(v).trim().toLowerCase()));
}

// ── Module index (lazy-built on first miss) ────────────────────────────────
let _index = null;    // Map<basename, absolutePath[]>
let _indexDir = null; // directory that was scanned

/**
 * Recursively scan a directory for .js files, returning [basename, absolutePath]
 * pairs. Skips node_modules, dist, build, .git, __tests__ directories.
 * Caps at maxFiles to prevent runaway scans on huge trees.
 */
function _scanDir(dir, results, depth, maxDepth, maxFiles) {
  if (depth > maxDepth || results.length >= maxFiles) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // permission error or gone — skip silently
  }
  for (const entry of entries) {
    if (results.length >= maxFiles) break;
    if (!entry.isDirectory() && !entry.name.endsWith('.js')) continue;

    const fullPath = path.join(dir, entry.name);

    if (entry.isDirectory()) {
      // Skip non-source directories
      if (entry.name === 'node_modules' || entry.name === 'dist' ||
          entry.name === 'build' || entry.name === '.git' ||
          entry.name === '__tests__' || entry.name === 'test' ||
          entry.name === 'tests') {
        continue;
      }
      _scanDir(fullPath, results, depth + 1, maxDepth, maxFiles);
    } else {
      // Strip .js extension to get module name
      const modName = entry.name.slice(0, -3);
      results.push([modName, fullPath]);
    }
  }
}

/**
 * Build the module index from the backend src/ directory.
 * Returns a Map<basename, absolutePath[]>.
 */
function _buildIndex() {
  // src/bootstrap/moduleSelfHeal.js → src/ is two levels up
  const srcDir = path.resolve(__dirname, '..');
  const results = [];
  _scanDir(srcDir, results, 0, 8, 5000);

  const map = new Map();
  for (const [name, absPath] of results) {
    if (!map.has(name)) map.set(name, []);
    map.get(name).push(absPath);
  }
  _index = map;
  _indexDir = srcDir;
  return map;
}

function _ensureIndex() {
  if (!_index) _buildIndex();
  return _index;
}

// ── Self-heal resolution ───────────────────────────────────────────────────

/**
 * Given a failed require request, attempt to find the correct module.
 * Returns the resolved absolute path, or undefined if no heal is possible.
 */
function _tryHeal(requiredModule, parentFilename) {
  try {
    // Only heal relative paths (starts with . or ..)
    if (!requiredModule.startsWith('.')) return undefined;

    const index = _ensureIndex();

    // Extract basename (last segment, strip .js if present)
    const basename = path.basename(requiredModule, '.js');
    if (!basename) return undefined;

    const candidates = index.get(basename);
    if (!candidates || candidates.length === 0) return undefined;

    if (candidates.length === 1) {
      // Single match — high confidence, use it
      return candidates[0];
    }

    // Multiple matches — use improved scoring strategy.
    // Normalize: require paths always use '/' even on Windows.
    const normalizedRequest = requiredModule.replace(/\\/g, '/');
    const failedParts = normalizedRequest.split('/').filter(Boolean);
    const failedDirs = failedParts.slice(0, -1);

    // Resolve the expected absolute path from the caller's directory
    let expectedAbs = null;
    if (parentFilename) {
      const parentDir = path.dirname(parentFilename);
      try { expectedAbs = require('module')._resolveFilename(requiredModule, { filename: parentFilename }, false); } catch { /* expected — it failed */ }
      // Even if resolution fails, compute the naive absolute path for comparison
      if (!expectedAbs) {
        expectedAbs = path.resolve(parentDir, requiredModule);
        if (!expectedAbs.endsWith('.js')) expectedAbs += '.js';
      }
    }

    let bestMatch = null;
    let bestScore = -1;

    for (const candidate of candidates) {
      const candidateRel = path.relative(_indexDir, candidate);
      const candidateParts = candidateRel.replace(/\\/g, '/').split('/').filter(Boolean);
      const candidateDirs = candidateParts.slice(0, -1);

      let score = 0;

      // Strategy 1: Trailing directory overlap (original logic, now cross-platform)
      const minLen = Math.min(failedDirs.length, candidateDirs.length);
      for (let i = 1; i <= minLen; i++) {
        if (failedDirs[failedDirs.length - i] === candidateDirs[candidateDirs.length - i]) {
          score++;
        } else {
          break;
        }
      }

      // Strategy 2: Check if candidate is a child of a "domain/" restructure.
      // When parent is in services/X and request is ./Y/Z, prefer
      // services/domain/*/Y/Z over other candidates.
      if (parentFilename && failedDirs.length > 0) {
        const parentRel = path.relative(_indexDir, parentFilename).replace(/\\/g, '/');
        const parentParts = parentRel.split('/').filter(Boolean);
        // Check if candidate shares domain/ ancestor with parent's domain
        const parentDomainIdx = parentParts.indexOf('domain');
        const candDomainIdx = candidateDirs.indexOf('domain');
        if (parentDomainIdx >= 0 && candDomainIdx >= 0) {
          // Both in domain — prefer same top-level domain category
          if (parentDomainIdx + 1 < parentParts.length && candDomainIdx + 1 < candidateDirs.length) {
            if (parentParts[parentDomainIdx + 1] === candidateDirs[candDomainIdx + 1]) {
              score += 3; // strong bonus for same domain category
            }
          }
        }
        // Also handle the common pattern: parent in services/, request ./X/Y,
        // candidate in services/domain/*/X/Y — the failedDirs match candidateDirs
        // after stripping the domain/ prefix.
        if (failedDirs.length > 0) {
          const domainPrefix = candidateDirs.indexOf('domain');
          if (domainPrefix >= 0) {
            const afterDomain = candidateDirs.slice(domainPrefix + 1);
            // Check if failedDirs is a suffix of afterDomain
            let suffixMatch = 0;
            for (let i = 1; i <= Math.min(failedDirs.length, afterDomain.length); i++) {
              if (failedDirs[failedDirs.length - i] === afterDomain[afterDomain.length - i]) {
                suffixMatch++;
              } else break;
            }
            if (suffixMatch > 0) score += suffixMatch + 1; // bonus for domain restructure pattern
          }
        }
      }

      // Strategy 3: Prefer shorter candidate paths (closer to the expected location)
      // This helps disambiguate when multiple candidates have the same overlap score.
      const depthPenalty = candidateDirs.length * 0.01;
      const finalScore = score - depthPenalty;

      if (finalScore > bestScore) {
        bestScore = finalScore;
        bestMatch = candidate;
      }
    }

    // Require at least 1 matching directory component for multi-match confidence
    if (bestMatch && bestScore >= 1) {
      return bestMatch;
    }

    return undefined;
  } catch {
    return undefined; // any error → no heal
  }
}

// ── Layout / dependency-root self-heal (2026-12 monorepo move) ─────────────
// A repo directory move leaves old absolute paths and split package homes:
//   * require('chalk') from terminal/src/cli no longer walks to backend/node_modules
//     when NODE_PATH is absent;
//   * absolute/relative requires baked with the old layout (services/backend,
//     apps/ai-frontend, delivery/channel, works/<moved>, backend/src/cli) miss.
// On MODULE_NOT_FOUND only, repair the resolution input in-memory (append deps
// roots to Module.globalPaths / rewrite legacy path segments to the new layout)
// and retry. Zero work on the happy path; never mutates files (workspace links
// are repaired separately by workspaceLinkSelfHeal.js).

function _findRepoRoot(parentFile) {
  const starts = [];
  if (parentFile) starts.push(path.dirname(path.resolve(parentFile)));
  starts.push(process.cwd());
  for (const start of starts) {
    let dir = path.resolve(start);
    for (let i = 0; i < 16; i += 1) {
      try {
        if (
          fs.existsSync(path.join(dir, '.portable')) ||
          fs.existsSync(path.join(dir, 'core', 'runtime', 'node', 'backend')) ||
          (fs.existsSync(path.join(dir, 'pyproject.toml')) && fs.existsSync(path.join(dir, 'terminal')))
        ) {
          return dir;
        }
      } catch {
        /* unreadable leaf - keep walking */
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return '';
}

let _globalDepsChecked = false;
function _ensureGlobalDeps(parentFile, parentModule) {
  try {
    if (_globalDepsChecked) return false;
    _globalDepsChecked = true;
    const root = _findRepoRoot(parentFile);
    if (!root) return false;
    const candidates = [
      path.join(root, 'core', 'runtime', 'node', 'backend', 'node_modules'),
      path.join(root, 'core', 'runtime', 'node', 'ai-backend', 'node_modules'),
      path.join(root, 'desktop', 'node_modules'),
      path.join(root, 'web', 'ai-frontend', 'node_modules'),
      path.join(root, 'node_modules'),
    ];
    const existing = candidates.filter((dir) => {
      try { return fs.existsSync(dir); } catch { return false; }
    });
    if (!existing.length) return false;
    // Update parent.paths directly for this caller AND refresh Node's global
    // lookup paths (NODE_PATH + _initPaths) for subsequent requires by any
    // terminal module that has not been loaded yet.
    let changed = false;
    const parentPaths = parentModule && Array.isArray(parentModule.paths) ? parentModule.paths : null;
    if (parentPaths) {
      for (const dir of existing) {
        if (!parentPaths.includes(dir)) { parentPaths.push(dir); changed = true; }
      }
    }
    const cur = String(process.env.NODE_PATH || '');
    const parts = cur ? cur.split(path.delimiter).filter(Boolean) : [];
    const merged = [...parts];
    for (const dir of existing) {
      if (!merged.includes(dir)) { merged.push(dir); changed = true; }
    }
    if (changed) {
      process.env.NODE_PATH = merged.join(path.delimiter);
      if (typeof Module._initPaths === 'function') Module._initPaths();
    }
    return changed;
  } catch {
    return false;
  }
}

function _mapLegacyPath(absPath) {
  let s = absPath.replace(/\\/g, '/');
  // CLI entry/source split out of backend/src/cli and backend/bin.
  s = s.replace(/\/core\/runtime\/node\/backend\/src\/cli\//g, '/terminal/src/cli/');
  s = s.replace(/\/core\/runtime\/node\/backend\/bin\//g, '/terminal/bin/');
  s = s.replace(/\/services\/backend\/bin\//g, '/terminal/bin/');
  s = s.replace(/\/services\/backend\/src\/cli\//g, '/terminal/src/cli/');
  s = s.replace(/(^|\/)services\/backend\//g, '$1core/runtime/node/backend/');
  s = s.replace(/(^|\/)runtime\/node\/backend\/src\/cli\//g, '$1terminal/src/cli/');
  s = s.replace(/(^|\/)runtime\/node\/backend\/bin\//g, '$1terminal/bin/');
  s = s.replace(/(^|\/)runtime\/node\/backend\//g, '$1core/runtime/node/backend/');
  // delivery / apps / works / platform moved under the monorepo roots.
  s = s.replace(/(^|\/)delivery\/channel\/mobile\/khy-os-client-app\//g, '$1apk/khy-os-client-app/');
  s = s.replace(/(^|\/)delivery\/channel\/web\/ai-frontend\//g, '$1web/ai-frontend/');
  s = s.replace(/(^|\/)delivery\/channel\/web\/provider-hub\//g, '$1web/provider-hub/');
  s = s.replace(/(^|\/)delivery\/channel\//g, '$1core/delivery/channel/');
  s = s.replace(/(^|\/)delivery\/extension\//g, '$1core/delivery/extension/');
  s = s.replace(/(^|\/)apps\/ai-frontend\//g, '$1web/ai-frontend/');
  s = s.replace(/(^|\/)apps\/provider-hub\//g, '$1web/provider-hub/');
  s = s.replace(/(^|\/)apps\/khyos-desktop\//g, '$1desktop/');
  s = s.replace(/(^|\/)apps\/khy-os-client-app\//g, '$1apk/khy-os-client-app/');
  s = s.replace(/(^|\/)works\/(ship|record|brand|design|evidence|backup|deploy|build|market|patches)\//g, '$1core/works/$2/');
  s = s.replace(/\/core\/delivery\/delivery\//g, '/core/delivery/');
  while (s.includes('/core/core/')) s = s.replace('/core/core/', '/core/');
  while (s.includes('/terminal/terminal/')) s = s.replace('/terminal/terminal/', '/terminal/');
  return s;
}

function _existingModuleFile(base) {
  const candidates = [base, base + '.js', base + '.cjs', base + '.mjs', base + '.json', path.join(base, 'index.js')];
  for (const cand of candidates) {
    try {
      const st = fs.statSync(cand);
      if (st.isFile()) return cand;
    } catch {
      /* try next suffix */
    }
  }
  return undefined;
}

function _tryLayoutHeal(request, parentFile) {
  try {
    if (!request) return undefined;
    const req = String(request);
    const isAbs = path.isAbsolute(req);
    if (!isAbs && !req.startsWith('.')) return undefined;
    if (!parentFile && !isAbs) return undefined;
    const abs = isAbs ? req : path.resolve(path.dirname(parentFile), req);
    const mapped = _mapLegacyPath(abs);
    const candidates = mapped !== abs.replace(/\\/g, '/') ? [mapped] : [];
    // Also try walking up for a repo root and applying old-prefix candidates.
    const root = _findRepoRoot(parentFile);
    if (root) {
      const normRoot = root.replace(/\\/g, '/');
      for (const prefix of ['services/backend', 'runtime/node/backend', 'delivery/channel', 'delivery/extension', 'apps/ai-frontend', 'apps/khyos-desktop', 'works']) {
        const marker = '/' + prefix + '/';
        const rawNorm = abs.replace(/\\/g, '/');
        const pos = rawNorm.indexOf(marker);
        if (pos >= 0) {
          const tail = rawNorm.slice(pos + marker.length);
          candidates.push(_mapLegacyPath(normRoot + marker + tail));
        }
      }
    }
    for (const cand of candidates) {
      const hit = _existingModuleFile(cand);
      if (hit) return hit;
    }
  } catch {
    /* fail-soft */
  }
  return undefined;
}

// ── Hook installation ──────────────────────────────────────────────────────
let _installed = false;
const _healLog = []; // recent heals for diagnostics

/**
 * Install the self-heal hook into Module._resolveFilename.
 * Must be called once, early in bootstrap, before heavy requires.
 */
function install(env = process.env) {
  if (_installed) return false;
  if (!isEnabled(env)) return false;

  const original = Module._resolveFilename;
  _installed = true;

  function _recordHeal(request, parentFile, healedTo) {
    const entry = {
      ts: new Date().toISOString(),
      from: parentFile ? path.relative(process.cwd(), parentFile) : '?',
      requested: String(request),
      healedTo: typeof healedTo === 'string' ? healedTo : String(healedTo),
    };
    _healLog.push(entry);
    if (_healLog.length > 20) _healLog.shift();
    if (env.KHY_MODULE_SELF_HEAL_DEBUG === '1' || env.KHY_DEBUG === '1') {
      try {
        process.stderr.write(
          `[module-self-heal] ${entry.from}: require('${entry.requested}') → ${entry.healedTo}\n`
        );
      } catch { /* stderr unavailable */ }
    }
  }

  Module._resolveFilename = function _selfHealingResolve(request, parent, isMain, options) {
    try {
      return original.call(this, request, parent, isMain, options);
    } catch (err) {
      if (err && err.code === 'MODULE_NOT_FOUND' && request) {
        const parentFile = parent && parent.filename;
        const req = String(request);

        // 1) Bare package resolution failed: append workspace node_modules dirs
        //    to Node's globalPaths and retry (CLI/deps split across packages).
        if (!req.startsWith('.') && !path.isAbsolute(req)) {
          if (_ensureGlobalDeps(parentFile, parent)) {
            try {
              const resolved = original.call(this, request, parent, isMain, options);
              _recordHeal(request, parentFile, resolved);
              return resolved;
            } catch {
              /* fall through to layout/basename heal */
            }
          }
        }

        // 2) Deterministic old-layout path rewrite (relative or absolute).
        const layoutHealed = _tryLayoutHeal(req, parentFile);
        if (layoutHealed) {
          _recordHeal(request, parentFile, path.relative(process.cwd(), layoutHealed));
          return original.call(this, layoutHealed, parent, isMain, options);
        }

        // 3) Legacy basename search inside backend src (existing behavior).
        if (req.startsWith('.')) {
          const healed = _tryHeal(req, parentFile);
          if (healed) {
            _recordHeal(request, parentFile, path.relative(process.cwd(), healed));
            return original.call(this, healed, parent, isMain, options);
          }
        }
      }
      throw err; // not healable → re-throw original error
    }
  };

  return true;
}

/**
 * Get the self-heal log (for `khy doctor` or diagnostics).
 */
function getHealLog() {
  return [..._healLog];
}

/**
 * Check if the hook is installed.
 */
function isInstalled() {
  return _installed;
}

module.exports = {
  install,
  isEnabled,
  getHealLog,
  isInstalled,
  // Expose for testing
  __test__: {
    _tryHeal,
    _tryLayoutHeal,
    _mapLegacyPath,
    _ensureGlobalDeps,
    _buildIndex,
    _ensureIndex,
    _scanDir,
  },
};
