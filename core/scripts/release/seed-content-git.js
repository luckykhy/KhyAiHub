#!/usr/bin/env node
'use strict';

/**
 * seed-content-git.js — 分发内容种子化：给一个带 .git 的内容目录写零-stat v2 索引、
 * seed-observed ref 与随包 config，用户侧免首次全盘 checkout。
 *
 * 背景（任务 desirecore-impl L2，真源 works/data/khy/feedback/desirecore-impl/requirement-5q.md）：
 * 市场 / 配置 / 注册表类内容各自是带 .git 的目录；构建期把观测到的上游提交记成 seed-observed
 * ref，随包带预生成的 git config 与 v2 索引。编码规则全在 core/scripts/lib/contentSeed.js，本文件
 * 只负责走盘、问 git、写文件。
 *
 * 落点刻意钉在真 git 会读的三个路径上（.git/index / .git/config / .git/refs/…/seed-observed），
 * 不放 sidecar —— sidecar 形态下"可被真 git 读回且不误报改动"这件事没有任何执行面能证伪。
 *
 * 边界（都写进了 docs/10_规范/registry/CONTENT-SEED.json 的 $note）：
 *   - 不生成 pack、不打包 git 对象：随包只有 config + index + seed ref。对象缺失时
 *     `git status --porcelain` 仍为空、`git fsck` 却报 missing blob —— "免首次全盘 checkout"
 *     不等于"对象完整"。
 *   - 拒绝 symlink 与嵌套 .git：win32 内容包 round-trip 不了这两类条目，宁可拒绝也不写一条
 *     git 会读错的索引。
 *   - 拒绝 core.autocrlf=true/text/auto：索引 sha 是工作区原始字节的，开着转换每条文本文件
 *     都会报假改动。
 *   - 悬空 seed ref 只能靠 `git rev-parse` 复验：`git for-each-ref` / `git show-ref` 遇到缺失
 *    对象直接 fatal（2026-11-26 实测）。
 *
 * Deliberately not a gate：no git hook, no CI step, no npm script, no khy subcommand，也还没有
 * 任何消费方 —— 哪些内容纳入种子化、接入哪条发布链由人工拍板（CONTENT-SEED.json 的 contents
 * 当前是空数组）。本工具不 commit、不 push（PROCESS-001），只写内容仓 .git 里的三个文件。
 *
 * 用法：
 *   node core/scripts/release/seed-content-git.js --content <dir> --upstream-ref <40位小写hex>
 *        [--namespace khy] [--name <内容目录名>]
 *
 * 退出码：0 = 播种完成；1 = 硬失败（嵌套仓 / symlink / 工作区脏 / autocrlf 不兼容 / IO）；
 * 2 = 用法或前置条件错误（缺 .git、ref 不是 40 位小写 hex 等）。
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const seed = require('../lib/contentSeed');

const REF_RE = /^[0-9a-f]{40}$/;
// autocrlf 这三个值都会让 git 在比 sha 前做 CRLF 转换，而本工具的 sha 是工作区原始字节的。
const AUTOCRLF_INCOMPATIBLE = new Set(['true', 'text', 'auto']);
const REJECT_LIST_CAP = 10;

const say = (s) => process.stdout.write((s === undefined ? '' : s) + '\n');
const complain = (s) => process.stderr.write((s === undefined ? '' : s) + '\n');

/** 打印路径：能相对当前目录就相对，避免把绝对路径泼进日志。 */
function rel(abs) {
  const r = path.relative(process.cwd(), abs);
  return r && !r.startsWith('..') ? r : abs;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const match = /^--([^=]+)(?:=(.*))?$/.exec(argv[i]);
    if (!match) continue;
    let value = match[2];
    if (value === undefined && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      value = argv[++i];
    }
    args[match[1]] = value === undefined ? true : value;
  }
  return args;
}

/**
 * 问 git 要有效 config 值，而不是自己解析 config 链：全局 config（装 Git for Windows 时
 * 常被设成 autocrlf=true）只有 git 自己知道合并后的结果。
 */
