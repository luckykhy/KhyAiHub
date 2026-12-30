'use strict';

// uiBrandStringsMain.test.cjs — P2-9 phase-2B contract: main/host brand
// strings route through src/shared/brand.ts (APP_BRAND_NAME = 'Khy OS').
//
// Why this file exists: phase 1 (uiBrandStrings.test.cjs) closed the renderer
// side and explicitly deferred the main/host side — the same screen still
// showed three spellings of the product name ('Khy OS' / 'KhyOS' /
// 'khyos-desktop'), and main-side error strings ('请重启 KhyOS Desktop 后重试'
// etc.) hand-wrote the app name in ~30 places. Phase 2B routes every
// user-visible app name in src/main/** and src/host/** through the shared
// constant; this test is the contract that keeps it that way.
//
// Contract enforced here (pure source scan, no DOM, no jsdom):
//   1. src/shared/brand.ts exists and exports APP_BRAND_NAME = 'Khy OS' —
//      the cross-process single source of truth (renderer, main and host all
//      import from it; cf. shared/commandGroup.ts, shared/fileAssociation.ts);
//   2. every file phase 2B owns imports the constant from the right relative
//      path and actually uses it (guards "rewrote the copy but not via the
//      source of truth", and "imported but never referenced");
//   3. across src/main/** and src/host/** *.ts (comments stripped, byte
//      offsets preserved so line numbers stay true), every hand-written
//      'KhyOS'/'Khy OS' literal must appear in the EXEMPT list below — and the
//      EXEMPT list must contain no stale entries. The check is bidirectional,
//      same shape as phase 1: a new hand-written literal fails the test, and a
//      closed entry left in the list fails it too.
//
// What the EXEMPT list is allowed to hold (and why so little fits):
//   · technical identifiers — path segments like the 'KhyOS-Desktop' OS-temp
//     directory (GPUCache / clipboard spool). Renaming them would orphan
//     existing on-disk state; they are paths, not brand strings;
//   · protocol fields — the agentbus handshake displayName 'KhyOS Desktop'
//     is a wire-visible field on the phone side; changing it is a
//     compatibility decision owned outside this phase;
//   · formerly one deferred entry — the provider display name in
//     src/main/keyManager/agentWriters.ts (outside phase-2B ownership);
//     its owner has since routed it through APP_BRAND_NAME, so the entry
//     is gone and no deferred entries remain today.
//
// Out of scope by design:
//   · src/renderer/** (phase 1 / concurrent phase A owns it) and
//     src/preload/** (no brand literal lives there today);
//   · i18n data files (src/renderer/i18n/zh-CN.json) — data, not code;
//   · package.json productName 'KhyOS Desktop' (packaging artifact name),
//     env-var names (KHY_OS_DIR / __KHYOS__ / KHY_CC_TUI), the
//     'khyos-desktop' package/workspace name and '.khyos' / '.zcode/v2' path
//     suffixes — none of them match the /Khy ?OS/ pattern and none are brand
//     strings.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SRC_DIR = path.join(__dirname, '..', 'src');
const BRAND_PATH = path.join(SRC_DIR, 'shared', 'brand.ts');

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
// harmless here — no brand literal lives inside a URL (same caveat as the
// phase-1 renderer scan).
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, (m) => m.replace(/[^\r\n]/g, ' '));
}

function lineOf(code, index) {
  return code.slice(0, index).split(/\r?\n/).length;
}

// Keys are 'main/index.ts:LINE' / 'host/amooSecretary.ts:LINE' — relative to
// src/, so the two scanned trees share one namespace.
function collectHits(files, pattern) {
  const hits = new Map(); // 'relative/path.ts:LINE' -> occurrence count
  for (const file of files) {
    const rel = path.relative(SRC_DIR, file).split(path.sep).join('/');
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

const APP_NAME_PATTERN = /Khy ?OS/g;

// EXEMPT_APP_NAME — every hand-written app-name literal still present in
// main/host code after phase 2B (comments excluded). Each entry must carry a
// reason tag; anything user-visible belongs in brand.ts, not here.
//   [TECH]     = technical identifier (path segment) — renaming breaks state;
//   [PROTOCOL] = wire-visible handshake field — compatibility decision owned
//                outside this phase (reported, not touched).
const EXEMPT_APP_NAME = {
  'main/index.ts:133': 1, // [TECH] GPUCache dir: path.join(os.tmpdir(), 'KhyOS-Desktop', 'GPUCache')
  'main/index.ts:1343': 1, // [TECH] clipboard spool dir: path.join(os.tmpdir(), 'KhyOS-Desktop', 'clipboard')
  'main/agentbus/agentbusProtocol.ts:766': 1, // [PROTOCOL] agentbus handshake displayName 'KhyOS Desktop' (phone-visible)
};

// CHANGED_FILES — phase-2B owned files and the relative specifier each must
// import APP_BRAND_NAME through. The path is per-file: src/main/remote/ sits
// one level deeper than its siblings.
const CHANGED_FILES = {
  'main/index.ts': '../shared/brand.ts',
  'main/keyManagerWindow.ts': '../shared/brand.ts',
  'main/modelsWindow.ts': '../shared/brand.ts',
  'main/amooSecretaryBridge.ts': '../shared/brand.ts',
  'main/remote/index.ts': '../../shared/brand.ts',
  'host/amooSecretary.ts': '../shared/brand.ts',
};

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
  assert.deepEqual(stale, [], `${what}: stale EXEMPT entries — the literal is gone, delete the entry:\n  ${stale.join('\n  ')}`);
}

const scanFiles = [
  ...walk(path.join(SRC_DIR, 'main')),
  ...walk(path.join(SRC_DIR, 'host')),
];

test('brand.ts is the single source of truth for the app name', () => {
  assert.ok(fs.existsSync(BRAND_PATH), 'missing src/shared/brand.ts');
  const src = fs.readFileSync(BRAND_PATH, 'utf-8');
  assert.match(src, /export const APP_BRAND_NAME = 'Khy OS'/, "brand.ts must export APP_BRAND_NAME = 'Khy OS'");
});

test('phase-2B owned files import APP_BRAND_NAME from shared/brand and use it', () => {
  for (const [rel, specifier] of Object.entries(CHANGED_FILES)) {
    const full = path.join(SRC_DIR, rel);
    assert.ok(fs.existsSync(full), `missing ${rel}`);
    const src = fs.readFileSync(full, 'utf-8');
    const importRe = new RegExp(`import \\{ APP_BRAND_NAME \\} from '${specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`);
    assert.match(src, importRe, `${rel} must import APP_BRAND_NAME from '${specifier}'`);
    const uses = (src.match(/APP_BRAND_NAME/g) || []).length;
    assert.ok(uses >= 2, `${rel} imports APP_BRAND_NAME but never uses it (import + usage expected)`);
  }
});

test('main/host app-name literals match the EXEMPT list exactly', () => {
  const found = collectHits(scanFiles, APP_NAME_PATTERN);
  assertBidirectional(found, EXEMPT_APP_NAME, 'app-name literal');
});
