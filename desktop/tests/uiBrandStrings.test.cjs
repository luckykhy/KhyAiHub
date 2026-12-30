'use strict';

// uiBrandStrings.test.cjs — P2-9 contract: one brand string source.
//
// Issue: the same screen showed three spellings of the product name —
// 'Khy OS' (pet card), 'KhyOS' (composer placeholder), 'khyos-desktop'
// (workspace/package name) — plus a 'ZCode' notification title leaking from
// the host/runtime side.
//
// Contract enforced here (pure source scan, no DOM):
//   1. src/shared/brand.ts exists and is the single source of truth
//      (export const APP_BRAND_NAME = 'Khy OS'). Phase 2A moved it there
//      from src/renderer/shared/brand.ts because src/shared/ is this app's
//      cross-process layer — the renderer and the main/host processes both
//      import from it (cf. shared/commandGroup.ts, shared/fileAssociation.ts);
//   2. the phase-2A compat shim src/renderer/shared/brand.ts is GONE: the
//      closeout phase repointed its last importer (KhyPet.tsx) at the truth
//      and deleted it, so a resurrected shim is pinned as a regression;
//   3. the phase-1 owned file KhyPet.tsx takes its brand fallback from that
//      constant directly ('../../../shared/brand', three levels up from
//      components/pet/) and hand-writes no brand literal itself;
//   4. across src/renderer/**/*.{ts,tsx} (comments stripped) and across the
//      VALUES of src/renderer/i18n/zh-CN.json, every user-visible
//      'Khy OS'/'KhyOS' literal must appear in the PENDING lists below —
//      and those lists must contain no stale entries. The check is
//      bidirectional: a new hand-written literal fails the test, and a
//      closed entry left in a list fails it too, so the lists can only
//      shrink as phases route literals through brand.ts. Phase 2A emptied
//      the app-name and i18n lists: the renderer + i18n sweep is complete;
//   5. 'ZCode' literals are pinned the same way: the only allowed one is the
//      plugin-marketplace ecosystem label (external ecosystem name, kept by
//      design — it must never impersonate this product's name).
//
// Out of scope for this phase, by design:
//   · main/host error strings ('请重启 KhyOS Desktop 后重试' etc.) live in
//     the other processes and belong to the concurrent phase-2B sweep;
//   · i18n values write 'Khy OS' literally because the data layer cannot
//     import the constant — a documented, accepted exception;
//   · technical identifiers (khyos-desktop, KHYOS_* env names, __KHYOS__,
//     'KhyOS Desktop' productName in package.json, agentbus displayName,
//     html titles under src/renderer/assets/) are intentionally not routed
//     through brand.ts — paths, builds, packaging, protocol handshakes and
//     copyright-evidence screenshots depend on them.
//
// runner discipline (same as uiSidebarTitleTooltip.test.cjs): node:test in
// tests/ so jest.config.js keeps this file out of the jest run; never use
// bare describe/test/expect here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RENDERER_DIR = path.join(__dirname, '..', 'src', 'renderer');
const SRC_DIR = path.join(__dirname, '..', 'src');
// Truth: src/shared/ is the cross-process layer — renderer and main/host
// both import from here, so the brand name has exactly one home.
const BRAND_PATH = path.join(SRC_DIR, 'shared', 'brand.ts');
// The phase-2A compat shim used to sit here; the closeout phase deleted it
// after repointing KhyPet.tsx at the truth. Kept as a path so the test
// below can pin its absence — a resurrected shim is a regression.
const BRAND_SHIM_PATH = path.join(RENDERER_DIR, 'shared', 'brand.ts');
const I18N_PATH = path.join(RENDERER_DIR, 'i18n', 'zh-CN.json');
const KHY_PET_PATH = path.join(RENDERER_DIR, 'components', 'pet', 'KhyPet.tsx');

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (/\.tsx?$/.test(entry.name)) out.push(full);
  }
  return out;
}

// Blank out comments while preserving byte offsets (and therefore line
// numbers): every non-newline character inside a comment becomes a space.
// A '//' inside a string literal (e.g. a URL) is over-stripped, which is
// harmless here — no brand literal lives inside a URL.
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (m) => m.replace(/[^\r\n]/g, ' '));
}

function lineOf(code, index) {
  return code.slice(0, index).split(/\r?\n/).length;
}

// No SKIP_RELATIVE anymore: the truth lives outside RENDERER_DIR (it is not
// walked) and the renderer-side shim is deleted — so scanning every
// renderer file is both non-circular and stricter.
function collectHits(files, pattern) {
  const hits = new Map(); // 'relative/path.tsx:LINE' -> occurrence count
  for (const file of files) {
    const rel = path.relative(RENDERER_DIR, file).split(path.sep).join('/');
    const code = stripComments(fs.readFileSync(file, 'utf-8'));
    const re = new RegExp(pattern.source, 'g');
    let m;
    while ((m = re.exec(code)) !== null) {
      const key = `${rel}:${lineOf(code, m.index)}`;
      hits.set(key, (hits.get(key) || 0) + 1);
    }
  }
  return hits;
}

