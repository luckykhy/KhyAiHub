'use strict';

/**
 * contentSeed.js — 分发内容种子化的字节层：git blob sha1、index v2 编解码、seed ref 路径、随包 config 合并。
 *
 * 背景（任务 desirecore-impl L2）：市场 / 配置 / 注册表类内容各自是带 .git 的目录；构建期把
 * 观测到的上游提交记成 seed-observed ref，随包带预生成的 git config 与 v2 索引，用户侧免首次
 * 全盘 checkout。本文件只做可离线复算的字节与字符串；走盘、读写文件、问 git 都在
 * core/scripts/release/seed-content-git.js。
 *
 * 三条编码约束都有实测出处（2026-11-26 仓外临时仓），改前先读：
 *   1. index v2 的 stat 九词（ctime/mtime/dev/ino/uid/gid/size）必须清零、mode 词必须保留。
 *      mode 清零会让真 git 在 read-cache.c:348 报 unsupported ce_mode: 0 直接 BUG；九词清零后
 *      git 转而按内容哈希比对，status/diff 干净。
 *   2. 每条目的 sha 词必须是文件内容的真实 blob sha1。写错一个字节不报错，只会让 git status
 *      报一条假改动 —— 静默失真比崩溃更难发现。
 *   3. 条目必须按路径字节序排序。git 读索引时假定有序，乱序不报错但查找会静默失配。
 *
 * 本文件不按 leaf-contract 自声明：自声明会把「零 IO」契约套到将来会长出的解码与合并函数上，
 * 而这里要的只是「编码规则能不起 git、不落盘地单测」。IO 全在 CLI 层。
 */

const crypto = require('crypto');

const INDEX_SIGNATURE = 'DIRC';
const INDEX_VERSION = 2;
// 固定段 62 字节：ctime/mtime 各 8，dev/ino/mode/uid/gid/size 各 4，sha1 20，flags 2。
const ENTRY_FIXED_LEN = 62;
// v2 的 flags 只用低 12 位记名字长度，0xFFF 是饱和值；更长的路径 v2 无法可靠往返。
const MAX_NAME_LEN = 0xfff;

const MODE_FILE = 0o100644;
const MODE_EXEC = 0o100755;
const MODE_SYMLINK = 0o120000;
const MODE_GITLINK = 0o160000;
const GIT_FILE_MODES = new Set([MODE_FILE, MODE_EXEC, MODE_SYMLINK, MODE_GITLINK]);

const DEFAULT_NAMESPACE = 'khy';
const SEED_REF_SUFFIX = 'seed-observed';

/** git blob 对象的 sha1：sha1("blob <长度>\0<内容>")。与 `git hash-object` 逐字节一致。 */
function blobSha1(content) {
  const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  const header = Buffer.from('blob ' + body.length + '\0', 'utf8');
  return crypto.createHash('sha1').update(Buffer.concat([header, body])).digest('hex');
}

/**
 * lstat → index mode 词。
 *
 * execBit 受 core.filemode 门控：filemode=false 时 git 一律把普通文件当 0100644（win32 的
 * git 默认值），此时照实写 exec 位只会换来一条假改动。非普通文件返回 null —— 目录不是
 * index 条目，symlink / fifo / device 本工具不编码（CLI 据此拒绝），宁可拒绝也不写一条
 * git 会读错的条目。
 */
function modeForEntry(stat, filemode) {
  if (!stat || typeof stat.isFile !== 'function' || !stat.isFile()) return null;
  const exec = typeof stat.mode === 'number' && (stat.mode & 0o111) !== 0;
  return filemode && exec ? MODE_EXEC : MODE_FILE;
}

function normalizeEntry(entry) {
  const entryPath = entry && entry.path;
  if (typeof entryPath !== 'string' || entryPath.length === 0) {
    throw new Error('index entry needs a non-empty path');
  }
  if (entryPath.indexOf('\0') >= 0) {
    throw new Error('index entry path contains NUL: ' + JSON.stringify(entryPath));
  }
  if (entryPath.charAt(0) === '/' || /^[A-Za-z]:/.test(entryPath)) {
    throw new Error('index entry path must be relative: ' + JSON.stringify(entryPath));
  }
  const segments = entryPath.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error('index entry path has an empty / . / .. segment: ' + JSON.stringify(entryPath));
  }
  if (segments[0] === '.git') {
    throw new Error('index entry path reaches into .git: ' + JSON.stringify(entryPath));
  }
  const nameLen = Buffer.byteLength(entryPath, 'utf8');
  if (nameLen > MAX_NAME_LEN) {
    throw new Error('index entry path is ' + nameLen + ' bytes (> ' + MAX_NAME_LEN + '): v2 cannot round-trip it');
  }
  const mode = Number(entry.mode);
  if (!GIT_FILE_MODES.has(mode)) {
    throw new Error('index entry mode must be a git file mode (100644/100755/120000/160000), got: ' + mode);
  }
  const sha = String(entry.sha == null ? '' : entry.sha);
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error('index entry sha must be 40 lowercase hex chars: ' + JSON.stringify(entry.sha));
  }
  return { path: entryPath, nameLen, mode, sha };
}