function effectiveConfig(contentDir, key) {
  try {
    const out = execFileSync('git', ['-C', contentDir, 'config', '--get', key], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return { set: true, value: out };
  } catch {
    return { set: false, value: '' };
  }
}

function effectiveFilemode(contentDir) {
  const got = effectiveConfig(contentDir, 'core.filemode');
  if (got.set) {
    return !['false', '0', 'no', 'off'].includes(got.value.toLowerCase());
  }
  // 未设时 git 用编译期默认（win32=false、其它=true）。win32 上 lstat 根本看不到 exec 位，
  // 猜错也不改变推导结果；其它平台猜错会让 mode 词失真，所以按平台给默认值。
  return process.platform !== 'win32';
}

/** 走盘收文件。拒绝形态不进 files，进 rejected 由调用方统一报错。 */
function collectFiles(contentDir, filemode) {
  const files = [];
  const rejected = [];
  const walk = (absDir, relDir) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const abs = path.join(absDir, entry.name);
      const relPath = relDir ? relDir + '/' + entry.name : entry.name;
      if (entry.name === '.git') {
        // 根上的 .git 是内容仓自己的；别处出现的 .git 是嵌套仓（或链式 worktree），
        // 它要的是 gitlink 条目、对象另属一个仓，本工具不合成。
        if (relDir === '') continue;
        rejected.push({ path: relPath, why: 'nested-git' });
        continue;
      }
      if (entry.isDirectory()) {
        walk(abs, relPath);
        continue;
      }
      const st = fs.lstatSync(abs);
      const mode = seed.modeForEntry(st, filemode);
      if (mode === null) {
        rejected.push({ path: relPath, why: st.isSymbolicLink() ? 'symlink' : 'unsupported' });
        continue;
      }
      files.push({ path: relPath, mode, size: st.size, sha: seed.blobSha1(fs.readFileSync(abs)) });
    }
  };
  walk(contentDir, '');
  return { files, rejected };
}

/**
 * 拿既有索引当"跟踪集 + 干净基线"：不在索引里的工作区文件排除（否则播种等于静默 git add），
 * 索引里有的文件缺了或内容变了说明工作区脏 —— 脏着播种会把未暂存的改动一起写进随包索引。
 * 只比 sha 不比 mode：mode 受 filemode 配置影响，会给出假警报。
 */
function compareWithExistingIndex(parsed, files) {
  const oldByPath = new Map(parsed.entries.map((e) => [e.path, e]));
  const missing = [];
  const dirty = [];
  const tracked = [];
  for (const file of files) {
    const old = oldByPath.get(file.path);
    if (!old) continue;
    if (file.sha !== old.sha) dirty.push(file.path);
    tracked.push(file);
  }
  for (const entry of parsed.entries) {
    if (!files.some((f) => f.path === entry.path)) missing.push(entry.path);
  }
  const excluded = files.filter((f) => !oldByPath.has(f.path)).map((f) => f.path);
  return { tracked, missing, dirty, excluded };
}

function writeAtomic(abs, buf) {
  const tmp = abs + '.seed-tmp';
  fs.writeFileSync(tmp, buf);
  fs.renameSync(tmp, abs);
}

