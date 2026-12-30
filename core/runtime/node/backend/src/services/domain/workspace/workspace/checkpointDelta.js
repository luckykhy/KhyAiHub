'use strict';

/**
 * checkpointDelta.js — 工作区检查点的逐文件 delta（[DESIGN-ARCH-247] §6 步骤 8）。
 *
 * 目标：一个 checkpoint 除了整份 patch/tar 载荷之外，再落一份
 * `<id>.delta.json` + 内容寻址 blob，逐文件记录 before/after：
 *
 *   { path, change, before_hash, after_hash, before_object, after_object, size }
 *
 * 三条边界：
 *   1. **不改既有回滚契约**。restore 仍走 patch/tar；delta 是旁路证据，供审计、
 *      逐文件比对与未来按文件恢复使用。
 *   2. **失败不阻断主路径**。git 不可用、文件在 diff 与读取之间消失、单文件超大，
 *      都只把原因记进 delta/entry，不抛到 saveCheckpoint。
 *   3. **内容寻址只增不减**。blob 由 checkpointObjectStore 写入；删除 checkpoint 时
 *      由调用方把本 entry 的 file_objects 一起纳入引用判定。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const checkpointObjects = require('./checkpointObjectStore');

const DELTA_SCHEMA_VERSION = 1;
const DEFAULT_MAX_BLOB_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BLOB_BYTES = 256 * 1024 * 1024;
const HASH_CHUNK_BYTES = 1024 * 1024;

const EXCLUDED_DIR_NAMES = new Set([
  'node_modules',
  '.git',
  '__pycache__',
  '.venv',
  'venv',
  'env',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '.cache',
  '.tox',
  'coverage',
  '.nyc_output',
  'bower_components',
  '.khyquant',
  '.claude',
  '.npm',
  '.cargo',
  '.rustup',
]);

const EXCLUDED_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);
const EXCLUDED_FILE_SUFFIXES = ['.pyc', '.tar.gz', '.zip', '.iso'];

function _sha256(buffer) {
  return 'sha256:' + crypto.createHash('sha256').update(buffer).digest('hex');
}

function _hashFileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const chunk = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
  try {
    let bytesRead;
    do {
      bytesRead = fs.readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead > 0) hash.update(chunk.subarray(0, bytesRead));
    } while (bytesRead > 0);
  } finally {
    fs.closeSync(fd);
  }
  return 'sha256:' + hash.digest('hex');
}

function _isExcluded(relPath) {
  if (typeof relPath !== 'string' || relPath === '') return true;
  const segments = relPath.split('/');
  for (const segment of segments.slice(0, -1)) {
    if (EXCLUDED_DIR_NAMES.has(segment)) return true;
  }
  const base = segments[segments.length - 1];
  if (EXCLUDED_FILE_NAMES.has(base)) return true;
  return EXCLUDED_FILE_SUFFIXES.some((suffix) => base.endsWith(suffix));
}

function _walkFilesSync(root) {
  const files = [];
  const walk = (absoluteDir, relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(absoluteDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relDir ? relDir + '/' + entry.name : entry.name;
      if (_isExcluded(rel)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        walk(path.join(absoluteDir, entry.name), rel);
      } else if (entry.isFile()) {
        files.push(rel);
      }
    }
  };
  walk(root, '');
  files.sort();
  return files;
}

function _parseNameStatus(raw) {
  const tokens = String(raw || '')
    .split('\0')
    .filter((token) => token !== '');
  const result = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const status = tokens[i];
    const p = tokens[i + 1];
    if (!status || !p) continue;
    result.push({ status: status[0], path: p.replace(/\\/g, '/') });
  }
  return result;
}

function _writeDelta(ckptDir, id, delta) {
  const target = path.join(ckptDir, `${id}.delta.json`);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(delta, null, 2) + '\n', 'utf-8');
  fs.renameSync(tmp, target);
  return { file: `${id}.delta.json`, count: delta.files.length, summary: delta.summary };
}

function _makeObjectCollector(ckptDir, maxBlobBytes, maxTotalBlobBytes) {
  const objects = [];
  const seen = new Set();
  let totalBytes = 0;
  return {
    store(buffer) {
      if (!buffer) return null;
      if (buffer.length > maxBlobBytes) return null;
      if (totalBytes + buffer.length > maxTotalBlobBytes) return null;
      const object = checkpointObjects.putBuffer(ckptDir, buffer);
      if (!seen.has(object.digest)) {
        seen.add(object.digest);
        objects.push(object);
      }
      totalBytes += buffer.length;
      return object;
    },
    objects,
  };
}

function _summarize(files) {
  const summary = { added: 0, modified: 0, deleted: 0, unchanged: 0 };
  for (const file of files) {
    if (file.change === 'added') summary.added++;
    else if (file.change === 'modified') summary.modified++;
    else if (file.change === 'deleted') summary.deleted++;
    else summary.unchanged++;
  }
  return summary;
}

function _finishDelta(ckptDir, id, mode, baseCommit, files) {
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const delta = {
    schema_version: DELTA_SCHEMA_VERSION,
    checkpoint_id: id,
    mode,
    base_commit: baseCommit || null,
    generated_at: new Date().toISOString(),
    files,
    summary: _summarize(files),
  };
  const meta = _writeDelta(ckptDir, id, delta);
  return { delta: { schema_version: DELTA_SCHEMA_VERSION, ...meta }, file_objects: [] };
}

/**
 * git 模式：逐文件 before（HEAD 内容）/ after（工作树内容）。
 * @param {object} input
 * @param {string} input.projectDir
 * @param {string} input.ckptDir
 * @param {string} input.id
 * @param {string} [input.baseCommit]
 * @param {(args:string[])=>string} input.exec
 * @param {(args:string[])=>Buffer} input.execBuffer
 */
