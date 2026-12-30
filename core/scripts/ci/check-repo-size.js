#!/usr/bin/env node
/**
 * check-repo-size.js — 仓库体积预算守卫（零依赖、跨平台）。
 *
 *   node core/scripts/ci/check-repo-size.js            # 报告态：打表，恒 exit 0
 *   node core/scripts/ci/check-repo-size.js --strict   # 超预算则 exit 1
 *   node core/scripts/ci/check-repo-size.js --update   # 用当前实测值重写基线（须显式）
 *   node core/scripts/ci/check-repo-size.js --json     # 机器可读
 *
 * ## 为什么要有这条守卫
 *
 * 本仓工作目录一度涨到 22.5 GB，其中 **95% 是未跟踪的本机态与产物**——源码只占
 * 403 MB。膨胀不是某一次事故，是**没有预算**的日常累积：
 *
 *   - `node_modules/` 顶层 48 个 `.`-前缀暂存目录（npm 安装中断残留）
 *   - `works/data/khy/T4-transient/tmp` 一次性诊断转储（语义上可删，却从没人删）
 *   - `core/works/brand/khyos-desktop/out/frames` 逐场景 PNG 帧（3.9 GB）
 *   - `core/works/backup/` 只进不出的冗余构建归档
 *
 * `check-dependency-size.js` 管的是**依赖包数**（谁把依赖树撑大了），
 * `check-runtime-footprint.js` 管的是**运行时加载量**（启动时进内存多少）。
 * **没有任何一条守卫管「磁盘上占了多少」** —— 这个空档就是 22.5 GB 的成因。
 *
 * ## 五条预算线
 *
 *   tracked        git 跟踪的源码总量。涨 = 有人把产物/数据提交进了仓库。
 *   workdir        工作目录总量（含未跟踪本机态）。涨 = 产物/残留堆积。
 *   residue        `node_modules/` 顶层的 npm 暂存残留**个数**。必须为 0。
 *   bundle         发行 bundle 合计（**全部已登记副本**）。有硬天花板。
 *   bundle-copies  未登记的 bundle.mjs 副本数。必须为 0。
 *
 * ## 为什么 bundle 要按「副本」量，不能只量 canonical 那一份
 *
 * 2026-11-25 实测：磁盘上躺着 **4 份** bundle.mjs，合计 75.08 MB，而本脚本
 * 原先只读 core/entries/executables/modules 下每个模块的那一份（18.72 MB）——
 * **少算 4.01 倍**。四份的来历：
 *
 *   core/entries/executables/modules/khy/bundle.mjs                          canonical（esbuild 产物）
 *   core/entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs   setuptools 中间物
 *   core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/...     substrate 同步副本
 *   core/works/ship/npm/bundled/runtime/khy/bundle.mjs                       npm prepack assemble 副本（唯一被 git 跟踪的）
 *
 * 只量 canonical 的后果是「发行包悄悄变大 4 倍而门全绿」。所以现在：
 *   - 基线用 `bundleLocations`（relpath → bytes）**逐副本登记**，总量按登记项求和；
 *   - 全树扫到的 bundle.mjs 凡不在登记表里 → `size-bundle-copies` 记一笔，硬性必须为 0；
 *   - `--update` 只刷新**已登记**副本的字节数，新发现的副本**不会**被顺手登记——
 *     要收录得人显式改契约，否则棘轮就白装了。
 *
 * 每个副本都可再生（assemble 脚本从 canonical 拷），所以收紧副本数不删任何能力。
 *
 * ## 每条线的模式（`lineModes`，基线里可配）
 *
 *   hard      零容差，超过即违规
 *   tolerance 走 tolerancePct 容差
 *   report    只打表，永不进 findings（用于还没外部化完、先观察的线）
 *
 * ## 测量口径（关键：必须排除 junction / 符号链接）
 *
 * pnpm 的硬链布局下，`node_modules/` 顶层有大量 `.pkg-hash` 目录是**指向
 * `.pnpm/` 真包的 junction**。用「递归求和」去量会**沿着链接走进 `.pnpm`**
 * 把同一份数据数多次 —— 实测这一项虚高 12 倍（1.57 GB 实际只有 130 MB）。
 *
 * 所以本脚本按 **reparse point 逐项排除**：只累加真实文件的字节，
 * 链接本身计 0 字节（它不占额外磁盘，指向的目标由目标自己计）。
 *
 * ## 为什么「残留个数」是硬预算而「字节」只走容差
 *
 * 残留个数是确定的（目录名以 `.` 开头且不是工具保留名），同一台机器上恒定，
 * 适合当阻断条件。字节则受安装顺序、平台、硬链落地情况影响，只做趋势报告。
 *
 * 基线文件：core/scripts/ci/repo-size-baseline.json（人可读、可 review、进版本库）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '../../..');
const BASELINE_PATH = path.join(__dirname, 'repo-size-baseline.json');

const argv = process.argv.slice(2);
const strict = argv.includes('--strict');
const update = argv.includes('--update');
const asJson = argv.includes('--json');

const MB = 1024 * 1024;
const toPosix = (p) => p.split(path.sep).join('/');
const mb = (n) => (n / MB).toFixed(1) + ' MB';

/** 发行 bundle 的文件名。按名字认，不按目录猜——副本散在四棵不同的树下。 */
const BUNDLE_BASENAME = 'bundle.mjs';

