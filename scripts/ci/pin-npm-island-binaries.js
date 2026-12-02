'use strict';

/**
 * pin-npm-island-binaries.js — 给两棵 npm 岛里的二进制立出处清单。
 *
 * 为什么要有：2026-11-25 对抗验证实测，最不透明的二进制是 brand 岛里
 * ffmpeg-static 的 ffmpeg.exe（79.08 MB）——它的 package-lock.json 条目只有
 * version/dev/hasInstallScript/license/dependencies，**没有 resolved、没有 integrity**，
 * 安装脚本也不做校验，下载 URL 还能被环境变量改写。也就是说「这 79 MB 从哪来、
 * 是什么」在仓里没有任何记录。同类问题在其他二进制上程度不同，但都没有一份
 * 统一的「是什么/从哪来/有没有校验/怎么恢复」台账。
 *
 * 本脚本把答案固化成一份进版本库的清单：每条记录含路径、字节数、SHA256、
 * 来源包与版本、锁文件有无 integrity、安装方式、以及一条恢复命令。
 * 只读 + 只写清单文件，不碰 node_modules，不联网。
 *
 * 用法：
 *   node scripts/ci/pin-npm-island-binaries.js            # 重新生成清单
 *   node scripts/ci/pin-npm-island-binaries.js --check    # 只比对，不写（CI 用）
 *
 * 行尾约定：本仓 .js 为 CRLF 无 BOM。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const MANIFEST = path.join(REPO_ROOT, 'scripts', 'ci', 'npm-island-binaries.json');

/** 要立台账的二进制类别。targets 是相对仓库根的路径。 */
const CLASSES = [
  {
    id: 'electron-runtime',
    tree: 'apps/khyos-desktop',
    packageName: 'electron',
    note: 'Chromium+Node 运行时，本产品就是跑在它上面。不可用代码替代（换成 Tauri/WebView2 等于重写产品）。',
    targets: [
      'apps/khyos-desktop/node_modules/electron/dist/electron.exe',
      'apps/khyos-desktop/node_modules/electron/dist/resources.pak',
      'apps/khyos-desktop/node_modules/electron/dist/icudtl.dat',
      'apps/khyos-desktop/node_modules/electron/dist/dxcompiler.dll',
      'apps/khyos-desktop/node_modules/electron/dist/vk_swiftshader.dll',
    ],
    restore: 'cd apps/khyos-desktop && npm install electron@44.2.0 --force',
  },
  {
    id: 'node-pty-conpty',
    tree: 'apps/khyos-desktop',
    packageName: '@lydell/node-pty-win32-x64',
    note: 'Windows ConPTY 原生插件。11.71 MB 的包里 86.5% 是 PDB 调试符号（已裁），真正的原生内容只有 0.41 MB。无纯 JS 替代。',
    targets: [
      'apps/khyos-desktop/node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty.node',
      'apps/khyos-desktop/node_modules/@lydell/node-pty-win32-x64/prebuilds/win32-x64/conpty_console_list.node',
    ],
    restore: 'cd apps/khyos-desktop && npm install @lydell/node-pty-win32-x64',
  },
  {
    id: 'build-tool-natives',
    tree: 'apps/khyos-desktop',
    packageName: '@esbuild/win32-x64 + @rollup/rollup-win32-x64-msvc + lightningcss-win32-x64-msvc + @tailwindcss/oxide-win32-x64-msvc',
    note: '构建期原生二进制，只进 dev node_modules，从不进打包产物。WASM 替代品逐个实测都更大更慢（esbuild-wasm 12.85 MB vs 原生 10.62 MB，净 +4.44 MB），已全部否决。',
    targets: [
      'apps/khyos-desktop/node_modules/@esbuild/win32-x64/esbuild.exe',
      'apps/khyos-desktop/node_modules/@rollup/rollup-win32-x64-msvc/rollup.win32-x64-msvc.node',
      'apps/khyos-desktop/node_modules/lightningcss-win32-x64-msvc/lightningcss.win32-x64-msvc.node',
      'apps/khyos-desktop/node_modules/@tailwindcss/oxide-win32-x64-msvc/tailwindcss-oxide.win32-x64-msvc.node',
    ],
    restore: 'cd apps/khyos-desktop && npm install',
  },
  {
    id: 'ffmpeg-static',
    tree: 'works/brand/khyos-desktop',
    packageName: 'ffmpeg-static',
    note: '**最不透明的一个**：79.08 MB 的 ffmpeg.exe 由安装脚本下载，锁文件条目没有 resolved 也没有 integrity，安装脚本自身不做校验，下载 URL 可被环境变量改写。本清单的 SHA256 是它当前唯一的出处凭据。',
    targets: [
      'works/brand/khyos-desktop/node_modules/ffmpeg-static/ffmpeg.exe',
    ],
    restore: 'cd works/brand/khyos-desktop && npm install ffmpeg-static@5.3.0',
  },
  {
    id: 'better-sqlite3-native',
    tree: '.',
    lockfile: 'pnpm-lock.yaml',
    packageName: 'better-sqlite3',
    note:
      '**二进制→代码替换已执行**。它在 runtime/node/backend/package.json 里是 '
      + 'peerDependencies ^12.8.0 + peerDependenciesMeta.optional=true，仓内文档明写'
      + '「默认安装刻意不带它」。代码侧早已替换：vendor/shared/src/config/sqlite-adapter.js '
      + '优先 require node:sqlite，只有缺失才回落 better-sqlite3。实测 Node 24.19.0（后端）'
      + '与 Electron 44.2.0 内置的 Node 24.20.0 都可用 node:sqlite，__driverInfo 恒为 '
      + '{type:"node:sqlite"}，原生插件从不加载。三个消费方全部有 guard：taskStore 回退 '
      + 'JsonTaskStore、uploadRoute.test.js 跳过、inspect-ccswitch.js 打印中文提示。'
      + '2026-11-25 已删 .pnpm 真身（11.74 MB / 53 文件 / 0 硬链接，是真字节）与 backend 下的 '
      + 'junction；删除后 adapter 功能实测完整（exec/prepare/run/get/pragma/重开持久化）。',
    targets: [
      'node_modules/.pnpm/better-sqlite3@12.11.1/node_modules/better-sqlite3/build/Release/better_sqlite3.node',
      'runtime/node/backend/node_modules/better-sqlite3',
    ],
    restore: 'cd runtime/node/backend && npm install --no-save better-sqlite3@12.11.1',
  },
];

