#!/usr/bin/env node
/**
 * size-audit.js — 体积生命周期体检（把散在四个脚本里的体积判据一次跑完并汇总）。
 *
 *   node core/scripts/maintenance/size-audit.js            # 体检：只报告，不删任何东西
 *   node core/scripts/maintenance/size-audit.js --apply    # 体检 + 执行白名单回收（会真删）
 *
 * ## 为什么要有这个入口
 *
 * 体积治理的判据散在四处，各管一段，但一次体检要人手动敲四条命令：
 *
 *   check-repo-size.js --strict        体积预算线（项目体积 / 产物路径棘轮 / 残留 / bundle）
 *   check-build-root.js --audit-clean  清理登记表缺口（磁盘上有产物但登记表管不到）
 *   clean.js                          可回收清单（干跑）
 *
 * 散着放的代价是**没人跑**。2026-11-25 治理完 768.9 MB，一夜之间回弹 60.9 MB
 * （桌面端构建 + 模块打包各写回一份产物）——因为没有任何一个入口会在收工时
 * 把「你又堆了多少」摆到面前。本脚本是那个入口：一条命令，四条线一个结论。
 *
 * ## 边界
 *
 * - 默认**不删任何东西**（clean.js 走干跑）；`--apply` 才真删，且删的只是
 *   clean.js 白名单内的可再生产物（有 rebuild 命令可复现）。
 * - 不碰数据家（`works/data`）里的活体数据：那里是运行态，不是产物。
 * - 退出码：有 error 级发现则 1（体积超预算 / 登记表有 gap），否则 0。
 */
'use strict';

const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');

/** 跑一个仓内脚本，合并 stdout/stderr。 */
function run(rel, args) {
  const r = spawnSync(process.execPath, [path.join(ROOT, rel), ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
}

/** 取输出末尾 n 行（前面的表头太长，结论在尾部）。 */
function tail(text, n) {
  const lines = String(text).trim().split('\n');
  return lines.slice(-n).join('\n');
}

const apply = process.argv.includes('--apply');
const sections = [];

const size = run('core/scripts/ci/check-repo-size.js', ['--strict']);
sections.push(
  `【1/3】体积预算门禁 —— ${size.code === 0 ? '✅ 通过' : '❌ 超预算'}\n${tail(size.out, 11)}`,
);

const audit = run('core/scripts/ci/check-build-root.js', ['--audit-clean', '--strict']);
sections.push(
  `【2/3】清理登记表体检 —— ${audit.code === 0 ? '✅ gap=0' : '❌ 有路径管不到'}\n${tail(audit.out, 7)}`,
);

const clean = run('core/scripts/maintenance/clean.js', apply ? ['--apply'] : []);
sections.push(
  `【3/3】可回收清单（${apply ? '已执行 --apply' : '干跑，不删任何东西'}）\n${tail(clean.out, 13)}`,
);

const failed = size.code !== 0 || audit.code !== 0;
console.log(sections.join('\n\n'));
console.log(
  failed
    ? '\n❌ 体积体检未全绿：先看上面哪条线红了（预算超了跑 npm run clean，登记表有 gap 就补 clean.js 的 TARGETS 或 RESERVED_TARGETS）。'
    : '\n✅ 体积体检全绿。',
);
process.exit(failed ? 1 : 0);
