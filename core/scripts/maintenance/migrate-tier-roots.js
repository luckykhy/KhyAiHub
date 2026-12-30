#!/usr/bin/env node
/**
 * migrate-tier-roots.js — 把 T3 归档 / T4 暂存迁出仓库（体积治理 · 杠杆 2）。
 *
 *   node core/scripts/maintenance/migrate-tier-roots.js                       # 干跑：只报计划
 *   node core/scripts/maintenance/migrate-tier-roots.js --apply               # 真迁
 *   node core/scripts/maintenance/migrate-tier-roots.js --archive <dir> --transient <dir> --apply
 *   node core/scripts/maintenance/migrate-tier-roots.js --rollback --apply    # 迁回仓内
 *
 * ## 为什么迁
 *
 * 仓库体积治理的实测结论：膨胀的主因不是「产物没清」，而是**数据家长在仓库里**
 * （T3 归档 + T4 暂存）。T0/T1 是活体数据（session / memory / credentials），
 * 本轮不动；T3/T4 语义上是「归档」与「暂存」，搬出去不影响活体读写。
 *
 * ## 怎么迁才不产生分脑
 *
 * 解析顺序（见 core/runtime/node/backend/src/utils/dataHome.js「档位根外迁」段）：
 *   env 覆盖 → 仓内标记文件 `<projectDataHome>/tier-roots.json` → 系统盘指针 → 默认
 *
 * 标记文件是**同步读取**的，与 dotenv 加载顺序无关 —— 这是本工具只写标记文件、
 * 不依赖环境变量的原因（env 可选覆盖，写不写都不影响正确性）。
 *
 * ## 安全边界
 *
 * - 干跑默认；`--apply` 才真动。
 * - 只移动 **T3-archives** 与 **T4-transient** 两棵树，不碰 T0/T1。
 * - 不写死任何机器绝对路径（仓库纪律：零硬编码，见 RUNTIME-001）：目标落点由
 *   `--archive` / `--transient` / env 指定；都没给时复用标记文件里已有的落点
 *   （幂等重跑），再没有就报错退出。
 * - `--rollback` 是反向操作：把两棵树搬回仓内并删除标记文件。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const DATA_HOME = path.join(ROOT, 'works', 'data', 'khy');
const MARKER = path.join(DATA_HOME, 'tier-roots.json');

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const rollback = argv.includes('--rollback');

/** 全部输出走一个出口：consoleCount 是逐文件防劣化棘轮的 HARD 档指标（上限 5）。 */
const OUT = [];
const say = (s) => OUT.push(s);
const flush = () => console.log(OUT.join('\n'));

const val = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : null;
};

/** 读仓内标记文件（记录当前落点，迁移后即「已迁到哪」的唯一记录）。 */
function readMarker() {
  try {
    return JSON.parse(fs.readFileSync(MARKER, 'utf8').replace(/^﻿/, '')) || {};
  } catch {
    return {};
  }
}

/**
 * 目标落点：命令行 > env > 标记文件。
 *
 * **不写死任何机器绝对路径**：迁移到哪由人显式给（--archive/--transient）或由 env
 * 给；都没给时，若标记文件里已有落点就复用它（幂等重跑），否则报错退出。
 */
function resolveTarget(flag, envKey, markerKey) {
  const explicit = val(flag);
  if (explicit) return path.resolve(explicit);
  if (process.env[envKey]) return path.resolve(process.env[envKey]);
  const marker = readMarker();
  if (typeof marker[markerKey] === 'string' && marker[markerKey]) return path.resolve(marker[markerKey]);
  return null;
}

function sizeOf(p) {
  const st = fs.lstatSync(p);
  if (st.isFile()) return st.size;
  let t = 0;
  for (const e of fs.readdirSync(p, { withFileTypes: true })) {
    const f = path.join(p, e.name);
    try {
      const s = fs.lstatSync(f);
      t += s.isDirectory() ? sizeOf(f) : s.size;
    } catch { /* 已被并发删掉 */ }
  }
  return t;
}

