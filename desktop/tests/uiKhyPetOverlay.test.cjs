'use strict';

// uiKhyPetOverlay.test.cjs — contract test for the pet-overlay issue list
// (P1-8: overlay crossing the title bar, 10px text, bare internal terms).
//
// What it locks in:
//   G1  the card keeps `fixed z-40` — the crossing problem is fixed with a
//       geometric gate, not by raising the pet above the app chrome;
//   G2  one gate (CONTENT_TOP, mirroring TitleBar's TITLEBAR_HEIGHT) bounds
//       the card's top on mount restore, default anchor and drag;
//   G3  automatic-avoidance hops pass the same gate (candidateSlots' top
//       slots sit above the title bar);
//   G4  body text is at least 11px — no text-[10px] / text-[9px] left;
//   G5  form short names stay, with a Chinese explanation (title) and an
//       action-shaped aria-label;
//   G6  the honest "asset not ready" labels survive verbatim;
//   G7  the position-memory keys are khy_pet_pos / khy_pet_home (the
//       badge's khy_pet_hidden retired with the badge on 2026-11-27 —
//       close is settings-backed now, there is no local hidden copy);
//   G8  the file stays under the god-file line limit.
//
// Style follows khyPet.test.cjs: read source + pattern match, because the
// renderer has no DOM test environment.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');

const projectRoot = join(__dirname, '..');
const petPath = join(projectRoot, 'src', 'renderer', 'components', 'pet', 'KhyPet.tsx');
const titleBarPath = join(projectRoot, 'src', 'renderer', 'components', 'layout', 'TitleBar.tsx');

const petSrc = existsSync(petPath) ? readFileSync(petPath, 'utf-8') : '';
const titleBarSrc = existsSync(titleBarPath) ? readFileSync(titleBarPath, 'utf-8') : '';

// The title bar's height is the single source for the content area's top
// edge; the pet's gate mirrors it, and this test is what keeps them aligned.
const titleBarHeight = Number(/const\s+TITLEBAR_HEIGHT\s*=\s*(\d+)/.exec(titleBarSrc)?.[1]);

// ── G1: geometric fix, not a z-index bump ───────────────────────────

test('G1: pet card stays fixed z-40 (no arbitrary z, nothing at z-50+)', () => {
  // The whole opening tag: data-testid and className live on separate JSX lines.
  const cardTag = /<div\s+ref=\{cardRef\}[\s\S]*?>/.exec(petSrc)?.[0] ?? '';
  assert.ok(cardTag, 'pet card element not found');
  assert.match(cardTag, /fixed z-40/);
  assert.doesNotMatch(cardTag, /z-\[/);
  assert.doesNotMatch(cardTag, /z-5\d/);
});

// ── G2: the content-area gate (initial position + drag bounds) ───────

test('G2: top is clamped below the title bar on restore, anchor and drag', () => {
  assert.ok(Number.isInteger(titleBarHeight) && titleBarHeight > 0, 'TitleBar.tsx must define TITLEBAR_HEIGHT');
  // The mirrored constant must equal the title bar height.
  assert.match(petSrc, new RegExp(`const CONTENT_TOP = ${titleBarHeight}\\b`));
  // clampIntoView (mount restore / resize / home) bounds top by CONTENT_TOP.
  assert.match(petSrc, /Math\.max\(position\.top, CONTENT_TOP\)/);
  // The drag bound uses the same floor.
  assert.match(petSrc, /clamp\(drag\.originTop \+ dy, CONTENT_TOP,/);
  // The default anchor (no saved position) passes through the gate too.
  assert.match(petSrc, /setPosition\(clampIntoView\(anchor\)\)/);
});

// ── G3: automatic-avoidance hops pass the same gate ─────────────────

test('G3: escape targets are clamped before being applied', () => {
  assert.match(petSrc, /clampIntoView\(\{ left: target\.left, top: target\.top \}\)/);
});

// ── G4: readability floor ───────────────────────────────────────────

test('G4: no text below 11px remains in the pet card', () => {
  assert.doesNotMatch(petSrc, /text-\[9px\]/);
  assert.doesNotMatch(petSrc, /text-\[10px\]/);
  assert.match(petSrc, /text-\[11px\]/);
});

// ── G5: terms explained, aria-label still action-shaped ─────────────

test('G5: form short names stay, with Chinese explanation + action aria-label', () => {
  // The aria-label says what a tap does (switches to the next form)...
  assert.match(petSrc, /aria-label=\{PET_FORM_NEXT_LABELS\[form\]\}/);
  // ...while the button face keeps the short form name.
  assert.match(petSrc, /\{PET_FORM_LABELS\[form\]\}/);
  // The tooltip spells out the form in Chinese plus the click action.
  assert.match(petSrc, /title=\{`\$\{PET_FORM_EXPLANATIONS\[form\]\}（点击\$\{PET_FORM_NEXT_LABELS\[form\]\}）`\}/);
  const block = /const PET_FORM_EXPLANATIONS: Record<PetForm, string> = \{([\s\S]*?)\n\}/.exec(petSrc)?.[1] ?? '';
  for (const form of ['relief', 'model', 'realistic']) {
    const hit = new RegExp(`${form}:\\s*'([^']+)'`).exec(block);
    assert.ok(hit, `missing explanation for form: ${form}`);
    assert.match(hit[1], /[\u4e00-\u9fa5]/, `explanation must be Chinese: ${form}`);
  }
});

// ── G6: honest boundary labels preserved ───────────────────────────

test('G6: "asset not ready" labels survive verbatim', () => {
  assert.match(petSrc, /3D 模型待生成/);
  assert.match(petSrc, /真人模型待生成/);
});

// ── G7: storage contract ───────────────────────────────────────

test('G7: position memory keys (khy_pet_pos / khy_pet_home); the badge key is gone', () => {
  assert.match(petSrc, /const POS_KEY = 'khy_pet_pos'/);
  assert.match(petSrc, /const HOME_KEY = 'khy_pet_home'/);
  // 2026-11-27：× 从「收成角标」改为完全关闭，角标状态键随之退役 ——
  // 「桌宠在不在」由 settings.json 的 desktopPetEnabled 回答，本地不再存副本。
  assert.doesNotMatch(petSrc, /khy_pet_hidden/);
});

// ── G8: god-file guard ──────────────────────────────────────────────

test('G8: KhyPet.tsx stays under the god-file line limit (2500)', () => {
  assert.ok(petSrc.split('\n').length < 2500);
});
