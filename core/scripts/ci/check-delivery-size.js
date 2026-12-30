#!/usr/bin/env node
/**
 * check-delivery-size.js — 交付体积预算守卫（零依赖、跨平台）。
 *
 *   node core/scripts/ci/check-delivery-size.js            # 报告态：打表，恒 exit 0
 *   node core/scripts/ci/check-delivery-size.js --strict   # 超预算则 exit 1
 *   node core/scripts/ci/check-delivery-size.js --update   # 用当前实测刷新棘轮锚点
 *   node core/scripts/ci/check-delivery-size.js --json     # 机器可读
 *
 * ## 为什么要有这条守卫
 *
 * `check-repo-size.js` 管的是**仓库与工作目录**（源码、产物残留、bundle 副本）。
 * 它管不到一件对用户最要紧的事：**用户到底下载了多大一坨**。
 *
 * 实测（2026-11-28）：桌面端 Electron 基座本身 321.5 MB、monaco 94.2 MB，
 * 桌面端 node_modules 合计 644.8 MB —— 这些数字**一条预算线都没有**。
 * 仓库瘦了 100 MB 用户无感，安装包胖 100 MB 用户有感，而两者都不在任何一道门里。
 *
 * ## 两条预算口径（与 check-repo-size.js 同构）
 *
 *   ceilingBytes  硬天花板。必须是**仓库自己定过的数**（如 DESIGN-ARCH-092 §3.11
 *                 的「主 asar ≤ 120 MB」），不许现编。只许降不许升。
 *   ratchetBytes  实测棘轮锚点。钉当前实测值，涨了即红、清掉后由人 --update 降下来。
 *                 **不许用容差比较**——锚点就是实测值，容差会让它永远绿。
 *
 * ## 口径纪律
 *
 * - 只量**分发物本体**（wheel / tarball / asar / apk / web dist），不量源码、不量缓存。
 * - 产物没构建 ⇒ 该渠道**无量**（no-measurement），不算违规，也绝不记成 0 字节
 *   （拿 0 当锚点会让一条本来正确的线永久红灯 —— check-repo-size 的 bundleBytes 踩过）。
 * - 登记表不可用 ⇒ exit 2 明说，**不许静默回落成「全绿」**。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../..');
const REGISTRY_PATH = path.join(ROOT, 'docs', '10_规范', 'registry', 'DELIVERY-SIZE.json');

const argv = process.argv.slice(2);
const strict = argv.includes('--strict');
const update = argv.includes('--update');
const asJson = argv.includes('--json');

const MB = 1024 * 1024;
const mb = (n) => (n / MB).toFixed(1) + ' MB';
const toPosix = (p) => p.split(path.sep).join('/');

/**
 * 目录的真实磁盘字节。排除 junction / 符号链接本身（它不占额外磁盘），
 * 与 check-repo-size.js 同口径 —— pnpm 硬链布局下沿链接走进目标会把同一份数据数多次。
 */
function realSize(abs, depth = 0) {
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
  for (const e of entries) {
    const child = path.join(abs, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      let cst;
      try {
        cst = fs.lstatSync(child);
      } catch {
        continue;
      }
      if (cst.isSymbolicLink() || (cst.attributes & 0x400) !== 0) continue;
      total += realSize(child, depth + 1);
    } else {
      try {
        total += fs.lstatSync(child).size;
      } catch {
        /* 可能刚被删 */
      }
    }
  }
  return total;
}

/**
 * 读登记表。不可用即 exit 2：静默回落成「全绿」等于把门解除武装。
 */
