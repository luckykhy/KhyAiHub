'use strict';

/**
 * CodebaseMapTool — AI tool for generating a compact codebase map.
 *
 * Solves the "analyze large project" problem: instead of dumping all code into
 * context (which overflows), this tool generates a lightweight structural map
 * (~200-500 tokens) that tells the AI WHERE to look for details.
 *
 * The AI can then use Read/Glob/Grep tools to explore specific files on demand.
 *
 * Output includes:
 * - Project type (node/python/rust/go/java)
 * - Entry points (main files, manifest mains)
 * - Dependencies (from package.json, pyproject.toml, etc.)
 * - Directory tree (depth-limited, node-count-limited)
 * - File type statistics
 * - Git branch info
 * - Test directories
 * - Config files
 *
 * Design principle: NEVER reads file contents — only directory listings and
 * manifest metadata. This keeps the output small while giving the AI enough
 * information to know where to dig deeper.
 *
 * @module tools/CodebaseMapTool
 */

const fs = require('fs');
const path = require('path');

const { BaseTool } = require('../_baseTool');

// Lazy-load the shared service (same one used by the CLI `project map` command)
let _mapService = null;
function _getMapService() {
  if (!_mapService) {
    _mapService = require('../../services/projectAnalysis/projectMapService');
  }
  return _mapService;
}

// Gate: KHY_CODEBASE_MAP_TOOL (default on)
function _gateEnabled(env = process.env) {
  try {
    const flagRegistry = require('../../services/flagRegistry');
    return flagRegistry.isFlagEnabled('KHY_CODEBASE_MAP_TOOL', env);
  } catch {
    const raw = env && env.KHY_CODEBASE_MAP_TOOL;
    if (raw === undefined || raw === null) {
      return true;
    }
    return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
  }
}

// Simple in-memory cache for repeated calls within a session
const _cache = new Map();
const CACHE_TTL_MS = 30000; // 30 seconds

function _getCached(key) {
  const entry = _cache.get(key);
  if (entry && Date.now() - entry.ts < CACHE_TTL_MS) {
    return entry.value;
  }
  _cache.delete(key);
  return null;
}

function _setCached(key, value) {
  _cache.set(key, { value, ts: Date.now() });
  // Simple cleanup: if cache gets too large, clear it
  if (_cache.size > 100) {
    _cache.clear();
  }
}

// ── Project-dossier modes (symbols / docs / impact) ────────────────────────
// Deterministic, zero-model additions. `symbols` reuses the unwired repoMap
// engine (fingerprint cache + token budget); `docs` returns pointers only;
// `impact` is advisory (layers / rules / gates / docs), never blocking.

const PAGE_LINES = 400;

function _repoMap() {
  return require('../../services/domain/build/repoMap');
}

