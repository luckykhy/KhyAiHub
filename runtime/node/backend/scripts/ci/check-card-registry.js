#!/usr/bin/env node
'use strict';

/**
 * check-card-registry.js — 「实体卡片 + 渐进式披露」注册表守卫。
 *
 * ## 它守什么
 *
 * 单一真源是仓库根的 `docs/10_规范/registry/CARD-REGISTRY.json`（SSOT），运行时由
 * `runtime/node/backend/src/cli/cardRegistry.js` 按 path 读它、**不 require**。本守卫
 * 把这份表变成可机检的约束：
 *
 *   1. **表必须存在且形状完好** —— `validateCardRegistry` 的必填键 / 别名闭合 /
 *      glyphMatrix / producer 形状判据；缺键即红（缺键会让消费方静默走不到那条路径）。
 *   2. **表必须与代码真源锁步** —— `checkCardRegistryLockstep` 的 kind 集与次序、
 *      字形全集、别名闭合、producer 路径存在性；外加本守卫自己做的两项实测：
 *      a. lifecycle / severity / statusAliases 与 `toolExecutionGroups.js`、
 *         `toolOutcomeSeverity.js` 里**逐字**一致（从源码正则抽取，不抄常量）；
 *      b. 每个字形的 `source`「文件:行」必须真的含那个字符（出处不许过期）。
 *
 * ## 阻断语义（照本仓既有守卫的惯例，不自行发明）
 *
 * 形状照 `scripts/ci/check-atomic-capabilities.js` / `check-tui-gates.js`： finding 分
 * `error` / `warn` 两档，**error 即 exit 1**，warning 默认不拦（`--strict-warnings` 时
 * 也拦）。本仓不是「恒 exit 0 + 一律 warning」的 S1 观察者阵营——注册表缺失/损坏/指向
 * 死路径这三类必须硬红，否则 SSOT 退化成装饰文件。
 *
 * ## 用法
 *
 *   node scripts/ci/check-card-registry.js                 # 人读输出
 *   node scripts/ci/check-card-registry.js --json          # 机读 {counts, findings}
 *   node scripts/ci/check-card-registry.js --strict-warnings
 */

const fs = require('fs');
const path = require('path');

// 本文件位于 <repo>/runtime/node/backend/scripts/ci/ ⇒ 上五级即仓库根。
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');
const BACKEND_ROOT = path.join(REPO_ROOT, 'runtime', 'node', 'backend');

const REGISTRY_REL = 'docs/10_规范/registry/CARD-REGISTRY.json';
const CARD_REGISTRY_DIST_REL = 'runtime/node/backend/src/cli/card-registry.json';
const CARD_REGISTRY_REL = 'runtime/node/backend/src/cli/cardRegistry.js';

const TOOL_GROUPS_REL = 'runtime/node/backend/src/services/domain/catalog/toolUseLoop/toolExecutionGroups.js';
const SEVERITY_REL = 'runtime/node/backend/src/services/tool/toolOutcomeSeverity.js';

// CLI 级状态（args / findings / add）全部收进下方 main()：这样本文件可以被 require
// 而不执行、可以被 node:test 用临时 appRoot 驱动（见同目录 check-card-registry.test.js）。
// 在本次重构前它是纯顶层脚本，require 即跑，守卫自身的 error/exit 语义没有任何永久断言。

// ── 源码实测：把既有常量从真源里抽出来，而不是抄一份 ──────────────────────

/** 抽 `const NAME = Object.freeze([ 'a', 'b' ])` 的字符串成员（保序）。 */
function extractFrozenArray(src, name) {
  const re = new RegExp(`const\\s+${name}\\s*=\\s*Object\\.freeze\\(\\s*\\[([\\s\\S]*?)\\]\\s*\\)`);
  const m = re.exec(src);
  if (!m) return null;
  return [...m[1].matchAll(/'([^']*)'/g)].map((x) => x[1]);
}

/** 抽 `const NAME = Object.freeze({ k: 'v', … })` 的键值对（键统一小写）。 */
function extractFrozenObject(src, name) {
  const re = new RegExp(`const\\s+${name}\\s*=\\s*Object\\.freeze\\(\\s*\\{([\\s\\S]*?)\\}\\s*\\)`);
  const m = re.exec(src);
  if (!m) return null;
  const out = {};
  for (const mm of m[1].matchAll(/([A-Za-z0-9_]+)\s*:\s*'([^']*)'/g)) {
    out[mm[1].toLowerCase()] = mm[2];
  }
  return out;
}