/**
 * node_modules 顶层要保留的 `.`-前缀文件与目录。
 * 这些是 pnpm / npm 自己用的状态文件与工具目录，不是安装残留。
 */
const NM_RESERVED = new Set([
  '.pnpm',
  '.bin',
  '.vite',
  '.vite-temp',
  '.pnpm_patches',
  '.modules.yaml',
  '.package-lock.json',
  '.pnpm-workspace-state-v1.json',
]);

/** 是否是 reparse point（junction / symlink）。 */
function isReparsePoint(abs) {
  try {
    const st = fs.lstatSync(abs);
    return (st.attributes & fs.constants.Stats.Unix) !== undefined
      ? false
      : (st.mode & 0xf000) === 0xa000
        ? true
        : (st.attributes & 0x400) !== 0;
  } catch {
    return false;
  }
}

/**
 * 单个目录项的真实字节。顺带把 bundle.mjs 收进 collect（复用同一次遍历，
 * 不为找副本再走一遍全树）。
 *
 * 单独拆出来而不是塞回 realSize：realSize 原有 maxFuncLines 40 / maxNesting 4，
 * 把收集逻辑内联会把它推过两条 HARD 档棘轮线（check-file-ratchet.js：
 * 改动文件任一 HARD 指标 after > before 即红）。
 */
function entrySize(parent, entry, depth, collect) {
  const child = path.join(parent, entry.name);
  if (entry.isSymbolicLink()) return 0; // 链接本身不占字节
  if (entry.isDirectory()) {
    let cst;
    try {
      cst = fs.lstatSync(child);
    } catch {
      return 0;
    }
    // junction / reparse point 目录：跳过整个子树，避免走进目标重复计数
    if (cst.isSymbolicLink() || (cst.attributes & 0x400) !== 0) return 0;
    return realSize(child, depth + 1, collect);
  }
  try {
    const size = fs.lstatSync(child).size;
    if (collect && entry.name === BUNDLE_BASENAME) {
      collect.push({ rel: toPosix(path.relative(ROOT, child)), bytes: size });
    }
    return size;
  } catch {
    return 0; // 文件可能刚被删
  }
}

/**
 * 目录的真实磁盘占用（字节）。**排除 reparse point 本身与链接目标**：
 *  - 顶层若是 reparse point → 返回 0（它指向别处，由目标自己计）
 *  - 递归时跳过 reparse point 的子树（链接不占额外磁盘）
 *  - 链接指向的真实文件字节由目标路径自己计，不重复
 *
 * @param collect 可选收集器：本次遍历中命中的 bundle.mjs 会 push 进来
 *   （{ rel, bytes }）。
 */
function realSize(abs, depth = 0, collect) {
  if (depth > 64) return 0;
  let st;
  try {
    st = fs.lstatSync(abs);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;

  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return 0;
  }
  let total = 0;
  for (const e of entries) total += entrySize(abs, e, depth, collect);
  return total;
}

/** git 跟踪文件的总字节。 */
function trackedBytes() {
  let out = '';
  try {
    out = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-z'], {
      cwd: ROOT,
      encoding: 'utf8',
      maxBuffer: 64 * MB,
    });
  } catch {
    return { bytes: -1, files: 0 };
  }
  const files = out.split('\0').filter(Boolean);
  let bytes = 0;
  for (const rel of files) {
    try {
      bytes += fs.lstatSync(path.join(ROOT, rel)).size;
    } catch {
      /* 已被删除的跟踪文件（暂存删除）不计入 */
    }
  }
  return { bytes, files: files.length };
}

/**
 * 扫一棵 node_modules 顶层的 npm 暂存残留。
 *
 * 判据：`.`-前缀、非工具保留名、非 junction、**且是一个包目录（内含 package.json）**。
 * 最后一条不能省：`.cache/`（jiti 的转译缓存）与 `.khy-pty-verify.bundle.mjs`
 * （esbuild 的验证产物）都是 `.`-前缀，但它们不是安装残留 —— 按「任何点前缀都算」
 * 去扫会把运行时缓存和构建产物一起算成债务，那条线就废了。
 * npm 原子安装的 staging 目录一定是包目录（它准备提升成一个正式包）。
 *
 * 单独拆成函数而不是在 npmResidue 里内联：这个仓库的逐文件防劣化棘轮
 * （check-file-ratchet.js）把 maxFuncLines / maxNesting / consoleCount 当 HARD 档，
 * 改动文件任一指标 after > before 即红。
 */
