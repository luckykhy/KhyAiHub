'use strict';

/**
 * repoMap/index.js — Repo Map orchestrator + fingerprint cache.
 *
 * Wires the deterministic project scan (projectMetadataService._collectContext)
 * to the pure renderer (repoMapRenderer), adds a fingerprint-keyed on-disk cache
 * under the project data home, and is fail-soft end-to-end: any error returns an
 * empty map rather than throwing.
 *
 * Policy (token budget, cache on/off) is resolved here from flagRegistry, then
 * handed to the pure renderer — the renderer itself never reads env.
 */

const fs = require('fs');
const path = require('path');

const { getProjectDataDir } = require('../../../../utils/dataHome.js');
const flagRegistry = require('../../../flagRegistry.js');
const projectMetadataService = require('../../../projectMetadataService.js');

const repoMapRenderer = require('./repoMapRenderer');

const CACHE_SUBDIR = 'repo-map-cache';
const TOKEN_BUDGET_FLAG = 'KHY_REPO_MAP_TOKEN_BUDGET';
const CACHE_FLAG = 'KHY_REPO_MAP_CACHE';

const EMPTY_RESULT = Object.freeze({ text: '', fileCount: 0, tokenCount: 0, cached: false });

/** No-op status sink so callers may omit onStatus without extra guards. */
function _noop() {}

/** Resolve the cache directory (created), derived only from the data-home resolver. */
function _cacheDir() {
  return getProjectDataDir(CACHE_SUBDIR);
}

/** Cache file path for a fingerprint. Fingerprint change ⇒ different file ⇒ miss. */
function _cacheFile(fingerprint) {
  return path.join(_cacheDir(), `${fingerprint}.json`);
}

/** Read a cached map for a fingerprint. Returns null on any miss/corruption. */
function _readCache(fingerprint) {
  try {
    const raw = fs.readFileSync(_cacheFile(fingerprint), 'utf8');
    const obj = JSON.parse(raw);
    if (
      obj &&
      typeof obj === 'object' &&
      obj.fingerprint === fingerprint &&
      typeof obj.text === 'string'
    ) {
      return obj;
    }
  } catch {
    /* missing / corrupt → treated as a miss */
  }
  return null;
}

/** Write a rendered map to the fingerprint cache (best-effort, never throws). */
function _writeCache(fingerprint, payload) {
  try {
    const file = _cacheFile(fingerprint);
    const body = JSON.stringify({
      fingerprint,
      text: payload.text,
      fileCount: payload.fileCount,
      tokenCount: payload.tokenCount,
    });
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, body);
    fs.renameSync(tmp, file);
  } catch {
    /* cache is an optimization; a write failure must never break the build */
  }
}

/**
 * Resolve the token budget: explicit argument wins, otherwise the numeric flag
 * KHY_REPO_MAP_TOKEN_BUDGET (clamped by the registry).
 * @param {number} [tokenBudget]
 * @returns {number}
 */
function _resolveTokenBudget(tokenBudget) {
  const n = Number(tokenBudget);
  if (Number.isFinite(n) && n > 0) {
    return n;
  }
  return flagRegistry.resolveNumeric(TOKEN_BUDGET_FLAG);
}

/**
 * Build the Repo Map for a directory.
 *
 * @param {object} args
 * @param {string} args.cwd            Project root to scan.
 * @param {number} [args.tokenBudget]  Token cap; defaults from the numeric flag.
 * @param {boolean} [args.forceRefresh] Bypass a cache hit and re-render.
 * @param {string|string[]} [args.scope] Path prefix / simple glob filter.
 * @param {string} [args.focus]         Keyword filter (path or symbol name).
 * @param {function} [args.onStatus]   Optional status callback (动作+目标+进度).
 * @returns {{ text: string, fileCount: number, tokenCount: number, cached: boolean }}
 */
function buildRepoMap(args) {
  const opts = args || {};
  const emit = typeof opts.onStatus === 'function' ? opts.onStatus : _noop;
  try {
    const cwd = opts.cwd;
    const tokenBudget = _resolveTokenBudget(opts.tokenBudget);
    const scoped = Boolean(opts.scope || opts.focus);
    // Scope/focus change the rendered body, so a fingerprint-only cache entry
    // would return the wrong map. Scoped calls skip the disk cache (the scan is
    // still cached upstream by projectMetadataService's own limits).
    const cacheEnabled = flagRegistry.isFlagEnabled(CACHE_FLAG) && !scoped;

    // TODO(CONTEXT.yaml fast-path): when a FRESH core/works/record/ai/CONTEXT.yaml is present and
    // its fingerprint matches, parse it to skip the rescan. Deferred — non-trivial
    // YAML parsing; for now always call _collectContext (correct, just not the
    // cheapest cold path). The on-disk fingerprint cache below already covers the
    // hot path.
    // Scoped calls may need a wider symbol sample than the human-facing default
    // (120) so a narrow module still has symbol blocks to show. Bounded by the
    // service's own env cap (800).
    const limits = {
      ...projectMetadataService._internal.LIMITS(),
      ...(Number(opts.maxSymbolFiles) > 0
        ? { maxSymbolFiles: Math.min(800, Math.floor(Number(opts.maxSymbolFiles))) }
        : {}),
    };
    const collected = projectMetadataService._internal._collectContext(cwd, limits);
    if (!collected || !collected.ok || !collected.ctx) {
      return { ...EMPTY_RESULT };
    }

    const ctx = collected.ctx;
    const totalFiles = Number.isFinite(collected.fileCount) ? collected.fileCount : 0;
    const fingerprint = projectMetadataService._internal._computeFingerprint(ctx);

    // Cache hit: fingerprint unchanged → skip re-render.
    if (cacheEnabled && !opts.forceRefresh) {
      const hit = _readCache(fingerprint);
      if (hit) {
        emit('代码地图缓存命中 (指纹未变, 跳过重扫)');
        return {
          text: hit.text,
          fileCount: Number.isFinite(hit.fileCount) ? hit.fileCount : 0,
          tokenCount: Number.isFinite(hit.tokenCount) ? hit.tokenCount : 0,
          cached: true,
        };
      }
    }

    emit(`正在构建代码地图 (已解析 ${totalFiles}/${totalFiles} 文件)...`);
    const rendered = repoMapRenderer.renderRepoMap(ctx, {
      tokenBudget,
      scope: opts.scope,
      focus: opts.focus,
    });

    if (cacheEnabled) {
      _writeCache(fingerprint, rendered);
    }

    emit(`已生成代码地图 (渲染 ${rendered.fileCount}/${totalFiles} 文件)`);
    return {
      text: rendered.text,
      fileCount: rendered.fileCount,
      tokenCount: rendered.tokenCount,
      cached: false,
    };
  } catch {
    // fail-soft: any error → empty map, never throw.
    return { ...EMPTY_RESULT };
  }
}

