'use strict';

/**
 * profilePack.test.js — generic project-dossier kernel.
 *
 * Pins: missing/corrupt pack degrades to {ok:false}; rendering is deterministic
 * and budget-bounded; the cache stamp only folds stable inputs; the khyaihub
 * pack validates against the real repo (paths/rules/gates).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const profilePack = require('../../../src/services/domain/project/projectProfile/profilePack.js');

const PACK_YAML = `schema: khy.project-profile/v1
identity:
  name: "fixture"
  kind: "测试项目"
  oneliner: "用于测试。"
  distribution: "npm"
authority:
  rules: "CLAUDE.md"
layers:
  - { id: "L2", path: "docs", responsibility: "文档", may_depend_on: [] }
modules:
  - { path: "docs", role: "文档" }
entry_points:
  - { name: "入口", path: "CLAUDE.md", note: "章程" }
task_index:
  - { task: "改文档", look: ["docs"], also: [] }
  - { task: "改门禁", look: ["CLAUDE.md"], also: ["docs"] }
governance:
  red_lines: ["R1"]
  behavior: ["B3"]
  gates:
    - "node core/scripts/ci/check-repo-layout.js"
docs_index:
  - { topic: "索引", path: "docs/index.md" }
`;

function makeFixture(packText = PACK_YAML) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-profile-'));
  fs.mkdirSync(path.join(root, 'works', 'record', 'ai'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'CLAUDE.md'),
    '# 三、验收门禁\n\nnode core/scripts/ci/check-repo-layout.js\n',
    'utf8'
  );
  fs.writeFileSync(path.join(root, 'docs', 'index.md'), '# index\n', 'utf8');
  fs.writeFileSync(path.join(root, 'works', 'record', 'ai', 'PROFILE.yaml'), packText, 'utf8');
  return root;
}

function cleanup(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

test('missing pack degrades to ok:false without throwing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-profile-missing-'));
  try {
    const res = profilePack.loadProfilePack(root);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'missing');
  } finally {
    cleanup(root);
  }
});

test('corrupt pack degrades to ok:false', () => {
  const root = makeFixture('schema: [unclosed\n');
  try {
    const res = profilePack.loadProfilePack(root);
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'parse-error');
  } finally {
    cleanup(root);
  }
});

test('valid pack loads, renders identity/red lines, and stays within budget', () => {
  const root = makeFixture();
  try {
    const loaded = profilePack.loadProfilePack(root);
    assert.equal(loaded.ok, true);
    const text = profilePack.renderProfilePack(loaded.pack, { maxChars: 500 });
    assert.ok(text.length <= 500, `expected <=500 chars, got ${text.length}`);
    assert.match(text, /【项目画像：fixture】/);
    assert.match(text, /R1 分支纪律/);
  } finally {
    cleanup(root);
  }
});

test('render drops task-index tail before identity/red lines', () => {
  const root = makeFixture();
  try {
    const loaded = profilePack.loadProfilePack(root);
    const full = profilePack.renderProfilePack(loaded.pack, { maxChars: 100000 });
    assert.match(full, /改门禁/);
    // A budget that cannot fit both task rows must keep the identity and drop the tail.
    const tight = profilePack.renderProfilePack(loaded.pack, { maxChars: 420 });
    assert.match(tight, /【项目画像：fixture】/);
    assert.doesNotMatch(tight, /改门禁/);
  } finally {
    cleanup(root);
  }
});

test('validate flags missing paths and unknown red lines', () => {
  const root = makeFixture(
    PACK_YAML.replace('path: "docs/index.md"', 'path: "docs/does-not-exist.md"').replace(
      'red_lines: ["R1"]',
      'red_lines: ["R1", "R9"]'
    )
  );
  try {
    const loaded = profilePack.loadProfilePack(root);
    const res = profilePack.validateProfilePack(loaded.pack, root);
    assert.equal(res.ok, false);
    const kinds = res.findings.map((f) => f.kind);
    assert.ok(kinds.includes('path-missing'));
    assert.ok(kinds.includes('red-line-unknown'));
  } finally {
    cleanup(root);
  }
});

test('cache stamp is stable across calls and changes with the pack', () => {
  const root = makeFixture();
  try {
    const a = profilePack.profilePackStamp(root);
    const b = profilePack.profilePackStamp(root);
    assert.equal(a, b);
    fs.writeFileSync(
      path.join(root, 'works', 'record', 'ai', 'PROFILE.yaml'),
      PACK_YAML.replace('用于测试。', '用于测试（改）。'),
      'utf8'
    );
    fs.utimesSync(
      path.join(root, 'works', 'record', 'ai', 'PROFILE.yaml'),
      new Date(Date.now() + 10000),
      new Date(Date.now() + 10000)
    );
    assert.notEqual(profilePack.profilePackStamp(root), a);
  } finally {
    cleanup(root);
  }
});

test('the khyaihub pack validates against the real repo', () => {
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
  const loaded = profilePack.loadProfilePack(repoRoot);
  assert.equal(loaded.ok, true);
  const res = profilePack.validateProfilePack(loaded.pack, repoRoot);
  assert.deepEqual(res.findings, []);
});