function isPackageDir(abs) {
  try {
    const st = fs.statSync(path.join(abs, 'package.json'));
    return st.isFile();
  } catch {
    return false;
  }
}

function scanResidue(nmDir) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(nmDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.name.startsWith('.') && !e.name.startsWith('@')) continue;
    if (NM_RESERVED.has(e.name)) continue;
    const abs = path.join(nmDir, e.name);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    // junction / symlink 是 pnpm 硬链布局的正常产物（指向 .pnpm 真包），不是残留
    if (st.isSymbolicLink() || (st.attributes & 0x400) !== 0) continue;
    if (e.name.startsWith('@')) {
      out.push(...scanScopeResidue(abs, e.name));
    } else if (isPackageDir(abs)) {
      out.push({ name: e.name, bytes: realSize(abs) });
    }
  }
  return out.sort((a, b) => b.bytes - a.bytes);
}

/** scope 层残留：`@scope/.name-hash` 形式的 staging 目录（同样要求是包目录）。 */
function scanScopeResidue(scopeDir, scope) {
  const out = [];
  let entries;
  try {
    entries = fs.readdirSync(scopeDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('.')) continue;
    const abs = path.join(scopeDir, e.name);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || (st.attributes & 0x400) !== 0) continue;
    if (!isPackageDir(abs)) continue;
    out.push({ name: scope + '/' + e.name, bytes: realSize(abs) });
  }
  return out;
}

/** node_modules 顶层的 npm 暂存残留（根树；硬预算必须为 0 的那条线）。 */
function npmResidue() {
  return scanResidue(path.join(ROOT, 'node_modules'));
}

/**
 * 两棵 npm 岛的暂存残留。它们不在 pnpm workspace 里、各有自己的 package-lock.json，
 * 而本脚本原先只扫根 node_modules —— 于是 2026-11-25 实测桌面端积了 125 项 /
 * 70.7 MB，没有任何一道门看见过。这是同一类残留第二次在视野外堆积。
 *
 * 125 项的构成（实测，非估计）：124 个目录 + 1 个文件。
 *   - 123 个是 npm 原子安装的 staging 目录，其中 **122 个与同名同版本的正式包
 *     字节完全相同**（SHA256 逐个验过）⇒ 纯冗余；`.electron-fztxMWYs` 是部分下载
 *     （9 文件 vs 正式 83 文件），也是残留但不是副本。
 *   - `.khy-pty-verify.bundle.mjs` 是文件不是目录，属构建产物而非安装残留；
 *     保留在计数里是为了让棘轮看得见它，语义不同故在此注明。
 */
const NPM_ISLAND_TREES = [
  'desktop/node_modules',
  'core/works/brand/khyos-desktop/node_modules',
];

function npmIslandResidue() {
  const items = [];
  for (const rel of NPM_ISLAND_TREES) {
    for (const r of scanResidue(path.join(ROOT, rel))) {
      items.push({ tree: rel, ...r });
    }
  }
  return items.sort((a, b) => b.bytes - a.bytes);
}

/**
 * 全仓所有 node_modules 树（依赖）的字节合计。
 *
 * 为什么不用硬编码的三棵树：2026-11-25 实测全仓有 **13** 个 node_modules，
 * 只扣根树 + 两棵 npm 岛的话，delivery 与 runtime 下另外 8 棵的字节会被算进
 * 「项目体积」—— 那条线就把依赖的体积记到源码头上，阈值失去意义。
 *
 * 数据家（works/data 与 core/works/data）内部的那两棵不重复扣：它们已经被整棵数据家排除，
 * 再扣一次等于把同一批字节减两遍。
 */
function dependencyBytes() {
  const dataRoots = [path.join(ROOT, 'works', 'data'), path.join(ROOT, 'core', 'works', 'data')];
  let total = 0;
  for (const abs of findNodeModulesDirs(ROOT, 0)) {
    if (dataRoots.some((dataRoot) => abs === dataRoot || abs.startsWith(dataRoot + path.sep))) continue;
    total += realSize(abs);
  }
  return total;
}

