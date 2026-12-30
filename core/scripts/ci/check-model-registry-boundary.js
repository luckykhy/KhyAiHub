#!/usr/bin/env node
'use strict';

/**
 * 判据（一条即红）——**只针对本模块自己的 `model_*` 表**：
 *   ① 白名单（src/services/modelRegistry/**）以外的文件出现
 *      `FROM model_*` / `INSERT INTO model_*` / `UPDATE model_*` / `DELETE FROM model_*` /
 *      `CREATE TABLE … model_*` / 对 model_* 的 `db.prepare(` —— 数据存取样散出去了。
 *      ⚠ 刻意**不**管别的模块自己的表：taskBoard 的 tasks、bridgeAuth 的 users、
 *      accountPool 的 account_pool 都是它们自己的事，抓它们就是 cried wolf——
 *      而一个天天喊狼的守卫比没有守卫更糟（人会学会忽略它）。
 *   ② 白名单以外的文件 require 到 `services/modelRegistry/repos/*` 或 `db.js`
 *      —— 绕过了 facade。
 *   ③ D3（src/utils、src/constants）里出现 require 指向 services/modelRegistry ——
 *      d3-purity 禁止边，必须经 constants/modelRegistryHooks.js 的 bind 倒置。
 *
 * ⚠ 本守卫是**本地门**：不在 .github/workflows/pr-gate.yml 里，故只在本地与人工
 * 评审生效。这是刻意的（Phase 2b 尚未取得上 CI 的授权），不是遗漏——
 * 真要上 CI 需同时改 package.json 的 check 族与 pr-gate.yml，那是一次显式动作。
 *
 * 用法：
 *   node core/scripts/ci/check-model-registry-boundary.js              # 全仓
 *   node core/scripts/ci/check-model-registry-boundary.js --changed     # 只看改动面
 *   node core/scripts/ci/check-model-registry-boundary.js --json
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(REPO_ROOT, 'core/runtime/node/backend/src');

/** 数据存取合法居所。 */
const ALLOWED_DIR = path.join(SRC, 'services', 'modelRegistry');
/** facade 本体（允许被 require）。 */
const FACADE = path.join(SRC, 'services', 'modelRegistry', 'index.js');
/** D3 侧唯一合法触点（依赖倒置的钩子）。 */
const D3_HOOK = path.join(SRC, 'constants', 'modelRegistryHooks.js');
/** D1 装配点允许 require 钩子（那是装配，不是绕过）。 */
const ASSEMBLY = FACADE;