function collectGitDeltaSync(input) {
  const {
    projectDir,
    ckptDir,
    id,
    baseCommit = 'HEAD',
    exec,
    execBuffer,
    maxBlobBytes = DEFAULT_MAX_BLOB_BYTES,
    maxTotalBlobBytes = DEFAULT_MAX_TOTAL_BLOB_BYTES,
  } = input;

  const statuses = new Map();
  for (const entry of _parseNameStatus(
    exec(['diff', '--name-status', '--no-renames', '-z', baseCommit])
  )) {
    if (!_isExcluded(entry.path)) statuses.set(entry.path, entry.status);
  }
  for (const untracked of String(
    exec(['ls-files', '--others', '--exclude-standard', '-z']) || ''
  ).split('\0')) {
    if (untracked && !statuses.has(untracked) && !_isExcluded(untracked)) {
      statuses.set(untracked.replace(/\\/g, '/'), 'A');
    }
  }

  const collector = _makeObjectCollector(ckptDir, maxBlobBytes, maxTotalBlobBytes);
  const files = [];

  for (const p of [...statuses.keys()].sort()) {
    const status = statuses.get(p);
    let before = null;
    let after = null;
    let error = null;

    if (status !== 'A') {
      try {
        before = execBuffer(['show', `${baseCommit}:${p}`]);
      } catch (err) {
        error = `before:${err.code || err.message}`;
      }
    }
    if (status !== 'D') {
      try {
        after = fs.readFileSync(path.join(projectDir, p));
      } catch (err) {
        error = `after:${err.code || err.message}`;
      }
    }

    const beforeHash = before ? _sha256(before) : null;
    const afterHash = after ? _sha256(after) : null;
    const beforeObject = collector.store(before);
    const afterObject = collector.store(after);

    files.push({
      path: p,
      change: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified',
      before_hash: beforeHash,
      after_hash: afterHash,
      before_object: beforeObject,
      after_object: afterObject,
      size: after ? after.length : before ? before.length : 0,
      ...(error ? { error } : {}),
    });
  }

  const result = _finishDelta(ckptDir, id, 'git-diff', baseCommit, files);
  result.file_objects = collector.objects;
  return result;
}

/**
 * git 模式的异步孪生；exec/execBuffer 必须返回 Promise。
 */
async function collectGitDeltaAsync(input) {
  const {
    projectDir,
    ckptDir,
    id,
    baseCommit = 'HEAD',
    exec,
    execBuffer,
    maxBlobBytes = DEFAULT_MAX_BLOB_BYTES,
    maxTotalBlobBytes = DEFAULT_MAX_TOTAL_BLOB_BYTES,
  } = input;

  const statuses = new Map();
  const statusRaw = await exec(['diff', '--name-status', '--no-renames', '-z', baseCommit]);
  for (const entry of _parseNameStatus(statusRaw)) {
    if (!_isExcluded(entry.path)) statuses.set(entry.path, entry.status);
  }
  const untrackedRaw = await exec(['ls-files', '--others', '--exclude-standard', '-z']);
  for (const untracked of String(untrackedRaw || '').split('\0')) {
    if (untracked && !statuses.has(untracked) && !_isExcluded(untracked)) {
      statuses.set(untracked.replace(/\\/g, '/'), 'A');
    }
  }

  const collector = _makeObjectCollector(ckptDir, maxBlobBytes, maxTotalBlobBytes);
  const files = [];

  for (const p of [...statuses.keys()].sort()) {
    const status = statuses.get(p);
    let before = null;
    let after = null;
    let error = null;

    if (status !== 'A') {
      try {
        before = await execBuffer(['show', `${baseCommit}:${p}`]);
      } catch (err) {
        error = `before:${err.code || err.message}`;
      }
    }
    if (status !== 'D') {
      try {
        after = fs.readFileSync(path.join(projectDir, p));
      } catch (err) {
        error = `after:${err.code || err.message}`;
      }
    }

    const beforeHash = before ? _sha256(before) : null;
    const afterHash = after ? _sha256(after) : null;
    files.push({
      path: p,
      change: status === 'A' ? 'added' : status === 'D' ? 'deleted' : 'modified',
      before_hash: beforeHash,
      after_hash: afterHash,
      before_object: collector.store(before),
      after_object: collector.store(after),
      size: after ? after.length : before ? before.length : 0,
      ...(error ? { error } : {}),
    });
  }

  const result = _finishDelta(ckptDir, id, 'git-diff', baseCommit, files);
  result.file_objects = collector.objects;
  return result;
}