function run(opts) {
  const contentArg = opts.content;
  if (typeof contentArg !== 'string' || !contentArg) {
    complain('seed-content-git: --content <dir> 必填（带 .git 的内容目录）');
    return 2;
  }
  const upstreamRef = opts['upstream-ref'];
  if (typeof upstreamRef !== 'string' || !REF_RE.test(upstreamRef)) {
    complain('seed-content-git: --upstream-ref 必须是 40 位小写 hex（观测到的上游提交）；'
      + '要记分支/标签请自己先 git rev-parse 成 sha，收到的是 ' + JSON.stringify(upstreamRef));
    return 2;
  }
  const contentDir = path.resolve(contentArg);
  let contentStat = null;
  try {
    contentStat = fs.statSync(contentDir);
  } catch {
    contentStat = null;
  }
  if (!contentStat || !contentStat.isDirectory()) {
    complain('seed-content-git: --content 不是目录：' + rel(contentDir));
    return 2;
  }
  const gitDir = path.join(contentDir, '.git');
  let gitStat = null;
  try {
    gitStat = fs.statSync(gitDir);
  } catch {
    gitStat = null;
  }
  if (!gitStat || !gitStat.isDirectory()) {
    // 绝不就地创建 .git：那会把一个普通目录变成看起来已种子化的内容仓。
    complain('seed-content-git: ' + rel(gitDir) + ' 不存在或不是目录 —— 本工具只在既有内容仓上播种，不创建 .git');
    return 2;
  }

  const namespace = opts.namespace === undefined || opts.namespace === true
    ? seed.DEFAULT_NAMESPACE
    : String(opts.namespace);
  const name = opts.name === undefined || opts.name === true ? path.basename(contentDir) : String(opts.name);
  let refRel;
  try {
    refRel = seed.seedRefPath(namespace, name);
  } catch (e) {
    complain('seed-content-git: ' + e.message + '（用 --namespace / --name 换一个合法值）');
    return 2;
  }
  const refName = refRel.slice('refs/'.length);

  const autocrlf = effectiveConfig(contentDir, 'core.autocrlf');
  if (autocrlf.set && AUTOCRLF_INCOMPATIBLE.has(autocrlf.value.toLowerCase())) {
    complain('seed-content-git: 内容仓 core.autocrlf=' + autocrlf.value
      + '：索引 sha 是工作区原始字节的 blob sha1，开着转换会让每条文本文件报假改动。'
      + '先把该仓 autocrlf 设为 false 或 input 再播种。');
    return 1;
  }
  const filemode = effectiveFilemode(contentDir);

  const { files, rejected } = collectFiles(contentDir, filemode);
  if (rejected.length) {
    complain('seed-content-git: 内容仓含 ' + rejected.length + ' 个无法编码的条目（symlink / 嵌套 .git / 特殊文件）：');
    for (const r of rejected.slice(0, REJECT_LIST_CAP)) complain('  [' + r.why + '] ' + r.path);
    if (rejected.length > REJECT_LIST_CAP) complain('  ……其余 ' + (rejected.length - REJECT_LIST_CAP) + ' 条从略');
    complain('seed-content-git: 先展平或排除这些条目再播种 —— 写一条 git 会读错的索引比拒绝更糟。');
    return 1;
  }
  if (!files.length) {
    complain('seed-content-git: ' + rel(contentDir) + ' 下没有可编码文件，空内容仓没有索引可写');
    return 1;
  }
  say('seed-content-git: 扫描 ' + rel(contentDir) + ' — ' + files.length + ' 个文件 / '
    + files.reduce((n, f) => n + f.size, 0) + ' 字节，有效 core.filemode=' + filemode);

  const indexPath = path.join(gitDir, 'index');
  let existing = null;
  if (fs.existsSync(indexPath)) {
    try {
      existing = seed.parseIndexV2(fs.readFileSync(indexPath));
    } catch (e) {
      complain('seed-content-git: 读既有索引失败（' + e.message + '）—— 索引损坏时无法判断工作区是否干净，拒绝播种');
      return 1;
    }
  }

  let tracked = files;
  if (existing) {
    const cmp = compareWithExistingIndex(existing, files);
    if (cmp.missing.length || cmp.dirty.length) {
      complain('seed-content-git: 工作区与既有索引不一致，播种会把未暂存的改动一起写进随包索引：');
      for (const p of cmp.missing.slice(0, REJECT_LIST_CAP)) complain('  [missing] ' + p);
      for (const p of cmp.dirty.slice(0, REJECT_LIST_CAP)) complain('  [dirty]   ' + p);
      complain('seed-content-git: 先 git add / git checkout 复原（或提交）后再播种');
      return 1;
    }
    tracked = cmp.tracked;
    if (cmp.excluded.length) {
      say('seed-content-git: 排除 ' + cmp.excluded.length + ' 个未跟踪条目（不在既有索引内，不进随包索引）：');
      for (const p of cmp.excluded.slice(0, REJECT_LIST_CAP)) say('  ' + p);
      if (cmp.excluded.length > REJECT_LIST_CAP) say('  ……其余 ' + (cmp.excluded.length - REJECT_LIST_CAP) + ' 条从略');
    }
  } else {
    say('seed-content-git: 无既有索引：按工作区全部 ' + files.length + ' 个文件构建（该仓没有可对照的跟踪集）');
  }

  const indexBuf = seed.buildIndexV2(tracked.map((f) => ({ path: f.path, mode: f.mode, sha: f.sha })));
  writeAtomic(indexPath, indexBuf);
  say('seed-content-git: 写入 ' + rel(indexPath) + '（v2，' + tracked.length + ' 条目，stat 九词清零，'
    + indexBuf.length + ' 字节）');

  const configPath = path.join(gitDir, 'config');
  const configBefore = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
  const configAfter = seed.mergeSeedConfig(configBefore, {
    filemode,
    autocrlf: autocrlf.set ? autocrlf.value : 'false',
  });
  if (configAfter !== configBefore) {
    // 只填缺失键：内容仓自己的 remote / user / ignorecase 一个字节都不动。
    writeAtomic(configPath, configAfter);
    say('seed-content-git: 写入 ' + rel(configPath) + '（补 core.filemode=' + filemode
      + ' / core.autocrlf=' + (autocrlf.set ? autocrlf.value : 'false')
      + '，使随包副本不受消费者全局 config 影响）');
  }

  const refAbs = path.join(gitDir, ...refRel.split('/'));
  fs.mkdirSync(path.dirname(refAbs), { recursive: true });
  writeAtomic(refAbs, Buffer.from(upstreamRef + '\n', 'utf8'));
  say('seed-content-git: 写入 ' + rel(refAbs) + ' → ' + upstreamRef);

  say('seed-content-git: 完成 —— ' + rel(contentDir) + '：' + tracked.length + ' 个文件 / '
    + tracked.reduce((n, f) => n + f.size, 0) + ' 字节');
  say('seed-content-git: 复验（真 git 读回，悬空 ref 只能这么验）：git -C ' + rel(contentDir)
    + ' status --porcelain 应为空；git -C ' + rel(contentDir) + ' rev-parse ' + refName
    + ' 应等于 ' + upstreamRef);
  return 0;
}

