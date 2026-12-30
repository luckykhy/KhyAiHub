'use strict';

/**
 * prompts.projectProfileSection.test.js — project_profile system-prompt wiring.
 *
 * Pins: the dossier is a stable dynamic section placed before
 * project_instructions; a missing pack yields null (byte-identical rollback);
 * the section cache key only folds stable inputs.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const prompts = require('../../src/constants/prompts');
const profilePack = require('../../src/services/domain/project/projectProfile/profilePack.js');

const PACK_YAML = `schema: khy.project-profile/v1
identity:
  name: "fixture"
  kind: "测试项目"
  oneliner: "用于测试。"
  distribution: "npm"
authority: { rules: "CLAUDE.md" }
layers:
  - { id: "L2", path: "docs", responsibility: "文档", may_depend_on: [] }
modules:
  - { path: "docs", role: "文档" }
entry_points:
  - { name: "入口", path: "CLAUDE.md" }
task_index:
  - { task: "改文档", look: ["docs"], also: [] }
governance:
  red_lines: ["R1"]
  behavior: ["B3"]
  gates: ["node core/scripts/ci/check-repo-layout.js"]
docs_index:
  - { topic: "索引", path: "docs/index.md" }
`;

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-prompt-profile-'));
  fs.mkdirSync(path.join(root, 'works', 'record', 'ai'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), 'node core/scripts/ci/check-repo-layout.js\n', 'utf8');
  fs.writeFileSync(path.join(root, 'docs', 'index.md'), '# index\n', 'utf8');
  fs.writeFileSync(path.join(root, 'works', 'record', 'ai', 'PROFILE.yaml'), PACK_YAML, 'utf8');
  return root;
}

test('missing pack: section is null (rollback is byte-identical)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-prompt-nopack-'));
  try {
    assert.equal(profilePack.getProjectProfileSection(root), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('present pack: section renders identity, layers and red lines', () => {
  const root = makeFixture();
  try {
    const section = profilePack.getProjectProfileSection(root);
    assert.ok(section, 'expected a rendered section');
    assert.match(section, /【项目画像：fixture】/);
    assert.match(section, /分层/);
    assert.match(section, /R1 分支纪律/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('cache key folds the pack, not the user message', () => {
  const root = makeFixture();
  try {
    const before = profilePack.profilePackStamp(root);
    fs.writeFileSync(
      path.join(root, 'works', 'record', 'ai', 'PROFILE.yaml'),
      PACK_YAML.replace('用于测试。', '用于测试（改）。'),
      'utf8'
    );
    fs.utimesSync(
      path.join(root, 'works', 'record', 'ai', 'PROFILE.yaml'),
      new Date(Date.now() + 5000),
      new Date(Date.now() + 5000)
    );
    assert.notEqual(profilePack.profilePackStamp(root), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('real repo: assembled system prompt contains the dossier', async () => {
  const repoRoot = (() => {
    let dir = __dirname;
    for (let i = 0; i < 20; i += 1) {
      if (fs.existsSync(path.join(dir, 'CLAUDE.md')) && fs.existsSync(path.join(dir, 'pyproject.toml'))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  })();
  assert.ok(repoRoot, 'repo root not found');
  const sections = await prompts.getSystemPrompt({ model: 'test', cwd: repoRoot });
  const profileIdx = sections.findIndex((s) => s && s.startsWith('【项目画像：khy-os】'));
  assert.ok(profileIdx >= 0, 'project_profile section missing');
  const instructionsIdx = sections.findIndex((s) => s && s.includes('[INSTRUCTION FILES]'));
  assert.ok(instructionsIdx > profileIdx, 'profile must precede project instructions');
});
