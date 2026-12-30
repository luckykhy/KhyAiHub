'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LEGACY, allowed, scan } = require('../ci/check-no-amoomitm-dependency.js');

function fixture(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-apex-guard-'));
  for (const [rel, body] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
  }
  return root;
}

test('retired runtime package, authority and broadcast are rejected', () => {
  const root = fixture({
    'android/src/Main.kt': `val uri = "content://${LEGACY}.tick"`,
    'lib/main.dart': `const action = '${LEGACY}.TICK';`,
    'core/scripts/revive.js': `const pkg = '${LEGACY}';`,
  });
  try {
    const findings = scan(root);
    assert.equal(findings.length, 3);
    assert.deepEqual(new Set(findings.map((f) => f.file)), new Set([
      'android/src/Main.kt', 'lib/main.dart', 'core/scripts/revive.js',
    ]));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('docs, tests and migrators may retain legacy literals', () => {
  const root = fixture({
    'docs/apex.md': LEGACY,
    'android/src/test/ApexTest.java': LEGACY,
    'test/apex_test.dart': LEGACY,
    'core/scripts/migrate-apex.js': LEGACY,
    'runtime/migrations/apex.js': LEGACY,
    'android/src/AmooLegacyPackageMigrator.java': LEGACY,
  });
  try { assert.deepEqual(scan(root), []); } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('build outputs and dependencies are excluded, other source is scanned', () => {
  const root = fixture({
    'node_modules/pkg/index.js': LEGACY,
    'android/build/generated.kt': LEGACY,
    'src/Apex.kt': `// ${LEGACY}`,
  });
  try { assert.equal(scan(root).length, 1); } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('allow rule matches whole path segments only', () => {
  assert.equal(allowed('docs/apex.md'), true);
  assert.equal(allowed('a/tests/b.kt'), true);
  assert.equal(allowed('core/scripts/migrate-apex.js'), true);
  assert.equal(allowed('src/latest/Apex.kt'), false);
  assert.equal(allowed('src/testimony/Apex.kt'), false);
});
