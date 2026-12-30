'use strict';

/**
 * content-seed.test.js — 分发内容种子化的单测（core/scripts/lib/contentSeed.js + core/scripts/release/seed-content-git.js）。
 *
 * ## 本测试要防的头号问题：恒真断言
 *
 * 本仓规矩（见 core/scripts/tests/check-delivery-baseline.test.js:6-11）：一个恒真的断言与没有断言
 * 等价。所以除了「播种后真 git 读回且不误报改动」这条正向端到端，还埋了三组反向用例 —— 同一份
 * 播种结果只注入一处损坏，git 必须真的翻脸：
 *   ① index 的 mode 词清零   → git 必须 BUG（read-cache.c:348 unsupported ce_mode: 0）
 *   ② index 的 mode 词改错   → git status 必须报这条路径有改动
 *   ③ index 的 sha 词改错    → git status 必须报这条路径有改动
 * 以及一条边界用例：对象不在包里时 `git status` 仍然干净、`git fsck` 却报 missing blob ——
 * 「免首次全盘 checkout」不是「对象完整」，这条用例把两者钉死，免得后来者混为一谈。
 *
 * ## 为什么复验只用 git rev-parse
 *
 * seed-observed ref 记录的是「观测到的上游提交」，可以指向本仓不存在的对象（悬空）。悬空 ref
 * 被 `git for-each-ref` 直接 fatal、`git show-ref` 也 fatal（2026-11-26 本机实测，git 2.56.1），
 * 只有 `git rev-parse` 恒 exit 0 并返回 sha。所以断言走 rev-parse，不走上边两条。
 */

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');

const seed = require('../lib/contentSeed');
const CLI = path.resolve(__dirname, '..', 'release', 'seed-content-git.js');

let seq = 0;
const TMP_ROOTS = [];