function readText(root, rel) {
  try {
    return fs.readFileSync(path.join(root, rel), 'utf8');
  } catch {
    return null;
  }
}

/**
 * 跑一遍注册表校验 + 锁步，打印结果并返回退出码。
 *
 * @param {object} [opts]
 * @param {string} [opts.appRoot] 仓库根；缺省用本文件推导出的 REPO_ROOT（仅供真实 CLI 用）。
 *        测试传临时目录，从而能在不碰真表的前提下驱动每一条 error/exit 路径。
 * @param {string[]} [opts.argv] 命令行参数；缺省取 process.argv.slice(2)。
 * @param {Function} [opts.log] 人读输出通道；缺省 console.log。
 * @param {Function} [opts.err] 错误输出通道；缺省 console.error。
 * @param {Function} [opts.out] 机器可读输出通道（--json 用）；缺省 process.stdout.write。
 *        测试注入它，从而能在不起子进程的前提下断言 --json 的字节。
 * @returns {number} 0 = 通过；1 = 有 error（或 --strict-warnings 下有 warning）。
 */
function main(opts = {}) {
  const root = opts.appRoot || REPO_ROOT;
  const args = Array.isArray(opts.argv) ? opts.argv : process.argv.slice(2);
  const jsonOut = args.includes('--json');
  const strictWarnings = args.includes('--strict-warnings');
  const log = typeof opts.log === 'function' ? opts.log : console.log;
  const errOut = typeof opts.err === 'function' ? opts.err : console.error;
  const out = typeof opts.out === 'function'
    ? opts.out
    : (s) => process.stdout.write(s);

  const findings = [];
  const add = (severity, id, file, line, message) =>
    findings.push({ severity, id, file, line: line || 1, message });

  const toolGroupsSrc = readText(root, TOOL_GROUPS_REL);
  const severitySrc = readText(root, SEVERITY_REL);

const expectedLifecycle = toolGroupsSrc ? extractFrozenArray(toolGroupsSrc, 'TOOL_RUN_STATUS') : null;
const expectedStatusAliases = toolGroupsSrc ? extractFrozenObject(toolGroupsSrc, 'STATUS_ALIASES') : null;
const expectedSeverity = severitySrc ? extractFrozenObject(severitySrc, 'SEVERITY') : null;

if (!expectedLifecycle) {
  add('warn', 'card-source-lifecycle-unreadable', TOOL_GROUPS_REL, 1,
    '无法从 toolExecutionGroups.js 抽到 TOOL_RUN_STATUS：本轮跳过 lifecycle 逐字比对。');
}
if (!expectedStatusAliases) {
  add('warn', 'card-source-status-unreadable', TOOL_GROUPS_REL, 1,
    '无法从 toolExecutionGroups.js 抽到 STATUS_ALIASES：本轮跳过状态别名逐字比对。');
}
if (!expectedSeverity) {
  add('warn', 'card-source-severity-unreadable', SEVERITY_REL, 1,
    '无法从 toolOutcomeSeverity.js 抽到 SEVERITY：本轮跳过 severity 逐字比对。');
}

// ── 1. 注册表存在、可读、形状完好 ─────────────────────────────────────────

const registryAbs = path.join(root, REGISTRY_REL);
let reg = null;
if (!fs.existsSync(registryAbs)) {
  add('error', 'card-registry-missing', REGISTRY_REL, 1,
    '卡片注册表不存在。它是本输出系统的 SSOT，缺失即无任何词汇可校验。');
} else {
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(registryAbs, 'utf8'));
  } catch (err) {
    add('error', 'card-registry-corrupt', REGISTRY_REL, 1,
      `注册表不是合法 JSON：${err && err.message}`);
  }
  if (parsed) {
    // 叶子自己 require 不到时的兜底：直接从磁盘读，不让守卫因为加载器缺失而失效。
    let leaf = null;
    try {
      leaf = require(path.join(BACKEND_ROOT, 'src', 'cli', 'cardRegistry.js'));
    } catch (err) {
      add('error', 'card-leaf-unloadable', CARD_REGISTRY_REL, 1,
        `cardRegistry.js 加载失败：${err && err.message}`);
    }
    if (leaf && typeof leaf.validateCardRegistry === 'function') {
      const res = leaf.validateCardRegistry(parsed);
      for (const f of res.findings) {
        add(f.severity === 'warning' ? 'warn' : 'error', `card-${f.id}`, REGISTRY_REL, 1,
          `${f.path}: ${f.message}`);
      }
      if (res.ok) reg = parsed;
    }
  }
}