function loadRegistry() {
  let raw;
  try {
    raw = fs.readFileSync(REGISTRY_PATH, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    console.error(`[delivery-size] 登记表不可用：${toPosix(path.relative(ROOT, REGISTRY_PATH))}`);
    console.error(`[delivery-size] ${String((err && err.message) || err).split('\n')[0]}`);
    console.error('[delivery-size] 拒绝以空登记表继续 —— 那会让所有交付预算线静默失效。');
    process.exit(2);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.error(`[delivery-size] 登记表 JSON 解析失败：${String((err && err.message) || err).split('\n')[0]}`);
    console.error('[delivery-size] 拒绝以空登记表继续。');
    process.exit(2);
  }
  if (!parsed || !Array.isArray(parsed.channels) || parsed.channels.length === 0) {
    console.error('[delivery-size] 登记表缺少 channels 段或为空 —— 拒绝以空登记表继续。');
    process.exit(2);
  }
  return parsed;
}

/**
 * 解析一个 measurePath：可以是目录、文件，或带 `*` 的简单通配（只支持末段 `*`）。
 * 通配是为了分别量 wheel 与 sdist —— 它们同在 core/entries/pip/ 下，量整个目录会把
 * setuptools 的 build/ 中间物一起算进去，而用户下载的并不是那些。
 */
function resolveMeasurePath(rel) {
  if (!rel.includes('*')) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) return [];
    return [abs];
  }
  const dir = path.dirname(rel);
  const pattern = path.basename(rel);
  const absDir = path.join(ROOT, dir);
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const rx = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
  return entries.filter((e) => rx.test(e.name) && e.isFile()).map((e) => path.join(absDir, e.name));
}

/** 量一个渠道：返回 { bytes, measured, paths }。产物未构建 ⇒ measured=false。 */
function measureChannel(channel) {
  const declared = Array.isArray(channel.measurePaths) ? channel.measurePaths : [];
  const absPaths = [];
  for (const rel of declared) absPaths.push(...resolveMeasurePath(rel));
  if (absPaths.length === 0) return { bytes: 0, measured: false, paths: declared };
  let bytes = 0;
  let files = 0;
  for (const abs of absPaths) {
    const st = fs.lstatSync(abs);
    if (st.isDirectory()) {
      bytes += realSize(abs);
      files += countFiles(abs);
    } else {
      bytes += st.size;
      files += 1;
    }
  }
  // 路径在但里面是空的（产物没构建，只剩空壳目录）⇒ 仍算「未构建」。
  // 记成 0 字节会让锚点变成 0，而 0 作锚点会让这条线永久红灯（check-repo-size 的
  // bundleBytes 踩过这个坑）—— 空目录与「真的 0 字节」必须区分开。
  if (files === 0) return { bytes: 0, measured: false, paths: declared };
  return { bytes, measured: true, paths: declared };
}

/** 目录里的真实文件数（同样排除 junction / 符号链接）。 */
function countFiles(abs, depth = 0) {
  if (depth > 64) return 0;
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return 0;
  }
  let n = 0;
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      let cst;
      try {
        cst = fs.lstatSync(path.join(abs, e.name));
      } catch {
        continue;
      }
      if (cst.isSymbolicLink() || (cst.attributes & 0x400) !== 0) continue;
      n += countFiles(path.join(abs, e.name), depth + 1);
    } else {
      n += 1;
    }
  }
  return n;
}

/**
 * 把登记表里的阈值读成数字。**null / 空串 / 非数字 一律当「没设」**。
 * 坑：Number(null) === 0，若直接用 Number.isFinite 判定，
 * 「本渠道不设天花板」会被读成「天花板 0 字节」⇒ 每条渠道永久红灯。
 */
