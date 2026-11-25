#!/usr/bin/env node
'use strict';

/**
 * export-snapshot.js — 从 model-registry.db 导出 bundled snapshot。
 *
 *   node scripts/model-registry/export-snapshot.js            # 导出到 config/models/
 *   node scripts/model-registry/export-snapshot.js --check    # 只比对不落盘（防快照腐烂）
 *
 * 为什么需要它：snapshot 是「新装 / 库打不开」时的第 4 优先级兜底。它必须能**从库里
 * 重新导出且逐字节一致**，否则就是一个悄悄腐烂的第二真源。
 * `--check` 就是干这个的：从当前库导出后与磁盘上的 snapshot 逐字节 diff，不一致即红。
 *
 * 契约：绝不抛。失败以非零退码 + 明确信息结束。
 */

const fs = require('fs');
const path = require('path');

const BACKEND_SRC = path.join(__dirname, '..', '..', 'runtime', 'node', 'backend', 'src');
const reg = require(path.join(BACKEND_SRC, 'services', 'modelRegistry'));
const snapshot = require(path.join(BACKEND_SRC, 'services', 'modelRegistry', 'snapshot'));

const OUT = path.join(__dirname, '..', '..', 'config', 'models', 'registry.snapshot.json');

function build() {
  const defaultBinding = {};
  for (const scope of ['pool_default', 'connectivity_probe', 'protocol_default']) {
    const m = reg.resolver.resolveDefaultBindingMap(scope);
    if (Object.keys(m).length) defaultBinding[scope] = m;
  }
  return {
    schemaVersion: 1,
    defaultBinding,
    contextWindow: {
      exact: reg.resolver.resolveContextWindowExact(),
      prefix: reg.resolver.resolveContextWindowPrefixes(),
    },
    capability: { request_analysis: reg.resolver.resolveCapabilityAnalysis() },
  };
}

function main() {
  const checkOnly = process.argv.includes('--check');
  if (!reg.ensureReady()) {
    process.stderr.write('model-registry 库不可用，无法导出快照\n');
    process.exit(1);
  }
  const built = build();
  const text = `${JSON.stringify(built, null, 2)}\n`;

  if (checkOnly) {
    let current = '';
    try {
      current = fs.readFileSync(OUT, 'utf8');
    } catch {
      process.stderr.write(`快照不存在: ${path.relative(process.cwd(), OUT)}\n`);
      process.exit(1);
    }
    if (current !== text) {
      process.stderr.write('快照已腐烂：从库重新导出的结果与磁盘上的 snapshot 不一致\n');
      process.stderr.write(`  期望 ${text.length} 字节，实际 ${current.length} 字节\n`);
      process.exit(1);
    }
    process.stdout.write(`快照一致（${text.length} 字节）\n`);
    process.exit(0);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, text, 'utf8');
  process.stdout.write(`已导出 ${path.relative(process.cwd(), OUT)}（${text.length} 字节）\n`);
  process.exit(0);
}

main();