// ── 2. 锁步（kind 集/次序/字形集/别名闭合/producer 路径）──────────────────

if (reg) {
  let leaf = null;
  try {
    leaf = require(path.join(BACKEND_ROOT, 'src', 'cli', 'cardRegistry.js'));
  } catch {
    leaf = null;
  }
  if (!leaf || typeof leaf.checkCardRegistryLockstep !== 'function') {
    add('error', 'card-leaf-unloadable', CARD_REGISTRY_REL, 1,
      'cardRegistry.js 未导出 checkCardRegistryLockstep：锁步判据无处执行。');
  } else {
    const sources = { appRoot: root };
    if (expectedLifecycle) sources.expectedLifecycle = expectedLifecycle;
    if (expectedSeverity) sources.expectedSeverity = Object.values(expectedSeverity);
    const res = leaf.checkCardRegistryLockstep(reg, sources);
    for (const f of res.findings) {
      add(f.severity === 'warning' ? 'warn' : 'error', `card-${f.id}`, REGISTRY_REL, 1,
        `${f.path}: ${f.message}`);
    }

    // 2a. statusAliases 逐字比对（叶子只比集合，键值逐字在本守卫做）
    if (expectedStatusAliases && reg.vocabulary && reg.vocabulary.statusAliases) {
      const got = reg.vocabulary.statusAliases;
      const wantKeys = Object.keys(expectedStatusAliases).sort();
      const gotKeys = Object.keys(got).sort();
      if (wantKeys.join('|') !== gotKeys.join('|')) {
        add('error', 'card-status-aliases-keys', REGISTRY_REL, 1,
          `statusAliases 键集与 toolExecutionGroups.js 不一致：`
          + `多 ${gotKeys.filter((k) => !wantKeys.includes(k)).join('、') || '无'}；`
          + `少 ${wantKeys.filter((k) => !gotKeys.includes(k)).join('、') || '无'}。`);
      }
      for (const k of wantKeys) {
        if (k in got && got[k] !== expectedStatusAliases[k]) {
          add('error', 'card-status-alias-value', REGISTRY_REL, 1,
            `statusAliases.${k} = ${got[k]}，源码实测 ${expectedStatusAliases[k]}：必须逐字复刻。`);
        }
      }
    }

    // 2b. severity 三档的**名**也要对上（SEVERITY.OK/NOTICE/ERROR → ok/notice/error）
    if (expectedSeverity && reg.vocabulary && Array.isArray(reg.vocabulary.severity)) {
      const wantVals = Object.values(expectedSeverity);
      if (reg.vocabulary.severity.join('|') !== wantVals.join('|')) {
        add('error', 'card-severity-values', REGISTRY_REL, 1,
          `severity 与 toolOutcomeSeverity.js 不一致：实测 [${reg.vocabulary.severity.join(' / ')}]，`
          + `源码 [${wantVals.join(' / ')}]。`);
      }
    }

    // 2c. 字形出处必须真的含那个字符（「文件:行」不许过期）
    const glyphs = (reg.vocabulary && reg.vocabulary.glyphs) || {};
    for (const [name, entry] of Object.entries(glyphs)) {
      const src = String((entry && entry.source) || '');
      const m = /^([^:]+):(\d+)$/.exec(src);
      if (!m) {
        add('error', 'card-glyph-source-shape', REGISTRY_REL, 1,
          `字形 ${name} 的 source 不是「文件:行」：${src}`);
        continue;
      }
      const abs = path.join(BACKEND_ROOT, m[1]);
      let text = null;
      try {
        text = fs.readFileSync(abs, 'utf8');
      } catch {
        add('error', 'card-glyph-source-missing', REGISTRY_REL, 1,
          `字形 ${name} 的 source 文件不存在：${m[1]}`);
        continue;
      }
      const lines = text.split(/\r?\n/);
      const at = lines[Number(m[2]) - 1];
      if (at == null || !at.includes(String(entry.char))) {
        const found = lines.findIndex((l) => l.includes(String(entry.char)));
        add('error', 'card-glyph-source-drift', REGISTRY_REL, 1,
          `字形 ${name}（${entry.char}）的 source ${src} 已不含该字符`
          + (found >= 1 ? `；实测在第 ${found + 1} 行` : '；全文都搜不到')
          + '。出处过期即注册表在说谎，请改 source 或改 glyphs。');
      }
    }
  }
}

// ── 2b. 分发副本锁步（npm 包能不能带上注册表）────────────────────────────────

