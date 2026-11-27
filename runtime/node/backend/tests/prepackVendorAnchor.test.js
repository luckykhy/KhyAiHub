'use strict';

/**
 * vendor/shared 的「回退锚点」契约。
 *
 * 共享包真源在 `runtime/substrate/platform/packages/shared`（方案 P 把顶层 platform/
 * 物理化迁进 substrate/），距仓库根七层，所以它回退进后端的 require 写作
 * `../../../../../../../runtime/node/backend/...`——全树唯一一处在
 * `src/config/database.js` 的懒加载 sqliteCompat。prepack.js 的
 * rewriteBackendFallbacks() 负责在拷进 vendor/shared（距后端四层）时把它重锚成
 * `../../../../...`。
 *
 * 历史：这个常量曾经是五层的 `../../../../../services/backend/`。方案 P 同时改了
 * 两件事——把包从 `runtime/platform/` 迁进 `runtime/substrate/platform/`，以及把回退
 * 目标指向 `runtime/node/backend/src/config/sqliteCompat`——而 prepack 的常量两件都
 * 没跟上。实测（2026-11-27）旧锚点在源树里命中 0 次，于是 rewriteBackendFallbacks()
 * 每次 `npm pack` 都抛错；更糟的是 vendorShared() 先 rmSync+cpSync 再重锚，所以一次
 * 失败的 pack 已经把这个 git 跟踪的真目录静默换成了源树副本才报错。prepack 现已补上
 * 「销毁前预检」，本文件也随之把锚点校对回真实形态。
 *
 * 这里断言的是结果而不是过程：无论 vendor/shared 是 prepack 现拷的还是仓库里跟踪的
 * 那份，都不许残留未重锚的七层锚点，且回退目标必须真实存在。
 */

const fs = require('fs');
const path = require('path');

const BACKEND_DIR = path.resolve(__dirname, '..');
const VENDOR_SHARED = path.join(BACKEND_DIR, 'vendor', 'shared');
// 方案 P 之后真源在 runtime/substrate/platform/packages/shared。这里曾经写成
// `path.resolve(BACKEND_DIR, '..', '..', 'platform', 'packages', 'shared')`——
// 搬迁前的旧路径，解析出来不存在，于是 collectJs 返 []、下面第一条前提测试
// `expect(0).toBeGreaterThan(0)` 恒失败，第 2、3 条也因此失去意义。
const SOURCE_SHARED = path.resolve(
  BACKEND_DIR,
  '..',
  '..',
  'substrate',
  'platform',
  'packages',
  'shared'
);
const STALE_ANCHOR = '../../../../../../../runtime/node/backend/';

/** 递归收集一棵树里的 .js（跳过 node_modules，那不是我们拷进去的）。 */
function collectJs(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules') continue;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) collectJs(abs, out);
    else if (entry.name.endsWith('.js')) out.push(abs);
  }
  return out;
}

/** 从一个文件里抓出所有 require('<相对路径>') 的相对路径。 */
function relativeRequires(file) {
  const src = fs.readFileSync(file, 'utf8');
  const found = [];
  const re = /require\(\s*'(\.[^']*)'\s*\)/g;
  let m;
  while ((m = re.exec(src)) !== null) found.push(m[1]);
  return found;
}

describe('vendor/shared 回退锚点', () => {
  test('拷贝源里确实存在七层锚点（本契约的前提，没了就该重新校对 prepack）', () => {
    const hits = collectJs(SOURCE_SHARED).filter((f) =>
      fs.readFileSync(f, 'utf8').includes(STALE_ANCHOR));
    expect(hits.length).toBeGreaterThan(0);
  });

  test('vendor/shared 里不残留任何未重锚的七层锚点', () => {
    const offenders = collectJs(VENDOR_SHARED)
      .filter((f) => fs.readFileSync(f, 'utf8').includes(STALE_ANCHOR))
      .map((f) => path.relative(VENDOR_SHARED, f));
    expect(offenders).toEqual([]);
  });

  test('vendor/shared 里指向后端的相对 require 都能落到真实文件', () => {
    const missing = [];
    for (const file of collectJs(VENDOR_SHARED)) {
      for (const rel of relativeRequires(file)) {
        // 只查上溯出 vendor/shared 的那些：包内相对引用由包自己保证。
        if (!rel.startsWith('../../../')) continue;
        const target = path.resolve(path.dirname(file), rel);
        const ok = ['', '.js', '.json', '/index.js'].some((ext) => fs.existsSync(target + ext));
        if (!ok) missing.push(`${path.relative(VENDOR_SHARED, file)} → ${rel}`);
      }
    }
    expect(missing).toEqual([]);
  });
});
