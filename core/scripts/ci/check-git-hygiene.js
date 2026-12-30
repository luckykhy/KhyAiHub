#!/usr/bin/env node
'use strict';

/**
 * check-git-hygiene.js — Git 分支 / 工作树 / stash / 远端 的卫生观察器。
 *
 * 真源：docs/10_规范/DESIGN-GIT/[DESIGN-GIT-005] Git 分支与远端治理规范.md
 * 规则 ID：PROCESS-015（治理总纲展示编号 GOV-GIT-001）
 *
 * ## 阶段
 * `STAGE = 'S1'` 是唯一权威：S1/S2 只记录 warning、恒 exit 0；升 S3 后才可能派生 error。
 * severity 只在 `severityFor()` 一处派生，避免「判定处写死 warning、升阶后仍不拦截」的假绿。
 *
 * ## 判据
 *   branch-count-over-limit  本地分支数 > 阈值（默认 12）
 *   stale-merged-branch      已并入 HEAD 且末次提交早于 N 天（默认 7），main/master 除外
 *   prunable-worktree        worktree 登记指向已不存在的目录
 *   stale-stash              stash 数量 > 阈值（默认 3）或最老早于 N 天（默认 14）
 *   duplicate-remote-url     两个远端 URL 相同（重复远端）
 *   dangling-upstream        branch.<name>.remote 指向不存在的远端
 *   duplicate-sha-alias      两个非 trunk 本地分支指向同一提交（同义别名）
 *
 * ## 用法
 *   node core/scripts/ci/check-git-hygiene.js
 *   node core/scripts/ci/check-git-hygiene.js --json
 *   node core/scripts/ci/check-git-hygiene.js --list
 *   node core/scripts/ci/check-git-hygiene.js --max-branches=12 --max-merged-days=7
 *   node core/scripts/ci/check-git-hygiene.js --max-stashes=3 --max-stash-days=14
 *
 * 退出码：0 恒（S1 观察者）；2 用法错误。
 *
 * HOW-TO-EXTEND：新增判据 = ①写 evaluateXxx() 返回 {id,severity,message,detail}[];
 * ②在 evaluate() 里汇总；③把 finding id 加进 ALL_FINDING_IDS；④补 core/scripts/tests/check-git-hygiene.test.js。
 */

const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = process.env.KHY_GIT_HYGIENE_ROOT
  ? path.resolve(process.env.KHY_GIT_HYGIENE_ROOT)
  : path.resolve(__dirname, '../../..');

// ── 阶段常量：唯一权威 ──────────────────────────────────────────────────────
const STAGE = 'S1';

const ALL_FINDING_IDS = new Set([
  'branch-count-over-limit',
  'stale-merged-branch',
  'prunable-worktree',
  'stale-stash',
  'duplicate-remote-url',
  'dangling-upstream',
  'duplicate-sha-alias',
]);

const TRUNK_NAMES = new Set(['main', 'master']);

const DEFAULT_CONFIG = Object.freeze({
  maxBranches: 12,
  maxMergedDays: 7,
  maxStashes: 3,
  maxStashDays: 14,
});

