'use strict';

/**
 * check-git-hygiene.test.js — 卫生守卫的纯函数判据 + CLI 冒烟。
 * runner：node:test（npm run test:git-hygiene 或 node --test）
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const h = require('../ci/check-git-hygiene.js');

const NOW = 1_800_000_000; // 固定时间，避免真实时钟
const DAY = 86400;

function branch(name, sha, ageDays) {
  return { name, sha, unix: NOW - ageDays * DAY };
}

test('branch-count-over-limit：超过阈值才报', () => {
  const many = Array.from({ length: 13 }, (_, i) => branch(`feat/x${i}`, `sha${i}`, 1));
  assert.equal(h.evaluateBranchCount(many, 12).length, 1);
  assert.equal(h.evaluateBranchCount(many.slice(0, 12), 12).length, 0);
});

test('stale-merged-branch：排除 main/master，只报过期已合并分支', () => {
  const branches = [
    branch('main', 'm', 30),
    branch('master', 'mm', 30),
    branch('feat/old', 'a', 10),
    branch('feat/new', 'b', 1),
  ];
  const merged = new Set(['main', 'master', 'feat/old', 'feat/new']);
  const f = h.evaluateStaleMerged(branches, merged, NOW, 7);
  assert.equal(f.length, 1);
  assert.match(f[0].detail, /feat\/old/);
  assert.doesNotMatch(f[0].detail, /main|master/);
});

test('prunable-worktree：只报 prunable 登记', () => {
  const trees = [
    { path: '/repo', prunable: false },
    { path: '/tmp/dead', prunable: true },
  ];
  const f = h.evaluatePrunableWorktrees(trees);
  assert.equal(f.length, 1);
  assert.match(f[0].detail, /dead/);
});

test('stale-stash：数量超限与过老分别告警', () => {
  const stashes = [
    { ref: 'stash@{0}', unix: NOW - 1 * DAY },
    { ref: 'stash@{1}', unix: NOW - 2 * DAY },
    { ref: 'stash@{2}', unix: NOW - 3 * DAY },
    { ref: 'stash@{3}', unix: NOW - 20 * DAY },
  ];
  const f = h.evaluateStashes(stashes, NOW, 3, 14);
  assert.equal(f.length, 2);
  assert.ok(f.some((x) => /数量 4/.test(x.message)));
  assert.ok(f.some((x) => /超过 14 天/.test(x.message)));
  assert.equal(h.evaluateStashes(stashes.slice(0, 2), NOW, 3, 14).length, 0);
});

test('duplicate-remote-url：同 URL 的不同远端', () => {
  const remotes = [
    { name: 'origin', fetch: 'ssh://a/repo.git', push: 'ssh://a/repo.git' },
    { name: 'origin-copy', fetch: 'ssh://a/repo.git', push: 'ssh://a/repo.git' },
    { name: 'gitee', fetch: 'https://g/repo.git', push: 'https://g/repo.git' },
  ];
  const f = h.evaluateDuplicateRemotes(remotes);
  assert.equal(f.length, 1);
  assert.match(f[0].detail, /origin origin-copy/);
});

test('dangling-upstream：指向不存在的远端', () => {
  const branchRemotes = [
    { branch: 'main', remote: 'khy-mirror' },
    { branch: 'feat/x', remote: 'origin' },
  ];
  const f = h.evaluateDanglingUpstreams(branchRemotes, ['origin', 'gitee-private']);
  assert.equal(f.length, 1);
  assert.match(f[0].detail, /main -> khy-mirror/);
});

test('duplicate-sha-alias：排除 trunk，只报非 trunk 同 SHA', () => {
  const branches = [
    branch('main', 'same', 1),
    branch('feat/real', 'same', 1),
    branch('feat/alias', 'same', 1),
    branch('feat/other', 'diff', 1),
  ];
  const f = h.evaluateDuplicateShaAliases(branches);
  assert.equal(f.length, 1);
  assert.match(f[0].detail, /feat\/real feat\/alias/);
  assert.doesNotMatch(f[0].detail, /main/);
});

test('evaluate：干净数据 0 finding；S1 全为 warning', () => {
  const clean = {
    branches: [branch('main', 'a', 1), branch('feat/x', 'b', 1)],
    merged: new Set(),
    worktrees: [{ path: '/repo', prunable: false }],
    stashes: [],
    remotes: [{ name: 'origin', fetch: 'u', push: 'u' }],
    branchRemotes: [],
  };
  assert.equal(h.evaluate(clean, h.DEFAULT_CONFIG, NOW).length, 0);

  const dirty = { ...clean, stashes: [1, 2, 3, 4].map((i) => ({ ref: `stash@{${i}}`, unix: NOW - DAY })) };
  const findings = h.evaluate(dirty, h.DEFAULT_CONFIG, NOW);
  assert.ok(findings.length > 0);
  assert.ok(findings.every((f) => f.severity === 'warning'));
});

test('parseArgs：未知参数报错，阈值可覆盖', () => {
  assert.ok(h.parseArgs(['--bogus']).error);
  const ok = h.parseArgs(['--max-branches=5', '--max-stash-days=30']);
  assert.equal(ok.config.maxBranches, 5);
  assert.equal(ok.config.maxStashDays, 30);
});

test('CLI：临时仓库 exit 0 且输出阶段行', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-git-hygiene-'));
  try {
    const git = (args) => spawnSync('git', args, { cwd: tmp, encoding: 'utf8' });
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'test']);
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'x');
    git(['add', 'a.txt']);
    git(['commit', '-q', '-m', 'init']);

    const script = path.resolve(__dirname, '..', 'ci', 'check-git-hygiene.js');
    const r = spawnSync(process.execPath, [script], {
      cwd: tmp,
      encoding: 'utf8',
      env: { ...process.env, KHY_GIT_HYGIENE_ROOT: tmp },
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /阶段 S1|OK 未发现卫生问题/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
