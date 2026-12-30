#!/usr/bin/env node
'use strict';

/**
 * records-rebuild-index.js — 从 memory_fact 重建 T2 索引。
 *
 * [DESIGN-ARCH-247] §6 步骤 9：索引是派生投影，删了能重建。
 * 输出（同名目录 <T2>/cache/records/）：
 *   - memory-index.json  人读降级形态（Node < 22.5 也可用）
 *   - memory-index.db    SQLite 形态（node:sqlite 可用时）
 *   - record-index.db    跨实体 record_index + record_fts（node:sqlite 可用时）
 * 不读写任何真源；任何一份删掉都能由 facts/*.jsonl 重建。
 *
 * 用法：node core/scripts/maintenance/records-rebuild-index.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const BACKEND = path.join(ROOT, 'core/runtime/node/backend/src');

function main() {
  const { getMemoryDir } = require(path.join(BACKEND, 'memdir', 'paths'));
  const { getDataDir, getDataHome } = require(path.join(BACKEND, 'utils', 'dataHome'));
  const projection = require(path.join(BACKEND, 'records', 'projection'));

  const memoryDir = getMemoryDir();
  const dataHome = getDataHome();
  const outDir = getDataDir('cache', 'records');

  const json = projection.writeMemoryIndex({
    memoryDir,
    outFile: path.join(outDir, 'memory-index.json'),
    format: 'json',
  });

  const result = { memoryDir, json, sqlite: projection.sqliteAvailable() };
  if (result.sqlite) {
    result.db = projection.writeMemoryIndex({
      memoryDir,
      outFile: path.join(outDir, 'memory-index.db'),
      format: 'sqlite',
    });
    result.recordIndex = projection.writeRecordIndex({
      memoryDir,
      dataHome,
      outFile: path.join(outDir, 'record-index.db'),
    });
  } else {
    result.degraded = 'node:sqlite unavailable (Node < 22.5); only JSON index written';
  }

  console.log(JSON.stringify({ ...result, rebuilt: true }, null, 2));
}

main();