/**
 * tar 模式：整树逐文件快照；与上一份 delta 比对后只落变更文件。
 * 首次 checkpoint 会把整树记为 added（这是 tar-full 的既有语义）。
 * @param {object} input
 * @param {string} input.projectDir
 * @param {string} input.ckptDir
 * @param {string} input.id
 * @param {object|null} [input.previousDelta]
 */
function collectTreeDeltaSync(input) {
  const {
    projectDir,
    ckptDir,
    id,
    previousDelta = null,
    maxBlobBytes = DEFAULT_MAX_BLOB_BYTES,
    maxTotalBlobBytes = DEFAULT_MAX_TOTAL_BLOB_BYTES,
  } = input;

  const previous = new Map();
  for (const file of (previousDelta && previousDelta.files) || []) {
    if (file && file.path && file.after_hash) previous.set(file.path, file);
  }

  const current = _walkFilesSync(projectDir);
  const currentSet = new Set(current);
  const collector = _makeObjectCollector(ckptDir, maxBlobBytes, maxTotalBlobBytes);
  const files = [];

  for (const p of current) {
    let stat;
    try {
      stat = fs.statSync(path.join(projectDir, p));
    } catch {
      continue;
    }
    const afterHash = _hashFileSync(path.join(projectDir, p));
    const prior = previous.get(p);
    if (prior && prior.after_hash === afterHash) continue;

    let afterObject = null;
    if (stat.size <= maxBlobBytes) {
      try {
        afterObject = collector.store(fs.readFileSync(path.join(projectDir, p)));
      } catch {
        afterObject = null;
      }
    }

    files.push({
      path: p,
      change: prior ? 'modified' : 'added',
      before_hash: prior ? prior.after_hash : null,
      after_hash: afterHash,
      before_object: prior ? prior.after_object || null : null,
      after_object: afterObject,
      size: stat.size,
      ...(stat.size > maxBlobBytes ? { error: 'blob-too-large' } : {}),
    });
  }

  for (const [p, prior] of previous) {
    if (currentSet.has(p)) continue;
    files.push({
      path: p,
      change: 'deleted',
      before_hash: prior.after_hash || null,
      after_hash: null,
      before_object: prior.after_object || null,
      after_object: null,
      size: 0,
    });
  }

  const result = _finishDelta(ckptDir, id, 'tar-full', null, files);
  result.file_objects = collector.objects;
  return result;
}

function _readDeltaFile(ckptDir, entry) {
  if (!entry || !entry.delta || !entry.delta.file) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(ckptDir, entry.delta.file), 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * 取 manifest 中最近一份可读的 delta（跳过 error/损坏项）。
 */
function loadPreviousDelta(ckptDir, manifest) {
  const checkpoints = (manifest && manifest.checkpoints) || [];
  for (let i = checkpoints.length - 1; i >= 0; i--) {
    const delta = _readDeltaFile(ckptDir, checkpoints[i]);
    if (delta) return delta;
  }
  return null;
}

function readDelta(ckptDir, entry) {
  return _readDeltaFile(ckptDir, entry);
}

/**
 * 校验工作树是否与 delta 的 after 状态逐文件一致。
 * @returns {{ok:boolean, checked:number, mismatches:Array<object>}}
 */
function verifyDelta(projectDir, delta) {
  const mismatches = [];
  let checked = 0;
  for (const file of (delta && delta.files) || []) {
    checked++;
    const absolute = path.join(projectDir, file.path);
    if (!file.after_hash) {
      if (fs.existsSync(absolute)) mismatches.push({ path: file.path, reason: 'expected-absent' });
      continue;
    }
    let actual = null;
    try {
      actual = _hashFileSync(absolute);
    } catch {
      mismatches.push({ path: file.path, reason: 'missing' });
      continue;
    }
    if (actual !== file.after_hash) {
      mismatches.push({ path: file.path, reason: 'hash-mismatch' });
    }
  }
  return { ok: mismatches.length === 0, checked, mismatches };
}

module.exports = {
  DELTA_SCHEMA_VERSION,
  DEFAULT_MAX_BLOB_BYTES,
  DEFAULT_MAX_TOTAL_BLOB_BYTES,
  collectGitDeltaSync,
  collectGitDeltaAsync,
  collectTreeDeltaSync,
  loadPreviousDelta,
  readDelta,
  verifyDelta,
  _isExcluded,
  _walkFilesSync,
};
