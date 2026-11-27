#!/usr/bin/env node
'use strict';

/**
 * prepack.js — npm `prepack` hook for the `khy-os-backend` package.
 *
 * Runs automatically on `npm pack` / `npm publish`. It vendors @khy/shared into
 * the package so the file dependency resolves after installation. Large immutable
 * payloads are published separately and acquired through payloadProvisioner.
 *
 * Safety: vendoring is a hard requirement. Any stale `_source/` from historical
 * prepack runs is removed so an install tarball cannot silently regain the payload.
 */

const fs = require('fs');
const path = require('path');

const BACKEND_DIR = path.resolve(__dirname, '..'); // runtime/node/backend
const REPO_ROOT = path.resolve(BACKEND_DIR, '..', '..'); // runtime/
// 共享包真源在 runtime/substrate/platform/packages/shared（方案 P 把顶层 platform/
// 物理化迁进 substrate/）。曾按搬家前的 runtime/platform/ 算，源目录不存在 ⇒
// prepack 直接抛「找不到共享包源」，npm 渠道发布自迁移起即中止。
const SHARED_SRC = path.join(REPO_ROOT, 'substrate', 'platform', 'packages', 'shared');
const VENDOR_SHARED = path.join(BACKEND_DIR, 'vendor', 'shared');

function log(msg) {
  process.stdout.write(`[prepack] ${msg}\n`);
}

/** Copy platform/packages/shared → vendor/shared (source/config only). */
const VENDOR_SKIP = new Set([
  'node_modules',
  '.git',
  'logs',
  '.tmp',
  'temp',
  'tmp',
  'coverage',
  '.cache',
  '.nyc_output',
  'dist',
  'build',
  '__pycache__',
]);

function vendorShared() {
  if (!fs.existsSync(path.join(SHARED_SRC, 'package.json'))) {
    throw new Error(`找不到共享包源: ${SHARED_SRC}`);
  }
  // 预检先于销毁：锚点不在源树里时，一个字节都不删、不拷。
  assertAnchorPresentInSource();
  fs.mkdirSync(path.dirname(VENDOR_SHARED), { recursive: true });
  fs.rmSync(VENDOR_SHARED, { recursive: true, force: true });
  fs.cpSync(SHARED_SRC, VENDOR_SHARED, {
    recursive: true,
    force: true,
    // Skip runtime junk (logs can reach hundreds of MB) and large caches.
    filter: (src) => !VENDOR_SKIP.has(path.basename(src)),
  });
  rewriteBackendFallbacks();
  log(`vendored @khy/shared → ${path.relative(BACKEND_DIR, VENDOR_SHARED)}`);
}

/**
 * 销毁前的预检：锚点必须在源树里真实存在。
 *
 * 为什么必须早于 rmSync：vendorShared() 先 `fs.rmSync(VENDOR_SHARED)` 再 `cpSync`，
 * 而 vendor/shared 是 **git 跟踪的真目录**（`git ls-files` 报 87 个文件，其中一部分
 * 正是运行时真正加载的那份）。锚点烂掉时本文件旧代码的顺序是「先删光 + 重拷，再抛错」
 * —— 于是一次失败的 `npm pack` 就把工作树里的 vendor/shared 静默替换成 packages/shared，
 * 然后才报错，git status 里则表现为 87 个删除 + 一堆未跟踪新文件。
 * `scripts/install/link-shared-dev.js:49-59` 对同一个风险有显式防护（只删自己建的
 * 符号链接，真目录一律不碰），这里过去没有——补上。
 */
function assertAnchorPresentInSource() {
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (VENDOR_SKIP.has(entry.name)) continue;
        if (walk(abs)) return true;
        continue;
      }
      if (!entry.name.endsWith('.js')) continue;
      if (fs.readFileSync(abs, 'utf8').includes(BACKEND_ANCHOR_FROM)) return true;
    }
    return false;
  };
  if (walk(SHARED_SRC)) return;
  throw new Error(
    `共享包里找不到任何 '${BACKEND_ANCHOR_FROM}' 回退引用；`
    + 'vendor/shared 的目录深度假设已失效，请先校对 prepack 再发布。'
    + '（已中止，未触碰 vendor/shared）'
  );
}

/**
 * Re-anchor the backend fallback requires for the vendored copy's depth.
 *
 * The shared package sits SEVEN levels above the repo root
 * (`runtime/substrate/platform/packages/shared`), so its runtime fallback into the
 * backend is written as `../../../../../../../runtime/node/backend/...`
 * (the only occurrence is `src/config/database.js`'s lazy sqliteCompat require).
 * Copied verbatim into `runtime/node/backend/vendor/shared` — four levels above the
 * backend — the same target is `../../../../...`.
 *
 * Left unrewritten the published tarball resolves the fallback to
 * `runtime/runtime/node/backend/...`, which never exists, so the sqlite dialect
 * chain loses its last rung on any install without a native sqlite3. It fails at
 * first query, not at install, which is why it survived unnoticed.
 *
 * This anchor used to be `../../../../../services/backend/` (five levels). 方案P both
 * moved the package from `runtime/platform/` into `runtime/substrate/platform/` AND
 * repointed the fallback at `runtime/node/backend/src/config/sqliteCompat`; the
 * constant below was updated for neither. Measured 2026-11-27: the old anchor occurs
 * **0** times in the source tree, so `rewriteBackendFallbacks()` threw on every
 * `npm pack` — after `vendorShared()` had already rm'd and recopied vendor/shared.
 * The anchor below is the one whose rewrite reproduces, byte for byte, the vendor
 * copy that is on disk today (verified by applying it to the source and diffing).
 *
 * A vendored copy with zero rewrites would mean the anchor moved or the fallback
 * was dropped; either way the assumption behind this hook is gone, so throw
 * rather than publish a tarball whose fallback silently points at nothing.
 */
const BACKEND_ANCHOR_FROM = '../../../../../../../runtime/node/backend/';
const BACKEND_ANCHOR_TO = '../../../../';

function rewriteBackendFallbacks() {
  let rewrites = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.name.endsWith('.js')) continue;
      const before = fs.readFileSync(abs, 'utf8');
      if (!before.includes(BACKEND_ANCHOR_FROM)) continue;
      const after = before.split(BACKEND_ANCHOR_FROM).join(BACKEND_ANCHOR_TO);
      fs.writeFileSync(abs, after);
      rewrites += 1;
      log(`re-anchored backend fallback → ${path.relative(VENDOR_SHARED, abs)}`);
    }
  };
  walk(VENDOR_SHARED);
  if (rewrites === 0) {
    throw new Error(
      `共享包里找不到任何 '${BACKEND_ANCHOR_FROM}' 回退引用；`
      + 'vendor/shared 的目录深度假设已失效，请先校对 prepack 再发布。'
    );
  }
}

function main() {
  vendorShared();
  fs.rmSync(path.join(BACKEND_DIR, '_source'), { recursive: true, force: true });
  log('on-demand source payload stays outside the npm package');
}

main();