// ── git 读取（只读、可注入 root）─────────────────────────────────────────────
function runGit(args) {
  try {
    return execFileSync('git', args, {
      cwd: ROOT,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 1e8,
    }).split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

function collectBranches() {
  return runGit(['for-each-ref', '--format=%(refname:short) %(objectname) %(committerdate:unix)', 'refs/heads'])
    .map((line) => {
      const [name, sha, unix] = line.trim().split(/\s+/);
      return { name, sha, unix: Number(unix) || 0 };
    })
    .filter((b) => b.name);
}

function collectCurrentBranch() {
  const out = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  return out[0] || '';
}

function collectMergedBranches() {
  const out = runGit(['branch', '--merged', 'HEAD', '--format=%(refname:short)']);
  return new Set(out.map((s) => s.trim()).filter(Boolean));
}

function collectWorktrees() {
  const lines = runGit(['worktree', 'list', '--porcelain']);
  const trees = [];
  let cur = { path: '', prunable: false };
  const flush = () => {
    if (cur.path) trees.push(cur);
    cur = { path: '', prunable: false };
  };
  for (const line of lines) {
    if (line.startsWith('worktree ')) {
      flush();
      cur.path = line.slice('worktree '.length).trim();
    } else if (line.startsWith('prunable')) {
      cur.prunable = true;
    }
  }
  flush();
  return trees;
}

function collectStashes() {
  return runGit(['stash', 'list', '--format=%gd %ct'])
    .map((line) => {
      const [ref, unix] = line.trim().split(/\s+/);
      return { ref, unix: Number(unix) || 0 };
    })
    .filter((s) => s.ref);
}

function collectRemotes() {
  const byName = new Map();
  for (const line of runGit(['remote', '-v'])) {
    const m = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
    if (!m) continue;
    const [, name, url, kind] = m;
    const cur = byName.get(name) || { name, fetch: '', push: '' };
    if (kind === 'fetch') cur.fetch = url;
    else cur.push = url;
    byName.set(name, cur);
  }
  return [...byName.values()];
}

function collectBranchRemotes() {
  return runGit(['config', '--get-regexp', '^branch\\..*\\.remote$'])
    .map((line) => {
      const m = line.match(/^branch\.(.+)\.remote\s+(.+)$/);
      return m ? { branch: m[1], remote: m[2].trim() } : null;
    })
    .filter(Boolean);
}

// ── 纯函数判据（可在单测里直接喂数据）─────────────────────────────────────────
function evaluateBranchCount(branches, max) {
  if (branches.length <= max) return [];
  return [{
    id: 'branch-count-over-limit',
    severity: 'warning',
    message: `本地分支数 ${branches.length} 超过上限 ${max}`,
    detail: branches.map((b) => b.name).sort().join(', '),
  }];
}

function evaluateStaleMerged(branches, mergedSet, nowSec, maxDays) {
  const cutoff = nowSec - maxDays * 86400;
  const stale = branches.filter((b) =>
    mergedSet.has(b.name) && !TRUNK_NAMES.has(b.name) && b.unix > 0 && b.unix < cutoff);
  if (!stale.length) return [];
  return [{
    id: 'stale-merged-branch',
    severity: 'warning',
    message: `${stale.length} 个已合并分支超过 ${maxDays} 天未清理`,
    detail: stale.map((b) => `${b.name}(${Math.floor((nowSec - b.unix) / 86400)}d)`).join(', '),
  }];
}

function evaluatePrunableWorktrees(worktrees) {
  const dead = worktrees.filter((w) => w.prunable);
  if (!dead.length) return [];
  return [{
    id: 'prunable-worktree',
    severity: 'warning',
    message: `${dead.length} 个 worktree 登记指向已不存在的目录（git worktree prune）`,
    detail: dead.map((w) => w.path).join(', '),
  }];
}

function evaluateStashes(stashes, nowSec, maxCount, maxDays) {
  const findings = [];
  if (stashes.length > maxCount) {
    findings.push({
      id: 'stale-stash',
      severity: 'warning',
      message: `stash 数量 ${stashes.length} 超过上限 ${maxCount}`,
      detail: stashes.map((s) => s.ref).join(', '),
    });
  }
  const cutoff = nowSec - maxDays * 86400;
  const old = stashes.filter((s) => s.unix > 0 && s.unix < cutoff);
  if (old.length) {
    findings.push({
      id: 'stale-stash',
      severity: 'warning',
      message: `${old.length} 条 stash 超过 ${maxDays} 天未处理`,
      detail: old.map((s) => `${s.ref}(${Math.floor((nowSec - s.unix) / 86400)}d)`).join(', '),
    });
  }
  return findings;
}

function evaluateDuplicateRemotes(remotes) {
  const byUrl = new Map();
  for (const r of remotes) {
    const key = r.fetch || r.push;
    if (!key) continue;
    const arr = byUrl.get(key) || [];
    arr.push(r.name);
    byUrl.set(key, arr);
  }
  const dups = [...byUrl.entries()].filter(([, names]) => names.length > 1);
  if (!dups.length) return [];
  return [{
    id: 'duplicate-remote-url',
    severity: 'warning',
    message: `${dups.length} 组远端 URL 重复`,
    detail: dups.map(([url, names]) => `${names.join(' ')} => ${url}`).join(' | '),
  }];
}

function evaluateDanglingUpstreams(branchRemotes, remoteNames) {
  const known = new Set(remoteNames);
  const dangling = branchRemotes.filter((br) => !known.has(br.remote));
  if (!dangling.length) return [];
  return [{
    id: 'dangling-upstream',
    severity: 'warning',
    message: `${dangling.length} 个分支 upstream 指向不存在的远端`,
    detail: dangling.map((br) => `${br.branch} -> ${br.remote}`).join(', '),
  }];
}

function evaluateDuplicateShaAliases(branches) {
  const bySha = new Map();
  for (const b of branches) {
    if (TRUNK_NAMES.has(b.name)) continue;
    const arr = bySha.get(b.sha) || [];
    arr.push(b.name);
    bySha.set(b.sha, arr);
  }
  const aliases = [...bySha.entries()].filter(([, names]) => names.length > 1);
  if (!aliases.length) return [];
  return [{
    id: 'duplicate-sha-alias',
    severity: 'warning',
    message: `${aliases.length} 组本地分支指向同一提交（同义别名）`,
    detail: aliases.map(([sha, names]) => `${names.join(' ')} @ ${sha.slice(0, 10)}`).join(' | '),
  }];
}

function severityFor(finding, stage) {
  if (stage === 'S1' || stage === 'S2') return 'warning';
  return finding.severity === 'error' ? 'error' : 'warning';
}

function evaluate(data, config, nowSec, stage = STAGE) {
  const findings = [
    ...evaluateBranchCount(data.branches, config.maxBranches),
    ...evaluateStaleMerged(data.branches, data.merged, nowSec, config.maxMergedDays),
    ...evaluatePrunableWorktrees(data.worktrees),
    ...evaluateStashes(data.stashes, nowSec, config.maxStashes, config.maxStashDays),
    ...evaluateDuplicateRemotes(data.remotes),
    ...evaluateDanglingUpstreams(data.branchRemotes, data.remotes.map((r) => r.name)),
    ...evaluateDuplicateShaAliases(data.branches),
  ];
  return findings.map((f) => ({ ...f, severity: severityFor(f, stage) }));
}

// ── CLI ─────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const config = { ...DEFAULT_CONFIG };
  const flags = { json: false, list: false, changed: false };
  for (const a of argv) {
    if (a === '--json') flags.json = true;
    else if (a === '--list') flags.list = true;
    else if (a === '--changed') flags.changed = true;
    else if (a.startsWith('--max-branches=')) config.maxBranches = Number(a.split('=')[1]);
    else if (a.startsWith('--max-merged-days=')) config.maxMergedDays = Number(a.split('=')[1]);
    else if (a.startsWith('--max-stashes=')) config.maxStashes = Number(a.split('=')[1]);
    else if (a.startsWith('--max-stash-days=')) config.maxStashDays = Number(a.split('=')[1]);
    else if (a.startsWith('-')) {
      return { error: `未知参数：${a}` };
    }
  }
  for (const [k, v] of Object.entries(config)) {
    if (!Number.isFinite(v) || v < 0) return { error: `参数 ${k} 必须是非负数字` };
  }
  return { config, flags };
}

function collectData() {
  return {
    branches: collectBranches(),
    current: collectCurrentBranch(),
    merged: collectMergedBranches(),
    worktrees: collectWorktrees(),
    stashes: collectStashes(),
    remotes: collectRemotes(),
    branchRemotes: collectBranchRemotes(),
  };
}

function listConfig(config) {
  console.log('Git 卫生阈值（可用参数覆盖）：');
  console.log(`  --max-branches=${config.maxBranches}`);
  console.log(`  --max-merged-days=${config.maxMergedDays}`);
  console.log(`  --max-stashes=${config.maxStashes}`);
  console.log(`  --max-stash-days=${config.maxStashDays}`);
  console.log(`判据：${[...ALL_FINDING_IDS].sort().join(', ')}`);
  return 0;
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`check-git-hygiene: ${parsed.error}`);
    return 2;
  }
  const { config, flags } = parsed;
  if (flags.list) return listConfig(config);

  const data = collectData();
  const findings = evaluate(data, config, Math.floor(Date.now() / 1000));

  if (flags.json) {
    process.stdout.write(JSON.stringify({
      stage: STAGE,
      mode: flags.changed ? 'changed' : 'full',
      findings,
      counts: { warnings: findings.filter((f) => f.severity === 'warning').length,
        errors: findings.filter((f) => f.severity === 'error').length },
      summary: {
        branches: data.branches.length,
        worktrees: data.worktrees.length,
        stashes: data.stashes.length,
        remotes: data.remotes.map((r) => r.name),
      },
    }, null, 2) + '\n');
  } else {
    console.log('=== Git 分支 / 工作树 / stash / 远端 卫生 ===');
    console.log(`阶段 ${STAGE}（观察期，只记录不阻断）`);
    if (!findings.length) {
      console.log('OK 未发现卫生问题。');
    } else {
      for (const f of findings) {
        console.log(`[WARN ] ${f.id} ${f.message}`);
        if (f.detail) console.log(`  ${f.detail}`);
      }
      console.log(`Summary: ${findings.filter((f) => f.severity === 'error').length} error(s), ${findings.filter((f) => f.severity === 'warning').length} warning(s).`);
    }
  }

  // S1/S2 观察者恒 0；升 S3 后才按 error 阻断。
  if (STAGE === 'S1' || STAGE === 'S2') return 0;
  return findings.some((f) => f.severity === 'error') ? 1 : 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  STAGE,
  DEFAULT_CONFIG,
  ALL_FINDING_IDS,
  runGit,
  collectBranches,
  collectMergedBranches,
  collectWorktrees,
  collectStashes,
  collectRemotes,
  collectBranchRemotes,
  evaluateBranchCount,
  evaluateStaleMerged,
  evaluatePrunableWorktrees,
  evaluateStashes,
  evaluateDuplicateRemotes,
  evaluateDanglingUpstreams,
  evaluateDuplicateShaAliases,
  severityFor,
  evaluate,
  parseArgs,
  main,
};
