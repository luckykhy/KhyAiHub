'use strict';

/**
 * profilePack.js — generic project-dossier kernel.
 *
 * The project keeps a human-authored, machine-readable dossier at
 * `core/works/record/ai/PROFILE.yaml`. This module is the single reader/renderer:
 * it turns that pack into the compact, stable system-prompt section that gives
 * the agent a project-level view (layers, modules, entry points, task routing,
 * red lines, gates, docs pointers).
 *
 * Design contracts:
 *   - Pack is a VIEW, not a second source of truth: file/symbol truth stays in
 *     MAP.md / CONTEXT.yaml, red-line semantics stay in CLAUDE.md §1.
 *   - Deterministic and fail-soft: no model, no network, never throws; a
 *     missing/corrupt pack returns { ok:false } so the caller can degrade to a
 *     byte-identical prompt.
 *   - Stable cache key: only pack mtime/size, version tracks and git HEAD are
 *     folded in — never the user message, task text, dirty state or clock.
 *
 * Domain: D2 (project domain). Depends only on D2/D3 + Node stdlib.
 *
 * @module services/domain/project/projectProfile/profilePack
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { PROJECT_PROFILE, readVersionTracks } = require('./index.js');

const PACK_REL = path.join('core', 'works', 'record', 'ai', 'PROFILE.yaml');
const RENDERER_VERSION = 'khy-profile-pack/1';
const DEFAULT_MAX_CHARS = 6000;

/** Read a UTF-8 file, returning '' on any failure (fail-soft). */
function _readSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

/** `mtimeMs:size` signature for a file; `0:0` when absent. */
function _statSig(file) {
  try {
    const st = fs.statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '0:0';
  }
}

/** Resolve the pack path for a repo root. */
function packPath(repoRoot) {
  return path.join(repoRoot || process.cwd(), PACK_REL);
}

/** Lazy js-yaml (already a backend dependency) so a missing module degrades. */
function _yaml() {
  // eslint-disable-next-line global-require
  return require('js-yaml');
}

/**
 * Load and parse the project dossier.
 *
 * @param {string} repoRoot
 * @returns {{ok:true, pack:object, file:string, text:string} | {ok:false, reason:string, file?:string, error?:string}}
 */
function loadProfilePack(repoRoot) {
  const file = packPath(repoRoot);
  const text = _readSafe(file);
  if (!text.trim()) {
    return { ok: false, reason: 'missing', file };
  }
  try {
    const lib = _yaml();
    const doc = typeof lib.safeLoad === 'function' ? lib.safeLoad(text) : lib.load(text);
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
      return { ok: false, reason: 'not-a-mapping', file };
    }
    const schema = String(doc.schema || '');
    if (schema && !schema.startsWith('khy.project-profile/')) {
      return { ok: false, reason: 'schema-mismatch', file };
    }
    return { ok: true, pack: doc, file, text };
  } catch (err) {
    return { ok: false, reason: 'parse-error', file, error: err && err.message };
  }
}

