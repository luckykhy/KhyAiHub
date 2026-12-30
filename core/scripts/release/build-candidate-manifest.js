#!/usr/bin/env node
'use strict';

/**
 * build-candidate-manifest.js — 候选包整安装清单（生成 + --verify 单实现）。
 *
 * 为什么存在:发布候选包（pip wheel/sdist、可执行文件）此前只有
 * verify-executable.js 那种「存在 + 大小 + 能跑」的单产物冒烟,没有**文件级**清单 ——
 * 构建机污染、传输损坏、补进错版本的文件,下游无从独立发现。本脚本对候选产物根
 * 递归算逐文件 sha256,再算一个 directoryDigest,落
 * `core/entries/candidates/<version>/manifest.json`,由 release-gate / verify-executable
 * 消费,也让下载侧能对着清单独立复算。
 *
 * 边界(必须讲清,别当防篡改机制用):清单生成于构建尾步,自身不随包签名、不参与
 * 更新校验;「清单生成后文件再被改」它防不住,那由签名与更新校验负责。
 *
 * 版本真源:pyproject.toml 的 [project].version(复用 changelog-new.js 的
 * readPyprojectVersion,不在这里写第二套解析);--version 可覆盖(测试/复现用)。
 *
 * directoryDigest 算法(消费侧必须能复算出同一值):取 files 按 path 升序,每条渲染成
 * `${path} ${sha256}`,以 \n 连接后整体 sha256。不掺时间戳、不含清单自身 ——
 * 同样输入永远盖出同样的章。
 *
 * 用法:
 *   node core/scripts/release/build-candidate-manifest.js                        # 从 core/entries/pip 生成
 *   node core/scripts/release/build-candidate-manifest.js --from core/entries/pip     # 显式候选根
 *   node core/scripts/release/build-candidate-manifest.js --verify               # 校验已有清单
 *   node core/scripts/release/build-candidate-manifest.js --signing-state unsigned
 *
 * 退出码(与 verify-archived-android.js 同语义):
 *   0  清单已写出 / 校验全部一致
 *   1  校验不符(文件被改、缺失、多出)
 *   2  用法或版本无法确定、清单不可读
 *   78 没找到可校验的东西(候选根不存在/为空、清单不存在)—— SKIP 不是 PASS
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { readPyprojectVersion } = require('./changelog-new.js');
const { sha256File } = require('./build-payload-assets.js');
const { SKIP_EXIT_CODE } = require('./lib/releaseGateStages.js');

const ROOT = path.resolve(__dirname, '../../..');
const MANIFEST_NAME = 'manifest.json';
const DEFAULT_FROM = 'core/entries/pip';
const DEFAULT_OUT = 'core/entries/candidates';
const DEFAULT_SIGNING_STATE = 'unsigned';
const VERSION_RE = /^\d+\.\d+\.\d+(?:[.-][A-Za-z0-9.]+)?$/;

const toPosix = (p) => String(p).split(path.sep).join('/');

/** 递归收集候选根下的全部普通文件,返回 posix 相对路径数组(调用方排序)。 */
function walkFiles(dirAbs, baseRel = '') {
  const out = [];
  for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...walkFiles(path.join(dirAbs, entry.name), rel));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * 是否标记为可执行文件。Windows 产物没有可依的 mode 位,.exe 后缀是唯一稳定信号;
 * Unix 侧看执行位。只用布尔标记,不为同一字节登记第二份摘要字段。
 */
function isExecutableFile(name, stat) {
  return name.endsWith('.exe') || (stat.mode & 0o111) !== 0;
}