function encodeEntry(normalized) {
  // 固定段整块置零即 stat 九词清零；mode 词与 sha 词随后显式写回，别被"顺手清零"带走。
  const head = Buffer.alloc(ENTRY_FIXED_LEN);
  Buffer.from(normalized.sha, 'hex').copy(head, 40);
  head.writeUInt32BE(normalized.mode, 24);
  head.writeUInt16BE(normalized.nameLen, 60); // flags：v2 无 extended / stage 位，只剩名字长度
  const name = Buffer.from(normalized.path, 'utf8');
  const padded = (ENTRY_FIXED_LEN + normalized.nameLen + 8) & ~7; // 至少一个 NUL，再补齐到 8 对齐
  const tail = Buffer.alloc(padded - ENTRY_FIXED_LEN);
  name.copy(tail, 0);
  return Buffer.concat([head, tail]);
}

/** 零-stat v2 索引。entries: [{ path, mode, sha }]，sha 为 40 位小写 hex。返回含 trailer 的 Buffer。 */
function buildIndexV2(entries) {
  const list = (entries || []).map(normalizeEntry);
  const seen = new Set();
  for (const entry of list) {
    if (seen.has(entry.path)) throw new Error('duplicate index entry: ' + entry.path);
    seen.add(entry.path);
  }
  // git 读索引时按路径字节序二分查找，乱序不报错但会静默失配。
  list.sort((a, b) => Buffer.compare(Buffer.from(a.path, 'utf8'), Buffer.from(b.path, 'utf8')));
  const header = Buffer.alloc(12);
  header.write(INDEX_SIGNATURE, 0, 'ascii');
  header.writeUInt32BE(INDEX_VERSION, 4);
  header.writeUInt32BE(list.length, 8);
  const body = Buffer.concat([header, ...list.map(encodeEntry)]);
  return Buffer.concat([body, crypto.createHash('sha1').update(body).digest()]);
}

/**
 * 读回一份既有索引（v2/v3）。v4 的路径前缀压缩未实现，直接拒绝 —— 猜着解比不解更糟。
 * 用途有两个：CLI 拿它当"工作区是否脏"的基线，测试拿它做结构与反向断言。
 */
function parseIndexV2(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  if (b.length < 12 + 20) throw new Error('index file too short to be a git index');
  if (b.toString('ascii', 0, 4) !== INDEX_SIGNATURE) throw new Error('not a git index file (bad signature)');
  const version = b.readUInt32BE(4);
  if (version !== 2 && version !== 3) {
    throw new Error('unsupported index version ' + version + ' (this tool writes v2 and reads v2/v3 only)');
  }
  const count = b.readUInt32BE(8);
  const declared = b.subarray(b.length - 20);
  const actual = crypto.createHash('sha1').update(b.subarray(0, b.length - 20)).digest();
  if (!declared.equals(actual)) throw new Error('index trailer sha1 mismatch (truncated or tampered file)');

  const entries = [];
  let off = 12;
  for (let i = 0; i < count; i += 1) {
    if (off + ENTRY_FIXED_LEN > b.length - 20) throw new Error('index truncated inside entry ' + i);
    const mode = b.readUInt32BE(off + 24);
    const sha = b.toString('hex', off + 40, off + 60);
    const flags = b.readUInt16BE(off + 60);
    const extended = (flags & 0x4000) !== 0;
    if (extended && version === 2) throw new Error('index entry ' + i + ' carries the extended flag but version is 2');
    const nameLen = flags & 0xfff;
    if (nameLen === MAX_NAME_LEN) {
      throw new Error('index entry ' + i + ' has a saturated name length (>= 0xfff): v2 cannot round-trip it');
    }
    const fixed = ENTRY_FIXED_LEN + (extended ? 2 : 0);
    const nameStart = off + fixed;
    if (nameStart + nameLen > b.length - 20) throw new Error('index truncated inside entry ' + i + ' path');
    entries.push({
      path: b.toString('utf8', nameStart, nameStart + nameLen),
      mode,
      sha,
      ctime: [b.readUInt32BE(off), b.readUInt32BE(off + 4)],
      mtime: [b.readUInt32BE(off + 8), b.readUInt32BE(off + 12)],
      dev: b.readUInt32BE(off + 16),
      ino: b.readUInt32BE(off + 20),
      uid: b.readUInt32BE(off + 28),
      gid: b.readUInt32BE(off + 32),
      size: b.readUInt32BE(off + 36),
      flags,
    });
    // 条目长度只由补齐公式决定，不依赖 NUL 位置：名字里出现 NUL 也不会让游标走偏。
    off += (fixed + nameLen + 8) & ~7;
  }
  return { version, entries };
}