function mkTmp(tag) {
  seq += 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-seed-${tag}-${seq}-`));
  TMP_ROOTS.push(dir);
  return dir;
}

function git(dir, args) {
  const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  return { code: r.status == null ? -1 : r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/** 干净的内容仓 fixture：两个文件（一个在子目录）、已提交、显式钉死 autocrlf 防机器全局配置干扰。 */
function mkRepo(tag) {
  const dir = mkTmp(tag);
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'fixture@example.invalid']);
  git(dir, ['config', 'user.name', 'fixture']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n');
  fs.writeFileSync(path.join(dir, 'sub', 'b.txt'), 'world\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'fixture']);
  return dir;
}

function seedCli(dir, extra = {}) {
  const ref = extra.ref || 'a'.repeat(40);
  const args = ['--content', dir, '--upstream-ref', ref, ...(extra.args || [])];
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
  return { code: r.status == null ? -1 : r.status, out: (r.stdout || '').trim(), err: (r.stderr || '').trim() };
}

/** 改字节后必须重算 trailer，否则 git 先报 index corrupt，看不到想看的那个失败形态。 */
function tamper(buf, mutate) {
  const b = Buffer.from(buf);
  mutate(b);
  crypto.createHash('sha1').update(b.subarray(0, b.length - 20)).digest().copy(b, b.length - 20);
  return b;
}

function readIndex(dir) {
  return seed.parseIndexV2(fs.readFileSync(path.join(dir, '.git', 'index')));
}

function refNameOf(dir) {
  return `${seed.DEFAULT_NAMESPACE}/${path.basename(dir)}/${seed.SEED_REF_SUFFIX}`;
}

function listWorktreeFiles(dir) {
  const out = [];
  const walk = (abs, relDir) => {
    for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
      if (relDir === '' && e.name === '.git') continue;
      const rel = relDir ? relDir + '/' + e.name : e.name;
      if (e.isDirectory()) walk(path.join(abs, e.name), rel);
      else out.push(rel);
    }
  };
  walk(dir, '');
  return out.sort();
}

test.after(() => {
  for (const r of TMP_ROOTS) {
    try {
      fs.rmSync(r, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言结论 */
    }
  }
});

// ─────────────────────────────────────────────────────────────────────────
// 叶子单测：不起 git、不落盘，只验编码规则
// ─────────────────────────────────────────────────────────────────────────

test('blobSha1 与 git hash-object 逐字节一致', () => {
  // 向量取自 `printf "hello\n" | git hash-object --stdin`（本机实测）。
  assert.strictEqual(seed.blobSha1(Buffer.from('hello\n')), 'ce013625030ba8dba906f756967f9e9ca394464a');
  assert.strictEqual(seed.blobSha1(Buffer.from('')), 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
  // 二进制内容（含 NUL）也必须按原始字节走，不能按字符串解码后再编码。
  assert.strictEqual(seed.blobSha1(Buffer.from([0x00, 0xff, 0x10])), crypto
    .createHash('sha1')
    .update(Buffer.concat([Buffer.from('blob 3\0'), Buffer.from([0x00, 0xff, 0x10])]))
    .digest('hex'));
});

test('modeForEntry：exec 位受 core.filemode 门控，非普通文件一律 null', () => {
  const file = { isFile: () => true, mode: 0o100644 };
  const exec = { isFile: () => true, mode: 0o100755 };
  const link = { isFile: () => false, isSymbolicLink: () => true, mode: 0o120777 };
  const dir = { isFile: () => false, isDirectory: () => true, mode: 0o040755 };
  assert.strictEqual(seed.modeForEntry(file, false), seed.MODE_FILE);
  assert.strictEqual(seed.modeForEntry(file, true), seed.MODE_FILE);
  assert.strictEqual(seed.modeForEntry(exec, false), seed.MODE_FILE);
  assert.strictEqual(seed.modeForEntry(exec, true), seed.MODE_EXEC);
  assert.strictEqual(seed.modeForEntry(link, true), null);
  assert.strictEqual(seed.modeForEntry(dir, true), null);
  assert.strictEqual(seed.modeForEntry(null, true), null);
});

test('buildIndexV2：零-stat、mode/sha 词、排序、补齐、trailer 全部就地可验', () => {
  const sha = seed.blobSha1(Buffer.from('hello\n'));
  const buf = seed.buildIndexV2([
    { path: 'sub/b.txt', mode: seed.MODE_FILE, sha },
    { path: 'a.txt', mode: seed.MODE_FILE, sha },
  ]);
  assert.strictEqual(buf.toString('ascii', 0, 4), seed.INDEX_SIGNATURE);
  assert.strictEqual(buf.readUInt32BE(4), seed.INDEX_VERSION);
  assert.strictEqual(buf.readUInt32BE(8), 2, '条目数词必须等于输入条数');

  // 乱序输入必须产出有序索引：git 读索引时按路径字节序二分查找。
  const parsed = seed.parseIndexV2(buf);
  assert.deepStrictEqual(parsed.entries.map((e) => e.path), ['a.txt', 'sub/b.txt']);

  for (const e of parsed.entries) {
    assert.strictEqual(e.mode, seed.MODE_FILE);
    assert.strictEqual(e.sha, sha);
    // stat 九词清零（ctime/mtime/dev/ino/uid/gid/size）——这是"免首次全盘 stat"的载体。
    assert.deepStrictEqual(e.ctime, [0, 0]);
    assert.deepStrictEqual(e.mtime, [0, 0]);
    assert.strictEqual(e.dev, 0);
    assert.strictEqual(e.ino, 0);
    assert.strictEqual(e.uid, 0);
    assert.strictEqual(e.gid, 0);
    assert.strictEqual(e.size, 0);
  }

  // 逐条目核对字节：mode 词、flags 词（只剩名字长度）、sha 词的位置与取值。
  const entryStart = 12;
  assert.strictEqual(buf.readUInt32BE(entryStart + 24), seed.MODE_FILE);
  assert.strictEqual(buf.readUInt16BE(entryStart + 60), Buffer.byteLength('a.txt'));
  assert.strictEqual(buf.toString('hex', entryStart + 40, entryStart + 60), sha);
  const entryLen = (seed.ENTRY_FIXED_LEN + 5 + 8) & ~7;
  assert.strictEqual(entryLen % 8, 0, '条目长度必须是 8 的倍数（对齐相对条目起点，不是文件起点）');

  // trailer 是全文件的 sha1：改一个字节就得重算，否则 git 先报 index corrupt。
  const trailer = buf.subarray(buf.length - 20);
  assert.ok(trailer.equals(crypto.createHash('sha1').update(buf.subarray(0, buf.length - 20)).digest()));
});

test('buildIndexV2 拒绝会把索引写成 git 读不懂或读错的形态', () => {
  const sha = seed.blobSha1(Buffer.from('x'));
  // mode 清零：真 git 会 BUG: read-cache.c:348 unsupported ce_mode: 0（本机实测）。
  assert.throws(() => seed.buildIndexV2([{ path: 'a.txt', mode: 0, sha }]), /git file mode/);
  assert.throws(() => seed.buildIndexV2([{ path: 'a.txt', mode: 0o100664, sha }]), /git file mode/);
  // sha 不是 40 位小写 hex：写错一个字节不会报错，只会让 git status 报假改动。
  assert.throws(() => seed.buildIndexV2([{ path: 'a.txt', mode: seed.MODE_FILE, sha: sha.toUpperCase() }]), /40 lowercase hex/);
  assert.throws(() => seed.buildIndexV2([{ path: 'a.txt', mode: seed.MODE_FILE, sha: sha.slice(0, 39) }]), /40 lowercase hex/);
  // 重复路径、路径穿越、超长名字。
  assert.throws(() => seed.buildIndexV2([
    { path: 'a.txt', mode: seed.MODE_FILE, sha },
    { path: 'a.txt', mode: seed.MODE_FILE, sha },
  ]), /duplicate/);
  assert.throws(() => seed.buildIndexV2([{ path: '../a.txt', mode: seed.MODE_FILE, sha }]), /segment/);
  assert.throws(() => seed.buildIndexV2([{ path: '.git/hooks/x', mode: seed.MODE_FILE, sha }]), /\.git/);
  assert.throws(() => seed.buildIndexV2([{ path: 'x'.repeat(0x1000), mode: seed.MODE_FILE, sha }]), /round-trip/);
});

test('parseIndexV2 拒绝坏签名、陌生版本与被改过 trailer 的索引', () => {
  const good = seed.buildIndexV2([{ path: 'a.txt', mode: seed.MODE_FILE, sha: seed.blobSha1(Buffer.from('x')) }]);
  const badSig = Buffer.alloc(40);
  badSig.write('NOPE', 0, 'ascii');
  assert.throws(() => seed.parseIndexV2(badSig), /bad signature/);
  const v4 = Buffer.from(good);
  v4.writeUInt32BE(4, 4);
  assert.throws(() => seed.parseIndexV2(v4), /unsupported index version 4/);
  const flipped = Buffer.from(good);
  flipped[12 + 40] ^= 0xff; // sha 词首字节
  assert.throws(() => seed.parseIndexV2(flipped), /trailer sha1 mismatch/);
});

test('seedRefPath：默认命名与单段约束', () => {
  assert.strictEqual(seed.seedRefPath(seed.DEFAULT_NAMESPACE, 'rules'), 'refs/khy/rules/seed-observed');
  assert.strictEqual(seed.seedRefPath('content', 'registry-v1'), 'refs/content/registry-v1/seed-observed');
  for (const bad of ['..', 'a/b', 'a\\b', 'a b', '.hidden', 'x.', 'x.lock', 'x@{0}', '']) {
    assert.throws(() => seed.seedRefPath('khy', bad), /single safe ref path segment|must not be empty/, `name=${JSON.stringify(bad)}`);
  }
  assert.throws(() => seed.seedRefPath('../etc', 'rules'), /single safe ref path segment/);
});

test('mergeSeedConfig：只填缺失键、幂等、不动既有值', () => {
  const withCore = '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = git@example.invalid:content.git\n';
  const merged = seed.mergeSeedConfig(withCore, { filemode: false, autocrlf: 'false' });
  assert.match(merged, /\n\tfilemode = false\n/);
  assert.match(merged, /\n\tautocrlf = false\n/);
  assert.match(merged, /url = git@example.invalid:content\.git/, 'remote 一个字节都不许动');
  assert.strictEqual(seed.mergeSeedConfig(merged, { filemode: false, autocrlf: 'false' }), merged, '合并必须幂等');

  // 两个键都已在：原样返回同一个字符串，连"要不要写文件"都不该发生。
  const pinned = seed.mergeSeedConfig(withCore, { filemode: false, autocrlf: 'false' });
  assert.strictEqual(seed.mergeSeedConfig(pinned, { filemode: false, autocrlf: 'false' }), pinned);

  // 没有 [core] 段：整段补上，且以换行结尾。
  const fresh = seed.mergeSeedConfig('', { filemode: true, autocrlf: 'input' });
  assert.strictEqual(fresh, '[core]\n\tfilemode = true\n\tautocrlf = input\n');

  // 已有值不被覆写：内容仓自己的选择（哪怕与我们的推导不同）不动。
  const kept = seed.mergeSeedConfig('[core]\n\tfilemode = true\n', { filemode: false, autocrlf: 'false' });
  assert.match(kept, /filemode = true/);
  assert.match(kept, /autocrlf = false/);
});

// ─────────────────────────────────────────────────────────────────────────
// 端到端：真 git 读回。这是唯一能同时抓住 mode 错、sha 错、stat 清错三类假改动的断言
// ─────────────────────────────────────────────────────────────────────────

test('播种后真 git 读回：status/diff 干净、条目数等于目录文件数、ref 读回相等', () => {
  const dir = mkRepo('happy');
  const ref = git(dir, ['rev-parse', 'HEAD']).out;
  const r = seedCli(dir, { ref });
  assert.strictEqual(r.code, 0, r.err || r.out);

  // 先读索引字节再跑 git status：git status 会把零-stat 刷新成真 stat 回写索引。
  const parsed = readIndex(dir);
  const worktree = listWorktreeFiles(dir);
  assert.deepStrictEqual(parsed.entries.map((e) => e.path), worktree, '索引条目数/路径必须等于目录文件数');
  assert.strictEqual(parsed.version, seed.INDEX_VERSION);

  assert.strictEqual(git(dir, ['status', '--porcelain']).out, '', '播种后不得有任何改动（含假改动）');
  assert.strictEqual(git(dir, ['diff', '--stat']).out, '', 'diff 必须为空');
  assert.strictEqual(git(dir, ['ls-files']).out.split('\n').length, worktree.length);

  // ref 复验只走 rev-parse：悬空 ref 会让 for-each-ref / show-ref 直接 fatal。
  const refFile = path.join(dir, '.git', ...seed.seedRefPath(seed.DEFAULT_NAMESPACE, path.basename(dir)).split('/'));
  assert.strictEqual(fs.readFileSync(refFile, 'utf8'), ref + '\n', 'ref 文件内容必须逐字符等于上游 ref');
  const back = git(dir, ['rev-parse', refNameOf(dir)]);
  assert.strictEqual(back.code, 0, back.err);
  assert.strictEqual(back.out, ref);
});

test('悬空 seed ref（指向不存在的对象）：照样 exit 0、rev-parse 读回、status 仍干净', () => {
  const dir = mkRepo('dangling');
  const ref = 'f'.repeat(40);
  const r = seedCli(dir, { ref });
  assert.strictEqual(r.code, 0, r.err || r.out);
  const back = git(dir, ['rev-parse', refNameOf(dir)]);
  assert.strictEqual(back.code, 0);
  assert.strictEqual(back.out, ref);
  assert.strictEqual(git(dir, ['status', '--porcelain']).out, '');
});

test('反向 ①：mode 词清零 → 真 git 必须 BUG（证明 mode 词不能清）', () => {
  const dir = mkRepo('mode0');
  assert.strictEqual(seedCli(dir).code, 0);
  const indexPath = path.join(dir, '.git', 'index');
  const original = fs.readFileSync(indexPath);
  fs.writeFileSync(indexPath, tamper(original, (b) => b.writeUInt32BE(0, 12 + 24)));
  const st = git(dir, ['status', '--porcelain']);
  assert.notStrictEqual(st.code, 0, 'mode 清零时 git 必须报错，而不是"看起来干净"');
  assert.match(st.out + st.err, /unsupported ce_mode/);
});

test('反向 ②：mode 词写成 0100755 而文件不可执行 → git status 必须报假改动', () => {
  const dir = mkRepo('mode755');
  assert.strictEqual(seedCli(dir).code, 0);
  const indexPath = path.join(dir, '.git', 'index');
  fs.writeFileSync(indexPath, tamper(fs.readFileSync(indexPath), (b) => b.writeUInt32BE(seed.MODE_EXEC, 12 + 24)));
  const st = git(dir, ['status', '--porcelain']);
  assert.notStrictEqual(st.out, '', 'mode 词写错必须让 git 报出这条路径');
  assert.match(st.out, /a\.txt/);
});

test('反向 ③：sha 词改错一个字节 → git status 必须报假改动', () => {
  const dir = mkRepo('sha');
  assert.strictEqual(seedCli(dir).code, 0);
  const indexPath = path.join(dir, '.git', 'index');
  fs.writeFileSync(indexPath, tamper(fs.readFileSync(indexPath), (b) => { b[12 + 40] ^= 0xff; }));
  const st = git(dir, ['status', '--porcelain']);
  assert.notStrictEqual(st.out, '', 'sha 词写错必须让 git 报出这条路径');
  assert.match(st.out, /a\.txt/);
});

test('未跟踪 / 被 ignore 的文件不进随包索引，也不制造假改动', () => {
  const dir = mkRepo('exclude');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(dir, 'ignored.txt'), 'x\n');
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'y\n');
  const r = seedCli(dir);
  assert.strictEqual(r.code, 0, r.err || r.out);
  assert.match(r.out, /排除 3 个未跟踪条目/);

  const parsed = readIndex(dir);
  assert.deepStrictEqual(parsed.entries.map((e) => e.path), ['a.txt', 'sub/b.txt'], '未跟踪文件不得静默进索引');
  const st = git(dir, ['status', '--porcelain']).out;
  assert.strictEqual(st.split('\n').filter((l) => l && !l.startsWith('??')).length, 0,
    '除了真实的未跟踪文件，不得有任何 staged / modified 条目');
});

test('边界：对象不随包时 status 仍干净、fsck 报 missing blob', () => {
  const dir = mkRepo('noobj');
  assert.strictEqual(seedCli(dir, { ref: git(dir, ['rev-parse', 'HEAD']).out }).code, 0);
  const sha = seed.blobSha1(fs.readFileSync(path.join(dir, 'a.txt')));
  fs.rmSync(path.join(dir, '.git', 'objects', sha.slice(0, 2), sha.slice(2)));
  assert.strictEqual(git(dir, ['status', '--porcelain']).out, '', '缺对象不影响 status：索引按内容哈希比对');
  const fsck = git(dir, ['fsck']);
  assert.notStrictEqual(fsck.code, 0, '缺对象必须让 fsck 报出来');
  assert.match(fsck.out + fsck.err, /missing blob/);
});

// ─────────────────────────────────────────────────────────────────────────
// 前置条件与拒绝路径（退出码契约：0 跑成 / 1 硬失败 / 2 用法或前置条件）
// ─────────────────────────────────────────────────────────────────────────

test('工作区脏 → exit 1，且不写索引', () => {
  const dir = mkRepo('dirty');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  const before = fs.readFileSync(path.join(dir, '.git', 'index'));
  const r = seedCli(dir);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /\[dirty\]\s+a\.txt/);
  assert.ok(fs.readFileSync(path.join(dir, '.git', 'index')).equals(before), '拒绝时不得动索引');
});

test('内容目录没有 .git → exit 2，且绝不就地创建 .git', () => {
  const dir = mkTmp('nogit');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'x\n');
  const r = seedCli(dir);
  assert.strictEqual(r.code, 2);
  assert.match(r.err, /不创建 \.git/);
  assert.strictEqual(fs.existsSync(path.join(dir, '.git')), false, '不允许就地创建 .git');
});

test('嵌套 .git → exit 1（不合成 gitlink 条目）', () => {
  const dir = mkRepo('nested');
  git(path.join(dir, 'sub'), ['init', '-q']);
  const r = seedCli(dir);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /nested-git.*sub\/\.git/s);
});

test('core.autocrlf 不兼容 → exit 1（索引 sha 是原始字节的）', () => {
  const dir = mkRepo('autocrlf');
  git(dir, ['config', 'core.autocrlf', 'true']);
  const r = seedCli(dir);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /autocrlf=true/);
});

test('--upstream-ref 不是 40 位小写 hex → exit 2', () => {
  const dir = mkRepo('badref');
  for (const bad of ['main', 'ABCDEF' + '0'.repeat(34), 'z'.repeat(40)]) {
    const r = seedCli(dir, { ref: bad });
    assert.strictEqual(r.code, 2, `ref=${bad}`);
    assert.match(r.err, /40 位小写 hex/);
  }
});

test('自定义 namespace / name 落到对应 ref 路径', () => {
  const dir = mkRepo('ns');
  const r = seedCli(dir, { args: ['--namespace', 'content', '--name', 'rules'] });
  assert.strictEqual(r.code, 0, r.err || r.out);
  const refFile = path.join(dir, '.git', 'refs', 'content', 'rules', 'seed-observed');
  assert.strictEqual(fs.readFileSync(refFile, 'utf8'), 'a'.repeat(40) + '\n');
  const back = git(dir, ['rev-parse', 'content/rules/seed-observed']);
  assert.strictEqual(back.code, 0);
  assert.strictEqual(back.out, 'a'.repeat(40));
});

test('--help 与无参数都打印用法且 exit 0', () => {
  for (const args of [['--help'], []]) {
    const r = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    assert.strictEqual(r.status, 0);
    assert.match(r.stdout, /seed-content-git\.js — 分发内容种子化/);
  }
});
