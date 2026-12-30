'use strict';

/**
 * 版本守卫的契约测试（node:test）。
 *
 * 锁三件事：
 *   ① MINOR/MAJOR 递增无批准标记 → 拦（exit 1），且拦的是「绕过 version-mode.js
 *      直接编辑 pyproject.toml」这条路径——暂存区和工作区两边都要看
 *   ② PATCH 递增 → 放行（开发态批次 bump 已由 T4 预授权，逐次审批会废掉自动 bump）
 *   ③ 版本号未变 / 非 X.Y.Z → 放行不误伤
 *
 * 做法：把仓库真文件复制到临时目录当 fixture，跑真实子进程，只断言退出码与 stderr。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(__dirname, '../../..');
const SCRIPT = path.join(REPO, 'scripts', 'ci', 'check-version-bump-approval.js');
const PYPROJECT = 'pyproject.toml';

function fixture(headVersion, worktreeVersion) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-vappr-'));
  fs.writeFileSync(path.join(dir, PYPROJECT), `[project]\nname = "khy-os"\nversion = "${worktreeVersion}"\n`);
  // 造一个最小 git 仓，让 HEAD:<file> 与 :<file> 都能取到值
  const git = (args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  fs.writeFileSync(path.join(dir, PYPROJECT), `[project]\nname = "khy-os"\nversion = "${headVersion}"\n`);
  git(['add', PYPROJECT]);
  git(['commit', '-q', '-m', 'base']);
  // 然后把工作区改成目标版本（不 add，模拟「手改了但没 git add」）
  fs.writeFileSync(path.join(dir, PYPROJECT), `[project]\nname = "khy-os"\nversion = "${worktreeVersion}"\n`);
  // 复制脚本
  fs.mkdirSync(path.join(dir, 'scripts', 'ci'), { recursive: true });
  fs.copyFileSync(SCRIPT, path.join(dir, 'scripts', 'ci', 'check-version-bump-approval.js'));
  return dir;
}

function run(dir, extra = []) {
  try {
    const stdout = execFileSync(process.execPath, [path.join(dir, 'scripts', 'ci', 'check-version-bump-approval.js'), ...extra], {
      cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, out: stdout };
  } catch (e) {
    return { code: e.status, out: (e.stdout || '') + (e.stderr || '') };
  }
}

test('MINOR 递增无批准标记 → 拦', () => {
  const dir = fixture('1.2.0', '1.3.0');
  const r = run(dir);
  assert.equal(r.code, 1, '应 exit 1');
  assert.match(r.out, /MINOR/, '应说明是 MINOR');
  assert.match(r.out, /R-2a/, '应引用规则');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('MAJOR 递增无批准标记 → 拦', () => {
  const dir = fixture('1.2.0', '2.0.0');
  const r = run(dir);
  assert.equal(r.code, 1);
  assert.match(r.out, /MAJOR/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('带批准标记 → 放行', () => {
  const dir = fixture('1.2.0', '1.3.0');
  const msg = path.join(dir, 'msg.txt');
  fs.writeFileSync(msg, 'feat: whatever\n\nversion-bump-approved-by: 孔浩原\n');
  const r = run(dir, ['--message-file', msg]);
  assert.equal(r.code, 0, '有批准人应放行');
  assert.match(r.out, /批准人/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('批准标记为空 → 仍拦（不许写个空壳糊弄）', () => {
  const dir = fixture('1.2.0', '1.3.0');
  const msg = path.join(dir, 'msg.txt');
  fs.writeFileSync(msg, 'feat: whatever\n\nversion-bump-approved-by:    \n');
  const r = run(dir, ['--message-file', msg]);
  assert.equal(r.code, 1, '空批准人应视为未批准');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('PATCH 递增 → 放行（开发态已预授权）', () => {
  const dir = fixture('1.2.0', '1.2.7');
  const r = run(dir);
  assert.equal(r.code, 0, 'PATCH 不得拦，否则开发态自动 bump 就废了');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('版本号未变 → 放行不误伤', () => {
  const dir = fixture('1.2.0', '1.2.0');
  const r = run(dir);
  assert.equal(r.code, 0);
  assert.match(r.out, /未变/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('非 X.Y.Z → 放行不误伤（归 check-version-sync 管）', () => {
  const dir = fixture('1.2.0', 'abc');
  const r = run(dir);
  assert.equal(r.code, 0, '非 semver 不是本守卫的管辖范围');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── 钩子接线回归（2026-09-24 commit-message 搬迁的漏网之鱼，2026-11-23 补）────
//
// 这道闸曾在 pre-commit 里、且没传 --message-file。而 git 对 pre-commit 的契约是
// 「在**取得**提交信息**之前**」运行（githooks(5)），那时 .git/COMMIT_EDITMSG
// 里装的是**上一次**的提交信息，批准标记永远不可能被识别，双向失效：
//   ① fail-closed：人已批准的合法 MINOR/MAJOR bump 被永久拦死
//      （2026-11-23 实测：1.2.2 → 1.3.0 经 qiqiaoban 批准仍被拒）；
//   ② fail-open：未批准的 bump 只要上一条提交信息凑巧带过合法标记即可蒙混。
//
// 正确位置是 commit-msg —— git 把**本次**消息文件路径作为 $1 传给它。
// check-commit-message.js 当年已按同一理由搬走，这项是漏网的。
test('钩子接线：版本批准闸须在 commit-msg 且传 --message-file，pre-commit 不得有活调用', () => {
  const preCommit = fs.readFileSync(path.join(REPO, 'core/works/build/githooks/pre-commit'), 'utf8');
  const commitMsg = fs.readFileSync(path.join(REPO, 'core/works/build/githooks/commit-msg'), 'utf8');

  // 活调用 = 非注释行里的 node ... check-version-bump-approval.js。
  // 注释里提它不算（pre-commit 现在留了一段搬迁说明）。
  const activeCall = (src) =>
    src.split('\n').some((l) => /^\s*(if\s+!\s+)?node\s+.*check-version-bump-approval\.js/.test(l));

  assert.equal(activeCall(preCommit), false, 'pre-commit 不得活调用版本批准闸（它读不到本次消息）');
  assert.equal(activeCall(commitMsg), true, 'commit-msg 必须活调用版本批准闸');
  assert.match(
    commitMsg,
    /check-version-bump-approval\.js[^\n]*--message-file/,
    '必须传 --message-file，否则就是退回读上一条消息的老 bug'
  );
});