function sha256File(p) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(p));
  return h.digest('hex');
}

/** 从一棵树的 package-lock.json 里读某个包条目，返回有无 integrity/resolved。 */
function lockEntry(treeDir, pkgPath) {
  const lock = path.join(REPO_ROOT, treeDir, 'package-lock.json');
  if (!fs.existsSync(lock)) return { present: false };
  let j;
  try { j = JSON.parse(fs.readFileSync(lock, 'utf8').replace(/^﻿/, '')); } catch { return { present: false, unreadable: true }; }
  const e = (j.packages || {})[pkgPath];
  if (!e) return { present: false };
  return {
    present: true,
    version: e.version || null,
    dev: e.dev === true,
    hasInstallScript: e.hasInstallScript === true,
    resolved: e.resolved || null,
    integrity: e.integrity || null,
  };
}

/**
 * 从文件路径反推锁文件里的包键。**作用域包要取两段**：
 * node_modules/@lydell/node-pty-win32-x64/prebuilds/... 的键是
 * node_modules/@lydell/node-pty-win32-x64，不是 node_modules/@lydell。
 */
function packageKeyOf(rel) {
  const parts = rel.split('/');
  const i = parts.indexOf('node_modules');
  if (i < 0) return null;
  const rest = parts.slice(i + 1);
  const segs = rest[0].startsWith('@') ? rest.slice(0, 2) : rest.slice(0, 1);
  return 'node_modules/' + segs.join('/');
}

/**
 * pnpm-lock.yaml 的轻量读取：找 `<name>@<version>:` 在 packages: 段里的
 * resolution.integrity。不做完整 YAML 解析（本机无 yaml 库，也不为此引依赖），
 * 只抓需要的两行 —— 足够回答「出处有没有被钉住」。
 */
function pnpmLockEntry(lockPath, nameAtVersion) {
  if (!fs.existsSync(lockPath)) return { present: false };
  const lines = fs.readFileSync(lockPath, 'utf8').replace(/^﻿/, '').split(/\r?\n/);
  const key = '  ' + nameAtVersion + ':';
  const i = lines.findIndex((l) => l === key);
  if (i < 0) return { present: false };
  let integrity = null;
  for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
    const m = lines[j].match(/integrity:\s*(\S+)/);
    if (m) { integrity = m[1]; break; }
    if (/^ {2}\S/.test(lines[j])) break; // 跳出本条
  }
  return { present: true, integrity, resolved: '(pnpm-lock.yaml)' };
}

const out = {
  schemaVersion: 1,
  generatedBy: 'scripts/ci/pin-npm-island-binaries.js',
  description:
    '两棵 npm 岛（apps/khyos-desktop 与 works/brand/khyos-desktop，均不在 pnpm workspace 内、'
    + '各有自己的 package-lock.json）里的二进制出处台账。动机：这些二进制此前没有任何统一记录，'
    + '其中最不透明的 ffmpeg-static 连锁文件的 resolved/integrity 都没有。本清单给每条记录'
    + '路径、字节数、SHA256、来源包与版本、锁文件校验状态、以及一条恢复命令。'
    + '只读 node_modules、只写本文件，不联网。',
  binaries: [],
};