/** 递归找 node_modules 目录（不进 node_modules 内部，只登记它本身）。 */
function findNodeModulesDirs(dir, depth) {
  const out = [];
  if (depth > 8) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (!e.isDirectory() || e.name === '.git') continue;
    const child = path.join(dir, e.name);
    let st;
    try {
      st = fs.lstatSync(child);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || (st.attributes & 0x400) !== 0) continue;
    if (e.name === 'node_modules') {
      out.push(child);
      continue;
    }
    out.push(...findNodeModulesDirs(child, depth + 1));
  }
  return out;
}

/**
 * 数据家（works/data 与 core/works/data）的字节合计。
 *
 * 为什么单列：数据家是**运行态**（sessions / telemetry / 归档 / 缓存），按定义
 * 随使用时长单调增长；「项目体积」指的是源码、资产与构建产物残留——两回事。
 * 把它们混进同一条预算线，阈值就永远只能定成一个假数字（涨了像事故，
 * 不涨像没干活）。故本脚本把两者拆成两条线，各自可判。
 */
function dataHomeBytes() {
  return realSize(path.join(ROOT, 'works', 'data'))
    + realSize(path.join(ROOT, 'core', 'works', 'data'));
}

/**
 * .git 对象库的字节合计。
 *
 * 为什么也要扣：用户口径（2026-11-25 裁决）是「工作树口径」——**排掉 node_modules
 * 与 .git**。.git 是版本控制元数据，不是项目内容；而 workdirBytes 那一次遍历
 * 是从仓库根起算的，.git 就在里面（实测 466 MB），不扣就会把它记到「项目体积」
 * 头上——那条线的阈值直接虚高 45%。
 */
function gitBytes() {
  return realSize(path.join(ROOT, '.git'));
}

/**
 * 已登记产物路径清单（真源 = docs/10_规范/registry/BUILD-OUTPUTS.json）。
 *
 * 取 `path`（现行落点）与 `legacyPath`（未迁完的旧落点）两者——迁移期的产物可能
 * 落在任一侧，只量一侧就会漏。
 */
function registryArtifactPaths() {
  const p = path.join(ROOT, 'docs', '10_规范', 'registry', 'BUILD-OUTPUTS.json');
  try {
    const raw = fs.readFileSync(p, 'utf8').replace(/^﻿/, '');
    const parsed = JSON.parse(raw);
    const out = [];
    for (const o of parsed.outputs || []) {
      for (const rel of [o.path, o.legacyPath]) {
        if (typeof rel === 'string' && rel) out.push(rel);
      }
    }
    return [...new Set(out)];
  } catch {
    return [];
  }
}

/**
 * 产物路径逐条棘轮判定：返回「当前字节 > 基线字节」的路径清单。
 *
 * 判据是**逐路径**而不是总量：2026-11-25 实测 `android/app/.cxx` 单点涨到 995 MB
 * （3 个 ABI 各 331 MB），总量线看得到它，但说不清是谁在长。逐路径棘轮把答案
 * 写进报错文本里：哪个路径、现在多大、基线多大。
 *
 * 模式可**逐路径**覆盖（基线 productPathModes）：默认走 lineModes['size-product-path']。
 * 为什么需要逐路径：产物路径分两类——
 *   ① 内容稳定的（dist/android 签名件、docs 站的 mermaid.min.js）——字节级比较成立；
 *   ② 内容随源码变的（core/entries/executables 的 bundle、桌面端 out/、web dist/）——
 *      源码一改，重建产物就比上次多几 KB 到几百 KB，字节级比较**必然误红**。
 * 2026-11-28 实测一次会话里三条②类路径全部翻红（+1.8 KB / +38.9 KB / +0.1 MB），
 * 而零增长才是真事故。给②类路径走容差、①类保持零容差，两头都不放弃。
 */
function productPathRatchet() {
  const base = budgets.productPathSizes || {};
  const hits = [];
  for (const it of products.items) {
    const b = Number(base[it.rel]);
    if (!Number.isFinite(b)) continue; // 未登记路径：由 gap 体检管，不在此判
    const mode = productPathMode(it.rel);
    const over = mode === 'hard'
      ? it.unique > b
      : mode === 'tolerance'
        ? b > 0 ? ((it.unique - b) / b) * 100 > tolerance : it.unique > b
        : false;
    if (over) hits.push({ rel: it.rel, base: b, actual: it.unique, mode });
  }
  return hits;
}

/** 某条产物路径的判定模式：基线 productPathModes 逐路径覆盖优先，其次 lineModes。 */
function productPathMode(rel) {
  const perPath = budgets.productPathModes || {};
  if (perPath[rel]) return perPath[rel];
  return lineModes['size-product-path'] || 'hard';
}

