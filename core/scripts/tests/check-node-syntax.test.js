'use strict';

/**
 * Self-test for core/scripts/ci/check-node-syntax.js.
 *
 * The gate used to spawn `node --check` per file; it now parses in-process with
 * vm.compileFunction (CJS) / vm.SourceTextModule (ESM). These cases pin the
 * behaviour that makes that substitution safe:
 *   - Node's CJS wrapper allows top-level `return`, a bare vm.Script does not;
 *   - ambiguous `.js` with ESM syntax must be accepted (detect-module);
 *   - a file that fails both script and module parsing must fail;
 *   - the subprocess fallback still works when the experimental flag is absent.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');

const GATE = path.join(__dirname, '..', 'ci', 'check-node-syntax.js');

function makeFixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-syntax-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return dir;
}

function runGate(dir, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.KHY_NODE_SYNTAX_NO_REEXEC;
  Object.assign(env, extraEnv);
  return cp.spawnSync(process.execPath, [GATE, dir], { encoding: 'utf8', env });
}

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

test('accepts a CJS file with top-level return', () => {
  const dir = makeFixture({
    'a.js': "'use strict';\nreturn;\n",
  });
  try {
    const r = runGate(dir);
    assert.strictEqual(r.status, 0, r.stderr);
  } finally {
    cleanup(dir);
  }
});

test('rejects a CJS syntax error and names the file', () => {
  const dir = makeFixture({ 'bad.js': 'const x = ;\n' });
  try {
    const r = runGate(dir);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /\[syntax-error\]/);
    assert.match(r.stderr, /bad\.js/);
  } finally {
    cleanup(dir);
  }
});

test('accepts valid ESM (.mjs) and rejects invalid ESM', () => {
  const okDir = makeFixture({ 'ok.mjs': "import fs from 'node:fs';\nexport const x = 1;\n" });
  const badDir = makeFixture({ 'bad.mjs': 'export const = 1;\n' });
  try {
    assert.strictEqual(runGate(okDir).status, 0);
    assert.strictEqual(runGate(badDir).status, 1);
  } finally {
    cleanup(okDir);
    cleanup(badDir);
  }
});

test('accepts ESM syntax in an ambiguous .js (detect-module)', () => {
  const dir = makeFixture({ 'a.js': 'export const x = 1;\n' });
  try {
    const r = runGate(dir);
    assert.strictEqual(r.status, 0, r.stderr);
  } finally {
    cleanup(dir);
  }
});

test('rejects an ambiguous .js that fails both script and module parsing', () => {
  const dir = makeFixture({ 'a.js': 'return;\nexport const = 1;\n' });
  try {
    const r = runGate(dir);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /\[syntax-error\]/);
  } finally {
    cleanup(dir);
  }
});

test('honours an explicit package type', () => {
  const modDir = makeFixture({
    'package.json': '{ "type": "module" }\n',
    'a.js': 'export const x = 1;\n',
  });
  const cjsDir = makeFixture({
    'package.json': '{ "type": "commonjs" }\n',
    'a.js': 'export const x = 1;\n',
  });
  try {
    assert.strictEqual(runGate(modDir).status, 0);
    assert.strictEqual(runGate(cjsDir).status, 1);
  } finally {
    cleanup(modDir);
    cleanup(cjsDir);
  }
});

test('subprocess fallback still accepts module files', () => {
  const dir = makeFixture({ 'a.mjs': 'export const x = 1;\n' });
  try {
    const r = runGate(dir, { KHY_NODE_SYNTAX_NO_REEXEC: '1' });
    assert.strictEqual(r.status, 0, r.stderr);
  } finally {
    cleanup(dir);
  }
});

test('empty target exits zero with an explicit message', () => {
  const dir = makeFixture({ 'readme.txt': 'no js here\n' });
  try {
    const r = runGate(dir);
    assert.strictEqual(r.status, 0);
    assert.match(r.stdout, /No JavaScript files found/);
  } finally {
    cleanup(dir);
  }
});

test('default targets point at real source trees', () => {
  // Regression: the default list once named migration-era paths
  // (services/backend, services/ai-backend) that no longer exist, so the gate
  // silently scanned only a fraction of the repo and reported green.
  const repoRoot = path.join(__dirname, '../../..');
  const r = cp.spawnSync(process.execPath, [GATE], {
    cwd: repoRoot,
    encoding: 'utf8',
    env: { ...process.env },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  const m = /Checked (\d+) JavaScript files/.exec(r.stdout);
  assert.ok(m, `expected a scan count, got: ${r.stdout}`);
  assert.ok(Number(m[1]) > 5000, `default scan found only ${m[1]} files`);
});
