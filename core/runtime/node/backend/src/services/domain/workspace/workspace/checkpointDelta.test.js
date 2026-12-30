'use strict';

// Colocated tests for checkpointDelta.js. No git/tar subprocess: git exec is
// injected, so the delta logic is exercised on temp directories only.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const delta = require('./checkpointDelta');
const objects = require('./checkpointObjectStore');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ckpt-delta-'));

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

function fresh(name) {
  const projectDir = path.join(TMP, name, 'project');
  const ckptDir = path.join(TMP, name, 'checkpoints');
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(ckptDir, { recursive: true });
  return { projectDir, ckptDir };
}

test('git delta: modified / added / deleted 的 before-after 与 CAS blob', () => {
  const { projectDir, ckptDir } = fresh('git');
  fs.writeFileSync(path.join(projectDir, 'mod.txt'), 'new');
  fs.writeFileSync(path.join(projectDir, 'add.txt'), 'added');

  const exec = (args) => {
    if (args[0] === 'diff') return 'M\0mod.txt\0D\0gone.txt\0';
    if (args[0] === 'ls-files') return 'add.txt\0';
    throw new Error('unexpected git args: ' + args.join(' '));
  };
  const execBuffer = (args) => {
    if (args[1] === 'HEAD:mod.txt') return Buffer.from('old');
    if (args[1] === 'HEAD:gone.txt') return Buffer.from('gone');
    throw new Error('unexpected git show: ' + args[1]);
  };

  const result = delta.collectGitDeltaSync({
    projectDir,
    ckptDir,
    id: 'ck-git',
    exec,
    execBuffer,
  });

  assert.equal(result.delta.count, 3);
  assert.deepEqual(result.delta.summary, { added: 1, modified: 1, deleted: 1, unchanged: 0 });
  assert.equal(result.file_objects.length, 4); // old/new, gone, added

  const doc = JSON.parse(fs.readFileSync(path.join(ckptDir, 'ck-git.delta.json'), 'utf8'));
  const mod = doc.files.find((f) => f.path === 'mod.txt');
  const added = doc.files.find((f) => f.path === 'add.txt');
  const gone = doc.files.find((f) => f.path === 'gone.txt');

  assert.equal(mod.change, 'modified');
  assert.equal(objects.readBuffer(ckptDir, mod.before_object).toString(), 'old');
  assert.equal(objects.readBuffer(ckptDir, mod.after_object).toString(), 'new');
  assert.equal(added.change, 'added');
  assert.equal(added.before_hash, null);
  assert.equal(objects.readBuffer(ckptDir, added.after_object).toString(), 'added');
  assert.equal(gone.change, 'deleted');
  assert.equal(gone.after_hash, null);
  assert.equal(objects.readBuffer(ckptDir, gone.before_object).toString(), 'gone');
});

test('tree delta: 首份全量 added，第二份只落 modified/added/deleted', () => {
  const { projectDir, ckptDir } = fresh('tree');
  fs.writeFileSync(path.join(projectDir, 'a.txt'), 'a1');
  fs.writeFileSync(path.join(projectDir, 'b.txt'), 'b1');
  fs.mkdirSync(path.join(projectDir, 'node_modules'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'node_modules', 'skip.js'), 'skip');

  const first = delta.collectTreeDeltaSync({ projectDir, ckptDir, id: 'ck-1' });
  assert.equal(first.delta.count, 2); // node_modules excluded
  assert.equal(first.delta.summary.added, 2);
  const firstDoc = JSON.parse(fs.readFileSync(path.join(ckptDir, 'ck-1.delta.json'), 'utf8'));

  fs.writeFileSync(path.join(projectDir, 'a.txt'), 'a2');
  fs.unlinkSync(path.join(projectDir, 'b.txt'));
  fs.writeFileSync(path.join(projectDir, 'c.txt'), 'c1');

  const second = delta.collectTreeDeltaSync({
    projectDir,
    ckptDir,
    id: 'ck-2',
    previousDelta: firstDoc,
  });
  assert.deepEqual(second.delta.summary, { added: 1, modified: 1, deleted: 1, unchanged: 0 });

  const secondDoc = JSON.parse(fs.readFileSync(path.join(ckptDir, 'ck-2.delta.json'), 'utf8'));
  const a = secondDoc.files.find((f) => f.path === 'a.txt');
  assert.equal(a.change, 'modified');
  assert.equal(objects.readBuffer(ckptDir, a.before_object).toString(), 'a1');
  assert.equal(objects.readBuffer(ckptDir, a.after_object).toString(), 'a2');
  assert.equal(secondDoc.files.find((f) => f.path === 'b.txt').change, 'deleted');
  assert.equal(secondDoc.files.find((f) => f.path === 'c.txt').change, 'added');

  // verifyDelta 与当前工作树一致
  assert.deepEqual(delta.verifyDelta(projectDir, secondDoc), {
    ok: true,
    checked: 3,
    mismatches: [],
  });

  // 改一个字节后必须报 hash-mismatch
  fs.writeFileSync(path.join(projectDir, 'a.txt'), 'a3');
  const bad = delta.verifyDelta(projectDir, secondDoc);
  assert.equal(bad.ok, false);
  assert.deepEqual(bad.mismatches, [{ path: 'a.txt', reason: 'hash-mismatch' }]);
});

test('loadPreviousDelta: 跳过损坏/带 error 的最新项，回到上一份可读 delta', () => {
  const { ckptDir } = fresh('prev');
  fs.mkdirSync(ckptDir, { recursive: true });
  fs.writeFileSync(
    path.join(ckptDir, 'old.delta.json'),
    JSON.stringify({ schema_version: 1, files: [], summary: {} })
  );
  const manifest = {
    checkpoints: [
      { id: 'old', delta: { file: 'old.delta.json' } },
      { id: 'broken', delta: { file: 'missing.delta.json' } },
    ],
  };
  const previous = delta.loadPreviousDelta(ckptDir, manifest);
  assert.ok(previous);
  assert.equal(previous.schema_version, 1);
});

test('_isExcluded: 目录/后缀/文件名三类排除', () => {
  assert.equal(delta._isExcluded('node_modules/x.js'), true);
  assert.equal(delta._isExcluded('src/__pycache__/x.pyc'), true);
  assert.equal(delta._isExcluded('dist/bundle.js'), true);
  assert.equal(delta._isExcluded('a.tar.gz'), true);
  assert.equal(delta._isExcluded('.DS_Store'), true);
  assert.equal(delta._isExcluded('src/app.js'), false);
});
