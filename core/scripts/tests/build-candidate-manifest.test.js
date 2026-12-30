'use strict';

/**
 * build-candidate-manifest.test.js — pins core/scripts/release/build-candidate-manifest.js.
 *
 * 本文件的核心是**反向用例**（本仓规矩，见 check-delivery-baseline.test.js:5-11）：
 * 同一 fixture 只改一个字节，directoryDigest 与 --verify 判定必须真的翻转 ——
 * 一个恒真的断言与没有断言等价。fixture 一律落 os.tmpdir()，绝不碰仓库里的
 * core/entries/，也不读真实 pyproject.toml（除「版本来自真源」那条只读不断言写盘）。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const SCRIPT = path.resolve(__dirname, '..', 'release', 'build-candidate-manifest.js');
// 清单的 source 字段是相对仓库根记的（与脚本内 ROOT 同一语义），复算时也须以仓库
// 根为基准解析 —— 传 fixture 目录会二次解析，正是本文件初版踩过的坑。
const ROOT = path.resolve(__dirname, '../../..');
const cm = require('../release/build-candidate-manifest');
const { readPyprojectVersion } = require('../release/changelog-new');

let seq = 0;
const TMP_ROOTS = [];

/** 造一个候选产物 fixture：两个分发文件 + 一个嵌套文件 + 一个 .exe。 */
function mkCandidate() {
  seq += 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-cand-${seq}-`));
  TMP_ROOTS.push(dir);
  fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'khy_os-9.9.9-py3-none-any.whl'), 'WHEEL-PAYLOAD');
  fs.writeFileSync(path.join(dir, 'khy_os-9.9.9.tar.gz'), 'SDIST-PAYLOAD');
  fs.writeFileSync(path.join(dir, 'nested', 'data.bin'), 'DATA');
  fs.writeFileSync(path.join(dir, 'tool.exe'), 'MZ-binary');
  return dir;
}

function mkOutDir() {
  seq += 1;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `khy-cand-out-${seq}-`));
  TMP_ROOTS.push(dir);
  return dir;
}

const spawnCli = (args) =>
  cp.spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

test.after(() => {
  for (const d of TMP_ROOTS) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响断言结论 */
    }
  }
});

// ── 清单构造：字段必须对得上磁盘，且 sha256 是消费侧可独立复算的 ──────────────

test('buildManifest：fileCount/totalBytes/逐条 sha256 与磁盘一致', () => {
  const from = mkCandidate();
  const m = cm.buildManifest({ fromAbs: from, version: '9.9.9' });

  assert.equal(m.fileCount, 4, 'fixture 共 4 个文件');
  assert.equal(m.totalBytes, 'WHEEL-PAYLOAD'.length + 'SDIST-PAYLOAD'.length + 'DATA'.length + 'MZ-binary'.length);
  assert.equal(m.format, 'khy-candidate-manifest');
  assert.equal(m.version, '9.9.9');

  const byPath = new Map(m.files.map((f) => [f.path, f]));
  assert.deepStrictEqual([...byPath.keys()].sort(), [
    'khy_os-9.9.9-py3-none-any.whl',
    'khy_os-9.9.9.tar.gz',
    'nested/data.bin',
    'tool.exe',
  ]);
  for (const f of m.files) {
    // 消费侧算法：直接对文件字节重算，不信任清单自己的函数
    const want = crypto.createHash('sha256').update(fs.readFileSync(path.join(from, f.path))).digest('hex');
    assert.equal(f.sha256, want, `${f.path} 的 sha256 必须等于字节级复算`);
    assert.match(f.sha256, /^[a-f0-9]{64}$/, '64 位小写十六进制');
    assert.equal(f.bytes, fs.statSync(path.join(from, f.path)).size);
  }
});

test('buildManifest：路径统一 posix（Windows 上不得出现反斜杠）', () => {
  const from = mkCandidate();
  const m = cm.buildManifest({ fromAbs: from, version: '9.9.9' });
  assert.ok(m.files.some((f) => f.path === 'nested/data.bin'));
  for (const f of m.files) assert.ok(!f.path.includes('\\'), `${f.path} 含反斜杠`);
});

test('directoryDigest：可按同一算法对 files 复算出相同值（防只在本函数里自洽）', () => {
  const from = mkCandidate();
  const m = cm.buildManifest({ fromAbs: from, version: '9.9.9' });

  // 测试侧独立实现文件头声明的算法：path 升序、`path sha256` 行、\n 连接、整体 sha256。
  const recomputed = crypto
    .createHash('sha256')
    .update(
      [...m.files]
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
        .map((f) => `${f.path} ${f.sha256}`)
        .join('\n')
    )
    .digest('hex');
  assert.equal(recomputed, m.directoryDigest);
});

test('directoryDigest：同样输入永远盖出同样的章（不掺时间戳）', () => {
  const from = mkCandidate();
  const a = cm.buildManifest({ fromAbs: from, version: '9.9.9' });
  const b = cm.buildManifest({ fromAbs: from, version: '9.9.9' });
  assert.equal(a.directoryDigest, b.directoryDigest);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('executable 标记：.exe 为真、其余为假，且不出现第二份摘要字段', () => {
  const from = mkCandidate();
  const m = cm.buildManifest({ fromAbs: from, version: '9.9.9' });
  const byPath = new Map(m.files.map((f) => [f.path, f]));
  assert.equal(byPath.get('tool.exe').executable, true);
  assert.equal(byPath.get('nested/data.bin').executable, false);
  // 每个条目只允许 path/sha256/bytes/executable 四个键 —— 不给同一字节登记两份摘要
  for (const f of m.files) {
    assert.deepStrictEqual(Object.keys(f).sort(), ['bytes', 'executable', 'path', 'sha256']);
  }
});

// ── 反向验证：改一个字节，判定必须真的翻 ────────────────────────────────────

test('反向：改一个字节 ⇒ directoryDigest 变、verifyManifest 报 CHANGED', () => {
  const from = mkCandidate();
  const before = cm.buildManifest({ fromAbs: from, version: '9.9.9' });
  assert.equal(cm.verifyManifest(before, ROOT).status, 'ok');

  fs.writeFileSync(path.join(from, 'khy_os-9.9.9.tar.gz'), 'SDIST-PAYLOAD-TAMPERED');
  const after = cm.buildManifest({ fromAbs: from, version: '9.9.9' });
  assert.notEqual(after.directoryDigest, before.directoryDigest, '一个字节之差必须改变目录摘要');

  const result = cm.verifyManifest(before, ROOT);
  assert.equal(result.status, 'mismatch');
  assert.deepStrictEqual(
    result.diffs.map((d) => d.kind),
    ['CHANGED'],
    '只应报这一处差异'
  );
  assert.equal(result.diffs[0].path, 'khy_os-9.9.9.tar.gz');
});

test('反向：删一个文件 ⇒ MISSING；多一个文件 ⇒ UNEXPECTED', () => {
  const from = mkCandidate();
  const m = cm.buildManifest({ fromAbs: from, version: '9.9.9' });

  fs.rmSync(path.join(from, 'nested', 'data.bin'));
  fs.writeFileSync(path.join(from, 'smuggled.txt'), 'EXTRA');
  const result = cm.verifyManifest(m, ROOT);
  assert.equal(result.status, 'mismatch');
  assert.deepStrictEqual(
    result.diffs.map((d) => d.kind).sort(),
    ['MISSING', 'UNEXPECTED']
  );
});

test('候选根整个消失 ⇒ skip（没找到可校验的东西），绝不判 ok', () => {
  const from = mkCandidate();
  const m = cm.buildManifest({ fromAbs: from, version: '9.9.9' });
  fs.rmSync(from, { recursive: true, force: true });
  assert.equal(cm.verifyManifest(m, ROOT).status, 'skip');
});

// ── CLI 退出码语义（0 / 1 / 2 / 78）────────────────────────────────────────

test('CLI：生成 → 校验 → 改一个字节后校验翻 1；缺候选根/缺清单为 78；坏版本号为 2', () => {
  const from = mkCandidate();
  const out = mkOutDir();

  const gen = spawnCli(['--from', from, '--out', out, '--version', '9.9.9']);
  assert.equal(gen.status, 0, `生成应 exit 0，实际 ${gen.status}\n${gen.stdout}${gen.stderr}`);
  assert.ok(fs.existsSync(path.join(out, '9.9.9', 'manifest.json')), '清单落 <out>/<version>/manifest.json');

  const verify = spawnCli(['--from', from, '--out', out, '--version', '9.9.9', '--verify']);
  assert.equal(verify.status, 0, `完好清单应 exit 0，实际 ${verify.status}`);

  fs.writeFileSync(path.join(from, 'tool.exe'), 'MZ-binary-tampered');
  const broken = spawnCli(['--from', from, '--out', out, '--version', '9.9.9', '--verify']);
  assert.equal(broken.status, 1, `改一个字节后应 exit 1，实际 ${broken.status}`);
  assert.match(broken.stderr, /CHANGED tool\.exe/);

  const noSource = spawnCli(['--from', path.join(from, 'gone'), '--out', out, '--version', '9.9.9']);
  assert.equal(noSource.status, 78, '候选根不存在应 exit 78（SKIP 不是 PASS）');

  const noManifest = spawnCli(['--from', from, '--out', mkOutDir(), '--version', '9.9.9', '--verify']);
  assert.equal(noManifest.status, 78, '清单不存在应 exit 78');

  const badVersion = spawnCli(['--from', from, '--out', out, '--version', 'not-a-version']);
  assert.equal(badVersion.status, 2, '非法版本号应 exit 2');

  // 清单存在但不可用(JSON 坏 / 缺 source)是「不能当依据」，不是「没验证」⇒ exit 2
  const corrupt = path.join(mkOutDir(), '9.9.9');
  fs.mkdirSync(corrupt, { recursive: true });
  fs.writeFileSync(path.join(corrupt, 'manifest.json'), '{ not json');
  const badJson = spawnCli(['--out', path.dirname(corrupt), '--version', '9.9.9', '--verify']);
  assert.equal(badJson.status, 2, `坏 JSON 应 exit 2，实际 ${badJson.status}`);
  fs.writeFileSync(path.join(corrupt, 'manifest.json'), JSON.stringify({ format: 'khy-candidate-manifest' }));
  const incomplete = spawnCli(['--out', path.dirname(corrupt), '--version', '9.9.9', '--verify']);
  assert.equal(incomplete.status, 2, `缺 source/files 应 exit 2，实际 ${incomplete.status}`);
});

test('CLI：不传 --version 时版本取自 pyproject 真源（不硬编码）', () => {
  const from = mkCandidate();
  const out = mkOutDir();
  const r = spawnCli(['--from', from, '--out', out]);
  assert.equal(r.status, 0, `应 exit 0，实际 ${r.status}\n${r.stdout}${r.stderr}`);
  const want = readPyprojectVersion();
  assert.ok(want, 'pyproject 真源必须读得到版本');
  assert.ok(fs.existsSync(path.join(out, want, 'manifest.json')), `清单版本目录应为 ${want}`);
});
