/**
 * Memory Paths — canonical path resolution for the memory directory.
 *
 * Resolution order:
 *   1. KHY_MEMORY_DIR env var (explicit override)
 *   2. <KHY-OS project root>/.khy/memory/ (default)
 *
 * For compatibility, also checks ~/.claude/ if the project memory dir does
 * not exist (allows users migrating from Claude Code to keep their memories).
 *
 * Path security:
 *   - Rejects relative paths, root paths, and null-byte paths
 *   - All returned paths are normalized with a trailing separator
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

// ── Constants ──────────────────────────────────────────────────────────

const MEMORY_DIR_NAME = 'memory';
const MEMORY_INDEX_NAME = 'MEMORY.md';
const MAX_ENTRYPOINT_LINES = 200;
const MAX_ENTRYPOINT_BYTES = 25_000;

// Canonical one-level subdirectories a memory .md may live in. Memories used to
// be written flat into the memory root; the tiered layout keeps them one level
// deep under a name matching their `type`. Anything else found in the root
// (`.archive/`, `logs/`, …) is deliberately NOT part of this set.
const MEMORY_SUBDIRS = ['user', 'feedback', 'project', 'reference'];

// ── Path resolution ────────────────────────────────────────────────────

let _cachedMemoryDir = null;

/**
 * Resolve the KHY-OS project-scoped data home (sessions/trajectories/memory).
 *
 * utils/dataHome is the single source of truth for every .khy location. The
 * last-resort fallback that used to live here fabricated <root>/works/data/khy
 * (or ~/.khy) from a hand-rolled root derivation that still counted the
 * pre-方案-P layout — four levels up from src/memdir lands on <root>/runtime,
 * so the fallback forked a shadow home exactly when the resolver was
 * unavailable (BUG-018's "code moved, derivation didn't" drift).
 * @returns {string}
 */
function _projectDataHome() {
  return require('../utils/dataHome').getProjectDataHome();
}

// Memory-home unification gate decisions (pure leaf). fail-soft: if the leaf is
// missing, treat both gates as OFF so resolution byte-reverts to legacy.
let _memoryUnify;
try {
  _memoryUnify = require('./memoryUnify');
} catch {
  _memoryUnify = null;
}

/**
 * Resolve the DURABLE memory home. Portable and regular installs resolve to the
 * SAME address: resolveDataPath('memory') — the DATA_PATHS root
 * <dataHome>/T1-domains/memory/memory, off the compatibility junction — the root
 * the dreaming/consolidation side writes to. Memory therefore never drifts with
 * the install directory: relocating or reinstalling the portable package cannot
 * orphan the memory tree.
 * @returns {string}
 */
function _dataHomeMemory() {
  const dataHome = require('../utils/dataHome');
  // Resolver, not getDataDir: callers probe existence and build candidate
  // lists (aiSession's MEMORY.md candidates, prompts.js statSync), and
  // creating the dir here would make "does it exist" always true. Same
  // DATA_PATHS root as getDataDir('memory'); creation stays with
  // ensureMemoryDirExists().
  return dataHome.resolveDataPath(MEMORY_DIR_NAME);
}

/**
 * Get the memory directory path.
 *
 * @returns {string} Absolute path to the memory directory (with trailing separator)
 */
