/**
 * tierRoots.js — 解析 T3 归档 / T4 暂存的落点（仓内标记文件为准）。
 *
 * 与 core/runtime/node/backend/src/utils/dataHome.js 的解析顺序一致：
 *   env 覆盖 → 仓内标记 works/data/khy/tier-roots.json → 默认（仓内）
 *
 * 为什么需要这个叶子：迁移后 T3/T4 的物理落点可能在仓外，而**工具脚本**
 * （CI 守卫 / 整理器 / 打包脚本）不在 Node 主进程里、拿不到 dataHome 的
 * 解析器，只能自己读同一份标记文件。三处读同一份标记 = 单一真源。
 *
 * 标记文件缺失时返回仓内默认路径 —— 与迁移前逐字节一致。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const MARKER_REL = path.join('works', 'data', 'khy', 'tier-roots.json');

function readMarker(root) {
  try {
    const raw = fs.readFileSync(path.join(root, MARKER_REL), 'utf8').replace(/^﻿/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * @param {string} root 仓库根
 * @returns {{archiveHome: string, transientHome: string, external: boolean}}
 */
function tierRoots(root) {
  const repoRoot = root || path.resolve(__dirname, '../../..');
  const marker = readMarker(repoRoot);
  const fallbackArchive = path.join(repoRoot, 'works', 'data', 'khy', 'T3-archives');
  const fallbackTransient = path.join(repoRoot, 'works', 'data', 'khy', 'T4-transient');
  const archiveHome = process.env.KHY_ARCHIVE_HOME
    || (typeof marker.archiveHome === 'string' && marker.archiveHome ? marker.archiveHome : null)
    || fallbackArchive;
  const transientHome = process.env.KHY_TRANSIENT_HOME
    || (typeof marker.transientHome === 'string' && marker.transientHome ? marker.transientHome : null)
    || fallbackTransient;
  return {
    archiveHome: path.resolve(archiveHome),
    transientHome: path.resolve(transientHome),
    external: archiveHome !== fallbackArchive || transientHome !== fallbackTransient,
  };
}

module.exports = { tierRoots, MARKER_REL };
