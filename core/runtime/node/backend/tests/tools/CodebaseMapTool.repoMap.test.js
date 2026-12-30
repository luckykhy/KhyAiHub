'use strict';

/**
 * CodebaseMapTool.repoMap.test.js — project-dossier modes.
 *
 * Pins the deterministic `symbols` (repo map + scope + pagination), `docs`
 * (pointer search) and `impact` (advisory layers/rules/gates) modes, including
 * fail-soft behavior on a bad path.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tool = require('../../src/tools/CodebaseMapTool/index.js');

function writeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-codebase-map-'));
  const mk = (rel, body) => {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body, 'utf8');
  };
  mk(
    'package.json',
    JSON.stringify({ name: 'fixture', version: '1.0.0', main: 'src/index.js' }, null, 2)
  );
  mk('CLAUDE.md', '# 三、验收门禁\n\nnode core/scripts/ci/check-repo-layout.js\n');
  mk(
    'src/index.js',
    "const { deepHelper } = require('./nested/deep');\nfunction boot() { return deepHelper(); }\nmodule.exports = { boot };\n"
  );
  mk(
    'src/nested/deep.js',
    "function deepHelper() { return 1; }\nclass DeepThing {}\nmodule.exports = { deepHelper, DeepThing };\n"
  );
  mk(
    'docs/10_规范/registry/RULES-REGISTRY.json',
    JSON.stringify(
      {
        rules: [
          { id: 'LAYOUT-001', name: '目录层级', scope: 'src/**', gate: 'pr', ssot: 'docs/x.md' },
        ],
      },
      null,
      2
    )
  );
  mk('docs/03_DESIGN_设计/00_INDEX_设计-分类索引.md', '- [DESIGN-ARCH-001] 示例设计\n');
  mk(
    'core/works/record/ai/PROFILE.yaml',
    'schema: khy.project-profile/v1\nidentity: { name: "fixture" }\ngovernance: { gates: ["node core/scripts/ci/check-repo-layout.js"] }\ndocs_index: [{ topic: "索引", path: "docs/03_DESIGN_设计/00_INDEX_设计-分类索引.md" }]\n'
  );
  return root;
}

function cleanup(root) {
  try {
    fs.rmSync(root, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
}

test('symbols mode renders a repo map with symbol blocks', async () => {
  const root = writeFixture();
  try {
    const res = await tool.execute({ mode: 'symbols', path: root, tokenBudget: 4000 });
    assert.equal(res.success, true);
    assert.match(res.map, /# 代码地图/);
    assert.ok(res.fileCount >= 1, `expected symbol files, got ${res.fileCount}`);
    assert.match(res.map, /deepHelper|boot/);
  } finally {
    cleanup(root);
  }
});

test('symbols mode scopes extraction to the requested directory', async () => {
  const root = writeFixture();
  try {
    const res = await tool.execute({
      mode: 'symbols',
      path: root,
      scope: 'src/nested',
      tokenBudget: 2000,
    });
    assert.equal(res.success, true);
    assert.match(res.map, /deepHelper/);
    assert.doesNotMatch(res.map, /`src\/index\.js`/);
  } finally {
    cleanup(root);
  }
});

test('symbols mode paginates with a cursor', async () => {
  const root = writeFixture();
  try {
    const first = await tool.execute({ mode: 'symbols', path: root, tokenBudget: 4000 });
    const page = await tool.execute({
      mode: 'symbols',
      path: root,
      tokenBudget: 4000,
      cursor: first.totalLines,
    });
    assert.equal(page.success, true);
    assert.equal(page.nextCursor, null);
  } finally {
    cleanup(root);
  }
});

test('docs mode returns rule pointers for a keyword', async () => {
  const root = writeFixture();
  try {
    const res = await tool.execute({ mode: 'docs', path: root, focus: 'LAYOUT' });
    assert.equal(res.success, true);
    assert.ok(res.results.some((r) => r.topic === 'LAYOUT-001'));
  } finally {
    cleanup(root);
  }
});

test('impact mode reports layers, rules and gates for changed files', async () => {
  const root = writeFixture();
  try {
    const res = await tool.execute({
      mode: 'impact',
      path: root,
      changes: ['src/index.js', 'src/nested/deep.js'],
    });
    assert.equal(res.success, true);
    assert.deepEqual(res.files, ['src/index.js', 'src/nested/deep.js']);
    assert.ok(res.rules.some((r) => r.id === 'LAYOUT-001'));
    assert.ok(res.requiredGates.length >= 1);
    assert.deepEqual(res.reverseDependencies['src/nested/deep.js'], ['src/index.js']);
    assert.ok(res.reverseDepsScanned >= 1);
  } finally {
    cleanup(root);
  }
});

test('missing path fails soft', async () => {
  const res = await tool.execute({ mode: 'symbols', path: path.join(os.tmpdir(), 'khy-nope-xyz') });
  assert.equal(res.success, false);
  assert.ok(res.error);
});