/**
 * Scoped repo map: extract symbols from files under a single path prefix.
 *
 * The full-repo scan samples at most `maxSymbolFiles` across ALL top-level
 * buckets, so a deep module can legitimately have zero sampled symbols. A scoped
 * request is explicit ("show me this module"), so walk that subtree directly
 * (bounded) and render only what it contains. Globs fall back to the caller.
 *
 * @param {object} args
 * @param {string} args.cwd      Project root.
 * @param {string} args.scope    Path prefix (no glob).
 * @param {string} [args.focus]  Keyword filter.
 * @param {number} [args.tokenBudget]
 * @returns {{ text: string, fileCount: number, tokenCount: number, cached: boolean, truncated: boolean }}
 */
function buildScopedRepoMap(args) {
  const opts = args || {};
  const empty = { text: '', fileCount: 0, tokenCount: 0, cached: false, truncated: false };
  try {
    const root = opts.cwd;
    const scope = String(opts.scope || '')
      .replace(/\\/g, '/')
      .replace(/^\.\//, '')
      .replace(/\/+$/, '');
    if (!root || !scope || scope.includes('*')) {
      return empty;
    }
    const base = path.join(root, scope);
    let baseStat;
    try {
      baseStat = fs.statSync(base);
    } catch {
      return empty;
    }
    if (!baseStat.isDirectory()) {
      return empty;
    }

    const limits = projectMetadataService._internal.LIMITS();
    const langOf = projectMetadataService._internal.SOURCE_LANG;
    const maxFiles = 400;
    const maxSymbols = 40;
    const skip = new Set([
      'node_modules',
      '.git',
      '.hg',
      '.svn',
      'dist',
      'build',
      'out',
      'coverage',
      '.next',
      '.cache',
      '__pycache__',
    ]);
    const files = [];
    const walk = (dir, depth) => {
      if (depth > 12 || files.length >= maxFiles) {
        return;
      }
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const ent of entries) {
        if (files.length >= maxFiles) {
          return;
        }
        if (ent.name.startsWith('.') || skip.has(ent.name)) {
          continue;
        }
        const abs = path.join(dir, ent.name);
        if (ent.isDirectory()) {
          walk(abs, depth + 1);
          continue;
        }
        const ext = path.extname(ent.name).toLowerCase();
        const lang = langOf[ext];
        if (!lang) {
          continue;
        }
        let st;
        try {
          st = fs.statSync(abs);
        } catch {
          continue;
        }
        if (!st.size || st.size > limits.maxFileBytes) {
          continue;
        }
        files.push({ rel: path.relative(root, abs).split(path.sep).join('/'), abs, lang });
      }
    };
    walk(base, 0);
    if (!files.length) {
      return empty;
    }

    const symbolFiles = [];
    for (const f of files) {
      let text = '';
      try {
        text = fs.readFileSync(f.abs, 'utf8');
      } catch {
        continue;
      }
      const symbols = projectMetadataService._internal._extractSymbols(text, f.lang, maxSymbols);
      if (symbols && symbols.length) {
        symbolFiles.push({ rel: f.rel, lang: f.lang, symbols });
      }
    }

    const ctx = {
      projectName: path.basename(root) || 'project',
      det: { entryPoints: [] },
      // A scoped map's value is the symbol blocks; listing every file again
      // would consume the whole budget before the first block. Keep a one-line
      // directory summary instead.
      tree: `- \`${scope}/\` (${files.length} 个源文件)`,
      symbolFiles,
    };
    const rendered = repoMapRenderer.renderRepoMap(ctx, {
      tokenBudget: _resolveTokenBudget(opts.tokenBudget),
      focus: opts.focus,
    });
    return { ...rendered, cached: false };
  } catch {
    return empty;
  }
}

module.exports = {
  buildRepoMap,
  buildScopedRepoMap,
  // Exposed for tests/reuse.
  _internal: {
    _cacheDir,
    _cacheFile,
    _readCache,
    _writeCache,
    _resolveTokenBudget,
    CACHE_SUBDIR,
  },
};