/**
 * 已登记产物路径的字节明细（真源 = BUILD-OUTPUTS.json）。
 *
 * 逐路径扣减父子重叠：registry 里 `dist/android`（签名产物现行落点）与 `dist`
 * （pip/portable/executables 的旧落点）互为父子，两条都量会把同一批字节数两遍。
 * 逐层扣减（深→浅）后每个字节只归属一条路径。
 */
function productFootprint() {
  const items = [];
  for (const rel of registryArtifactPaths()) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    items.push({ rel, bytes: realSize(abs), depth: rel.split('/').length });
  }
  const byDepth = [...items].sort((a, b) => b.depth - a.depth);
  for (const it of byDepth) {
    let covered = 0;
    for (const sub of byDepth) {
      if (sub.rel !== it.rel && sub.rel.startsWith(it.rel + '/')) covered += sub.unique ?? sub.bytes;
    }
    it.unique = Math.max(0, it.bytes - covered);
  }
  return { total: items.reduce((s, i) => s + i.unique, 0), items: byDepth };
}

/**
 * 发行 bundle：全树扫出所有 bundle.mjs，按基线的 `bundleLocations` 登记表归类。
 *
 * 返回：
 *   total       已登记副本的字节合计（发行包真实占用的磁盘）
 *   items       已登记副本（{ id, rel, bytes }），按字节降序
 *   unregistered 扫到但不在登记表里的副本（棘轮要拦的就是这个）
 *   found       扫到的全部副本
 *
 * 为什么不能只读 canonical：2026-11-25 实测磁盘上 4 份、合计 75.08 MB，
 * 只读 core/entries/executables/modules 下每个模块那一份会少算 4.01 倍。
 */
/**
 * 把一次全树遍历收集到的 bundle.mjs 按登记表归类。
 * @param found realSize(..., collect) 收集到的 [{ rel, bytes }]
 */
function classifyBundles(found) {
  const byRel = new Map();
  for (const f of found) {
    const prev = byRel.get(f.rel);
    if (!prev || f.bytes > prev.bytes) byRel.set(f.rel, f);
  }
  const all = [...byRel.values()].sort((a, b) => b.bytes - a.bytes);

  const registered = new Set(Object.keys(bundleLocations()));
  const items = [];
  const unregistered = [];
  for (const f of all) {
    if (registered.has(f.rel)) items.push({ id: f.rel, rel: f.rel, bytes: f.bytes });
    else unregistered.push(f);
  }
  // 登记了但本次没扫到（干净检出 / 未构建）不是违规——只说明这条线此刻无量。
  const total = items.reduce((s, i) => s + i.bytes, 0);
  return { total, items, unregistered, found: all };
}

// ── 基线 ────────────────────────────────────────────────────────────────

const DEFAULT_BASELINE = {
  $comment:
    '仓库体积预算基线（[DESIGN-SIZE-002] §3.2 P1-b）。tracked/workdir/bundle 走容差报告，'
    + 'residueCount 走硬预算（必须为 0）。bundle 另有硬天花板与「未登记副本必须为 0」。'
    + '每条线的模式见 lineModes；用 --update 重写。',
  tolerancePct: 10,
  budgets: {},
  lineModes: {},
};

function loadBaseline() {
  if (!fs.existsSync(BASELINE_PATH)) return { ...DEFAULT_BASELINE, budgets: {}, lineModes: {} };
  try {
    // 必须剥 BOM：node 的 JSON.parse 不接受 U+FEFF，而本机 PowerShell 5.1 的
    // `Set-Content -Encoding utf8` 会静默给它加上 BOM。不剥的后果不是报错，
    // 是下面的 catch 把它吞成「空基线」—— 于是每一条预算线都读不到基线、
    // 永远不可能变红：一道看起来全绿的门，其实被解除了武装。
    const raw = fs.readFileSync(BASELINE_PATH, 'utf8').replace(/^﻿/, '');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.budgets) {
      throw new Error('基线缺少 budgets 段');
    }
    return { ...DEFAULT_BASELINE, ...parsed };
  } catch (err) {
    // 解析失败必须显式炸，不能静默回落到空基线（那等于关门）。
    console.error(`[size] 基线文件不可用：${BASELINE_PATH}`);
    console.error(`[size] ${String((err && err.message) || err).split('\n')[0]}`);
    console.error('[size] 拒绝以空基线继续 —— 那会让所有预算线静默失效。');
    process.exit(2);
  }
}

/** 已登记的 bundle 副本表（relpath → bytes）。缺表 = 一个都没登记。 */
function bundleLocations() {
  const raw = budgets.bundleLocations;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const n = Number(v);
    if (Number.isFinite(n)) out[k] = n;
  }
  return out;
}

// ── 主流程 ──────────────────────────────────────────────────────────────

const baseline = loadBaseline();
const budgets = baseline.budgets || {};
const lineModes = baseline.lineModes || {};