function getMemoryDir() {
  if (_cachedMemoryDir) {
    return _cachedMemoryDir;
  }

  // 1. Environment override
  if (process.env.KHY_MEMORY_DIR) {
    const validated = _validatePath(process.env.KHY_MEMORY_DIR);
    if (validated) {
      _cachedMemoryDir = validated;
      return _cachedMemoryDir;
    }
  }

  // 2. Unified durable home (gate KHY_MEMORY_UNIFIED_HOME, default ON):
  //    resolveDataPath('memory') — same root as getDataDir('memory'), the one
  //    dreaming writes to, durable across pip upgrades. Gate OFF → fall through
  //    to legacy below (byte-identical historical resolution).
  if (_memoryUnify && _memoryUnify.unifiedHomeEnabled(process.env)) {
    _cachedMemoryDir = path.normalize(_dataHomeMemory()) + path.sep;
    return _cachedMemoryDir;
  }

  // 3. Legacy default: <project root>/.khy/memory/
  const khyDir = path.join(_projectDataHome(), MEMORY_DIR_NAME);
  if (fs.existsSync(khyDir) || !_hasClaudeMemory()) {
    _cachedMemoryDir = path.normalize(khyDir) + path.sep;
    return _cachedMemoryDir;
  }

  // 4. Fallback: ~/.claude/ for migration
  const claudeDir = path.join(os.homedir(), '.claude', MEMORY_DIR_NAME);
  if (fs.existsSync(claudeDir)) {
    _cachedMemoryDir = path.normalize(claudeDir) + path.sep;
    return _cachedMemoryDir;
  }

  // Default to ~/.khy/memory/ even if it doesn't exist yet
  _cachedMemoryDir = path.normalize(khyDir) + path.sep;
  return _cachedMemoryDir;
}

/**
 * Get the project-specific memory directory.
 *
 * @param {string} [projectRoot] - Project root path. Defaults to cwd.
 * @returns {string} Project memory directory path
 */
function getProjectMemoryDir(projectRoot) {
  const root = projectRoot || process.cwd();
  const crypto = require('crypto');
  const hash = crypto.createHash('sha256').update(root).digest('hex').slice(0, 16);
  const baseDir = path.join(_projectDataHome(), 'projects', hash, MEMORY_DIR_NAME);
  return path.normalize(baseDir) + path.sep;
}

/**
 * Get the MEMORY.md index file path.
 * @returns {string}
 */
function getMemoryIndexPath() {
  return path.join(getMemoryDir(), MEMORY_INDEX_NAME);
}

/**
 * Get the full path for a memory file.
 *
 * Accepts either a flat filename ('feedback_x.md') or a one-level tiered
 * filename ('user/zlibrary-access.md'). Only the four canonical tier
 * subdirectories are honored as a prefix; every other shape — including any
 * `..` / `.` segment — is flattened to its leaf, so directory traversal stays
 * impossible.
 *
 * @param {string} filename - File name (e.g., 'user_role.md' or 'user/role.md')
 * @returns {string}
 */
function getMemoryFilePath(filename) {
  // Security: prevent directory traversal
  const raw = (filename == null ? '' : String(filename)).replace(/[/\\]+$/, '');
  const parts = raw.split(/[/\\]+/);
  const hasDotSegment = parts.some((p) => p === '.' || p === '..');
  let rel = parts.length > 0 ? parts[parts.length - 1] : '';
  if (!hasDotSegment && parts.length === 2 && MEMORY_SUBDIRS.includes(parts[0])) {
    rel = `${parts[0]}/${rel}`;
  }
  return path.join(getMemoryDir(), rel);
}

/**
 * Ensure the memory directory exists. Idempotent.
 */
function ensureMemoryDirExists() {
  const dir = getMemoryDir();
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  migrateLegacyMemoryOnce();
}

let _legacyMergeDone = false;

/**
 * One-time ADDITIVE merge of orphaned legacy memory into the canonical dir.
 *
 * When the unified-home gate moved recall to the unified durable home
 * (resolveDataPath('memory')), any memory previously written under the legacy
 * getProjectDataHome()/memory would be orphaned. This copies the legacy-only
 * files into the canonical dir so nothing is lost — ADDITIVE only: the source
 * is never deleted or moved (honoring dataHome.js's "live data is not
 * auto-migrated" red line), and established canonical files are never
 * overwritten (established-wins, see planLegacyMerge). Copied files are unioned
 * into MEMORY.md via the existing updateMemoryIndex.
 *
 * Best-effort and gated (KHY_MEMORY_MERGE_LEGACY); any error is swallowed so a
 * merge problem never blocks a save/recall. Runs at most once per process.
 */