// i18n values are data, not code: JSON has no comments, and the keys never
// carry the brand spelling — so scanning each line's value portion (after
// the key's colon) is equivalent to scanning values only, and stays correct
// even if a future key ever contains the string (keys are excluded
// structurally, not by a blocklist).
function collectI18nHits(file) {
  const hits = new Map(); // 'i18n/zh-CN.json:LINE' -> occurrence count
  const rel = path.relative(RENDERER_DIR, file).split(path.sep).join('/');
  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/);
  lines.forEach((line, i) => {
    const colon = line.indexOf(':');
    const valuePart = colon === -1 ? line : line.slice(colon + 1);
    // The no-space spelling only: 'Khy OS' is the target spelling, and a
    // 'KhyOS' inside a value is exactly the historical copy being swept.
    const re = /KhyOS/g;
    let m;
    while ((m = re.exec(valuePart)) !== null) {
      const key = `${rel}:${i + 1}`;
      hits.set(key, (hits.get(key) || 0) + 1);
    }
  });
  return hits;
}

const APP_NAME_PATTERN = /Khy ?OS/g;

// PENDING_APP_NAME — EMPTY as of phase 2A: every user-visible app-name
// literal in renderer code now comes from APP_BRAND_NAME (imported from
// '../../../shared/brand'). A future hand-written literal lands here only
// with an explicit, reviewed reason.
const PENDING_APP_NAME = {};

// PENDING_ZCODE — the single allowed 'ZCode' literal in renderer code: the
// plugin marketplace's ecosystem-group label. It names an external
// ecosystem (kept by design), never this product. Line number accounts for
// the brand import phase 2A added above it.
const PENDING_ZCODE = {
  'components/settings/PluginMarketplace.tsx:189': 1, // [ECO] { eco: 'zcode', label: 'ZCode' } ecosystem group
};

// PENDING_I18N_APP_NAME — 'KhyOS' spellings still hand-written in i18n
// VALUES (zh-CN.json). Phase 2A swept all 85 value occurrences to 'Khy OS'
// (the data layer cannot import the constant — documented exception).
// Technical identifiers never live in user-visible copy; if one ever appears
// in a value it must be listed here with its reason.
const PENDING_I18N_APP_NAME = {};

function assertBidirectional(found, pending, what) {
  const unexpected = [];
  for (const [key, count] of found) {
    if (pending[key] !== count) {
      unexpected.push(`${key} (x${count}${pending[key] ? `, listed x${pending[key]}` : ', NOT listed'})`);
    }
  }
  const stale = [];
  for (const key of Object.keys(pending)) {
    if (!found.has(key)) stale.push(key);
  }
  assert.deepEqual(unexpected, [], `${what}: unlisted or drifted literals — route them through brand.ts or update the list:\n  ${unexpected.join('\n  ')}`);
  assert.deepEqual(stale, [], `${what}: stale PENDING entries — the literal is gone, delete the entry:\n  ${stale.join('\n  ')}`);
}

const rendererFiles = walk(RENDERER_DIR);

test('src/shared/brand.ts is the single source of truth for the app name', () => {
  assert.ok(fs.existsSync(BRAND_PATH), 'missing src/shared/brand.ts');
  const src = fs.readFileSync(BRAND_PATH, 'utf-8');
  assert.match(src, /export const APP_BRAND_NAME = 'Khy OS'/, "brand.ts must export APP_BRAND_NAME = 'Khy OS'");
});

test('the renderer brand shim stays deleted', () => {
  // The closeout phase repointed KhyPet.tsx at '../../../shared/brand' and
  // deleted src/renderer/shared/brand.ts: every renderer importer now
  // resolves the truth directly. A resurrected shim would be a second
  // brand module, so its absence is pinned here.
  assert.ok(!fs.existsSync(BRAND_SHIM_PATH), 'src/renderer/shared/brand.ts must stay deleted — no compat shim, one brand truth only');
});

test('KhyPet takes its brand fallback from the brand truth', () => {
  const src = fs.readFileSync(KHY_PET_PATH, 'utf-8');
  // KhyPet.tsx lives at src/renderer/components/pet/, so three levels up
  // reaches src/shared/brand.ts — the single truth, imported directly (the
  // phase-2A compat shim is deleted; see the test above).
  assert.match(src, /import \{ APP_BRAND_NAME \} from '\.\.\/\.\.\/\.\.\/shared\/brand'/, 'KhyPet must import APP_BRAND_NAME from src/shared/brand.ts');
  assert.match(src, /character\?\.name \?\? APP_BRAND_NAME/, 'KhyPet aria-label fallback must use APP_BRAND_NAME');
  // The owned file itself must no longer hand-write any brand literal.
  const hits = collectHits([KHY_PET_PATH], APP_NAME_PATTERN);
  assert.equal(hits.size, 0, `KhyPet still hand-writes a brand literal: ${[...hits.keys()].join(', ')}`);
});

test('renderer app-name literals match the PENDING list exactly', () => {
  const found = collectHits(rendererFiles, APP_NAME_PATTERN);
  assertBidirectional(found, PENDING_APP_NAME, 'app-name literal');
});

test('renderer ZCode literals match the PENDING list exactly', () => {
  const found = collectHits(rendererFiles, /ZCode/g);
  assertBidirectional(found, PENDING_ZCODE, 'ZCode literal');
});

test('i18n zh-CN.json values match the PENDING list exactly', () => {
  const found = collectI18nHits(I18N_PATH);
  assertBidirectional(found, PENDING_I18N_APP_NAME, 'i18n app-name literal');
});
