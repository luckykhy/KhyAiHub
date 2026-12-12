#!/usr/bin/env node
'use strict';

/**
 * assemble.js — 把生产 bundle 组装进 npm 包的 bundled/(挂在 prepack 上)。
 *
 * 组装本身(临时 staging → 布局门禁 → 原子换入)在 scripts/release/lib/runtimeStaging.js，
 * 与 pip 通道共用一份实现。本文件只负责「先构建、再声明组装什么」。
 *
 * 门禁在换入前跑，理由见那个模块的顶部注释：`audit-purity.js` 的禁品清单里没有
 * `*.map`，而 `.map` 里带着全部源码 —— 光靠 prepack 现有的两步拦不住它。
 */

const path = require('path');
const { spawnSync } = require('child_process');

const npmRoot = path.resolve(__dirname, '..');
// 方案 P 后本包住在 works/ship/npm/（比搬家前的 packaging/npm/ 深一级），
// 到仓库根要往上三级。曾经按 packaging/npm/ 算两级，require runtimeStaging
// 时落到 works/scripts/... 直接 MODULE_NOT_FOUND。
const repoRoot = path.resolve(npmRoot, '..', '..', '..');
const { assembleRuntime } = require(path.join(repoRoot, 'scripts', 'release', 'lib', 'runtimeStaging.js'));

const build = spawnSync(process.execPath, [
  path.join(repoRoot, 'works', 'ship', 'build', 'esbuild-modules.js'),
  '--module', 'khy', '--prod',
], {
  cwd: repoRoot,
  stdio: 'inherit',
  windowsHide: true,
});
if (build.status !== 0) process.exit(build.status == null ? 1 : build.status);

try {
  assembleRuntime({
    label: 'npm:assemble',
    bundledDir: path.join(npmRoot, 'bundled'),
    root: npmRoot,
    entries: [
      {
        from: path.join(repoRoot, 'entries', 'executables', 'modules', 'khy', 'bundle.mjs'),
        to: 'runtime/khy/bundle.mjs',
      },
      {
        // 渠道资产一致性：pip wheel 里有 khy_platform/_resources/tray-icon.png
        // （REQUIRED_WHEEL_PATHS 强制），npm 渠道此前一个图标都不带。当前 Node
        // bundle 里没有消费方（托盘属于 Electron/Python 启动器），这里只保证
        // 两条渠道发布的资源集合不悄悄分叉；将来 Node 侧要解析时路径已就位。
        from: path.join(repoRoot, 'runtime', 'substrate', 'platform', 'khy_platform', '_resources', 'tray-icon.png'),
        to: '_resources/tray-icon.png',
      },
    ],
  });
} catch (err) {
  console.error(String((err && err.message) || err));
  process.exit(1);
}
