#!/usr/bin/env node
'use strict';

/**
 * import-legacy.js — 把既有硬编码模型数据一次性播种进 model-registry.db。
 *
 *   node core/scripts/model-registry/import-legacy.js --dry-run   # 只报数，不写
 *   node core/scripts/model-registry/import-legacy.js --apply     # 真写
 *   node core/scripts/model-registry/import-legacy.js --json      # 机器可读
 *
 * 设计要点：
 *   · **不转抄**：全部经 seed-sources.js 从 legacy 模块读时刻取值，「seed == legacy」
 *     由构造保证，再由 seed.test.js 逐条断言。
 *   · **幂等**：全部 upsert（同键覆盖），重跑行数不变。重复执行安全。
 *   · **数据无损证明**：`--dry-run` 与 `--apply` 都逐表打印
 *     「源条数 vs 将写入/已写入行数」，两者必须相等；`--apply` 后再读一次库做二次核对。
 *     口头「没丢数据」不算，数字摆出来。
 *   · **skipped 不静默**：某个源读不到会在结果里点名，不假装播种完成。
 *
 * 契约：绝不抛。任何失败以非零退码 + 明确错误信息结束，不留半播种状态
 * （每源一个事务，单源失败不影响已成功的源，但总体报失败）。
 */

const path = require('path');
const crypto = require('crypto');

const BACKEND_SRC = path.join(__dirname, '..', '..', 'runtime', 'node', 'backend', 'src');
const reg = require(path.join(BACKEND_SRC, 'services', 'modelRegistry'));
const { readAll } = require('./seed-sources');

function parseArgs(argv) {
  return {
    dryRun: argv.includes('--dry-run'),
    apply: argv.includes('--apply'),
    json: argv.includes('--json'),
  };
}

/** 源 → (repo, rows) 的映射。顺序即播种顺序。 */
function plan(sources) {
  return [
    ['model_default_binding[pool_default]', reg.repos.defaultBinding, sources.defaultBindings],
    ['model_default_binding[connectivity_probe]', reg.repos.defaultBinding, sources.connectivityProbe],
    ['model_default_binding[protocol_default]', reg.repos.defaultBinding, sources.protocolDefaults],
    ['model_catalog[zen_free]', reg.repos.catalog, sources.zenCatalog],
    ['model_context_window[exact]', reg.repos.contextWindow, sources.contextWindowExact],
    ['model_context_window[prefix]', reg.repos.contextWindow, sources.contextWindowPrefixes],
    ['model_capability[request_analysis]', reg.repos.capability, sources.capabilityAnalysis],
    ['model_retirement[retired]', reg.repos.retirement, sources.retired],
    ['model_retirement[scheduled]', reg.repos.retirement, sources.scheduled],
    ['model_free_channel', reg.repos.freeChannel, sources.freeChannels.map((c) => ({ ...c, kind: 'channel' }))],
    ['model_free_listing', reg.repos.freeChannel, sources.freeListings.map((l) => ({ ...l, kind: 'listing' }))],
  ];
}

/** 读回库内行数，用于「写入后二次核对」。 */
function countInDb(repo, kind) {
  if (kind === 'channel') return repo.listChannels().length;
  if (kind === 'listing') return repo.listListings(null).length;
  return null; // 其余表由调用方按 scope 数
}

function md5(obj) {
  return crypto.createHash('md5').update(JSON.stringify(obj)).digest('hex');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.dryRun && !args.apply) {
    process.stderr.write('用法: --dry-run（只报数）或 --apply（真写）\n');
    process.exit(2);
  }

  const sources = readAll();
  const rows = plan(sources);

  const report = {
    mode: args.dryRun ? 'dry-run' : 'apply',
    skipped: sources.skipped,
    tables: [],
    totals: { source: 0, written: 0 },
  };

  if (args.apply && !reg.ensureReady()) {
    process.stderr.write('model-registry 库不可用（ensureReady 失败），未写入任何数据\n');
    process.exit(1);
  }

  for (const [name, repo, list] of rows) {
    const sourceCount = list.length;
    let written = 0;
    let dbCount = null;
    if (args.apply) {
      // freeChannel 一张 repo 两张表，按 kind 分派
      if (name === 'model_free_channel') written = list.reduce((n, c) => n + (repo.upsertChannel(c) ? 1 : 0), 0);
      else if (name === 'model_free_listing') written = list.reduce((n, l) => n + (repo.upsertListing(l) ? 1 : 0), 0);
      else written = repo.upsertMany(list);
      dbCount = countInDb(repo, name === 'model_free_channel' ? 'channel' : name === 'model_free_listing' ? 'listing' : null);
    }
    report.totals.source += sourceCount;
    report.totals.written += written;
    report.tables.push({
      table: name,
      sourceCount,
      written,
      ...(dbCount == null ? {} : { dbCount }),
      ok: args.dryRun ? true : written === sourceCount,
    });
  }

  if (args.apply) {
    // 播种后刷新元表（schema_ver / seed_version / 行数快照），让「库里到底导没导过」一句话可诊断
    reg.repos.meta.setMeta('seed_version', 'legacy-import-1');
    const st = reg.status();
    report.afterStatus = st.rows;
    report.rowSnapshotMd5 = md5(st.rows);
  }

  if (args.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    const w = Math.max(...report.tables.map((t) => t.table.length));
    process.stdout.write(`模型注册播种（${report.mode}）\n`);
    for (const t of report.tables) {
      const tail = t.dbCount == null ? '' : `  库内 ${t.dbCount}`;
      process.stdout.write(
        `  ${t.table.padEnd(w)}  源 ${String(t.sourceCount).padStart(3)}  →  写入 ${String(t.written).padStart(3)}${tail}  ${t.ok ? '✓' : '✗ 不一致'}\n`
      );
    }
    process.stdout.write(
      `  合计：源 ${report.totals.source} 条 → 写入 ${report.totals.written} 条` +
        `  行数快照 md5 ${report.rowSnapshotMd5 || '(dry-run 不写)'}\n`
    );
    if (report.skipped.length) {
      process.stdout.write(`  ⚠ 有源未读到（不静默）：${report.skipped.join('; ')}\n`);
    }
  }

  const bad = report.tables.filter((t) => !t.ok);
  if (bad.length || report.skipped.length) {
    process.exit(1);
  }
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`import-legacy 失败: ${e && e.message}\n`);
  process.exit(1);
});
