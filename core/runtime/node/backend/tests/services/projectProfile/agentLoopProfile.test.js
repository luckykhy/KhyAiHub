'use strict';

/**
 * agentLoopProfile.test.js — phone/cloud loop dossier unification.
 *
 * Pins: when a repo carries PROFILE.yaml the phone prompt renders the shared
 * dossier; without it, the historical static profile is used byte-for-byte.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { buildDefaultSystemPrompt } = require('../../../src/services/domain/network/stepneoCloud/agentLoop.js');

const PACK_YAML = `schema: khy.project-profile/v1
identity:
  name: "phone-fixture"
  kind: "测试项目"
  oneliner: "用于测试。"
  distribution: "npm"
authority: { rules: "CLAUDE.md" }
layers:
  - { id: "L2", path: "docs", responsibility: "文档", may_depend_on: [] }
governance:
  red_lines: ["R1"]
  behavior: ["B3"]
  gates: ["node core/scripts/ci/check-repo-layout.js"]
`;

function makeFixture(withPack) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-phone-profile-'));
  fs.mkdirSync(path.join(root, 'works', 'record', 'ai'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'node core/scripts/ci/check-repo-layout.js\n', 'utf8');
  fs.writeFileSync(path.join(root, 'docs', 'index.md'), '# index\n', 'utf8');
  if (withPack) {
    fs.writeFileSync(path.join(root, 'works', 'record', 'ai', 'PROFILE.yaml'), PACK_YAML, 'utf8');
  }
  return root;
}

function cleanup(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

test('dossier present: phone prompt uses the shared pack + workspace suffix', () => {
  const root = makeFixture(true);
  try {
    const prompt = buildDefaultSystemPrompt({ repoRoot: root, workspaceRoot: '/sdcard/khy' });
    assert.match(prompt, /【项目画像：phone-fixture】/);
    assert.match(prompt, /当前工作目录：\/sdcard\/khy/);
  } finally {
    cleanup(root);
  }
});

test('dossier absent: falls back to the static profile (byte-compatible path)', () => {
  const root = makeFixture(false);
  try {
    const prompt = buildDefaultSystemPrompt({ repoRoot: root, workspaceRoot: '/sdcard/khy' });
    assert.match(prompt, /【项目画像：khy-os】/);
    assert.match(prompt, /当前工作目录：\/sdcard\/khy/);
  } finally {
    cleanup(root);
  }
});
