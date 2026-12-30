'use strict';

const fs = require('fs');
const path = require('path');

function resolveCoreRoot(startDir) {
  const base = startDir || __dirname;
  if (process.env.KHY_CORE_ROOT && fs.existsSync(process.env.KHY_CORE_ROOT)) {
    return path.resolve(process.env.KHY_CORE_ROOT);
  }
  // 布局 A：同级共用
  const sibling = path.resolve(base, '..', 'core');
  if (fs.existsSync(path.join(sibling, 'runtime'))) return sibling;
  // 布局 B：复制嵌入
  const nested = path.resolve(base, 'core');
  if (fs.existsSync(path.join(nested, 'runtime'))) return nested;
  // 兜底：base 本身就是 core
  if (fs.existsSync(path.join(base, 'runtime'))) return base;
  return null;
}

module.exports = { resolveCoreRoot };