function _readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function _normRel(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

function _globToRe(glob) {
  const g = _normRel(glob).toLowerCase();
  if (!g || !g.includes('*')) {
    return null;
  }
  const parts = g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`);
}

function _scopeTokenMatches(token, file) {
  const t = _normRel(token).toLowerCase();
  if (!t || t === '**' || t === '**/*') {
    return true;
  }
  const f = _normRel(file).toLowerCase();
  const re = _globToRe(t);
  if (re) {
    return re.test(f);
  }
  return f === t || f.startsWith(t.endsWith('/') ? t : `${t}/`);
}

function _ruleScopeMatches(scopeStr, files) {
  const tokens = String(scopeStr || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return files.some((f) => tokens.some((t) => _scopeTokenMatches(t, f)));
}

/** Documentation pointer search: headings + index rows + rule registry. */
function _searchDocs(root, query) {
  const q = String(query || '')
    .trim()
    .toLowerCase();
  const results = [];
  const push = (kind, topic, rel, line, summary) =>
    results.push({ kind, topic, path: rel, line, summary: summary || '' });

  const rgRel = 'core/works/record/ai/READING-GUIDE.md';
  _readText(path.join(root, rgRel))
    .split(/\r?\n/)
    .forEach((line, i) => {
      const m = line.match(/^(#{2,3})\s+(.+)$/);
      if (!m) {
        return;
      }
      const topic = m[2].trim();
      if (!q || topic.toLowerCase().includes(q)) {
        push('guide', topic, rgRel, i + 1);
      }
    });

  const idxRel = 'docs/03_DESIGN_设计/00_INDEX_设计-分类索引.md';
  _readText(path.join(root, idxRel))
    .split(/\r?\n/)
    .forEach((line, i) => {
      if (!/^\s*[-*]\s+|\[[A-Z]/.test(line)) {
        return;
      }
      if (q && !line.toLowerCase().includes(q)) {
        return;
      }
      const id = (line.match(/\[([A-Z]+-[A-Z]+-\d+)\]/) || [])[1] || '';
      const title = line
        .replace(/^\s*[-*]\s+/, '')
        .replace(/\[[^\]]*\]\s*/, '')
        .slice(0, 120);
      push('doc', id || title, idxRel, i + 1, title);
    });

  try {
    const reg = JSON.parse(_readText(path.join(root, 'docs/10_规范/registry/RULES-REGISTRY.json')));
    for (const r of (reg && reg.rules) || []) {
      const hay = `${r.id} ${r.name || ''} ${r.scope || ''}`.toLowerCase();
      if (q && !hay.includes(q)) {
        continue;
      }
      push('rule', r.id, r.ssot || '', 0, `${r.name || ''}${r.gate ? ` [gate=${r.gate}]` : ''}`);
    }
  } catch {
    /* registry optional */
  }

  return results.slice(0, 20);
}

/** Longest-prefix layer lookup against the display map. */
function _layerOf(file, layerMap) {
  const f = _normRel(file).toLowerCase();
  let best = '';
  for (const key of Object.keys(layerMap || {})) {
    const k = key.toLowerCase();
    if ((f === k || f.startsWith(`${k}/`)) && k.length > best.length) {
      best = key;
    }
  }
  return best ? layerMap[best] : '(未登记层)';
}

// ── Reverse dependencies (advisory impact, DESIGN-ARCH-050 importGraph) ────
// "Who imports the files I'm about to change?" Bounded scan of the changed
// file's top-level segments; deterministic order; fail-soft. Advisory only.
const REVERSE_MAX_FILES = 1500;
const REVERSE_SKIP_DIRS = new Set([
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
  'vendor',
]);
const REVERSE_SOURCE_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|py|pyi)$/i;

function _collectScanRoots(root, files) {
  // Nearest-first: a changed file's own directory, then each ancestor. Importers
  // usually live beside the target; walking breadth-first from the repo root
  // burns the cap before reaching them.
  const dirs = [];
  const seen = new Set();
  const push = (abs) => {
    if (abs && !seen.has(abs)) {
      seen.add(abs);
      dirs.push(abs);
    }
  };
  for (const rel of files) {
    let dir = path.dirname(path.join(root, _normRel(rel)));
    while (dir && dir !== root && dir.startsWith(root)) {
      push(dir);
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return dirs;
}

function _walkSourceFiles(roots, maxFiles) {
  const out = [];
  const seen = new Set();
  const walk = (dir) => {
    if (out.length >= maxFiles || seen.has(dir)) {
      return;
    }
    seen.add(dir);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (out.length >= maxFiles) {
        return;
      }
      if (ent.name.startsWith('.') || REVERSE_SKIP_DIRS.has(ent.name)) {
        continue;
      }
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        walk(abs);
      } else if (REVERSE_SOURCE_RE.test(ent.name) && !seen.has(abs)) {
        seen.add(abs);
        out.push(abs);
      }
    }
  };
  for (const r of roots) {
    walk(r);
  }
  return out;
}

/**
 * @param {string} root
 * @param {string[]} files repo-relative changed files
 * @returns {{importers:Object<string,string[]>, scanned:number, truncated:boolean}}
 */
function _reverseDependencies(root, files) {
  const changed = new Set(files.map(_normRel).filter(Boolean));
  const importers = {};
  for (const f of changed) {
    importers[f] = [];
  }
  if (!changed.size) {
    return { importers, scanned: 0, truncated: false };
  }
  let importGraph;
  let resolveImport;
  try {
    importGraph = require('../../services/domain/project/projectCoherence/importGraph');
    ({ resolveImport } = require('../../services/domain/project/projectCoherence/resolver'));
  } catch {
    return { importers, scanned: 0, truncated: false };
  }

  const candidates = _walkSourceFiles(_collectScanRoots(root, files), REVERSE_MAX_FILES);
  let scanned = 0;
  for (const abs of candidates) {
    const rel = path.relative(root, abs).split(path.sep).join('/');
    let src;
    try {
      src = fs.readFileSync(abs, 'utf8');
    } catch {
      continue;
    }
    scanned += 1;
    let parsed;
    try {
      parsed = importGraph.parseFile(abs, src);
    } catch {
      continue;
    }
    if (!parsed || !parsed.lang) {
      continue;
    }
    for (const imp of parsed.imports || []) {
      let res;
      try {
        res = resolveImport(imp.spec, abs, parsed.lang, {});
      } catch {
        continue;
      }
      if (!res || !res.local || !res.resolved) {
        continue;
      }
      const targetRel = path.relative(root, path.resolve(res.resolved)).split(path.sep).join('/');
      if (targetRel === rel) {
        continue; // self-import is not an impact edge
      }
      if (changed.has(targetRel) && !importers[targetRel].includes(rel)) {
        importers[targetRel].push(rel);
      }
    }
  }
  for (const f of Object.keys(importers)) {
    importers[f].sort();
  }
  return { importers, scanned, truncated: candidates.length >= REVERSE_MAX_FILES };
}

/** Advisory impact surface: layers / modules / rules / gates / docs. */
function _impact(root, params) {
  const files = (Array.isArray(params.changes) ? params.changes : [])
    .map(_normRel)
    .filter(Boolean);
  let layerMap = {};
  try {
    layerMap = require('../../services/projectMetadataService')._internal.LAYER_MAP || {};
  } catch {
    layerMap = {};
  }

  const layers = [...new Set(files.map((f) => _layerOf(f, layerMap)))];
  const modules = [...new Set(files.map((f) => f.split('/').slice(0, 3).join('/')))];
  const crossLayerRisks = [];
  if (layers.length > 1) {
    crossLayerRisks.push(`跨层改动：${layers.join(' ↔ ')}；确认依赖方向与契约测试`);
  }
  if (
    files.some((f) => f.startsWith('core/runtime/node/')) &&
    files.some((f) => f.startsWith('core/delivery/'))
  ) {
    crossLayerRisks.push('L2 运行时与 L4/L5 交付面同时改动：检查反向依赖与样式引用登记');
  }

  let rules = [];
  try {
    const reg = JSON.parse(_readText(path.join(root, 'docs/10_规范/registry/RULES-REGISTRY.json')));
    rules = ((reg && reg.rules) || [])
      .filter((r) => _ruleScopeMatches(r.scope, files))
      .slice(0, 20)
      .map((r) => ({ id: r.id, name: r.name || '', gate: r.gate || '', ssot: r.ssot || '' }));
  } catch {
    rules = [];
  }

  let gates = [];
  let docsToUpdate = [];
  try {
    const pp = require('../../services/domain/project/projectProfile/profilePack');
    const loaded = pp.loadProfilePack(root);
    if (loaded.ok) {
      gates = [...(((loaded.pack.governance && loaded.pack.governance.gates) || []))];
      docsToUpdate = (loaded.pack.docs_index || []).map((d) => d.path);
    }
  } catch {
    /* dossier optional */
  }
  if (files.some((f) => /package\.json$|pyproject\.toml$/.test(f))) {
    docsToUpdate.push('CHANGELOG.md', 'docs/10_规范/registry/RULES-REGISTRY.json');
  }
  if (files.some((f) => f.startsWith('core/runtime/node/backend/src/tools/'))) {
    docsToUpdate.push('docs/10_规范/registry/ATOMIC-CAPABILITIES.json');
  }

  const reverse = _reverseDependencies(root, files);

  return {
    files,
    layers,
    modules,
    crossLayerRisks,
    requiredGates: [...new Set(gates)],
    docsToUpdate: [...new Set(docsToUpdate)],
    rules,
    reverseDependencies: reverse.importers,
    reverseDepsScanned: reverse.scanned,
    reverseDepsTruncated: reverse.truncated,
    description: String(params.description || ''),
  };
}

function _executeSymbols(root, params) {
  const scope = String(params.scope || '').trim();
  const scoped = Boolean(scope || params.focus);
  const repoMap = _repoMap();
  const map =
    scope && !scope.includes('*')
      ? repoMap.buildScopedRepoMap({
          cwd: root,
          scope,
          focus: params.focus || undefined,
          tokenBudget: Number(params.tokenBudget) || undefined,
        })
      : repoMap.buildRepoMap({
          cwd: root,
          tokenBudget: Number(params.tokenBudget) || undefined,
          forceRefresh: params.refresh === true,
          scope: params.scope || undefined,
          focus: params.focus || undefined,
          // A narrow module would otherwise fall outside the default 120-file
          // symbol sample; widen it for scoped calls (still bounded at 800).
          maxSymbolFiles: scoped ? 800 : undefined,
        });
  if (!map || !map.text) {
    return {
      success: false,
      error: 'empty map',
      hint: '确认 path 是仓库根且 scope 存在；符号文件可能超出单文件体积上限',
    };
  }
  const lines = map.text.split('\n');
  const cursor = Math.max(0, parseInt(params.cursor, 10) || 0);
  const page = lines.slice(cursor, cursor + PAGE_LINES);
  const next = cursor + PAGE_LINES < lines.length ? cursor + PAGE_LINES : null;
  return {
    success: true,
    mode: 'symbols',
    map: page.join('\n'),
    fileCount: map.fileCount,
    tokens: map.tokenCount,
    cached: Boolean(map.cached),
    truncated: Boolean(map.truncated) || next !== null,
    totalLines: lines.length,
    nextCursor: next,
    scope: params.scope || null,
    focus: params.focus || null,
    ...(scoped && map.fileCount === 0
      ? { hint: '该 scope 未命中已采样符号文件；改用更宽的 scope 或 focus 关键词' }
      : {}),
  };
}

class CodebaseMapTool extends BaseTool {
  static toolName = 'CodebaseMap';
  static category = 'analysis';
  static risk = 'safe';
  static aliases = ['codebase_map', 'project_map', 'map_project', 'map'];
  static searchHint =
    'codebase map project structure directory tree entry points dependencies architecture overview symbols impact';
  static alwaysLoad = false;
  // Deferred by default; the `codebase-map` intent cluster reveals it on
  // structure/architecture/impact phrasing (toolClusterActivation.js).
  static shouldDefer = true;

  isReadOnly() {
    return true;
  }
  isDestructive() {
    return false;
  }
  isConcurrencySafe() {
    return true;
  }

  prompt() {
    return [
      '- Generates a compact structural map of a codebase without reading file contents.',
      '- Use this when you need to understand the overall structure of a project before diving into details.',
      '- Returns: project type, entry points, dependencies, directory tree (depth-limited), file type stats, git info, test dirs, config files.',
      '- Output is ~200-500 tokens — small enough to fit in context even for large projects.',
      '- After getting the map, use Read/Glob/Grep tools to explore specific files on demand.',
      '- For listing a single directory with importance ranking, use ListDir.',
      '- For finding files by name pattern, use Glob.',
      '- Modes: "mini" (~100 tokens), "standard" (~300 tokens), "full" (~500 tokens).',
      '- Project-dossier modes: "symbols" (deterministic repo map with per-file symbols + token budget + pagination), "docs" (documentation/rule pointers by keyword), "impact" (advisory: layers, rules, gates and docs affected by a set of changed files).',
    ].join('\n');
  }

  get inputSchema() {
    return {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'The project root directory to map. If not specified, uses the current working directory. Example: "/path/to/project" or "."',
        },
        depth: {
          type: 'number',
          description:
            'Maximum directory tree depth (default: 3, max: 5). Deeper trees show more detail but use more tokens. Example: 2',
        },
        maxNodes: {
          type: 'number',
          description:
            'Maximum tree nodes to include (default: 80, max: 200). Higher values show more files but use more tokens. Example: 50',
        },
        mode: {
          type: 'string',
          description:
            'Map detail level: "mini" (~100 tokens, just entry points + top files), "standard" (~300 tokens, default), "full" (~500 tokens, deeper tree + more stats + git + tests + config); or "symbols" (deterministic repo map with per-file symbols), "docs" (documentation/rule pointers), "impact" (advisory affected layers/rules/gates). Example: "standard"',
          enum: ['mini', 'standard', 'full', 'symbols', 'docs', 'impact'],
        },
        scope: {
          type: 'string',
          description:
            'symbols mode: path prefix or simple glob to focus the map (e.g. "core/runtime/node/backend/src/services/tool"). Default: whole repo.',
        },
        focus: {
          type: 'string',
          description:
            'symbols/docs mode: keyword filter matched against file paths and symbol names.',
        },
        tokenBudget: {
          type: 'number',
          description:
            'symbols mode: token cap for the rendered map (default 4000; clamped 500–32000).',
        },
        refresh: {
          type: 'boolean',
          description: 'symbols mode: bypass the fingerprint cache and re-render.',
        },
        cursor: {
          type: 'number',
          description:
            'symbols mode: line offset for pagination (page size 400). Use nextCursor from a previous call.',
        },
        changes: {
          type: 'array',
          description:
            'impact mode: repo-relative files you intend to change (drives layers/rules/gates/docs).',
          items: { type: 'string' },
        },
        description: {
          type: 'string',
          description: 'impact mode: short change description (optional context).',
        },
      },
      required: [],
    };
  }

  getActivityDescription(input) {
    return `生成项目地图：${input.path || '.'}`;
  }

  async execute(params, _context) {
    try {
      const cwd = process.env.KHYQUANT_CWD || process.cwd();
      const targetPath = params.path ? path.resolve(cwd, params.path) : cwd;

      if (!fs.existsSync(targetPath)) {
        return { success: false, error: `Directory not found: ${targetPath}` };
      }

      let stat;
      try {
        stat = fs.statSync(targetPath);
      } catch {
        stat = null;
      }
      if (!stat || !stat.isDirectory()) {
        return { success: false, error: `Not a directory: ${targetPath}` };
      }

      const mode = (params && params.mode) || 'standard';
      if (mode === 'symbols') {
        return _executeSymbols(targetPath, params || {});
      }
      if (mode === 'docs') {
        return {
          success: true,
          mode: 'docs',
          query: params.focus || params.description || '',
          results: _searchDocs(targetPath, params.focus || params.description || ''),
        };
      }
      if (mode === 'impact') {
        return { success: true, mode: 'impact', ..._impact(targetPath, params || {}) };
      }

      const mapService = _getMapService();

      // Check cache for standard/full mode (not for custom paths)
      const cacheKey = `${targetPath}:${mode}:${params.depth || ''}:${params.maxNodes || ''}`;
      const cached = _getCached(cacheKey);
      if (cached && !params.path) {
        return { ...cached, cached: true };
      }

      let map;
      if (mode === 'mini') {
        map = mapService.generateMiniMap(targetPath);
      } else {
        const depthMap = { standard: 3, full: 5 };
        const nodesMap = { standard: 80, full: 200 };
        const depth = parseInt(params.depth, 10);
        const maxNodes = parseInt(params.maxNodes, 10);
        map = mapService.generateProjectMap(targetPath, {
          maxDepth: Number.isFinite(depth) ? Math.min(5, depth) : depthMap[mode],
          maxNodes: Number.isFinite(maxNodes) ? Math.min(200, maxNodes) : nodesMap[mode],
          includeManifest: true,
          includeTree: true,
          includeStats: mode === 'full',
          includeReadme: mode !== 'mini',
          includeGit: mode === 'full',
          includeTests: mode === 'full',
          includeConfig: mode === 'full',
        });
      }

      const result = {
        success: true,
        map,
        path: targetPath,
        mode,
        lines: map.split('\n').length,
        tokens: Math.ceil(map.length / 3), // Rough estimate: ~3 chars/token
      };

      // Cache the result
      if (!params.path) {
        _setCached(cacheKey, result);
      }

      return result;
    } catch (err) {
      return { success: false, error: err.message };
    }
  }
}

// Gate: disabled → export benign non-tool object, auto-discovery skips it
if (!_gateEnabled(process.env)) {
  module.exports = { _khyCodebaseMapDisabled: true };
} else {
  module.exports = new CodebaseMapTool();
  module.exports.CodebaseMapTool = CodebaseMapTool;
}