function refSegment(value, label) {
  const s = String(value == null ? '' : value).trim();
  if (!s) throw new Error(label + ' must not be empty');
  // 这两个串来自命令行与目录名，写进 refs/ 之前必须挡住路径穿越与 git ref 名的禁用字符。
  if (/[\\/\s~^:?*[\]\0]/.test(s) || s.indexOf('..') >= 0 || s.indexOf('@{') >= 0
    || s.charAt(0) === '.' || s.endsWith('.') || s.endsWith('.lock')) {
    throw new Error(label + ' is not a single safe ref path segment: ' + JSON.stringify(value));
  }
  return s;
}

/** seed-observed ref 的仓内路径：refs/<namespace>/<name>/seed-observed。 */
function seedRefPath(namespace, name) {
  return 'refs/' + refSegment(namespace, 'namespace') + '/' + refSegment(name, 'name') + '/' + SEED_REF_SUFFIX;
}

/**
 * 随包 config 要钉的键，以及为什么只钉这两个：
 *   core.filemode —— 决定 git 比不比 mode 词。索引是按内容仓的"有效 filemode"推导的，消费者
 *     机器上的全局 config 若相反，整份索引会被读成满身假改动。
 *   core.autocrlf —— 决定 git 比 sha 前做不做 CRLF 转换。本工具的 sha 是工作区原始字节的，
 *     消费者若开着 autocrlf，每条文本文件都会假改动。
 * core.symlinks 不钉：本工具拒绝 symlink 条目，该键对空集合没有判定作用。
 */
function seedConfigKeys(values) {
  const v = values || {};
  return [
    ['filemode', v.filemode ? 'true' : 'false'],
    ['autocrlf', v.autocrlf == null || v.autocrlf === '' ? 'false' : String(v.autocrlf)],
  ];
}

function seedConfigText(values) {
  const lines = ['[core]'];
  for (const [key, val] of seedConfigKeys(values)) lines.push('\t' + key + ' = ' + val);
  return lines.join('\n') + '\n';
}

/**
 * 把 seedConfigKeys 合并进既有 config 文本：只填缺失键，绝不改已有值 —— 已有值是内容仓自己
 * 的选择（remote / user / ignorecase 全在这份文件里），覆写它会 silently 改掉它的行为。
 * 返回合并后的全文；无需改动时原样返回同一字符串（连 mtime 都不该动）。
 */
function mergeSeedConfig(existing, values) {
  const text = existing == null ? '' : String(existing);
  const lines = text.length ? text.split('\n') : [];

  let coreStart = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s*\[\s*core\s*\]\s*$/i.test(lines[i])) { coreStart = i; break; }
  }
  if (coreStart < 0) {
    if (!lines.length) return seedConfigText(values);
    const block = seedConfigText(values).replace(/\n$/, '').split('\n');
    if (lines[lines.length - 1] !== '') block.unshift('');
    return lines.concat(block).join('\n');
  }

  let coreEnd = lines.length;
  for (let i = coreStart + 1; i < lines.length; i += 1) {
    if (/^\s*\[/.test(lines[i])) { coreEnd = i; break; }
  }

  const inserts = [];
  for (const [key, val] of seedConfigKeys(values)) {
    const present = new RegExp('^\\s*' + key + '\\s*=', 'i');
    let found = false;
    for (let i = coreStart + 1; i < coreEnd; i += 1) {
      if (present.test(lines[i])) { found = true; break; }
    }
    if (!found) inserts.push('\t' + key + ' = ' + val);
  }
  if (!inserts.length) return text;

  // 文件末尾的空串是"以换行结尾"的残影，不是一行内容：新键要插在它前面。
  const trailingNewline = lines.length > 0 && lines[lines.length - 1] === '';
  const before = lines.slice(0, coreEnd);
  const body = trailingNewline && coreEnd === lines.length ? before.slice(0, -1) : before.slice();
  const out = body.concat(inserts);
  const after = lines.slice(coreEnd);
  if (after.length) {
    if (after[0] !== '') out.push('');
    out.push(...after);
  }
  if (trailingNewline) out.push('');
  return out.join('\n');
}

module.exports = {
  DEFAULT_NAMESPACE,
  SEED_REF_SUFFIX,
  INDEX_SIGNATURE,
  INDEX_VERSION,
  ENTRY_FIXED_LEN,
  MAX_NAME_LEN,
  MODE_FILE,
  MODE_EXEC,
  MODE_SYMLINK,
  MODE_GITLINK,
  blobSha1,
  modeForEntry,
  buildIndexV2,
  parseIndexV2,
  seedRefPath,
  seedConfigText,
  mergeSeedConfig,
};
