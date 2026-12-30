#!/usr/bin/env node
'use strict';

/**
 * records-backfill-memory.js — 把既有 md 记忆回填成 memory_fact 事件。
 *
 * [DESIGN-ARCH-247] §6 步骤 10 的记忆试点：默认 dry-run，只报告；--apply 才写
 * `<memoryDir>/facts/<type>.jsonl`。可重复执行：最新事实的 content_hash 相同即跳过。
 *
 * 用法：
 *   node core/scripts/maintenance/records-backfill-memory.js
 *   node core/scripts/maintenance/records-backfill-memory.js --apply
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const BACKEND = path.join(ROOT, 'core/runtime/node/backend/src');

const APPLY = process.argv.includes('--apply');
const INFER = process.argv.includes('--infer-missing-identity');
const TIERS = new Set(['user', 'feedback', 'project', 'reference']);

function inferIdentity(filename, parsed) {
  const segments = String(filename).split('/');
  let type = segments.length > 1 && TIERS.has(segments[0]) ? segments[0] : null;
  if (!type) {
    const match = String(filename).match(/^(user|feedback|project|reference)[_-]/);
    if (match) {
      type = match[1];
    }
  }
  // 只补 type，不补 name：无 frontmatter 的 md（dream/memoryBridge 产物）
  // 若按标题推断 name，V2 读会返回推断出的元数据，开/关读不再深度相等。
  // 这类文件先保持 missingIdentity，由人补 frontmatter 后再回填。
  const name = parsed.frontmatter && parsed.frontmatter.name ? parsed.frontmatter.name : null;
  if (!type || !name) {
    return null;
  }
  return { type, name, inferred: true };
}

function main() {
  const memdir = require(path.join(BACKEND, 'memdir', 'memdir'));
  const memorySlug = require(path.join(BACKEND, 'memdir', 'memorySlug'));
  const memoryFact = require(path.join(BACKEND, 'records', 'memoryFact'));

  const memoryDir = require(path.join(BACKEND, 'memdir', 'paths')).getMemoryDir();
  const entries = memdir.listMemories();
  const { facts } = memoryFact.latestFacts(memoryDir);

  const summary = {
    memoryDir,
    mode: APPLY ? 'apply' : 'dry-run',
    inferMissingIdentity: INFER,
    scanned: 0,
    missingIdentity: 0,
    inferable: 0,
    unchanged: 0,
    planned: 0,
    written: 0,
    errors: [],
  };

  for (const listed of entries) {
    summary.scanned += 1;
    const filename = listed && listed.filename;
    if (!filename) {
      continue;
    }
    if (path.basename(filename).startsWith('dream_')) {
      // dream_* 属于 memory_daily_event，不进入 memory_fact 回填。
      continue;
    }
    try {
      const parsed = memdir.readMemory(filename);
      let fm = parsed.frontmatter || {};
      if (!fm.type || !fm.name) {
        const inferred = inferIdentity(filename, parsed);
        if (!inferred || !INFER) {
          if (inferred) {
            summary.inferable += 1;
          } else {
            summary.missingIdentity += 1;
          }
          continue;
        }
        fm = { ...fm, ...inferred };
      }
      const key = memorySlug.memoryKey(fm.type, fm.name);
      const id = memoryFact.factId(key);
      const hash = memoryFact.contentHash(fm.description || '', parsed.body || '');
      const current = facts.get(id);
      if (current && current.content_hash === hash) {
        summary.unchanged += 1;
        continue;
      }
      summary.planned += 1;
      if (APPLY) {
        memoryFact.appendMemoryFact({
          memoryDir,
          key,
          op: current ? 'update' : 'create',
          type: fm.type,
          name: fm.name,
          description: fm.description || '',
          body: parsed.body || '',
          tier: fm.tier,
          updated: fm.updated,
          filename,
          ...(fm.inferred ? { inferred: true } : {}),
          writer: 'records-backfill-memory',
        });
        summary.written += 1;
      }
    } catch (err) {
      summary.errors.push({
        filename,
        message: err && err.message ? err.message : String(err),
      });
    }
  }

  console.log(JSON.stringify(summary, null, 2));
  if (summary.errors.length > 0) {
    process.exitCode = 1;
  }
}

main();