function cmdHelp() {
  say('seed-content-git.js — 分发内容种子化（构建期工具，不是门，无消费方）');
  say('');
  say('  node core/scripts/release/seed-content-git.js --content <dir> --upstream-ref <40位小写hex>');
  say('       [--namespace khy] [--name <内容目录名>]');
  say('');
  say('  --content <dir>    带 .git 的内容目录（.git 必须已存在，本工具不创建）');
  say('  --upstream-ref     观测到的上游提交，40 位小写 hex');
  say('  --namespace        seed ref 命名空间，默认 khy');
  say('  --name             seed ref 名字，默认内容目录名');
  say('');
  say('写入内容仓 .git 内三个文件：');
  say('  .git/index                                   零-stat v2 索引（免首次全盘 checkout）');
  say('  .git/refs/<namespace>/<name>/seed-observed   上游提交观测点');
  say('  .git/config                                  补 core.filemode / core.autocrlf（只填缺失键）');
  say('');
  say('不生成 git 对象 / pack；不 commit、不 push、不接入任何发布链。');
  say('退出码：0 播种完成 / 1 硬失败 / 2 用法或前置条件错误。');
  return 0;
}

function main(argv) {
  const opts = parseArgs(argv || []);
  if (opts.help || !Object.keys(opts).length) return cmdHelp();
  try {
    return run(opts);
  } catch (e) {
    complain('seed-content-git: ' + (e && e.message ? e.message : String(e)));
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
