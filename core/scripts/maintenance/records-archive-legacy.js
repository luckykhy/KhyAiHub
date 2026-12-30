#!/usr/bin/env node
'use strict';

/**
 * records-archive-legacy.js — 旧格式归档进 T3（[DESIGN-ARCH-247] §6 步骤 11）。
 *
 * 只归档、不删除：源文件保持原样，归档副本写入 <archiveHome>/records-legacy/。
 *   checkpoints/<projectHash>/<file>[.gz]
 *   memory/<relative path>.gz
 * 每次运行追加 records-legacy/manifest.jsonl，记录 source/archive 的 sha256。
 *
 * 用法：
 *   node core/scripts/maintenance/records-archive-legacy.js [--dry-run|--apply]
 *        [--root CHECKPOINTS_DIR] [--memory-dir MEMORY_DIR] [--out OUT_DIR]
 *        [--no-memory] [--json]
 * 默认 dry-run；只有 --apply 才写文件。
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.resolve(__dirname, '../../..');
const BACKEND = path.join(ROOT, 'core/runtime/node/backend/src');

function parseArgs(argv) {
  const args = {
    apply: false,
    memory: true,
    json: false,
    root: null,
    memoryDir: null,
    out: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--apply') args.apply = true;
    else if (value === '--dry-run') args.apply = false;
    else if (value === '--no-memory') args.memory = false;
    else if (value === '--json') args.json = true;
    else if (value === '--root') args.root = argv[++i];
    else if (value.startsWith('--root=')) args.root = value.slice('--root='.length);
    else if (value === '--memory-dir') args.memoryDir = argv[++i];
    else if (value.startsWith('--memory-dir=')) args.memoryDir = value.slice('--memory-dir='.length);
    else if (value === '--out') args.out = argv[++i];
    else if (value.startsWith('--out=')) args.out = value.slice('--out='.length);
    else if (value === '--help' || value === '-h') {
      console.log(
        'usage: records-archive-legacy.js [--dry-run|--apply] [--root DIR] ' +
          '[--memory-dir DIR] [--out DIR] [--no-memory] [--json]'
      );
      process.exit(0);
    } else {
      throw new Error('unknown argument: ' + value);
    }
  }
  return args;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function walkFiles(rootDir, predicate) {
  const files = [];
  const walk = (dir, relDir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relDir ? relDir + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && predicate(rel)) {
        files.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return files.sort();
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const { getDataDir, getArchiveHome } = require(path.join(BACKEND, 'utils', 'dataHome'));
  const checkpointsRoot = path.resolve(args.root || getDataDir('checkpoints'));
  const outRoot = path.resolve(args.out || path.join(getArchiveHome(), 'records-legacy'));

  let memoryDir = null;
  if (args.memory) {
    if (args.memoryDir) {
      memoryDir = path.resolve(args.memoryDir);
    } else {
      const { getMemoryDir } = require(path.join(BACKEND, 'memdir', 'paths'));
      memoryDir = getMemoryDir();
    }
  }

  const report = {
    apply: args.apply,
    checkpointsRoot,
    memoryDir,
    outRoot,
    checkpoints: { scanned: 0, archived: 0, skipped: 0, bytes: 0 },
    memory: { scanned: 0, archived: 0, skipped: 0, bytes: 0 },
    entries: [],
  };

  const manifestPath = path.join(outRoot, 'manifest.jsonl');
  const manifestLines = [];

  const archiveOne = (sourcePath, archivePath, bucket) => {
    bucket.scanned++;
    let source;
    try {
      source = fs.readFileSync(sourcePath);
    } catch (error) {
      report.entries.push({ error: error.message, source: sourcePath });
      return;
    }
    const sourceHash = sha256(source);
    const stat = fs.statSync(sourcePath);
    bucket.bytes += stat.size;

    if (fs.existsSync(archivePath)) {
      bucket.skipped++;
      return;
    }

    const payload = archivePath.endsWith('.gz') && !archivePath.endsWith('.tar.gz')
      ? zlib.gzipSync(source, { level: 9 })
      : source;

    if (args.apply) {
      fs.mkdirSync(path.dirname(archivePath), { recursive: true });
      const tmp = `${archivePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, payload);
      fs.renameSync(tmp, archivePath);
      manifestLines.push(
        JSON.stringify({
          ts: new Date().toISOString(),
          source: sourcePath,
          archive: archivePath,
          source_sha256: sourceHash,
          source_bytes: stat.size,
          archive_bytes: payload.length,
        })
      );
    }
    bucket.archived++;
    report.entries.push({
      source: sourcePath,
      archive: archivePath,
      source_sha256: sourceHash,
      source_bytes: stat.size,
      archive_bytes: payload.length,
    });
  };

  // 1) 工作区检查点：manifest/patch/tar/stash/delta 全部归档。
  const checkpointFiles = walkFiles(checkpointsRoot, (rel) =>
    /(manifest\.json|\.patch|\.tar\.gz|\.stash\.json|\.delta\.json)$/.test(rel)
  );
  for (const rel of checkpointFiles) {
    const sourcePath = path.join(checkpointsRoot, rel);
    const segments = rel.split('/');
    const project = segments.length > 1 ? segments[0] : 'root';
    const filename = segments[segments.length - 1];
    const archiveName = filename.endsWith('.gz') ? filename : filename + '.gz';
    archiveOne(sourcePath, path.join(outRoot, 'checkpoints', project, archiveName), report.checkpoints);
  }

  // 2) 记忆 md：只归档不删除。
  if (memoryDir && fs.existsSync(memoryDir)) {
    const memoryFiles = walkFiles(memoryDir, (rel) => rel.endsWith('.md') && !rel.endsWith('.tmp.md'));
    for (const rel of memoryFiles) {
      archiveOne(
        path.join(memoryDir, rel),
        path.join(outRoot, 'memory', rel + '.gz'),
        report.memory
      );
    }
  }

  if (args.apply && manifestLines.length > 0) {
    fs.mkdirSync(outRoot, { recursive: true });
    fs.appendFileSync(manifestPath, manifestLines.join('\n') + '\n', 'utf-8');
    report.manifest = manifestPath;
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      [
        `mode: ${report.apply ? 'APPLY' : 'DRY-RUN'}`,
        `checkpoints: scanned=${report.checkpoints.scanned} archived=${report.checkpoints.archived} ` +
          `skipped=${report.checkpoints.skipped} bytes=${report.checkpoints.bytes}`,
        `memory:      scanned=${report.memory.scanned} archived=${report.memory.archived} ` +
          `skipped=${report.memory.skipped} bytes=${report.memory.bytes}`,
        `out: ${outRoot}`,
        report.manifest ? `manifest: ${report.manifest}` : 'manifest: (not written in dry-run)',
      ].join('\n')
    );
  }
}

main();