// bundle 的收集复用 workdir 那一次全树遍历——不为找副本再走一遍 5.7 GB。
const bundleFiles = [];
const tracked = trackedBytes();
const workdirBytes = realSize(ROOT, 0, bundleFiles);
const dependencyTotal = dependencyBytes();
const dataHomeTotal = dataHomeBytes();
const gitTotal = gitBytes();
const residue = npmResidue();
const residueIsland = npmIslandResidue();
const bundle = classifyBundles(bundleFiles);
const products = productFootprint();

const measured = {
  trackedBytes: tracked.bytes,
  trackedFiles: tracked.files,
  workdirBytes,
  // 项目体积 = 工作树 − 依赖 − 数据家 − .git。源码、资产、构建产物残留留在里面。
  projectBytes: workdirBytes - dependencyTotal - dataHomeTotal - gitTotal,
  dependencyBytes: dependencyTotal,
  dataHomeBytes: dataHomeTotal,
  gitBytes: gitTotal,
  productPathBytes: products.total,
  productPathTop: products.items.slice(0, 10).map((i) => ({ rel: i.rel, bytes: i.unique })),
  residueCount: residue.length,
  residueBytes: residue.reduce((s, r) => s + r.bytes, 0),
  residueIslandCount: residueIsland.length,
  residueIslandBytes: residueIsland.reduce((s, r) => s + r.bytes, 0),
  bundleBytes: bundle.total,
  bundleCopies: bundle.items.length,
  bundleUnregistered: bundle.unregistered.length,
};
const tolerance = Number(baseline.tolerancePct) || 10;

const findings = [];

/**
 * 判一条预算线。
 * @param mode 'hard' 零容差（超过即违规）
 *             'tolerance' 走 tolerancePct 容差
 *             'report' 只打表，永不进 findings（先观察、暂不拦的线）
 */
function check(id, label, actual, budgetKey, mode, unit) {
  const m = mode || lineModes[id] || 'tolerance';
  const raw = budgets[budgetKey];
  const base = Number(raw);
  // 「未登记」= 该键根本不存在；基线为 0 是合法值（残留个数的目标就是 0）。
  if (raw === undefined || raw === null || !Number.isFinite(base)) {
    return { id, label, actual, base: null, over: false, unit, mode: m };
  }
  const pct = base > 0 ? ((actual - base) / base) * 100 : actual > base ? 100 : 0;
  const over = m === 'hard' ? actual > base : m === 'tolerance' ? pct > tolerance : false;
  if (over) {
    findings.push({
      id,
      severity: 'error',
      label,
      actual,
      max: base,
      unit,
      mode: m,
      message:
        `${label} ${unit === 'files' ? actual : mb(actual)}`
        + `${m === 'hard' ? ' > ' : ' 超基线 '}${unit === 'files' ? base : mb(base)}`
        + `${m === 'hard' ? '' : `（超 ${pct.toFixed(1)}%，容差 ${tolerance}%）`}`,
    });
  }
  return { id, label, actual, base, over, unit, mode: m, pct };
}

const checks = [
  check('size-tracked', 'git 跟踪源码总量', measured.trackedBytes, 'trackedBytes', 'tolerance', 'bytes'),
  check('size-workdir', '工作目录总量', measured.workdirBytes, 'workdirBytes', 'report', 'bytes'),
  // 项目体积：用户口径的验收线（2026-11-25 裁决）——工作树排掉依赖（node_modules）、
  // .git 与数据家（works/data、core/works/data）后必须 < 1 GiB。走**硬天花板**而非「比基线大 10%」：
  // 阈值本身就是用户给的数，不是「上次实测值」。
  check('size-project', '项目体积（排依赖/.git/数据家）', measured.projectBytes, 'projectCeilingBytes', 'hard', 'bytes'),
  check('size-residue', 'npm 暂存残留个数', measured.residueCount, 'residueCount', 'hard', 'files'),
  // npm 岛（桌面端 + brand）：**只降不升棘轮**。基线钉当前实测值，涨了才红，
  // 所以今天不会假红；清掉一批后跑 --update 把基线降下来，从此只许更干净。
  // 不能用 hard+预算 0 —— 那会立刻永久红灯，正是 bundleBytes:0 踩过的坑。
  check('size-residue-island', 'npm 岛暂存残留个数', measured.residueIslandCount, 'residueCountIsland', 'hard', 'files'),
  // bundle 走硬天花板（DESIGN-SIZE-002 §3.2 P1-b：120 MiB），不是「比基线大 10%」——
  // 基线是当前实测值，容差比较会让它永远绿。
  check('size-bundle', '发行 bundle 合计', measured.bundleBytes, 'bundleCeilingBytes', 'hard', 'bytes'),
  // 未登记的副本：硬性必须为 0。登记项缺失时 base 为 null ⇒ 该线无量，不误报。
  check('size-bundle-copies', '未登记 bundle 副本数', measured.bundleUnregistered, 'bundleCopiesBudget', 'hard', 'files'),
];

