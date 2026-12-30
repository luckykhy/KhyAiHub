#!/usr/bin/env node
/**
 * check-litter.js — 智能体卫生检查器（S1 观察者）
 *
 * 用户裁决（2026-11-19）：仓库不再使用 junction/symlink。本检查器替身
 * `python core/scripts/maintenance/organize.py --check`（本机无 Python 解释器，
 * Microsoft Store 残桩不可用），以 Node 实现同一职责：
 *   a) 根目录白名单外条目 + 影子数据家（**根级与子目录面**，复用
 *      check-repo-layout.js 导出的纯函数：findRootJunkEntries /
 *      checkRootShadowDirs / checkShadowDirsSubtree）
 *   b) 全仓 reparse point（junction/symlink）
 *   c) T4 与生成目录之外的 .tmp-* / tmp-* / _tmp* 临时名
 *
 * S1 铁律（PROCESS-008）：恒 exit 0，只记录不阻断。
 * --fix：把未跟踪的临时名文件 / 游离 junction 自动隔离进 T4 housekeeping（留 manifest）。
 *
 * 口径说明：根级「碎片名文件」由 check-repo-layout 的 root-junk 签名负责
 * （ROOT_JUNK_FILE_RES），本器不重复；全树层名的碎片判定噪声过大
 * （合法名如 "KhyOS Desktop (1).exe" 会误伤），故只保留 .tmp-* 这一
 * 高精度签名，其余交给根级硬闸。
 *
 * TMP_NAME 扫描跳过 works/data/ 整个运行时数据区（HK-2 运行时数据只读，
 * `[DESIGN-LAY-003]` §1）：该区由运行时自己写，临时名是它的正常工作方式，
 * 且「应落 T4-transient」这条规则是给源码树的，不是给运行时的——本器只盘点
 * 工作区 litter，不盘点运行时数据，故整区不参与判定。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const GUARD_STAGE = 'S1';
const ROOT = path.resolve(__dirname, '../../..');
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'dist-electron', 'dist-ts',
  'out', 'win-unpacked', 'unpacked', 'coverage', 'release', '.next', 'vendor', 'third_party', 'flutter']);
const TRANSIENT = require('../lib/tierRoots').tierRoots(ROOT).transientHome;
const RUNTIME_DATA = path.join(ROOT, 'works', 'data');
const TMP_NAME_RE = /^\.?tmp[-_.]/i;

// 复用 check-repo-layout 的根级判定。两个函数签名不同，别当同一种用：
//   findRootJunkEntries(entries) —— 吃 Dirent 形数组，返回名字数组
//   checkRootShadowDirs(findings) —— 吃 findings 数组，往里 push，返回 undefined
// 早先统一按 fn(ROOT) 调用，两者都被各自的守卫条件挡成空数组，于是本器对
// 「根上有 .khy 影子树」恒报 0 —— 一个恒绿的检查器比没有检查器更坏。
function rootJunkNames() {
  const g = require('./check-repo-layout.js');
  const entries = fs.readdirSync(ROOT, { withFileTypes: true })
    .map((e) => ({ name: e.name, isDirectory: e.isDirectory() }));
  return g.findRootJunkEntries(entries);
}

function rootShadowDirNames() {
  const g = require('./check-repo-layout.js');
  const sink = [];
  g.checkRootShadowDirs(sink);
  return sink.flatMap((f) => f.full || []);
}

// 子目录面（B8「仓库根**或任何子目录**」）。根级那三个由 root-shadow-dir 负责，
// 这里只接深度 ≥ 1 的那一半。判据仍然只有一份：check-repo-layout 的
// checkShadowDirsSubtree —— 本器只是把它列进 litter 清单，不另写一遍扫描，
// 否则同一个规则会有两套实现，正是「守卫与清单悄悄分叉」的老坑。
function subtreeShadowDirNames() {
  const g = require('./check-repo-layout.js');
  const sink = [];
  g.checkShadowDirsSubtree(sink);
  return sink.flatMap((f) => f.full || []);
}

/** 判据拿不到就报出来，不返回空 —— 空 = 「本仓干净」，那是另一个意思。 */
function viaGuard(fn) {
  try {
    return fn();
  } catch (error) {
    findings.push({ kind: 'guard-unavailable', path: fn.name, hint: `复用判据调用失败：${error.message}` });
    return [];
  }
}

