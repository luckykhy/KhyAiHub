#!/usr/bin/env node
'use strict';

/**
 * catalog.js — 数据家的可查找性目录（派生、可弃、只读数据）。
 *
 * 动机（2026-11-25 实测）：works/data 有 37,313 个文件、路径深度最多 21 段，
 * 其中 26,571 个小文本文件只占 207 MB。「这个东西在哪」今天的答案是
 * 「记得路径」或「全局 grep」。本脚本把整个数据家扫成一张 SQLite FTS5 表，
 * 之后任何「找东西」都变成一条命令。
 *
 * 三条硬约束：
 *   1. **对数据只读**。除了自己那个 .db，不写任何文件；`map` 子命令显式重定向
 *      才落盘，且只写它自己那一份 Markdown。
 *   2. **可弃**。.db 落在 T2-regenerable —— 那个分层的语义字面就是「删了能重建」。
 *      删掉它跑一次 build 全回来，数据一个字节不动。
 *   3. **口径与 check-repo-size.js 一致**：跳过 junction / reparse point（0x400），
 *      否则会沿着链接重复计数。Windows 长路径用 \\?\ 前缀（实测深度 21 段）。
 *
 * 用法：
 *   node core/scripts/data/catalog.js build [--no-hash] [--no-preview] [--root <dir>]
 *   node core/scripts/data/catalog.js find <关键词>        # 文件名/路径/内容预览里找
 *   node core/scripts/data/catalog.js where <glob>         # 按路径 glob
 *   node core/scripts/data/catalog.js big [N]              # 最大的 N 个文件
 *   node core/scripts/data/catalog.js stale [天数]         # 多少天没动过的
 *   node core/scripts/data/catalog.js dupes                # 字节相同的重复组
 *   node core/scripts/data/catalog.js unregistered         # 根层没有 DATA_PATHS 映射的条目
 *   node core/scripts/data/catalog.js tiers                # 按 T 分层汇总
 *   node core/scripts/data/catalog.js stats                # 总览
 *   node core/scripts/data/catalog.js map                  # 生成人类入口 Markdown（stdout）
 *                                                       # 加 --out <路径> 直接落盘（CRLF 无 BOM）
 *
 * 所有查询子命令都支持 --json。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const DEFAULT_ROOT = path.join(REPO_ROOT, 'works', 'data');
const DB_PATH = path.join(REPO_ROOT, 'works', 'data', 'khy', 'T2-regenerable', 'data-catalog.db');
const BACKEND = path.join(REPO_ROOT, 'core/runtime/node/backend');

const argv = process.argv.slice(2);
const cmd = argv[0] || 'stats';
const flag = (n) => argv.includes('--' + n);
const optVal = (n) => {
  const i = argv.indexOf('--' + n);
  return i >= 0 ? argv[i + 1] : null;
};
const asJson = flag('json');
const positional = argv.filter((a, i) => !a.startsWith('--') && !(i > 0 && argv[i - 1].startsWith('--') && ['root'].includes(argv[i - 1].slice(2))));

const ROOT = path.resolve(optVal('root') || DEFAULT_ROOT);
const WANT_HASH = !flag('no-hash');
// 预览字段是 .db 体积的主要来源（实测 26.5 MB / 37,362 行）。只要路径与文件名搜索的
// 场合可以关掉，.db 会小一个量级；要按内容找（例如「哪个文件提到某个 session id」）
// 时必须开着。默认开，因为内容搜索正是「难找」的一半答案。
const WANT_PREVIEW = !flag('no-preview');

/** Windows 长路径：深度 21 段会超 MAX_PATH，统一加 \\?\ 前缀。 */
function winlong(p) {
  return process.platform === 'win32' && p.length > 200 ? '\\\\?\\' + p : p;
}

function isReparse(abs) {
  try {
    const st = fs.lstatSync(winlong(abs));
    return st.isSymbolicLink() || (st.attributes & 0x400) !== 0;
  } catch {
    return true; // 读不到就当它是，跳过
  }
}