function migrateLegacyMemoryOnce() {
  if (_legacyMergeDone) {
    return;
  }
  _legacyMergeDone = true;
  try {
    if (!_memoryUnify || !_memoryUnify.legacyMergeEnabled(process.env)) {
      return;
    }
    if (!_memoryUnify.unifiedHomeEnabled(process.env)) {
      return;
    } // legacy == canonical

    const canonicalDir = getMemoryDir();
    const legacyDir = path.normalize(path.join(_projectDataHome(), MEMORY_DIR_NAME)) + path.sep;
    if (path.normalize(legacyDir) === path.normalize(canonicalDir)) {
      return;
    }
    if (!fs.existsSync(legacyDir)) {
      return;
    }

    const legacyNames = fs.readdirSync(legacyDir);
    const canonicalNames = fs.existsSync(canonicalDir) ? fs.readdirSync(canonicalDir) : [];
    const toCopy = _memoryUnify.planLegacyMerge(canonicalNames, legacyNames);
    if (toCopy.length === 0) {
      return;
    }

    let memdir = null;
    try {
      memdir = require('./memdir');
    } catch {
      memdir = null;
    }

    const indexEntries = [];
    for (const name of toCopy) {
      try {
        const content = fs.readFileSync(path.join(legacyDir, name), 'utf-8');
        fs.writeFileSync(path.join(canonicalDir, name), content);
        if (memdir && typeof memdir.parseFrontmatter === 'function') {
          const { frontmatter } = memdir.parseFrontmatter(content);
          if (frontmatter && (frontmatter.name || frontmatter.description)) {
            indexEntries.push({
              title: frontmatter.name || name.replace(/\.md$/i, ''),
              filename: name,
              description: frontmatter.description || frontmatter.name || name,
            });
          }
        }
      } catch {
        /* skip this file, keep going */
      }
    }

    if (memdir && typeof memdir.updateMemoryIndex === 'function' && indexEntries.length > 0) {
      try {
        memdir.updateMemoryIndex(indexEntries);
      } catch {
        /* index union best-effort */
      }
    }
  } catch {
    /* merge is best-effort; never block memory IO */
  }
}

/**
 * Check if an absolute path is within the memory directory.
 * @param {string} absolutePath
 * @returns {boolean}
 */
function isMemoryPath(absolutePath) {
  const normalized = path.normalize(absolutePath);
  return normalized.startsWith(getMemoryDir());
}

// ── Validation ─────────────────────────────────────────────────────────

/**
 * Validate and normalize a memory path.
 *
 * Rejects:
 *   - Relative paths
 *   - Root or near-root paths (length < 3)
 *   - UNC paths
 *   - Paths containing null bytes
 *
 * @param {string} raw
 * @returns {string|null} Normalized path with trailing separator, or null
 */
function _validatePath(raw) {
  if (!raw || typeof raw !== 'string') {
    return null;
  }

  let candidate = raw;

  // Expand ~/
  if (candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    candidate = path.join(os.homedir(), candidate.slice(2));
  }

  const normalized = path.normalize(candidate).replace(/[/\\]+$/, '');

  if (!path.isAbsolute(normalized)) {
    return null;
  }
  if (normalized.length < 3) {
    return null;
  }
  if (normalized.startsWith('\\\\') || normalized.startsWith('//')) {
    return null;
  }
  if (normalized.includes('\0')) {
    return null;
  }

  return normalized + path.sep;
}

/**
 * Check if ~/.claude/ memory directory exists (for migration compatibility).
 * @returns {boolean}
 */
function _hasClaudeMemory() {
  try {
    const claudeDir = path.join(os.homedir(), '.claude', MEMORY_DIR_NAME);
    return fs.existsSync(claudeDir);
  } catch {
    return false;
  }
}

/**
 * Reset cached paths (for testing).
 */
function _resetCache() {
  _cachedMemoryDir = null;
  _legacyMergeDone = false;
}

module.exports = {
  MEMORY_DIR_NAME,
  MEMORY_INDEX_NAME,
  MEMORY_SUBDIRS,
  MAX_ENTRYPOINT_LINES,
  MAX_ENTRYPOINT_BYTES,
  getMemoryDir,
  getProjectMemoryDir,
  getMemoryIndexPath,
  getMemoryFilePath,
  ensureMemoryDirExists,
  migrateLegacyMemoryOnce,
  isMemoryPath,
  _resetCache,
};