function thresholdOf(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

/**
 * 判一个渠道的两条预算线。
 *   ceiling —— 硬天花板，超过即违规
 *   ratchet —— 实测锚点，只许降不许升（涨了即违规）
 * 两者都没有 ⇒ 该渠道无量，不产生 finding。
 *
 * ratchetMode：'hard'（默认，零容差）/ 'tolerance'（走 tolerancePct）。
 * 为什么需要分档：**打包产物的内容随源码变**（wheel / tarball / npm 包 / asar / vite dist
 * 每次源码改动都会差几 KB 到几 MB）。逐字节棘轮对这类产物不成立 —— 2026-11-28 实测
 * 一次会话里 desktop-out 就因重建而比锚点多了几个字节而假红。源码派生的渠道走容差，
 * **硬天花板一条都不动**（asar ≤ 120 MB 才是真目标），棘轮只负责记录历史最好值并
 * 拦住「涨了 10% 以上」这种量级的事故。
 */
function judgeChannel(channel, measurement, tolerancePct) {
  const findings = [];
  if (!measurement.measured) return { findings, ceiling: null, ratchet: null };
  const ceiling = thresholdOf(channel.ceilingBytes);
  const ratchet = thresholdOf(channel.ratchetBytes);
  const mode = channel.ratchetMode === 'tolerance' ? 'tolerance' : 'hard';
  const pct = ratchet !== null && ratchet > 0 ? ((measurement.bytes - ratchet) / ratchet) * 100 : 0;
  if (ceiling !== null && measurement.bytes > ceiling) {
    findings.push({
      id: 'delivery-size-ceiling',
      channel: channel.id,
      message: `${channel.label} ${mb(measurement.bytes)} > 硬天花板 ${mb(ceiling)}`,
    });
  }
  if (ratchet !== null) {
    const over = mode === 'tolerance' ? pct > tolerancePct : measurement.bytes > ratchet;
    if (over) {
      findings.push({
        id: 'delivery-size-ratchet',
        channel: channel.id,
        message:
          `${channel.label} ${mb(measurement.bytes)} > 棘轮锚点 ${mb(ratchet)}`
          + (mode === 'tolerance'
            ? `（超 ${pct.toFixed(1)}%，该产物内容随源码变，走 ${tolerancePct}% 容差）`
            : '（涨了即红，清理后由人 --update 降锚点）'),
      });
    }
  }
  return { findings, ceiling, ratchet };
}

const registry = loadRegistry();
const TOLERANCE_PCT = 10;
const results = [];
const findings = [];
for (const channel of registry.channels) {
  const measurement = measureChannel(channel);
  const judged = judgeChannel(channel, measurement, TOLERANCE_PCT);
  findings.push(...judged.findings);
  results.push({
    id: channel.id,
    label: channel.label,
    artifact: channel.artifact,
    bytes: measurement.bytes,
    measured: measurement.measured,
    paths: measurement.paths,
    ceilingBytes: judged.ceiling,
    ratchetBytes: judged.ratchet,
    ratchetMode: channel.ratchetMode === 'tolerance' ? 'tolerance' : 'hard',
    over: judged.findings.length > 0,
  });
}

/** 报告表全文（一个逻辑单元产出一段文本）。 */
function reportText() {
  const lines = ['── 交付体积预算线（口径：用户下载的分发物本体）──'];
  for (const r of results) {
    if (!r.measured) {
      lines.push(`  ${r.label.padEnd(22)} ${'未构建'.padStart(12)}  无量（产物不在盘上，不记 0 字节）`);
      continue;
    }
    const ceil = r.ceilingBytes === null ? '无' : mb(r.ceilingBytes);
    const rat = r.ratchetBytes === null ? '无' : mb(r.ratchetBytes);
    lines.push(
      `  ${r.label.padEnd(22)} ${mb(r.bytes).padStart(12)}  天花板 ${ceil.padStart(10)}  棘轮 ${rat.padStart(10)}`
      + (r.over ? '   ⚠ 超预算' : '')
    );
  }
  return lines.join('\n');
}

/** 把当前实测写回登记表：只刷新棘轮锚点，天花板永不改动。 */
function writeRegistry() {
  const byId = new Map(registry.channels.map((c) => [c.id, c]));
  for (const r of results) {
    const c = byId.get(r.id);
    if (!c || !r.measured) continue;
    const prev = Number(c.ratchetBytes);
    // 只许降不许升：实测涨了不许把锚点抬上去（那等于当场缴械）。
    if (!Number.isFinite(prev) || r.bytes < prev) c.ratchetBytes = r.bytes;
  }
  registry.meta = { ...registry.meta, updated: new Date().toISOString().slice(0, 10) };
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2) + '\n', 'utf8');
}

if (asJson) {
  console.log(JSON.stringify({
    ok: findings.length === 0,
    measured: results,
    findings,
  }, null, 2));
  process.exit(findings.length === 0 || !strict ? 0 : 1);
}

console.log('══ 交付体积预算检查 ══');
console.log(`契约: ${toPosix(path.relative(ROOT, REGISTRY_PATH))}`);
console.log(reportText());
console.log('');
if (findings.length === 0) {
  console.log('✅ 交付体积在预算内');
} else {
  for (const f of findings) console.log(`❌ [${f.id}] ${f.message}`);
}
if (update) {
  writeRegistry();
  console.log(`\n棘轮锚点已刷新 → ${toPosix(path.relative(ROOT, REGISTRY_PATH))}（天花板未动）`);
}
if (!strict) {
  console.log('\n(报告态：违规不判错。加 --strict 阻断)');
  process.exit(0);
}
process.exit(findings.length === 0 ? 0 : 1);