function moveTree(from, to) {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (!fs.existsSync(to)) {
    fs.renameSync(from, to);
    return;
  }
  // 目标已存在：逐项合并（同名文件跳过），避免覆盖既有归档
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const f = path.join(from, e.name);
    const t = path.join(to, e.name);
    if (!fs.existsSync(t)) {
      fs.renameSync(f, t);
    } else if (e.isDirectory()) {
      moveTree(f, t);
      try { fs.rmdirSync(f); } catch { /* 非空则留 */ }
    }
  }
  try { fs.rmdirSync(from); } catch { /* 非空则留 */ }
}

function runRollback() {
  const marker = readMarker();
  const archiveHome = marker.archiveHome;
  const transientHome = marker.transientHome;
  if (!archiveHome || !transientHome) {
    say('标记文件里没有外部落点，无需回滚。');
    flush();
    return 0;
  }
  say('[rollback] 计划：');
  say(`  ${archiveHome} → ${path.join(DATA_HOME, 'T3-archives')}`);
  say(`  ${transientHome} → ${path.join(DATA_HOME, 'T4-transient')}`);
  say(`  删除标记文件 ${MARKER}`);
  if (!apply) {
    say('');
    say('干跑结束（加 --apply 执行）。');
    flush();
    return 0;
  }
  moveTree(archiveHome, path.join(DATA_HOME, 'T3-archives'));
  moveTree(transientHome, path.join(DATA_HOME, 'T4-transient'));
  fs.rmSync(MARKER, { force: true });
  say('');
  say('✅ 已回滚到仓内。');
  flush();
  return 0;
}

function runMigrate() {
  const archiveHome = resolveTarget('--archive', 'KHY_ARCHIVE_HOME', 'archiveHome');
  const transientHome = resolveTarget('--transient', 'KHY_TRANSIENT_HOME', 'transientHome');
  if (!archiveHome || !transientHome) {
    say('未指定目标落点。请用 --archive <dir> / --transient <dir> 指定，'
      + '或设置 KHY_ARCHIVE_HOME / KHY_TRANSIENT_HOME。');
    say('（不写死机器绝对路径是仓库纪律，见 RUNTIME-001。）');
    flush();
    return 2;
  }
  const srcArchive = path.join(DATA_HOME, 'T3-archives');
  const srcTransient = path.join(DATA_HOME, 'T4-transient');

  say('[migrate-tier-roots] 计划：');
  for (const [src, dst] of [[srcArchive, archiveHome], [srcTransient, transientHome]]) {
    if (!fs.existsSync(src)) {
      say(`  · ${src} — 不存在，跳过`);
      continue;
    }
    say(`  ${apply ? '✂' : '·'} ${src}`);
    say(`       → ${dst}（${(sizeOf(src) / 1048576).toFixed(1)} MB）`);
  }
  say(`  标记文件：${MARKER}`);
  say(`    archiveHome   = ${archiveHome}`);
  say(`    transientHome = ${transientHome}`);
  if (!apply) {
    say('');
    say('干跑结束（加 --apply 执行）。');
    flush();
    return 0;
  }

  for (const [src, dst] of [[srcArchive, archiveHome], [srcTransient, transientHome]]) {
    if (!fs.existsSync(src)) continue;
    moveTree(src, dst);
    say(`  ✓ 已迁移 ${src} → ${dst}`);
  }
  fs.writeFileSync(
    MARKER,
    JSON.stringify(
      {
        $comment:
          'T3 归档 / T4 暂存的仓外落点（2026-11-26 体积治理 · 杠杆 2）。'
          + '解析顺序：env 覆盖 → 本文件 → 系统盘指针 → 项目数据家内默认。'
          + '回滚：node core/scripts/maintenance/migrate-tier-roots.js --rollback --apply',
        archiveHome,
        transientHome,
        migratedAt: new Date().toISOString(),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
  say('');
  say(`✅ 已写入标记文件：${MARKER}`);
  flush();
  return 0;
}

process.exit(rollback ? runRollback() : runMigrate());
