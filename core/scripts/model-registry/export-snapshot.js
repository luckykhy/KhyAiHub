#!/usr/bin/env node
'use strict';

/**
 * export-snapshot.js — 从 model-registry.db 导出 bundled snapshot。
 *
 *   node core/scripts/model-registry/export-snapshot.js            # 导出到 backend/config/models/
 *   node core/scripts/model-registry/export-snapshot.js --check    # 只比对不落盘（防快照腐烂）
 *
 * 为什么需要它：snapshot 是「新装 / 库打不开」时的第 4 优先级兜底。它必须能**从库里
 * 重新导出且逐字节一致**，否则就是一个悄悄腐烂的第二真源。
 * `--check` 就是干这个的：从当前库导出后与磁盘上的 snapshot 逐字节 diff，不一致即红。
 *
 * ⚠ 落点必须是 **backend 包内的 config/models/**（不是仓库根的 config/）：
 *   读取方 core/runtime/node/backend/src/services/modelRegistry/snapshot.js 的 SNAPSHOT_REL
 *   是 `config/models/registry.snapshot.json`，**相对 utils/dataHome.getAppHome()**。
 *   而 backend 的 npm 包 `files` 白名单含 "config/" —— 打包后该目录正落在已装机器的
 *   app home 下，两边才接得上。
 *   2026-11-27 修正：本脚本原先写到**仓库根** config/models/，与读取方的 app home
 *   对不上 → 快照在源码树里能看见、运行时读不到（getAppHome() 指向数据家），
 *   且仓库根凭空多出一个未登记的顶层目录（layer-registry 亮红）。
 *   判据同款：backend/config/models/ 下本来就住着 features.json / pricing.json /
 *   routing.json / routing-modes.json —— 快照是它们的同类。
 *
 * 契约：绝不抛。失败以非零退码 + 明确信息结束。
 */

const fs = require('fs');
const path = require('path');

const BACKEND_SRC = path.join(__dirname, '..', '..', 'runtime', 'node', 'backend', 'src');
const reg = require(path.join(BACKEND_SRC, 'services', 'modelRegistry'));
const snapshot = require(path.join(BACKEND_SRC, 'services', 'modelRegistry', 'snapshot'));

// 与读取方 snapshot.js 的 SNAPSHOT_REL 语义对齐：相对 **backend 包根**的 config/models/。
// backend 包根 = core/runtime/node/backend/（其 package.json 的 files 白名单含 "config/"）。
const OUT = path.join(__dirname, '..', '..', 'runtime', 'node', 'backend', 'config', 'models', 'registry.snapshot.json');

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