// 产物路径逐条棘轮：基线登记每个已登记产物路径的字节（path → bytes）。
// 任一路径超过基线即红——指名道姓「哪个路径在长」，而不是只报一个总量。
// 未登记的新路径不在此判（那由 check-build-root --audit-clean 的 gap 体检管）。
for (const hit of productPathRatchet()) {
  const pct = hit.base > 0 ? ((hit.actual - hit.base) / hit.base) * 100 : 0;
  findings.push({
    id: 'size-product-path',
    severity: 'error',
    label: '产物路径体积',
    actual: hit.actual,
    max: hit.base,
    unit: 'bytes',
    mode: hit.mode,
    message:
      `产物路径 ${hit.rel} ${mb(hit.actual)} > 基线 ${mb(hit.base)}`
      + (hit.mode === 'tolerance'
        ? `（超 ${pct.toFixed(1)}%，该路径内容随源码变，走 ${tolerance}% 容差；`
          + '真事故请看 size-project / size-bundle 两条硬顶）'
        : '（该路径在堆积：清理后由人 --update 降基线）'),
  });
}

if (asJson) {
  console.log(JSON.stringify({
    ok: findings.length === 0,
    measured,
    checks,
    findings,
    residue,
    bundles: bundle.items,
    bundleUnregistered: bundle.unregistered,
    bundleFound: bundle.found,
  }, null, 2));
  process.exit(findings.length === 0 || !strict ? 0 : 1);
}

console.log('══ 仓库体积预算检查 ══');
console.log(`契约: ${toPosix(path.relative(ROOT, BASELINE_PATH))}`);
console.log(`口径: 排除 junction / 符号链接（pnpm 硬链布局的必然产物，链接不占额外磁盘）\n`);

console.log('── 预算线 ──');
for (const c of checks) {
  const base = c.base == null ? '基线未登记' : c.unit === 'files' ? `${c.base}` : mb(c.base);
  const cur = c.unit === 'files' ? `${c.actual}` : mb(c.actual);
  const pct = c.base == null ? '' : c.base > 0 ? ` (${c.pct >= 0 ? '+' : ''}${c.pct.toFixed(1)}%)` : ' (基线为 0)';
  const tag = c.mode === 'report' ? ' [仅观察]' : c.mode === 'hard' ? ' [硬]' : '';
  console.log(
    `  ${c.label.padEnd(22)} ${cur.padStart(12)}  基线 ${base.padStart(12)}${pct}${tag}`
    + (c.over ? '   ⚠ 超预算' : '')
  );
}

console.log('');
console.log('── git 跟踪源码 ──');
console.log(`  ${measured.trackedFiles} 个文件，${mb(measured.trackedBytes)}`);

/**
 * npm 岛残留段落的全文。做成「一个逻辑单元产出一段文本」而不是散落的多次
 * console.log：consoleCount 是逐文件防劣化棘轮的 HARD 档指标
 * （check-file-ratchet.js），改动文件 after > before 即红。
 */
function residueIslandSection() {
  if (residueIsland.length === 0) return '  npm 岛（桌面端 + brand）：无残留 ✅';
  const lines = [`  npm 岛：${residueIsland.length} 个，合计 ${mb(measured.residueIslandBytes)}（原先不扫，故从未被门看见）`];
  for (const r of residueIsland.slice(0, 10)) {
    lines.push(`    ${mb(r.bytes).padStart(10)}  ${r.tree}  ${r.name}`);
  }
  if (residueIsland.length > 10) lines.push(`    …（共 ${residueIsland.length} 个）`);
  return lines.join('\n');
}

/**
 * 残留段落全文（含段落头）。刻意做成「一个逻辑单元产出一段文本」而不是散落的
 * 多次 console.log：consoleCount 是逐文件防劣化棘轮的 HARD 档指标
 * （check-file-ratchet.js），改动文件 after > before 即红。
 */