/** Normalize a repo-relative path for display: forward slashes, no leading `./`. */
function _rel(p) {
  return String(p || '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/** True when a repo-relative path exists on disk. */
function _exists(repoRoot, rel) {
  try {
    return fs.existsSync(path.join(repoRoot, _rel(rel)));
  } catch {
    return false;
  }
}

/** Extract a rule id (`R1 分支纪律` → `R1`, `B3 外科手术式改动` → `B3`). */
function _redLineId(id) {
  const m = String(id || '').match(/^([A-Z]\d+)/);
  return m ? m[1] : String(id || '');
}

/** Normalize a gate command (strip trailing `# comment`). */
function _gateCore(cmd) {
  return String(cmd || '')
    .split('#')[0]
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Validate the dossier against the repo. Shared by the S1 drift guard and tests.
 * Advisory by design: returns findings, never throws.
 *
 * @param {object} pack
 * @param {string} repoRoot
 * @returns {{ok:boolean, findings:Array<{kind:string, detail:string}>}}
 */
function validateProfilePack(pack, repoRoot) {
  const findings = [];
  const add = (kind, detail) => findings.push({ kind, detail });
  const root = repoRoot || process.cwd();
  if (!pack || typeof pack !== 'object') {
    return { ok: false, findings: [{ kind: 'pack-missing', detail: 'PROFILE.yaml not loaded' }] };
  }

  const schema = String(pack.schema || '');
  if (!schema.startsWith('khy.project-profile/')) {
    add('schema', `unexpected schema: ${schema || '(empty)'}`);
  }

  const checkPath = (group, entry, rel) => {
    const r = _rel(rel);
    if (!r) {
      add('path-empty', `${group}: empty path`);
      return;
    }
    if (!_exists(root, r)) {
      add('path-missing', `${group}: ${r}`);
    }
    return entry;
  };

  for (const l of Array.isArray(pack.layers) ? pack.layers : []) {
    checkPath('layers', l, l && l.path);
  }
  for (const m of Array.isArray(pack.modules) ? pack.modules : []) {
    checkPath('modules', m, m && m.path);
  }
  for (const e of Array.isArray(pack.entry_points) ? pack.entry_points : []) {
    checkPath('entry_points', e, e && e.path);
  }
  for (const d of Array.isArray(pack.docs_index) ? pack.docs_index : []) {
    checkPath('docs_index', d, d && d.path);
  }

  // Red lines must be a subset of the code-level profile ids (single source).
  const knownRed = new Set((PROJECT_PROFILE.redLines || []).map(([id]) => _redLineId(id)));
  for (const id of (pack.governance && pack.governance.red_lines) || []) {
    if (!knownRed.has(String(id))) {
      add('red-line-unknown', String(id));
    }
  }

  // Every gate string must appear in CLAUDE.md §三 (whitespace-normalized).
  const charter = _readSafe(path.join(root, 'CLAUDE.md')).replace(/\s+/g, ' ');
  for (const gate of (pack.governance && pack.governance.gates) || []) {
    const core = _gateCore(gate).replace(/\s+/g, ' ');
    if (core && !charter.includes(core)) {
      add('gate-missing', core);
    }
  }

  return { ok: findings.length === 0, findings };
}

/** Render a `- ` list, or '' when empty. */
function _renderList(items, render) {
  const lines = (items || []).map(render).filter(Boolean);
  return lines.length ? lines.join('\n') : '';
}

/**
 * Render the dossier as a compact system-prompt section, preferring stable,
 * high-value blocks. Truncation is deterministic: task-index tail, then docs,
 * then module/entry tails, then gate tails.
 *
 * @param {object} pack
 * @param {{maxChars?:number}} [opts]
 * @returns {string}
 */
function renderProfilePack(pack, opts = {}) {
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : DEFAULT_MAX_CHARS;
  const p = pack || {};
  const identity = p.identity || {};
  const staticProfile = PROJECT_PROFILE;

  const name = identity.name || staticProfile.name;
  const kind = identity.kind || staticProfile.kind;
  const oneliner = identity.oneliner || staticProfile.oneLiner;
  const distribution = identity.distribution || staticProfile.distribution;

  const blocks = [];
  const push = (key, priority, lines) => {
    if (lines && lines.length) {
      blocks.push({ key, priority, lines: lines.slice() });
    }
  };

  push('identity', 0, [
    `【项目画像：${name}】`,
    `${name} 是一个 ${kind}，经 ${distribution}${oneliner ? `。${oneliner}` : ''}`,
    '你此刻在协助维护这个项目本身；先建立整体视图，再动手。',
  ]);

  const authority = p.authority || {};
  push('authority', 0, [
    '权威文件（冲突时以它们为准）：',
    ...Object.entries(authority)
      .filter(([, v]) => v)
      .map(([k, v]) => `  ${k}: ${_rel(v)}`),
  ]);

  push(
    'layers',
    0,
    p.layers && p.layers.length
      ? [
          '分层（依赖只能向下；跨层改动先确认 allowed 方向）：',
          ...p.layers.map((l) => {
            const deps =
              Array.isArray(l.may_depend_on) && l.may_depend_on.length
                ? `（可依赖 ${l.may_depend_on.join(', ')}）`
                : '';
            return `  ${String(l.id || '').padEnd(3)} ${_rel(l.path)} — ${l.responsibility || ''}${deps}`;
          }),
        ]
      : []
  );

  push(
    'modules',
    1,
    p.modules && p.modules.length
      ? ['模块：', ...p.modules.map((m) => `  ${_rel(m.path)} — ${m.role || ''}`)]
      : []
  );

  push(
    'entry_points',
    1,
    p.entry_points && p.entry_points.length
      ? [
          '关键入口：',
          ...p.entry_points.map((e) => {
            const sym = e.symbol ? ` (${e.symbol})` : '';
            const note = e.note ? ` — ${e.note}` : '';
            return `  ${e.name || '?'} → ${_rel(e.path)}${sym}${note}`;
          }),
        ]
      : []
  );

  push(
    'task_index',
    2,
    p.task_index && p.task_index.length
      ? [
          '任务 → 先看这里：',
          ...p.task_index.map((t) => {
            const look = Array.isArray(t.look) ? t.look.map(_rel).join(', ') : _rel(t.look);
            const also = Array.isArray(t.also) && t.also.length ? `；还要看：${t.also.join('、')}` : '';
            return `  ${t.task || '?'} → ${look}${also}`;
          }),
        ]
      : []
  );

  const redIds = new Set(((p.governance && p.governance.red_lines) || []).map(String));
  const redLines = (staticProfile.redLines || []).filter(([id]) => redIds.has(_redLineId(id)));
  push(
    'red_lines',
    0,
    redLines.length
      ? ['红线（任一破线 = 立即停手，须用户明确点头）：', ...redLines.map(([id, rule]) => `  ${id} — ${rule}`)]
      : []
  );

  const behaviorIds = new Set(((p.governance && p.governance.behavior) || []).map(String));
  const behavior = (staticProfile.behaviorRules || []).filter(([id]) => behaviorIds.has(_redLineId(id)));
  push(
    'behavior',
    0,
    behavior.length
      ? ['行为准则：', ...behavior.map(([id, rule]) => `  ${id} — ${rule}`)]
      : []
  );

  push(
    'gates',
    1,
    p.governance && Array.isArray(p.governance.gates) && p.governance.gates.length
      ? ['门禁（改完必跑，任一红即未完成）：', ...p.governance.gates.map((g) => `  ${g}`)]
      : []
  );

  push(
    'docs_index',
    2,
    p.docs_index && p.docs_index.length
      ? ['文档索引（按需再读，不要全量扫）：', ...p.docs_index.map((d) => `  ${d.topic || '?'}: ${_rel(d.path)}`)]
      : []
  );

  const footer = '这是索引/摘要，细则以 CLAUDE.md / AGENTS.md 为准。完整画像: core/works/record/ai/PROFILE.yaml';

  // Deterministic tail-drop: lower-priority blocks lose their tail first.
  const dropOrder = ['task_index', 'docs_index', 'modules', 'entry_points', 'gates'];
  const render = () => [...blocks.flatMap((b) => b.lines), '', footer].join('\n');
  let text = render();
  for (const key of dropOrder) {
    while (text.length > maxChars) {
      const block = blocks.find((b) => b.key === key);
      if (!block || block.lines.length <= 1) {
        break;
      }
      block.lines.pop();
      text = render();
    }
    if (text.length <= maxChars) {
      break;
    }
  }
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 1))}…`;
  }
  return text;
}

/** Read git HEAD/branch without spawning (fail-soft). */
function _gitStamp(repoRoot) {
  try {
    const dotGit = path.join(repoRoot || process.cwd(), '.git');
    let gitDir = dotGit;
    const st = fs.statSync(dotGit);
    if (st.isFile()) {
      const raw = _readSafe(dotGit).trim();
      const m = raw.match(/^gitdir:\s*(.+)$/i);
      if (m) {
        gitDir = path.resolve(path.dirname(dotGit), m[1].trim());
      }
    }
    const head = _readSafe(path.join(gitDir, 'HEAD')).trim();
    if (/^ref:\s*/.test(head)) {
      const ref = head.replace(/^ref:\s*/, '').trim();
      const sha = _readSafe(path.join(gitDir, ref)).trim();
      return `${ref}:${sha}`;
    }
    return head;
  } catch {
    return '';
  }
}

/**
 * Stable cache key for the `project_profile` section. Only stable inputs:
 * pack mtime/size, version tracks, git HEAD and the renderer version.
 *
 * @param {string} repoRoot
 * @returns {string}
 */
function profilePackStamp(repoRoot) {
  try {
    const root = repoRoot || process.cwd();
    const tracks = readVersionTracks(root)
      .map((t) => `${t.track}=${t.version}`)
      .join(',');
    const material = [
      RENDERER_VERSION,
      _statSig(packPath(root)),
      _statSig(path.join(root, 'CLAUDE.md')),
      tracks,
      _gitStamp(root),
    ].join('|');
    return crypto.createHash('sha1').update(material).digest('hex').slice(0, 16);
  } catch {
    return 'none';
  }
}

/**
 * Dossier budget by model window: small-context models get a shorter card so
 * the map never crowds out the task itself.
 * @param {number} [contextWindowTokens]
 * @returns {number}
 */
function maxCharsFor(contextWindowTokens) {
  const w = Number(contextWindowTokens);
  if (!Number.isFinite(w) || w <= 0) {
    return DEFAULT_MAX_CHARS;
  }
  if (w < 16000) {
    return 1500;
  }
  if (w < 64000) {
    return 3000;
  }
  return DEFAULT_MAX_CHARS;
}

/**
 * Render the dossier as a system-prompt section (null when absent).
 * Kept here so `constants/prompts.js` (a god file under the R2b ratchet) only
 * needs a one-line spread instead of new functions.
 *
 * @param {string} cwd
 * @param {number} [contextWindowTokens]
 * @returns {string|null}
 */
function getProjectProfileSection(cwd, contextWindowTokens) {
  try {
    const loaded = loadProfilePack(cwd || process.cwd());
    if (!loaded.ok) {
      return null;
    }
    return renderProfilePack(loaded.pack, { maxChars: maxCharsFor(contextWindowTokens) });
  } catch {
    return null;
  }
}

/**
 * Section descriptors for `getSystemPrompt`'s dynamicSections array.
 * Lazy-requires the D3 section wrapper so this D2 module stays loadable alone.
 *
 * @param {string} cwd
 * @param {number} [contextWindowTokens]
 * @returns {Array<object>}
 */
function profileSectionDescriptors(cwd, contextWindowTokens) {
  try {
    // eslint-disable-next-line global-require
    const { systemPromptSection } = require('../../../../constants/systemPromptSections');
    return [
      systemPromptSection(
        'project_profile',
        () => getProjectProfileSection(cwd, contextWindowTokens),
        () => profilePackStamp(cwd)
      ),
    ];
  } catch {
    return [];
  }
}

module.exports = {
  PACK_REL,
  RENDERER_VERSION,
  DEFAULT_MAX_CHARS,
  packPath,
  loadProfilePack,
  validateProfilePack,
  renderProfilePack,
  profilePackStamp,
  getProjectProfileSection,
  profileSectionDescriptors,
  maxCharsFor,
  _internal: {
    _readSafe,
    _statSig,
    _rel,
    _redLineId,
    _gateCore,
    _gitStamp,
  },
};