const SQL_PATTERNS = [
  { re: /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+model_[a-z_]+/i, what: '对 model_* 表的写语句' },
  { re: /\bFROM\s+model_[a-z_]+/i, what: 'FROM model_* —— 直查表' },
  { re: /CREATE\s+(?:VIRTUAL\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?model_[a-z_]+/i, what: '建 model_* 表' },
  { re: /db\s*\.\s*prepare\s*\(\s*['"`][^'"`]*\bmodel_[a-z_]+/i, what: 'db.prepare( 直查 model_* 表' },
  { re: /db\s*\.\s*exec\s*\(\s*['"`][^'"`]*\bmodel_[a-z_]+/i, what: 'db.exec( 直写 model_* 表' },
];

const REPO_REQUIRE_RE = /require\s*\(\s*['"]([^'"]*modelRegistry[^'"]*)['"]\s*\)/g;

/** require 目标归一：解析后补 .js 再比（仓内 require 常省略扩展名）。 */
function _sameTarget(a, b) {
  return a === b || `${a}.js` === b || a === `${b}.js`;
}

function listJs(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      listJs(p, out);
    } else if (/\.(?:js|cjs|mjs)$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

/**
 * 改动面 = **已跟踪的修改 + 未跟踪的新文件**。
 *
 * 为什么必须含未跟踪：新的越界只可能出现在新文件里，而 `git diff --name-only HEAD`
 * 只看已跟踪的修改——只用它就等于「守卫对新代码瞎」。本仓工作树长期有上百个
 * untracked，这个坑是实的。
 */
function changedFiles() {
  try {
    const { execSync } = require('child_process');
    const opts = { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
    const tracked = execSync('git diff --name-only HEAD', opts);
    let untracked = '';
    try {
      untracked = execSync('git ls-files --others --exclude-standard', opts);
    } catch {
      /* 某些环境取不到 untracked —— 不因此fail-open，下面仍会扫到 tracked */
    }
    const rels = `${tracked}\n${untracked}`
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const seen = new Set();
    const out = [];
    for (const rel of rels) {
      const p = path.join(REPO_ROOT, rel);
      if (seen.has(p)) continue;
      seen.add(p);
      if (p.startsWith(SRC) && /\.(?:js|cjs|mjs)$/.test(p)) out.push(p);
    }
    return out;
  } catch {
    return null; // 取不到改动面 → 退回全仓（不 fail-open 成「没问题」）
  }
}

function scan(file) {
  const findings = [];
  let src;
  try {
    src = fs.readFileSync(file, 'utf8');
  } catch {
    return findings;
  }
  const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
  const lines = src.split('\n');

  const inAllowed = file.startsWith(ALLOWED_DIR + path.sep) || file === FACADE;
  const isD3Hook = _sameTarget(file, D3_HOOK);
  const isAssembly = _sameTarget(file, ASSEMBLY);

  if (!inAllowed) {
    lines.forEach((line, i) => {
      const trimmed = line.trim();
      // 纯注释行不参与 SQL 判据（注释里提一句 CREATE TABLE 不该算越界）
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      for (const p of SQL_PATTERNS) {
        if (p.re.test(line)) {
          findings.push({
            file: rel,
            line: i + 1,
            rule: 'sql-outside-registry',
            detail: p.what,
            snippet: line.trim().slice(0, 120),
          });
        }
      }
    });
  }

  // require 形状：只许 require facade 或 D3 钩子；require 到 repos/* 或 db.js 算绕过。
  // D1 装配点 → 钩子是装配，合法。
  let m;
  REPO_REQUIRE_RE.lastIndex = 0;
  while ((m = REPO_REQUIRE_RE.exec(src)) !== null) {
    const spec = m[1];
    const target = path.resolve(path.dirname(file), spec);
    if (_sameTarget(target, FACADE) || _sameTarget(target, D3_HOOK)) continue;
    if (isAssembly && target.startsWith(ALLOWED_DIR)) continue; // 装配点内部自引
    const relTarget = path.relative(REPO_ROOT, target).replace(/\\/g, '/');
    findings.push({
      file: rel,
      line: src.slice(0, m.index).split('\n').length,
      rule: 'require-bypasses-facade',
      detail: `require '${spec}' → ${relTarget}`,
      snippet: spec,
    });
    if (REPO_REQUIRE_RE.lastIndex === m.index) REPO_REQUIRE_RE.lastIndex++;
  }

  // D3 里直 require services/modelRegistry（含 facade）——必须走钩子。
  // 钩子自身与装配点自身豁免。
  if (
    !isD3Hook &&
    !isAssembly &&
    (file.startsWith(path.join(SRC, 'utils') + path.sep) ||
      file.startsWith(path.join(SRC, 'constants') + path.sep))
  ) {
    REPO_REQUIRE_RE.lastIndex = 0;
    while ((m = REPO_REQUIRE_RE.exec(src)) !== null) {
      const target = path.resolve(path.dirname(file), m[1]);
      if (target.startsWith(ALLOWED_DIR)) {
        findings.push({
          file: rel,
          line: src.slice(0, m.index).split('\n').length,
          rule: 'd3-requires-registry',
          detail: `D3 直 require services/modelRegistry（${m[1]}）——须经 constants/modelRegistryHooks.js 的 bind 倒置`,
          snippet: m[1],
        });
      }
      if (REPO_REQUIRE_RE.lastIndex === m.index) REPO_REQUIRE_RE.lastIndex++;
    }
  }

  return findings;
}

function main() {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  const onlyChanged = argv.includes('--changed');

  let files;
  if (onlyChanged) {
    files = changedFiles();
    if (files === null) {
      process.stderr.write('check-model-registry-boundary: 取不到 git 改动面，退回全仓扫描\n');
      files = listJs(SRC);
    }
  } else {
    files = listJs(SRC);
  }

  const findings = [];
  for (const f of files) findings.push(...scan(f));

  if (json) {
    process.stdout.write(JSON.stringify({ scanned: files.length, findings }, null, 2) + '\n');
  } else {
    process.stdout.write(`model-registry 边界守卫：扫描 ${files.length} 个文件\n`);
    if (findings.length === 0) {
      process.stdout.write('  ✓ 无越界：数据存取全部收在 services/modelRegistry/ 内\n');
    } else {
      for (const f of findings) {
        process.stdout.write(`  [ERROR] ${f.rule} ${f.file}:${f.line}\n`);
        process.stdout.write(`         ${f.detail}\n`);
        if (f.snippet) process.stdout.write(`         > ${f.snippet}\n`);
      }
    }
  }
  process.exit(findings.length > 0 ? 1 : 0);
}

if (require.main === module) main();

module.exports = { scan, listJs, SQL_PATTERNS };