// One traversal for both checks. The old pair walked the tree twice and called
// readlinkSync on every entry (including regular files) to learn it was not a
// link; on Windows the throw/catch per entry dominated the gate. Junctions are
// directories, so only directories need the readlink probe.
function scanLinksAndTmpNames() {
  const links = [];
  const tmps = [];
  (function walk(dir, depth, linksOn, tmpsOn) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      let lst = null;
      if (!e.isSymbolicLink()) {
        try { lst = fs.lstatSync(full); } catch { continue; }
      }
      let isLink = e.isSymbolicLink() || (lst ? lst.isSymbolicLink() : false);
      const isDir = e.isDirectory() || (lst ? lst.isDirectory() : false);
      if (!isLink && isDir) {
        // Junction/reparse points are not always reported as symlinks by dirent.
        try { if (fs.readlinkSync(full) !== '') isLink = true; } catch { /* not a link */ }
      }
      if (isLink) {
        let target = '';
        try { target = fs.readlinkSync(full); } catch { /* keep empty */ }
        if (linksOn) links.push({ path: rel, target });
        continue;
      }
      if (!isDir) {
        if (tmpsOn && TMP_NAME_RE.test(e.name)) tmps.push(rel);
        continue;
      }
      const childLinks = linksOn && !SKIP_DIRS.has(e.name) && depth < 8;
      // HK-2 runtime data is read-only: the tmp-name check never descends there.
      const inTmpSkip = full === TRANSIENT || full.startsWith(TRANSIENT + path.sep)
        || full === RUNTIME_DATA || full.startsWith(RUNTIME_DATA + path.sep);
      const childTmps = tmpsOn && !inTmpSkip && !SKIP_DIRS.has(e.name) && depth < 8;
      if (childLinks || childTmps) walk(full, depth + 1, childLinks, childTmps);
    }
  })(ROOT, 0, true, true);
  return { links, tmps };
}

const findings = [];
for (const name of viaGuard(rootJunkNames)) findings.push({ kind: 'root-junk', path: name, hint: '根目录白名单外残留，隔离进 T4 housekeeping 并留 manifest' });
for (const name of viaGuard(rootShadowDirNames)) findings.push({ kind: 'root-shadow-dir', path: name, hint: 'B8 影子数据家，写入方应走 utils/dataHome 解析器' });
for (const name of viaGuard(subtreeShadowDirNames)) findings.push({ kind: 'shadow-dir-subtree', path: name, hint: 'B8 影子数据家（子目录面），写入方应走 utils/dataHome 解析器' });
const scanned = scanLinksAndTmpNames();
for (const l of scanned.links) findings.push({ kind: 'junction', path: l.path, target: l.target, hint: '用户裁决禁链接；确认消费方后摘除并记录 mklink 重建命令' });
for (const p of scanned.tmps) findings.push({ kind: 'tmp-name', path: p, hint: '临时名文件应落 T4-transient/tmp/' });

const args = process.argv.slice(2);
const doFix = args.includes('--fix');
const fixed = [];

if (doFix) {
  let tracked = new Set();
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    tracked = new Set(out.split('\0').filter(Boolean));
  } catch {
    tracked = new Set();
  }
  const today = new Date().toISOString().slice(0, 10);
  const destRoot = path.join(TRANSIENT, 'tmp', 'housekeeping', today);
  const manifestPath = path.join(destRoot, 'manifest.json');
  let manifest = { date: today, items: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (parsed && Array.isArray(parsed.items)) manifest = { date: parsed.date || today, items: parsed.items };
  } catch {
    /* fresh manifest */
  }
  let manifestChanged = false;

  const pruneEmptyParents = (startDir) => {
    let dir = startDir;
    while (dir.startsWith(ROOT + path.sep) && dir !== ROOT && dir !== TRANSIENT && dir !== RUNTIME_DATA) {
      try {
        const entries = fs.readdirSync(dir);
        if (entries.length > 0) break;
        fs.rmdirSync(dir);
        dir = path.dirname(dir);
      } catch {
        break;
      }
    }
  };

  for (const f of [...findings]) {
    if (tracked.has(f.path)) continue; // never move staged / tracked files
    const abs = path.join(ROOT, f.path);
    if (f.kind === 'tmp-name') {
      try {
        const st = fs.lstatSync(abs);
        if (!st.isFile() && !st.isSymbolicLink()) continue;
        const dest = path.join(destRoot, f.path);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        let finalDest = dest;
        if (fs.existsSync(finalDest)) finalDest = dest + '.' + Date.now();
        fs.renameSync(abs, finalDest);
        const item = {
          kind: 'tmp-quarantine',
          from: f.path,
          to: path.relative(ROOT, finalDest).split(path.sep).join('/'),
        };
        manifest.items.push(item);
        manifestChanged = true;
        fixed.push({ ...f, quarantinedTo: item.to });
        findings.splice(findings.indexOf(f), 1);
      } catch {
        /* leave for report; never fail the observer */
      }
    } else if (f.kind === 'junction') {
      try {
        const st = fs.lstatSync(abs);
        if (!st.isSymbolicLink()) continue;
        fs.unlinkSync(abs);
        pruneEmptyParents(path.dirname(abs));
        const item = { kind: 'junction-removed', path: f.path, target: f.target || '' };
        manifest.items.push(item);
        manifestChanged = true;
        fixed.push({ ...f, removed: true });
        findings.splice(findings.indexOf(f), 1);
      } catch {
        /* leave for report */
      }
    }
  }
  if (manifestChanged) {
    try {
      fs.mkdirSync(destRoot, { recursive: true });
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    } catch {
      /* best effort manifest */
    }
  }
}

const result = { stage: GUARD_STAGE, root: path.basename(ROOT), count: findings.length, fixed, findings };
console.log(JSON.stringify(result, null, 2));
process.exit(0);
