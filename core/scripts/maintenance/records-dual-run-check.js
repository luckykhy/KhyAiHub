#!/usr/bin/env node
'use strict';

/**
 * records-dual-run-check.js — 双轨观察期的只读对账器（[DESIGN-ARCH-247] §6 步骤 11）。
 *
 * 只读，不写任何文件。核对：
 *   1. facts/*.jsonl 的最新事实集合 ↔ memory 目录里的 md 文件；
 *   2. 同一 (type,name) 是否仍产生多个 fact id（根因 3.1 的回归）；
 *   3. fact.legacy_filename 是否存在对应 md（孤儿事实）；
 *   4. md 的 description+body 与 fact 的语义内容哈希是否一致；
 *   5. MEMORY.md 的 md 链接集合 ↔ 实际 md 文件集合。
 *
 * 用法：
 *   node core/scripts/maintenance/records-dual-run-check.js [--memory-dir DIR] [--strict] [--json]
 * 退出码：errors 非空 → 1；--strict 时 warnings 也计入。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const BACKEND = path.join(ROOT, 'core/runtime/node/backend/src');

function parseArgs(argv) {
  const args = { strict: false, json: false, memoryDir: null };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--strict') args.strict = true;
    else if (value === '--json') args.json = true;
    else if (value === '--memory-dir') args.memoryDir = argv[++i];
    else if (value.startsWith('--memory-dir=')) args.memoryDir = value.slice('--memory-dir='.length);
    else if (value === '--help' || value === '-h') {
      console.log('usage: records-dual-run-check.js [--memory-dir DIR] [--strict] [--json]');
      process.exit(0);
    } else {
      throw new Error('unknown argument: ' + value);
    }
  }
  return args;
}

function walkMarkdown(rootDir) {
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
        if (entry.name.startsWith('.')) continue;
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        if (entry.name === 'MEMORY.md' || entry.name === 'README.md') continue;
        // dream_* 是记忆日志（memory_daily_event），不是 memory_fact。
        if (entry.name.startsWith('dream_')) continue;
        files.push(rel);
      }    }
  };
  walk(rootDir, '');
  return files.sort();
}

function main() {
  const args = parseArgs(process.argv.slice(2));

  const memdir = require(path.join(BACKEND, 'memdir', 'memdir'));
  const { latestFacts, contentHash } = require(path.join(BACKEND, 'records', 'memoryFact'));

  let memoryDir = args.memoryDir;
  if (!memoryDir) {
    const { getMemoryDir } = require(path.join(BACKEND, 'memdir', 'paths'));
    memoryDir = getMemoryDir();
  }
  memoryDir = path.resolve(memoryDir);

  const report = {
    memoryDir,
    generated_at: new Date().toISOString(),
    counts: {},
    errors: [],
    warnings: [],
  };

  const { facts, errors: readErrors } = latestFacts(memoryDir);
  for (const err of readErrors) report.errors.push({ check: 'facts-jsonl-parse', ...err });

  const mdFiles = walkMarkdown(memoryDir);
  const mdByFilename = new Map();
  for (const filename of mdFiles) {
    // logs/ 是每日日志，不是 memory_fact；无 name 的 md 也不是记忆实体。
    if (filename === 'logs' || filename.startsWith('logs/')) continue;
    try {
      const raw = fs.readFileSync(path.join(memoryDir, filename), 'utf-8');
      const parsed = memdir.parseFrontmatter(raw);
      if (!parsed.frontmatter || !parsed.frontmatter.name) {
        report.counts.md_without_frontmatter = (report.counts.md_without_frontmatter || 0) + 1;
        report.warnings.push({ check: 'md-without-frontmatter', filename });
        continue;
      }
      mdByFilename.set(filename, parsed);
    } catch (error) {
      report.errors.push({ check: 'md-read', filename, message: error.message });
    }
  }

  report.counts.facts = facts.size;
  report.counts.md_files = mdByFilename.size;

  const byIdentity = new Map();
  const referencedFilenames = new Set();
  let contentMismatches = 0;

  for (const fact of facts.values()) {
    const identity = fact.type + '\u0000' + fact.name;
    if (!byIdentity.has(identity)) byIdentity.set(identity, []);
    byIdentity.get(identity).push(fact.id);

    if (!fact.legacy_filename) {
      report.warnings.push({
        check: 'fact-without-filename',
        id: fact.id,
        type: fact.type,
        name: fact.name,
      });
      continue;
    }
    referencedFilenames.add(fact.legacy_filename);
    const md = mdByFilename.get(fact.legacy_filename);
    if (!md) {
      report.errors.push({
        check: 'orphan-fact',
        id: fact.id,
        type: fact.type,
        name: fact.name,
        filename: fact.legacy_filename,
      });
      continue;
    }
    const factHash = contentHash(fact.description, String(fact.body || '').trim());
    const mdHash = contentHash(md.frontmatter.description, String(md.body || '').trim());
    if (factHash !== mdHash) {
      contentMismatches++;
      report.errors.push({
        check: 'content-mismatch',
        id: fact.id,
        filename: fact.legacy_filename,
        fact_hash: factHash,
        md_hash: mdHash,
      });
    }
  }

  report.counts.content_mismatches = contentMismatches;

  for (const [identity, ids] of byIdentity) {
    if (ids.length > 1) {
      const [type, name] = identity.split('\u0000');
      report.errors.push({ check: 'duplicate-identity', type, name, ids });
    }
  }

  for (const filename of mdByFilename.keys()) {
    if (!referencedFilenames.has(filename)) {
      report.warnings.push({ check: 'unreferenced-md', filename });
    }
  }

  // MEMORY.md 链接集合 vs 实际 md 集合（索引是投影，不应出现断链）。
  const indexPath = path.join(memoryDir, 'MEMORY.md');
  if (fs.existsSync(indexPath)) {
    const text = fs.readFileSync(indexPath, 'utf-8');
    const links = new Set();
    const regex = /\]\(([^)]+\.md)\)/g;
    let match;
    while ((match = regex.exec(text)) !== null) {
      links.add(match[1].replace(/^\.\//, ''));
    }
    report.counts.memory_index_links = links.size;
    for (const link of links) {
      if (!mdByFilename.has(link)) {
        report.warnings.push({ check: 'memory-index-dangling-link', link });
      }
    }
    for (const filename of mdByFilename.keys()) {
      if (!links.has(filename)) {
        report.warnings.push({ check: 'memory-index-missing-link', filename });
      }
    }
  } else {
    report.warnings.push({ check: 'memory-index-absent', path: indexPath });
  }

  const failed = report.errors.length > 0 || (args.strict && report.warnings.length > 0);
  report.ok = !failed;

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      [
        `memoryDir: ${report.memoryDir}`,
        `facts: ${report.counts.facts}  md: ${report.counts.md_files}  ` +
          `content_mismatches: ${report.counts.content_mismatches}`,
        `errors: ${report.errors.length}  warnings: ${report.warnings.length}`,
        `result: ${report.ok ? 'OK' : 'FAIL'}`,
      ].join('\n')
    );
    for (const err of report.errors) {
      console.log('ERROR ' + JSON.stringify(err));
    }
    for (const warning of report.warnings) {
      console.log('WARN  ' + JSON.stringify(warning));
    }
  }

  process.exit(failed ? 1 : 0);
}

main();