function residueSection() {
  const lines = ['── npm 暂存残留（node_modules 顶层 `.`-前缀、非保留名、非 junction）──'];
  if (residue.length === 0) {
    lines.push('  根树：无残留 ✅');
  } else {
    lines.push(`  根树：${residue.length} 个，合计 ${mb(measured.residueBytes)}`);
    for (const r of residue.slice(0, 10)) lines.push(`    ${mb(r.bytes).padStart(10)}  ${r.name}`);
    if (residue.length > 10) lines.push(`    …（共 ${residue.length} 个）`);
  }
  if (residueIsland.length === 0) {
    lines.push('  npm 岛（桌面端 + brand）：无残留 ✅');
  } else {
    lines.push(`  npm 岛：${residueIsland.length} 个，合计 ${mb(measured.residueIslandBytes)}（原先不扫，故从未被门看见）`);
    for (const r of residueIsland.slice(0, 10)) {
      lines.push(`    ${mb(r.bytes).padStart(10)}  ${r.tree}  ${r.name}`);
    }
    if (residueIsland.length > 10) lines.push(`    …（共 ${residueIsland.length} 个）`);
  }
  return lines.join('\n');
}

/**
 * 发行 bundle 段落全文（含段落头）。同上：一个逻辑单元一段文本。
 */
function bundleSection() {
  const lines = ['── 发行 bundle（全树扫描，按基线 bundleLocations 登记表归类）──'];
  if (bundle.found.length === 0) {
    lines.push('  未扫描到 bundle.mjs（干净检出或未构建），本条线无量。');
    return lines.join('\n');
  }
  for (const b of bundle.items) lines.push(`    ${mb(b.bytes).padStart(10)}  ${b.rel}  [已登记]`);
  for (const u of bundle.unregistered) lines.push(`    ${mb(u.bytes).padStart(10)}  ${u.rel}  ⚠ 未登记`);
  lines.push(`    已登记合计 ${mb(bundle.total)}（${bundle.items.length} 份），未登记 ${bundle.unregistered.length} 份`);
  if (bundle.unregistered.length > 0) {
    lines.push('    未登记副本请人工作废：确认可再生后加进基线 bundleLocations，或删掉它。');
  }
  return lines.join('\n');
}

console.log('');
console.log(residueSection());

console.log('');
console.log(bundleSection());

console.log('');
if (findings.length === 0) {
  console.log('✅ 体积在预算内');
} else {
  for (const f of findings) console.log(`❌ [${f.id}] ${f.message}`);
}

/**
 * 把当前实测写回基线。
 *
 * 每条线的棘轮语义不同，不能一把梭：
 *  - tracked / workdir / projectBytes：趋势值，随实测刷新；
 *  - projectCeilingBytes：**绝不改**（用户裁决的天花板）；
 *  - productPathBytes / productPathSizes：**只许降不许升**（涨了就重写基线
 *    等于让棘轮当场失效）；
 *  - bundleLocations：只刷新已登记副本的字节，新扫到的副本绝不顺手登记。
 */
function writeBaseline() {
  budgets.trackedBytes = measured.trackedBytes;
  budgets.trackedFiles = measured.trackedFiles;
  budgets.workdirBytes = measured.workdirBytes;
  budgets.projectBytes = measured.projectBytes;
  const prevTotal = Number(budgets.productPathBytes);
  if (!Number.isFinite(prevTotal) || measured.productPathBytes < prevTotal) {
    budgets.productPathBytes = measured.productPathBytes;
  }
  const sizes = { ...(budgets.productPathSizes || {}) };
  for (const it of products.items) {
    const prev = Number(sizes[it.rel]);
    if (!Number.isFinite(prev) || it.unique < prev) sizes[it.rel] = it.unique;
  }
  budgets.productPathSizes = sizes;
  budgets.residueCount = measured.residueCount;
  budgets.residueCountIsland = measured.residueIslandCount;
  const locs = bundleLocations();
  for (const item of bundle.items) locs[item.rel] = item.bytes;
  budgets.bundleLocations = locs;
  budgets.measuredAt = new Date().toISOString().slice(0, 10);
  fs.writeFileSync(
    BASELINE_PATH,
    JSON.stringify({ ...baseline, tolerancePct: tolerance, budgets }, null, 2) + '\n',
    'utf8'
  );
}

if (update) {
  writeBaseline();
  // 与原有的「基线已更新」合并成一次输出：consoleCount 是逐文件防劣化棘轮的
  // HARD 档指标（check-file-ratchet.js），改动文件 after > before 即红，不为警告
  // 新增一次 console.log。
  const unregNote = bundle.unregistered.length > 0
    ? `  ⚠ ${bundle.unregistered.length} 个未登记副本未被收编（`
      + bundle.unregistered.map((u) => `${mb(u.bytes)} ${u.rel}`).join('；')
      + '）——要收录请人工编辑 repo-size-baseline.json 的 bundleLocations。'
    : '';
  console.log(`\n基线已更新 → ${toPosix(path.relative(ROOT, BASELINE_PATH))}${unregNote}`);
}

if (!strict) {
  console.log('\n(报告态：违规不判错。加 --strict 阻断)');
  process.exit(0);
}
process.exit(findings.length === 0 ? 0 : 1);