const TEXT_EXT = new Set(['.txt', '.json', '.jsonl', '.md', '.log', '.csv', '.ts', '.js', '.mjs', '.cjs', '.html', '.xml', '.yaml', '.yml', '.patch', '.diff', '.env', '.sh', '.ps1', '.bat', '.cmd', '.py', '.sql']);
const PREVIEW_BYTES = 2048;
const MAX_PREVIEW_FILES = 4000; // 预览只给小文本文件，且总数封顶，避免 .db 膨胀

function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(winlong(p), 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function previewOf(p, size) {
  if (size > 512 * 1024) return '';
  try {
    const fd = fs.openSync(winlong(p), 'r');
    try {
      const buf = Buffer.allocUnsafe(Math.min(PREVIEW_BYTES, size));
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8').replace(/\s+/g, ' ').slice(0, 600);
    } finally { fs.closeSync(fd); }
  } catch {
    return '';
  }
}

// ── 分层判定 ────────────────────────────────────────────────────────────────
let DATA_PATHS = {};
try {
  DATA_PATHS = require(path.join(BACKEND, 'src', 'utils', 'dataHome.js')).DATA_PATHS || {};
} catch {
  /* dataHome 不可用时退化成「全部未登记」，不影响别的命令 */
}

/** 数据家内的第一段决定 T 层；不在数据家内则标 outer。 */
function tierOf(rel) {
  const segs = rel.split('/');
  const first = segs[0];
  if (first !== 'khy') return 'outer';
  const second = segs[1] || '';
  if (/^T[0-4]-/.test(second)) return second.slice(0, 2);
  return 'root';
}

function ensureDb() {
  if (!fs.existsSync(DB_PATH)) {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  }
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    CREATE TABLE IF NOT EXISTS files (
      rel_path TEXT PRIMARY KEY,
      dir TEXT, name TEXT, ext TEXT, tier TEXT,
      bytes INTEGER, mtime INTEGER, depth INTEGER, sha256 TEXT, preview TEXT
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS files_fts USING fts5(
      rel_path, name, preview, content='files', content_rowid='rowid', tokenize='unicode61'
    );
    CREATE INDEX IF NOT EXISTS idx_tier ON files(tier);
    CREATE INDEX IF NOT EXISTS idx_bytes ON files(bytes);
    CREATE INDEX IF NOT EXISTS idx_mtime ON files(mtime);
    CREATE INDEX IF NOT EXISTS idx_sha ON files(sha256);
    CREATE INDEX IF NOT EXISTS idx_ext ON files(ext);
    CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
  `);
  return db;
}

// ── build ───────────────────────────────────────────────────────────────────
function build() {
  const t0 = Date.now();
  const db = ensureDb();
  db.exec('DELETE FROM files');
  db.exec("INSERT INTO files_fts(files_fts) VALUES('delete-all')");

  const ins = db.prepare(
    'INSERT INTO files (rel_path, dir, name, ext, tier, bytes, mtime, depth, sha256, preview) VALUES (?,?,?,?,?,?,?,?,?,?)'
  );
  const insFts = db.prepare(
    "INSERT INTO files_fts(rowid, rel_path, name, preview) VALUES (?,?,?,?)"
  );

  // 必须包事务：37,313 次裸 run = 37,313 次隐式提交，实测慢一个数量级。
  db.exec('BEGIN');

  let files = 0, bytes = 0, hashed = 0, previewed = 0, skipped = 0;
  const stack = [ROOT];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(winlong(dir), { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) { skipped++; continue; }
      if (e.isDirectory()) {
        if (isReparse(abs)) { skipped++; continue; } // junction：跳过整棵子树
        stack.push(abs);
        continue;
      }
      let st;
      try { st = fs.lstatSync(winlong(abs)); } catch { skipped++; continue; }
      if (!st.isFile()) { skipped++; continue; }
      const rel = path.relative(ROOT, abs).split(path.sep).join('/');
      const ext = path.extname(e.name).toLowerCase();
      let sha = null;
      if (WANT_HASH) { try { sha = sha256File(abs); hashed++; } catch { /* 读不到就算了 */ } }
      let prev = '';
      if (WANT_PREVIEW && TEXT_EXT.has(ext) && previewed < MAX_PREVIEW_FILES) { prev = previewOf(abs, st.size); previewed++; }
      ins.run(rel, path.dirname(rel), e.name, ext, tierOf(rel), st.size, st.mtimeMs, rel.split('/').length, sha, prev);
      insFts.run(files + 1, rel, e.name, prev);
      files++; bytes += st.size;
    }
  }
  db.exec('COMMIT');
  // DELETE FROM 不缩文件，SQLite 只涨高水位：实测重建后文件停在 26.5 MB，
  // VACUUM 后 19.6–23.7 MB。生成物不该带空闲页，所以每次建完都压一次。
  // （VACUUM 不能在事务里跑，故放在 COMMIT 之后。）
  db.exec('VACUUM');
  // 建库时间落进 meta：map 读它而不是读当前时钟，map 因此成为 DB 的纯函数
  // （两次 map 字节相同，设计里钉死的幂等要求）。
  db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?,?)').run('built_at', new Date().toISOString());
  db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?,?)').run('root', ROOT);
  db.close();
  const mb = (n) => (n / 1048576).toFixed(1) + ' MB';
  const out = {
    root: ROOT, db: path.relative(REPO_ROOT, DB_PATH),
    files, bytes, hashed, previewed, skipped,
    seconds: ((Date.now() - t0) / 1000).toFixed(1),
  };
  if (asJson) { console.log(JSON.stringify(out, null, 2)); return; }
  console.log('目录已建 → ' + out.db);
  console.log('  根        ' + ROOT);
  console.log('  文件      ' + files + ' 个，' + mb(bytes));
  console.log('  已哈希    ' + hashed + ' 个（' + (WANT_HASH ? '开' : '关，--no-hash') + '）');
  console.log('  有预览    ' + previewed + ' 个小文本文件' + (WANT_PREVIEW ? '' : '（--no-preview 已关）'));
  console.log('  跳过      ' + skipped + ' 个（junction / 符号链接 / 读不到）');
  console.log('  耗时      ' + out.seconds + 's');
  console.log('\n现在可以：find <词> · where <glob> · big [N] · stale [天数] · dupes · unregistered · tiers · map');
}

function openDb() {
  if (!fs.existsSync(DB_PATH)) {
    console.error('目录还没建。先跑：node ' + path.relative(REPO_ROOT, __filename) + ' build');
    process.exit(2);
  }
  return new DatabaseSync(DB_PATH, { readOnly: true });
}

function emit(rows, cols) {
  if (asJson) { console.log(JSON.stringify(rows, null, 2)); return; }
  if (rows.length === 0) { console.log('  （无匹配）'); return; }
  const widths = cols.map((c) => Math.max(c.label.length, ...rows.map((r) => String(r[c.key] == null ? '' : r[c.key]).length)));
  const line = (cells) => cells.map((c, i) => String(c).padEnd(widths[i])).join('  ');
  console.log('  ' + line(cols.map((c) => c.label)));
  console.log('  ' + line(cols.map((c, i) => '─'.repeat(widths[i]))));
  for (const r of rows) console.log('  ' + line(cols.map((c) => r[c.key] == null ? '' : r[c.key])));
  console.log('\n  共 ' + rows.length + ' 条');
}

const mb1 = (n) => (n / 1048576).toFixed(1);

/**
 * 把用户输入转成安全的 FTS5 查询。
 *
 * 两个坑都必须避开：
 *  1. FTS5 查询语法里 `-` 是运算符、`"` 是短语定界符，所以裸传
 *     `installed-release-backup` 会被解析成 installed 减 release 减 backup，
 *     报 "no such column: release"。⇒ 每个词包成双引号短语。
 *  2. unicode61 分词器把 `/ - .` 全当分隔符，路径里的 `checkpoints` 是一个
 *     完整词元；用户输的是前缀 `checkpoint`，短语匹配不上。⇒ 每个词加 `*`
 *     做前缀匹配（FTS5 的 `"词"*` 语法），词间留空即 AND。
 */
function ftsQuery(term) {
  const words = String(term).trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '""';
  return words.map((w) => '"' + w.replace(/"/g, '""') + '"*').join(' ');
}

function find(term) {
  if (!term) { console.error('用法：catalog.js find <关键词>'); process.exit(2); }
  const db = openDb();
  const rows = db.prepare(
    "SELECT rel_path, tier, bytes, ext, datetime(mtime/1000,'unixepoch') AS mtime FROM files WHERE rowid IN (SELECT rowid FROM files_fts WHERE files_fts MATCH ?) ORDER BY bytes DESC LIMIT 200"
  ).all(ftsQuery(term));
  db.close();
  emit(rows.map((r) => ({ ...r, MB: mb1(r.bytes) })), [
    { key: 'MB', label: 'MB' }, { key: 'tier', label: '层' }, { key: 'mtime', label: '改动时间' }, { key: 'rel_path', label: '路径' },
  ]);
}

function globToRe(g) {
  let out = '';
  for (const ch of g) {
    if (ch === '*') out += '[^/]*';
    else if (ch === '?') out += '[^/]';
    else if ('\\^$.|+()[]{}'.includes(ch)) out += '\\' + ch;
    else out += ch;
  }
  return new RegExp('^' + out + '$');
}

function where(glob) {
  if (!glob) { console.error('用法：catalog.js where <glob>   例：where "khy/T1-domains/sessions/checkpoints/*"'); process.exit(2); }
  const db = openDb();
  const re = globToRe(glob.replace(/\\/g, '/'));
  const all = db.prepare('SELECT rel_path, tier, bytes, datetime(mtime/1000,\'unixepoch\') AS mtime FROM files').all();
  db.close();
  const rows = all.filter((r) => re.test(r.rel_path)).sort((a, b) => b.bytes - a.bytes).slice(0, 300);
  const total = all.filter((r) => re.test(r.rel_path)).reduce((s, r) => s + r.bytes, 0);
  emit(rows.map((r) => ({ ...r, MB: mb1(r.bytes) })), [
    { key: 'MB', label: 'MB' }, { key: 'tier', label: '层' }, { key: 'mtime', label: '改动时间' }, { key: 'rel_path', label: '路径' },
  ]);
  if (!asJson) console.log('  合计 ' + mb1(total) + ' MB');
}

function big(n) {
  const db = openDb();
  const rows = db.prepare('SELECT rel_path, tier, bytes, datetime(mtime/1000,\'unixepoch\') AS mtime FROM files ORDER BY bytes DESC LIMIT ?').all(Number(n) || 20);
  db.close();
  emit(rows.map((r) => ({ ...r, MB: mb1(r.bytes) })), [
    { key: 'MB', label: 'MB' }, { key: 'tier', label: '层' }, { key: 'mtime', label: '改动时间' }, { key: 'rel_path', label: '路径' },
  ]);
}

function stale(days) {
  const d = Number(days) || 60;
  const db = openDb();
  const rows = db.prepare(
    "SELECT rel_path, tier, bytes, datetime(mtime/1000,'unixepoch') AS mtime FROM files WHERE mtime < ? ORDER BY bytes DESC LIMIT 300"
  ).all(Date.now() - d * 86400000);
  db.close();
  const total = rows.reduce((s, r) => s + r.bytes, 0);
  emit(rows.map((r) => ({ ...r, MB: mb1(r.bytes) })), [
    { key: 'MB', label: 'MB' }, { key: 'tier', label: '层' }, { key: 'mtime', label: '改动时间' }, { key: 'rel_path', label: '路径' },
  ]);
  if (!asJson) console.log('  ' + d + ' 天未动，合计 ' + mb1(total) + ' MB');
}

function dupes() {
  const db = openDb();
  const rows = db.prepare(
    'SELECT sha256, COUNT(*) AS n, SUM(bytes) AS total, MAX(bytes) AS one FROM files WHERE sha256 IS NOT NULL GROUP BY sha256 HAVING n > 1 ORDER BY (total - one) DESC LIMIT 100'
  ).all();
  db.close();
  emit(rows.map((r) => ({ ...r, 冗余MB: mb1(r.total - r.one) })), [
    { key: '冗余MB', label: '冗余MB' }, { key: 'n', label: '份数' }, { key: 'sha256', label: 'SHA-256' },
  ]);
  if (!asJson) console.log('  冗余合计 ' + mb1(rows.reduce((s, r) => s + (r.total - r.one), 0)) + ' MB（前 100 组）');
}

function unregistered() {
  const db = openDb();
  const rows = db.prepare(
    "SELECT rel_path, tier, bytes, datetime(mtime/1000,'unixepoch') AS mtime FROM files WHERE tier='root' AND depth<=3 ORDER BY bytes DESC LIMIT 400"
  ).all();
  db.close();
  emit(rows.map((r) => ({ ...r, MB: mb1(r.bytes), 已登记: DATA_PATHS[r.name] ? '是' : '否' })), [
    { key: 'MB', label: 'MB' }, { key: '已登记', label: '登记' }, { key: 'mtime', label: '改动时间' }, { key: 'rel_path', label: '路径' },
  ]);
}

function tiers() {
  const db = openDb();
  const rows = db.prepare('SELECT tier, COUNT(*) AS n, SUM(bytes) AS bytes FROM files GROUP BY tier ORDER BY bytes DESC').all();
  db.close();
  emit(rows.map((r) => ({ ...r, MB: mb1(r.bytes) })), [
    { key: 'tier', label: '层' }, { key: 'MB', label: 'MB' }, { key: 'n', label: '文件数' },
  ]);
}

function stats() {
  const db = openDb();
  const total = db.prepare('SELECT COUNT(*) AS n, SUM(bytes) AS bytes FROM files').get();
  const small = db.prepare("SELECT COUNT(*) AS n, SUM(bytes) AS bytes FROM files WHERE bytes < 4096").get();
  const bigs = db.prepare("SELECT COUNT(*) AS n, SUM(bytes) AS bytes FROM files WHERE bytes > 8388608").get();
  const dup = db.prepare('SELECT COUNT(*) AS groups, SUM(total-one) AS waste FROM (SELECT sha256, SUM(bytes) AS total, MAX(bytes) AS one FROM files WHERE sha256 IS NOT NULL GROUP BY sha256 HAVING COUNT(*)>1)').get();
  db.close();
  const out = {
    root: ROOT, files: total.n, totalMB: mb1(total.bytes || 0),
    under4KB: { files: small.n, MB: mb1(small.bytes || 0) },
    over8MB: { files: bigs.n, MB: mb1(bigs.bytes || 0) },
    duplicateWasteMB: mb1(dup.waste || 0), duplicateGroups: dup.groups,
  };
  if (asJson) { console.log(JSON.stringify(out, null, 2)); return; }
  console.log('══ 数据家总览 ══');
  console.log('  根           ' + ROOT);
  console.log('  文件         ' + out.files + ' 个，' + out.totalMB + ' MB');
  console.log('  < 4KB 的小文件 ' + out.under4KB.files + ' 个，仅 ' + out.under4KB.MB + ' MB');
  console.log('  > 8MB 的大文件 ' + out.over8MB.files + ' 个，占 ' + out.over8MB.MB + ' MB');
  console.log('  字节相同冗余  ' + out.duplicateWasteMB + ' MB（' + out.duplicateGroups + ' 组）');
}

function map() {
  const db = openDb();
  // meta 表是后加的，旧库没有它；只读路径不能建表，所以容错取不到就标「未记录」。
  let metaBuilt = null;
  try {
    metaBuilt = db.prepare("SELECT v FROM meta WHERE k='built_at'").get();
  } catch { /* 旧库无 meta 表 */ }
  const t = db.prepare('SELECT tier, COUNT(*) AS n, SUM(bytes) AS bytes FROM files GROUP BY tier ORDER BY bytes DESC').all();
  const bigs = db.prepare("SELECT rel_path, bytes FROM files WHERE bytes > 4194304 ORDER BY bytes DESC LIMIT 30").all();
  const dup = db.prepare('SELECT sha256, COUNT(*) AS n, SUM(bytes) AS total, MAX(bytes) AS one FROM files WHERE sha256 IS NOT NULL GROUP BY sha256 HAVING n>1 ORDER BY (total-one) DESC LIMIT 15').all();
  const staleN = db.prepare("SELECT COUNT(*) AS n, SUM(bytes) AS bytes FROM files WHERE mtime < ?").get(Date.now() - 60 * 86400000);
  const total = db.prepare('SELECT COUNT(*) AS n, SUM(bytes) AS bytes FROM files').get();
  db.close();

  const L = [];
  L.push('# 数据家索引（00_INDEX_data.md）');
  L.push('');
  L.push('> **本文件是生成物**，来自 `node core/scripts/data/catalog.js map`，不要手改。');
  L.push('> 数据一个字节都没动；删掉本文件或那个 .db，重跑 build + map 全回来。');
  L.push('> 因为时间戳取自目录的建库时间而非当前时钟，**同样的 DB 两次 map 输出字节相同**。');
  L.push('');
  L.push('目录建库时间（UTC）：' + (metaBuilt ? metaBuilt.v : '(未记录，跑一次 build)'));
  L.push('');
  L.push('## 总览');
  L.push('');
  L.push('| 指标 | 值 |');
  L.push('| --- | --- |');
  L.push('| 文件总数 | ' + total.n + ' |');
  L.push('| 合计 | ' + mb1(total.bytes || 0) + ' MB |');
  L.push('| 60 天未动 | ' + staleN.n + ' 个 / ' + mb1(staleN.bytes || 0) + ' MB |');
  L.push('');
  L.push('## 按 T 分层');
  L.push('');
  L.push('| 层 | 文件数 | 体积 |');
  L.push('| --- | --- | --- |');
  for (const r of t) L.push('| ' + r.tier + ' | ' + r.n + ' | ' + mb1(r.bytes) + ' MB |');
  L.push('');
  L.push('## 最大的 30 个文件');
  L.push('');
  L.push('| MB | 路径 |');
  L.push('| --- | --- |');
  for (const r of bigs) L.push('| ' + mb1(r.bytes) + ' | `' + r.rel_path + '` |');
  L.push('');
  if (dup.length) {
    L.push('## 字节相同的冗余（前 15 组）');
    L.push('');
    L.push('| 冗余 MB | 份数 | SHA-256 |');
    L.push('| --- | --- | --- |');
    for (const r of dup) L.push('| ' + mb1(r.total - r.one) + ' | ' + r.n + ' | `' + String(r.sha256).slice(0, 16) + '…` |');
    L.push('');
  }
  L.push('## 怎么查');
  L.push('');
  L.push('```bash');
  L.push('node core/scripts/data/catalog.js find <关键词>      # 文件名/路径/内容预览');
  L.push('node core/scripts/data/catalog.js where <glob>      # 路径 glob');
  L.push('node core/scripts/data/catalog.js big [N]           # 最大的 N 个');
  L.push('node core/scripts/data/catalog.js stale [天数]       # 多久没动过');
  L.push('node core/scripts/data/catalog.js dupes             # 字节相同的重复');
  L.push('node core/scripts/data/catalog.js unregistered      # 根层未登记条目');
  L.push('node core/scripts/data/catalog.js tiers             # 分层汇总');
  L.push('```');
  L.push('');
  const text = L.join('\n') + '\n';
  const outPath = optVal('out');
  if (outPath) {
    // CRLF 无 BOM：本仓文本文件惯例。也让脚本自己写，避免 PowerShell 的
    // Out-File -Encoding utf8 悄悄加 BOM（那个坑今天在 baseline 上咬过一次）。
    fs.writeFileSync(path.resolve(outPath), text.replace(/\r?\n/g, '\r\n'), 'utf8');
    console.error('已写 → ' + path.resolve(outPath));
    return;
  }
  console.log(text.replace(/\n/g, '\r\n'));
}

switch (cmd) {
  case 'build': build(); break;
  case 'find': find(positional[1]); break;
  case 'where': where(positional[1]); break;
  case 'big': big(positional[1]); break;
  case 'stale': stale(positional[1]); break;
  case 'dupes': dupes(); break;
  case 'unregistered': unregistered(); break;
  case 'tiers': tiers(); break;
  case 'stats': stats(); break;
  case 'map': map(); break;
  default:
    console.error('未知子命令：' + cmd);
    console.error('可用：build · find · where · big · stale · dupes · unregistered · tiers · stats · map');
    process.exit(2);
}
