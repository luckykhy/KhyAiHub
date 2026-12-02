'use strict';

/**
 * gen-card-registry-dist.js — 把 CARD-REGISTRY 的 SSOT 复制成**随 npm 包分发**的副本。
 *
 * 为什么需要它：SSOT 在 `<repoRoot>/docs/10_规范/registry/CARD-REGISTRY.json`（与
 * `BUILD-OUTPUTS.json` / `entries/entries.json` 同一惯例，见
 * `src/services/entrypoints/registry.js:34,49`），但 `docs/` **不在**
 * `runtime/node/backend/package.json` 的 `files` 里，也不在 pip wheel 的 staging 里。
 * ⇒ 安装形态（`npm i -g @khy-os/khy-os`）下 SSOT 不在盘上，
 *   `loadCardRegistry` 恒返回 null，「接进真实渲染路径」只在源码检出里成立。
 *
 * 解法照 `ATOMIC-CAPABILITIES.json` 的生成物先例：SSOT 留在 docs/（唯一真源），
 * 本脚本生成一份**逐字节副本**到 `runtime/node/backend/src/cli/card-registry.json`。
 * `src/` 已在 npm 的 `files` 数组里，故副本随包走；pip 侧的 bundle 通道不在本批范围。
 *
 * 锁步由 `scripts/ci/check-card-registry.js` 承担（finding `card-registry-dist-stale`），
 * 本脚本的 `--check` 只做本地便利的字节比对、**不发射 finding**——
 * 与 `gen-entry-matrix.js --check` / `gen-atomic-capabilities.js` 的同款分工一致。
 *
 * 用法：
 *   node scripts/ci/gen-card-registry-dist.js           # 生成/刷新副本
 *   node scripts/ci/gen-card-registry-dist.js --check   # 只比对，漂移则非零退出
 *
 * 字节规则：2 空格缩进、LF、UTF-8 无 BOM、末尾单换行、键序保持 SSOT 原序
 * （不重排、不加时间戳——逐字节可比的前提就是「除了位置，什么都别改」）。
 */

const fs = require('fs');
const path = require('path');

// scripts/ci → 仓库根是 5 层（ci / scripts / backend / node / runtime / <repo>）。
// 与同目录 check-card-registry.js 的 path.resolve(__dirname,'..','..','..','..','..') 同 depth。
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const SSOT_REL = path.join('docs', '10_规范', 'registry', 'CARD-REGISTRY.json');
const DIST_REL = path.join('runtime', 'node', 'backend', 'src', 'cli', 'card-registry.json');

const SSOT = path.join(REPO_ROOT, SSOT_REL);
const DIST = path.join(REPO_ROOT, DIST_REL);

/**
 * 跑一遍：生成/刷新副本，或只比对。
 * @param {object} [opts]
 * @param {string[]} [opts.argv] 命令行参数；缺省取 process.argv.slice(2)。
 * @param {string} [opts.appRoot] 仓库根；缺省用本文件推导的 REPO_ROOT（仅供真实 CLI 用）。
 * @param {Function} [opts.out] 人读输出；缺省 process.stdout.write。
 * @param {Function} [opts.err] 错误输出；缺省 process.stderr.write。
 * @returns {number} 0 = 成功/已同步；1 = 失败或漂移。
 */
function main(opts = {}) {
  const o = opts || {};
  const argv = Array.isArray(o.argv) ? o.argv : process.argv.slice(2);
  const checkOnly = argv.includes('--check');
  const root = typeof o.appRoot === 'string' && o.appRoot ? o.appRoot : REPO_ROOT;
  const ssot = path.join(root, SSOT_REL);
  const dist = path.join(root, DIST_REL);
  const out = typeof o.out === 'function' ? o.out : (s) => process.stdout.write(s);
  const errOut = typeof o.err === 'function' ? o.err : (s) => process.stderr.write(s);
  const fail = (msg) => {
    errOut(`gen-card-registry-dist: ${msg}\n`);
    return 1;
  };

  let ssotText;
  try {
    ssotText = fs.readFileSync(ssot, 'utf8');
  } catch (err) {
    return fail(`读不到 SSOT：${SSOT_REL} —— ${err.message}`);
  }

  // 解析只为确认它是合法 JSON；输出用**原文本**，保证逐字节。
  let parsed;
  try {
    parsed = JSON.parse(ssotText);
  } catch (err) {
    return fail(`SSOT 不是合法 JSON：${SSOT_REL} —— ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail(`SSOT 顶层不是对象：${SSOT_REL}`);
  }

  // 逐字节规则自检：SSOT 自己就得是 2 空格缩进 + LF + 无 BOM + 末尾单换行。
  if (/\r\n/.test(ssotText)) return fail(`SSOT 含 CRLF：${SSOT_REL}（副本要逐字节，真源先得是 LF）`);
  if (ssotText.charCodeAt(0) === 0xfeff) return fail(`SSOT 带 BOM：${SSOT_REL}`);
  if (!ssotText.endsWith('\n') || ssotText.endsWith('\n\n')) {
    return fail(`SSOT 末尾不是单个换行：${SSOT_REL}`);
  }

  if (checkOnly) {
    let distText = null;
    try {
      distText = fs.readFileSync(dist, 'utf8');
    } catch {
      errOut(
        `gen-card-registry-dist: 分发副本不存在：${DIST_REL}\n` +
          '  ⇒ npm 包不会带上注册表，安装形态下 loadCardRegistry 恒 null。\n' +
          '  跑一次不带 --check 的本脚本生成它。\n'
      );
      return 1;
    }
    if (distText !== ssotText) {
      errOut(
        `gen-card-registry-dist: 分发副本与 SSOT 不同步：${DIST_REL}\n` +
          `  SSOT ${ssotText.length} 字节 / 副本 ${distText.length} 字节\n` +
          '  改 SSOT 后必须重跑本脚本（finding 由 check-card-registry.js 发射）。\n'
      );
      return 1;
    }
    out(`gen-card-registry-dist: OK — ${DIST_REL} 与 SSOT 逐字节相同（${ssotText.length} 字节）\n`);
    return 0;
  }

  let before = null;
  try {
    before = fs.readFileSync(dist, 'utf8');
  } catch { /* 不存在 */ }
  if (before === ssotText) {
    out(`gen-card-registry-dist: 无需更新 — ${DIST_REL} 已与 SSOT 逐字节相同（${ssotText.length} 字节）\n`);
    return 0;
  }
  // 原子写：先写同目录临时文件再 rename，避免写一半的副本被 require 到。
  const tmp = `${dist}.tmp`;
  fs.writeFileSync(tmp, ssotText, 'utf8');
  fs.renameSync(tmp, dist);
  out(`gen-card-registry-dist: 已生成 ${DIST_REL}（${ssotText.length} 字节，与 SSOT 逐字节相同）\n`);
  return 0;
}

module.exports = { main, SSOT_REL, DIST_REL, REPO_ROOT };

// 直接 `node scripts/ci/gen-card-registry-dist.js` 时才跑；被 require（测试）时不执行。
if (require.main === module) {
  process.exitCode = main();
}