/** directoryDigest:见文件头「算法」节。纯函数,可对任意 files 数组复算。 */
function directoryDigest(files) {
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path} ${f.sha256}`);
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

/**
 * 对候选根算清单。纯数据构造(IO 只有读文件内容算摘要)。
 * @returns {{format:string, formatVersion:number, version:string, source:string,
 *            signingState:string, fileCount:number, totalBytes:number,
 *            files:Array<{path:string,sha256:string,bytes:number,executable:boolean}>,
 *            directoryDigest:string}}
 */
function buildManifest({ fromAbs, version, signingState = DEFAULT_SIGNING_STATE }) {
  const files = walkFiles(fromAbs)
    .sort()
    .map((rel) => {
      const abs = path.join(fromAbs, rel);
      const stat = fs.statSync(abs);
      return { path: rel, sha256: sha256File(abs), bytes: stat.size, executable: isExecutableFile(rel, stat) };
    });
  return {
    format: 'khy-candidate-manifest',
    formatVersion: 1,
    version,
    source: toPosix(path.relative(ROOT, fromAbs)),
    signingState,
    fileCount: files.length,
    totalBytes: files.reduce((n, f) => n + f.bytes, 0),
    files,
    directoryDigest: directoryDigest(files),
  };
}

/**
 * 拿一份已有清单对着候选根复算。返回 { status, diffs }:
 *   'ok'       —— 逐文件一致,且磁盘上没有清单外文件
 *   'mismatch' —— diffs 非空(CHANGED / MISSING / UNEXPECTED)
 *   'skip'     —— 清单登记的候选根已不存在,没找到可校验的东西
 */
function verifyManifest(manifest, root = ROOT) {
  const sourceRel = String((manifest && manifest.source) || '');
  if (!sourceRel) return { status: 'mismatch', diffs: [{ kind: 'MALFORMED', detail: '清单缺 source 字段' }] };
  const sourceAbs = path.resolve(root, sourceRel);
  if (!fs.existsSync(sourceAbs)) {
    return { status: 'skip', diffs: [{ kind: 'SKIP', detail: `候选根不存在：${sourceRel}` }] };
  }

  const onDisk = new Map();
  for (const rel of walkFiles(sourceAbs).sort()) {
    const abs = path.join(sourceAbs, rel);
    onDisk.set(rel, { sha256: sha256File(abs), bytes: fs.statSync(abs).size });
  }

  const diffs = [];
  const seen = new Set();
  for (const f of manifest.files || []) {
    if (!f || typeof f.path !== 'string' || typeof f.sha256 !== 'string') {
      diffs.push({ kind: 'MALFORMED', detail: 'files[] 条目缺 path/sha256' });
      continue;
    }
    seen.add(f.path);
    const disk = onDisk.get(f.path);
    if (!disk) {
      diffs.push({ kind: 'MISSING', path: f.path, detail: '清单有、磁盘无' });
    } else if (disk.sha256 !== f.sha256) {
      diffs.push({ kind: 'CHANGED', path: f.path, detail: `清单 ${f.sha256.slice(0, 16)}… 实测 ${disk.sha256.slice(0, 16)}…` });
    }
  }
  for (const rel of onDisk.keys()) {
    if (!seen.has(rel)) diffs.push({ kind: 'UNEXPECTED', path: rel, detail: '磁盘有、清单无' });
  }
  return { status: diffs.length ? 'mismatch' : 'ok', diffs };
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

function usage() {
  return [
    '用法: node core/scripts/release/build-candidate-manifest.js [选项]',
    '  --from <dir>           候选产物根(默认 core/entries/pip)',
    '  --out <dir>            清单输出根(默认 core/entries/candidates,落 <out>/<version>/manifest.json)',
    '  --version <X.Y.Z>      覆盖 pyproject 版本(测试/复现用)',
    '  --signing-state <str>  签名态,默认 unsigned(只传链上站得住的值)',
    '  --verify               校验模式:不写盘,复算已有清单',
    '  退出码: 0 一致/已写出 · 1 校验不符 · 2 用法或清单不可读 · 78 没找到可校验的东西',
  ].join('\n');
}

const mb = (bytes) => `${(bytes / 1048576).toFixed(1)} MB`;

function main(argv) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(usage());
    return 0;
  }

  // 版本真源只有一处:changelog-new.js 的 readPyprojectVersion(读仓库 pyproject.toml)。
  const version = String(args.version || '').trim() || readPyprojectVersion();
  if (!version) {
    console.error('[candidate-manifest] 无法确定版本(pyproject 无 version 且未传 --version)');
    return 2;
  }
  if (!VERSION_RE.test(version)) {
    console.error(`[candidate-manifest] 非法版本号 "${version}"(应为 X.Y.Z[.-tag])`);
    return 2;
  }

  const outRel = toPosix(path.relative(ROOT, path.resolve(ROOT, String(args.out || DEFAULT_OUT))));
  const manifestPath = path.join(ROOT, outRel, version, MANIFEST_NAME);

  if (args.verify) {
    let raw = null;
    try {
      raw = fs.readFileSync(manifestPath, 'utf8');
    } catch {
      console.log(`[candidate-manifest] SKIP：清单不存在 —— ${toPosix(path.relative(ROOT, manifestPath))}`);
      return SKIP_EXIT_CODE;
    }
    let manifest = null;
    try {
      manifest = JSON.parse(raw);
    } catch {
      console.error(`[candidate-manifest] 清单不可读(JSON 解析失败)：${toPosix(path.relative(ROOT, manifestPath))}`);
      return 2;
    }
    // 复算只依赖这三个字段;缺任何一个都不是「没验证」而是「这东西不能当依据」。
    if (!manifest || typeof manifest.source !== 'string' || !manifest.source.trim()
        || !Array.isArray(manifest.files) || typeof manifest.directoryDigest !== 'string') {
      console.error(`[candidate-manifest] 清单结构不完整(须有 source/files/directoryDigest)：${toPosix(path.relative(ROOT, manifestPath))}`);
      return 2;
    }
    const result = verifyManifest(manifest, ROOT);
    if (result.status === 'skip') {
      console.log(`[candidate-manifest] SKIP：${result.diffs[0].detail}`);
      return SKIP_EXIT_CODE;
    }
    if (result.status === 'mismatch') {
      console.error(
        `[candidate-manifest] 校验失败：${manifest.source} 与清单不符，${result.diffs.length} 处差异`
      );
      for (const d of result.diffs) {
        console.error(`  ${d.kind} ${d.path || ''} — ${d.detail}`);
      }
      return 1;
    }
    console.log(
      `[candidate-manifest] 校验通过：${manifest.files.length}/${manifest.files.length} 个文件 sha256 一致` +
        `（${manifest.source}，目录摘要 ${manifest.directoryDigest.slice(0, 16)}…）`
    );
    return 0;
  }

  const fromRel = toPosix(path.relative(ROOT, path.resolve(ROOT, String(args.from || DEFAULT_FROM))));
  const fromAbs = path.join(ROOT, fromRel);

  if (!fs.existsSync(fromAbs)) {
    console.log(`[candidate-manifest] SKIP：候选根 ${fromRel} 不存在 —— 没有可生成清单的产物`);
    return SKIP_EXIT_CODE;
  }
  if (!walkFiles(fromAbs).length) {
    console.log(`[candidate-manifest] SKIP：候选根 ${fromRel} 为空 —— 没有可生成清单的产物`);
    return SKIP_EXIT_CODE;
  }

  const manifest = buildManifest({ fromAbs, version, signingState: String(args['signing-state'] || DEFAULT_SIGNING_STATE) });
  fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `[candidate-manifest] 扫描 ${fromRel}：${manifest.fileCount} 个文件，${mb(manifest.totalBytes)}`
  );
  console.log(
    `[candidate-manifest] 已写出 ${toPosix(path.relative(ROOT, manifestPath))}` +
      `（签名态 ${manifest.signingState}，目录摘要 ${manifest.directoryDigest.slice(0, 16)}…）`
  );
  return 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = {
  MANIFEST_NAME,
  DEFAULT_FROM,
  DEFAULT_OUT,
  DEFAULT_SIGNING_STATE,
  buildManifest,
  verifyManifest,
  directoryDigest,
  walkFiles,
  isExecutableFile,
  parseArgs,
};