let missing = 0;
for (const c of CLASSES) {
  for (const rel of c.targets) {
    const abs = path.join(REPO_ROOT, rel);
    // 出处查询**先做**，与在不在盘上无关：东西被裁掉之后，「它本来从哪来」
    // 恰恰是最该留在台账里的信息。（早先 version 把 absent 分支提前 continue，
    // 结果删掉的文件反而没有任何出处记录。）
    let lock;
    if (c.lockfile === 'pnpm-lock.yaml') {
      const m = rel.match(/node_modules\/\.pnpm\/([^/]+@[^/]+)\//);
      const nav = m ? m[1] : c.packageName.split(' ')[0];
      lock = pnpmLockEntry(path.join(REPO_ROOT, 'pnpm-lock.yaml'), nav);
      if (lock.present) { lock.version = nav.slice(nav.lastIndexOf('@') + 1); lock.dev = false; lock.hasInstallScript = true; }
    } else {
      lock = lockEntry(c.tree, packageKeyOf(rel));
    }
    const source = {
      package: c.packageName,
      tree: c.tree,
      lockfileKind: c.lockfile === 'pnpm-lock.yaml' ? 'pnpm' : 'npm',
      lockfilePresent: lock.present,
      lockfileVersion: lock.version || null,
      lockfileDev: lock.dev === true,
      lockfileHasInstallScript: lock.hasInstallScript === true,
      lockfileResolved: lock.resolved || null,
      lockfileIntegrity: lock.integrity || null,
      provenancePinned: !!(lock.resolved && lock.integrity),
    };

    if (!fs.existsSync(abs)) {
      missing++;
      out.binaries.push({
        class: c.id, path: rel, present: false, source,
        note: '当前不在盘上。' + c.note,
        restore: c.restore,
      });
      continue;
    }
    const st = fs.lstatSync(abs);
    out.binaries.push({
      class: c.id,
      path: rel,
      present: true,
      bytes: st.size,
      sha256: sha256File(abs),
      hardLinks: st.nlink,
      source,
      note: c.note,
      restore: c.restore,
    });
  }
}

out.summary = {
  classes: CLASSES.length,
  entries: out.binaries.length,
  present: out.binaries.filter((b) => b.present).length,
  missing,
  totalBytes: out.binaries.filter((b) => b.present).reduce((s, b) => s + b.bytes, 0),
  provenancePinned: out.binaries.filter((b) => b.present && b.source.provenancePinned).length,
  provenanceUnpinned: out.binaries.filter((b) => b.present && !b.source.provenancePinned).length,
};

const checkOnly = process.argv.includes('--check');
// 本仓 .json 一律 CRLF 无 BOM（repo-size-baseline.json / package-lock.json 都是）。
// fs.writeFileSync 默认 LF，这里显式转过去，否则每次 --check 都假红。
const text = JSON.stringify(out, null, 2).replace(/\r?\n/g, '\r\n') + '\r\n';

if (checkOnly) {
  // 「一棵都没装」不是漂移。两棵 npm 岛不在 pnpm workspace 里，CI 的 install:core
  // 根本不碰它们（只装 workspace），所以 CI 上 12 条全不在盘上是正常状态。
  // 把那种状态判成漂移，等于让这道门在 CI 上恒红 —— 正是 bundleBytes:0 踩过的坑。
  if (out.summary.present === 0) {
    console.log('[skip] 两棵 npm 岛均未安装（CI 常态），无从比对。');
    process.exit(0);
  }
  const prev = fs.existsSync(MANIFEST) ? fs.readFileSync(MANIFEST, 'utf8') : '';
  if (prev === text) { console.log('[ok] 清单与盘上一致'); process.exit(0); }
  console.error('[FAIL] 清单与盘上不一致 —— 跑 node scripts/ci/pin-npm-island-binaries.js 重新生成');
  console.error('       若某个二进制是被刻意裁掉的，重新生成后把理由写进它的 note 再提交。');
  process.exit(1);
}
fs.writeFileSync(MANIFEST, text, 'utf8');
const mb = (n) => (n / 1048576).toFixed(2) + ' MB';
console.log(`清单已写 → ${path.relative(REPO_ROOT, MANIFEST)}`);
console.log(`  条目 ${out.summary.entries}（在位 ${out.summary.present}，缺失 ${out.summary.missing}），合计 ${mb(out.summary.totalBytes)}`);
console.log(`  出处已被锁文件钉住: ${out.summary.provenancePinned} 条；**未钉住（本清单补的洞）: ${out.summary.provenanceUnpinned} 条**`);
for (const b of out.binaries.filter((x) => x.present && !x.source.provenancePinned)) {
  console.log(`    ⚠ ${b.path}  ${mb(b.bytes)}  sha256=${b.sha256.slice(0, 16)}…`);
}
