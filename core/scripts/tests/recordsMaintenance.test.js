'use strict';

// Verifies the three step-11 maintenance scripts on temp fixtures:
//   records-dual-run-check.js / records-archive-legacy.js / records-rollback-drill.js
// Each runs as a child process so the scripts' CLI parsing and exit codes are
// exercised exactly as operators use them.

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const ROOT = path.resolve(__dirname, '../../..');
const BACKEND = path.join(ROOT, 'runtime', 'node', 'backend', 'src');
const { appendMemoryFact } = require(path.join(BACKEND, 'records', 'memoryFact'));

function run(script, args) {
  try {
    return {
      status: 0,
      stdout: execFileSync(process.execPath, [path.join(ROOT, script), ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    };
  } catch (error) {
    return {
      status: error.status,
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || ''),
    };
  }
}

function fixtureMemoryDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-maintenance-mem-'));
  fs.mkdirSync(path.join(dir, 'user'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'user', 'a.md'),
    '---\nname: A\ndescription: a\ntype: user\n---\n\nbody\n',
    'utf8'
  );
  appendMemoryFact({
    memoryDir: dir,
    key: 'user a',
    type: 'user',
    name: 'A',
    description: 'a',
    body: 'body',
    filename: 'user/a.md',
    writer: 'test',
    ts: '2026-12-05T00:00:00.000Z',
  });
  return dir;
}

test('records-dual-run-check: facts 与 md 一一对应时 exit 0', () => {
  const memoryDir = fixtureMemoryDir();
  try {
    const result = run('core/scripts/maintenance/records-dual-run-check.js', [
      '--memory-dir',
      memoryDir,
      '--json',
    ]);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.counts.facts, 1);
    assert.equal(report.counts.md_files, 1);
    assert.equal(report.errors.length, 0);
  } finally {
    fs.rmSync(memoryDir, { recursive: true, force: true });
  }
});

test('records-dual-run-check: md 与 fact 内容不一致时 exit 1', () => {
  const memoryDir = fixtureMemoryDir();
  try {
    fs.writeFileSync(
      path.join(memoryDir, 'user', 'a.md'),
      '---\nname: A\ndescription: a\ntype: user\n---\n\ndrifted\n',
      'utf8'
    );
    const result = run('core/scripts/maintenance/records-dual-run-check.js', [
      '--memory-dir',
      memoryDir,
      '--json',
    ]);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.errors.some((error) => error.check === 'content-mismatch'));
  } finally {
    fs.rmSync(memoryDir, { recursive: true, force: true });
  }
});

test('records-archive-legacy: --apply 写 gzip 副本与 manifest，源文件不动', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-maintenance-archive-'));
  const root = path.join(base, 'checkpoints');
  const memoryDir = fixtureMemoryDir();
  const out = path.join(base, 'out');
  try {
    fs.mkdirSync(path.join(root, 'abc'), { recursive: true });
    fs.writeFileSync(path.join(root, 'abc', 'manifest.json'), '{"a":1}', 'utf8');
    fs.writeFileSync(path.join(root, 'abc', 'ck1.patch'), 'diff', 'utf8');

    const result = run('core/scripts/maintenance/records-archive-legacy.js', [
      '--apply',
      '--root',
      root,
      '--memory-dir',
      memoryDir,
      '--out',
      out,
      '--json',
    ]);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.checkpoints.archived, 2);
    assert.equal(report.memory.archived, 1);

    assert.ok(fs.existsSync(path.join(out, 'checkpoints', 'abc', 'manifest.json.gz')));
    assert.ok(fs.existsSync(path.join(out, 'checkpoints', 'abc', 'ck1.patch.gz')));
    assert.ok(fs.existsSync(path.join(out, 'memory', 'user', 'a.md.gz')));
    assert.equal(fs.readFileSync(path.join(out, 'manifest.jsonl'), 'utf8').trim().split('\n').length, 3);
    // Sources stay in place: archive only.
    assert.equal(fs.readFileSync(path.join(root, 'abc', 'ck1.patch'), 'utf8'), 'diff');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(memoryDir, { recursive: true, force: true });
  }
});

test('records-rollback-drill: V2 开/关读同一记忆逐文件一致', () => {
  const memoryDir = fixtureMemoryDir();
  try {
    const result = run('core/scripts/maintenance/records-rollback-drill.js', [
      '--memory-dir',
      memoryDir,
      '--json',
    ]);
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.mismatches.length, 0);
    assert.equal(report.sampled, 1);
  } finally {
    fs.rmSync(memoryDir, { recursive: true, force: true });
  }
});