// SSOT 在 `<appRoot>/docs/10_规范/registry/`，但 `docs/` 不在 npm 的 `files` 里、
// 也不在 pip wheel 的 staging 里 ⇒ 安装形态下 SSOT 不在盘上，loadCardRegistry
// 恒返回 null，「接进真实渲染路径」只在源码检出里成立。
// 解法：`scripts/ci/gen-card-registry-dist.js` 生成一份逐字节副本到
// `runtime/node/backend/src/cli/card-registry.json`（`src/` 已在 files 里，随包走），
// `src/cli/cardRegistry.js` 按 SSOT 优先、副本兜底解析。
// 本段就是那条锁步的守卫：副本缺失或漂移都要说出来。
{
  const distAbs = path.join(root, CARD_REGISTRY_DIST_REL);
  let distText = null;
  try {
    distText = fs.readFileSync(distAbs, 'utf8');
  } catch {
    add('warn', 'card-registry-dist-missing', CARD_REGISTRY_DIST_REL, 1,
      '分发副本不存在 ⇒ npm 包不会带上注册表，安装形态下 loadCardRegistry 恒返回 null，'
      + '「接进真实渲染路径」只在源码检出里成立。跑 '
      + 'node runtime/node/backend/scripts/ci/gen-card-registry-dist.js 生成它。');
  }
  if (distText !== null) {
    let ssotText = null;
    try {
      ssotText = fs.readFileSync(path.join(root, REGISTRY_REL), 'utf8');
    } catch {
      /* SSOT 缺失已由上一段报 error，这里不重复 */
    }
    if (ssotText !== null && distText !== ssotText) {
      add('error', 'card-registry-dist-stale', CARD_REGISTRY_DIST_REL, 1,
        `分发副本与 SSOT 不同步（SSOT ${ssotText.length} 字节 / 副本 ${distText.length} 字节）。`
        + '副本是生成物：改 SSOT 后必须重跑 '
        + 'node runtime/node/backend/scripts/ci/gen-card-registry-dist.js。');
    }
  }
}

// ── 3. 汇总 ───────────────────────────────────────────────────────────────

findings.sort((a, b) => a.severity.localeCompare(b.severity) || a.id.localeCompare(b.id));
const errors = findings.filter((f) => f.severity === 'error');
const warns = findings.filter((f) => f.severity === 'warn');

const counts = {
  registry: reg ? 1 : 0,
  kinds: reg && reg.vocabulary ? reg.vocabulary.kinds.length : 0,
  lifecycle: reg && reg.vocabulary ? reg.vocabulary.lifecycle.length : 0,
  severity: reg && reg.vocabulary ? reg.vocabulary.severity.length : 0,
  statusAliases: reg && reg.vocabulary && reg.vocabulary.statusAliases
    ? Object.keys(reg.vocabulary.statusAliases).length : 0,
  kindAliases: reg && reg.vocabulary && reg.vocabulary.kindAliases
    ? Object.keys(reg.vocabulary.kindAliases).length : 0,
  glyphs: reg && reg.vocabulary && reg.vocabulary.glyphs
    ? Object.keys(reg.vocabulary.glyphs).length : 0,
  templates: reg && Array.isArray(reg.summaryTemplates) ? reg.summaryTemplates.length : 0,
  producers: reg && Array.isArray(reg.summaryTemplates)
    ? reg.summaryTemplates.filter((t) => t && t.producer).length : 0,
  findings: findings.length,
  errors: errors.length,
  warnings: warns.length,
};

if (jsonOut) {
  out(`${JSON.stringify({ counts, findings }, null, 2)}\n`);
} else {
  log('check-card-registry: 实体卡片 + 渐进式披露 注册表守卫');
  log(`注册表 ${REGISTRY_REL}`);
  log(`kind ${counts.kinds} · lifecycle ${counts.lifecycle} · severity ${counts.severity}`
    + ` · 字形 ${counts.glyphs} · 模板 ${counts.templates}（有生产者 ${counts.producers}）`);
  for (const f of findings) {
    const tag = f.severity === 'error' ? 'ERROR' : 'WARN ';
    log(`[${tag}] ${f.id} ${f.file}:${f.line}`);
    log(`  ${f.message}`);
  }
  log(`\nSummary: ${errors.length} error(s), ${warns.length} warning(s).`);
}

  if (errors.length) {
    return 1;
  }
  if (warns.length && strictWarnings) {
    return 1;
  }
  return 0;
}

module.exports = { main };

// 直接 `node scripts/ci/check-card-registry.js` 时才跑；被 require（测试）时不执行。
if (require.main === module) {
  process.exitCode = main();
}
