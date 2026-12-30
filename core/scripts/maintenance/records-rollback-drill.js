#!/usr/bin/env node
'use strict';

/**
 * records-rollback-drill.js — 关开关回退演练（[DESIGN-ARCH-247] §6 步骤 11）。
 *
 * 只读：在同一个进程里先以 KHY_RECORD_MEMORY_V2=0 读一批记忆，再以 =1 读同一批，
 * 逐文件比较 {frontmatter, body, exists}。任何差异都说明「读开关可回退」不成立。
 *
 * 用法：
 *   node core/scripts/maintenance/records-rollback-drill.js [--memory-dir DIR] [--sample N] [--json]
 * 退出码：有差异 → 1。
 */

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('util');

const ROOT = path.resolve(__dirname, '../../..');
const BACKEND = path.join(ROOT, 'core/runtime/node/backend/src');

function parseArgs(argv) {
  const args = { json: false, memoryDir: null, sample: 500 };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--json') args.json = true;
    else if (value === '--memory-dir') args.memoryDir = argv[++i];
    else if (value.startsWith('--memory-dir=')) args.memoryDir = value.slice('--memory-dir='.length);
    else if (value === '--sample') args.sample = Number(argv[++i]);
    else if (value.startsWith('--sample=')) args.sample = Number(value.slice('--sample='.length));
    else if (value === '--help' || value === '-h') {
      console.log('usage: records-rollback-drill.js [--memory-dir DIR] [--sample N] [--json]');
      process.exit(0);
    } else {
      throw new Error('unknown argument: ' + value);
    }
  }
  if (!Number.isFinite(args.sample) || args.sample <= 0) {
    throw new Error('--sample must be a positive number');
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
        if (entry.name.startsWith('.') || entry.name === 'logs') continue;
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        if (entry.name === 'MEMORY.md' || entry.name === 'README.md') continue;
        if (entry.name.startsWith('dream_')) continue;
        files.push(rel);
      }
    }
  };
  walk(rootDir, '');
  return files.sort();
}

function snapshot(entries, memdir) {
  return entries.map((filename) => {
    const value = memdir.readMemory(filename);
    return {
      filename,
      exists: value.exists,
      frontmatter: value.frontmatter || {},
      body: value.body || '',
    };
  });
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.memoryDir) {
    process.env.KHY_MEMORY_DIR = path.resolve(args.memoryDir);
  }

  const memdir = require(path.join(BACKEND, 'memdir', 'memdir'));
  const { getMemoryDir } = require(path.join(BACKEND, 'memdir', 'paths'));
  const { latestFacts } = require(path.join(BACKEND, 'records', 'memoryFact'));

  const memoryDir = getMemoryDir();
  const all = walkMarkdown(memoryDir);
  const entries = all.slice(0, args.sample);
  const { facts } = latestFacts(memoryDir);

  const originalV2 = process.env.KHY_RECORD_MEMORY_V2;
  const originalDual = process.env.KHY_RECORD_MEMORY_DUALWRITE;
  let off;
  let on;
  try {
    process.env.KHY_RECORD_MEMORY_V2 = '0';
    off = snapshot(entries, memdir);
    process.env.KHY_RECORD_MEMORY_V2 = '1';
    process.env.KHY_RECORD_MEMORY_DUALWRITE = '1';
    on = snapshot(entries, memdir);
  } finally {
    if (originalV2 === undefined) delete process.env.KHY_RECORD_MEMORY_V2;
    else process.env.KHY_RECORD_MEMORY_V2 = originalV2;
    if (originalDual === undefined) delete process.env.KHY_RECORD_MEMORY_DUALWRITE;
    else process.env.KHY_RECORD_MEMORY_DUALWRITE = originalDual;
  }

  const mismatches = [];
  for (let i = 0; i < entries.length; i++) {
    if (!isDeepStrictEqual(off[i], on[i])) {
      mismatches.push({
        filename: entries[i],
        off: off[i],
        on: on[i],
      });
    }
  }

  const report = {
    memoryDir,
    sampled: entries.length,
    total_md: all.length,
    facts: facts.size,
    v2_candidates: entries.filter((filename) =>
      [...facts.values()].some((fact) => fact.legacy_filename === filename)
    ).length,
    mismatches,
    ok: mismatches.length === 0,
    generated_at: new Date().toISOString(),
  };

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      [
        `memoryDir: ${report.memoryDir}`,
        `sampled: ${report.sampled}/${report.total_md}  facts: ${report.facts}`,
        `v2_candidates: ${report.v2_candidates}`,
        `mismatches: ${mismatches.length}`,
        `result: ${report.ok ? 'OK' : 'FAIL'}`,
      ].join('\n')
    );
  }

  process.exit(report.ok ? 0 : 1);
}

main();
