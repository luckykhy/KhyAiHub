'use strict';

// check-repo-size.js 的契约回归。
//
// 背景（2026-11-25 复盘实测）：磁盘上躺着 **4 份** bundle.mjs、合计 75.08 MB，
// 而守卫原先只读 core/entries/executables/modules 下每个模块那一份（18.72 MB）——
// **少算 4.01 倍**，「发行包悄悄变大 4 倍而门全绿」。同时基线的 bundleBytes 钉在 0，
// 于是那条线**永久红灯**，训练所有人忽略它。
//
// 本用例钉住修好后的四条契约（全部用沙箱假树，不碰真仓库）：
//   1. 总量按**已登记副本**求和，不是只看 canonical 一份；
//   2. 扫到未登记副本 ⇒ size-bundle-copies 记一笔，--strict exit 1；
//   3. bundle 走**硬天花板**（不是「比基线大 10%」的容差——基线是当前实测值，
//      容差比较会让它永远绿）；
//   4. --update 只刷新已登记副本的字节，**绝不顺手登记新副本**——
//      否则跑一次 --update 就把棘轮缴了械。
//
// 顺带钉住 lineModes 的 report 档：该档只打表、永不进 findings。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const GUARD = path.join(REPO_ROOT, 'core', 'scripts', 'ci', 'check-repo-size.js');
const MB = 1024 * 1024;

/** 造一个沙箱：把真守卫拷进去，ROOT 与基线都落在沙箱内。 */
function makeSandbox(locations) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-repo-size-'));
  fs.mkdirSync(path.join(dir, 'core', 'scripts', 'ci'), { recursive: true });
  fs.copyFileSync(GUARD, path.join(dir, 'core', 'scripts', 'ci', 'check-repo-size.js'));
  const baseline = {
    tolerancePct: 10,
    budgets: {
      trackedBytes: 4 * MB,
      workdirBytes: 8 * MB,
      residueCount: 0,
      bundleCeilingBytes: 12 * MB,
      bundleCopiesBudget: 0,
      bundleLocations: locations,
      measuredAt: '2026-11-25',
    },
    lineModes: {
      'size-tracked': 'tolerance',
      'size-workdir': 'report',
      'size-residue': 'hard',
      'size-bundle': 'hard',
      'size-bundle-copies': 'hard',
    },
  };
  fs.writeFileSync(
    path.join(dir, 'core', 'scripts', 'ci', 'repo-size-baseline.json'),
    JSON.stringify(baseline, null, 2)
  );
  return dir;
}

function putBundle(dir, rel, bytes) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.alloc(bytes, 7));
  return abs;
}

function runGuard(dir, args) {
  const res = spawnSync(
    process.execPath,
    [path.join(dir, 'core', 'scripts', 'ci', 'check-repo-size.js'), ...args],
    { encoding: 'utf8', cwd: dir, timeout: 120000 }
  );
  return res;
}

function readBaseline(dir) {
  return JSON.parse(
    fs.readFileSync(path.join(dir, 'core', 'scripts', 'ci', 'repo-size-baseline.json'), 'utf8')
  );
}

test('总量按已登记副本求和：4 份都算，不只 canonical 一份', () => {
  const dir = makeSandbox({
    'core/entries/executables/modules/khy/bundle.mjs': 10 * MB,
    'core/entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs': 10 * MB,
    'core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs': 10 * MB,
    'core/works/ship/npm/bundled/runtime/khy/bundle.mjs': 11 * MB,
  });
  try {
    for (const rel of [
      'core/entries/executables/modules/khy/bundle.mjs',
      'core/entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs',
      'core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs',
      'core/works/ship/npm/bundled/runtime/khy/bundle.mjs',
    ]) putBundle(dir, rel, 10 * MB);

    const res = runGuard(dir, ['--json']);
    assert.strictEqual(res.status, 0, `应通过：${res.stderr}`);
    const out = JSON.parse(res.stdout);
    // 四份全被量到 —— 这正是修好前少算的那部分。
    assert.strictEqual(out.measured.bundleCopies, 4, '四份都应被登记表命中');
    assert.strictEqual(out.measured.bundleBytes, 40 * MB, '总量应是四份之和');
    assert.strictEqual(out.measured.bundleUnregistered, 0);
    assert.deepStrictEqual(
      out.bundles.map((b) => b.rel).sort(),
      [
        'core/entries/executables/modules/khy/bundle.mjs',
        'core/entries/pip/build/lib/khy_platform/bundled/runtime/khy/bundle.mjs',
        'core/runtime/substrate/platform/khy_platform/bundled/runtime/khy/bundle.mjs',
        'core/works/ship/npm/bundled/runtime/khy/bundle.mjs',
      ].sort()
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('未登记副本：记一笔且 --strict 阻断', () => {
  const dir = makeSandbox({ 'core/entries/executables/modules/khy/bundle.mjs': 10 * MB });
  try {
    putBundle(dir, 'core/entries/executables/modules/khy/bundle.mjs', 10 * MB);
    putBundle(dir, 'stray-copy/bundle.mjs', 5 * MB);

    const res = runGuard(dir, ['--strict']);
    assert.strictEqual(res.status, 1, '未登记副本必须让 --strict 失败');
    assert.match(res.stdout, /size-bundle-copies/, '应点名这条线');
    assert.match(res.stdout, /stray-copy\/bundle\.mjs/, '应指出是哪个副本');

    const json = JSON.parse(runGuard(dir, ['--json']).stdout);
    assert.strictEqual(json.measured.bundleUnregistered, 1);
    assert.strictEqual(json.measured.bundleBytes, 10 * MB, '未登记副本不计入总量');
    assert.strictEqual(json.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bundle 走硬天花板：超了即红，不吃容差', () => {
  const dir = makeSandbox({ 'core/entries/executables/modules/khy/bundle.mjs': 10 * MB });
  try {
    // 天花板 12 MB。放到 13 MB：超 8.3%，若走 10% 容差会绿，硬模式必须红。
    putBundle(dir, 'core/entries/executables/modules/khy/bundle.mjs', 13 * MB);
    const res = runGuard(dir, ['--strict']);
    assert.strictEqual(res.status, 1, '超过硬天花板必须失败');
    assert.match(res.stdout, /\[size-bundle\]/);
    assert.match(res.stdout, /13\.0 MB > 12\.0 MB/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--update 刷新已登记字节，但绝不收编未登记副本', () => {
  const dir = makeSandbox({ 'core/entries/executables/modules/khy/bundle.mjs': 10 * MB });
  try {
    putBundle(dir, 'core/entries/executables/modules/khy/bundle.mjs', 13 * MB);
    putBundle(dir, 'stray-copy/bundle.mjs', 5 * MB);

    const res = runGuard(dir, ['--update']);
    assert.strictEqual(res.status, 0, '报告态下 --update 不因违规而失败');
    assert.match(res.stdout, /未被收编/, '必须显式警告没收编');
    assert.match(res.stdout, /stray-copy\/bundle\.mjs/, '警告里应点名是哪个副本');
    assert.match(res.stdout, /人工编辑/, '必须指出收录要人工作废');

    const after = readBaseline(dir);
    assert.strictEqual(
      after.budgets.bundleLocations['core/entries/executables/modules/khy/bundle.mjs'],
      13 * MB,
      '已登记副本的字节应被刷新'
    );
    assert.ok(
      !('stray-copy/bundle.mjs' in after.budgets.bundleLocations),
      '未登记副本绝不能被 --update 顺手登记，否则棘轮被缴械'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('npm 岛暂存残留：只降不升棘轮（基线=现值时绿，涨一个即红）', () => {
  const dir = makeSandbox({});
  try {
    // 在沙箱里造一棵 npm 岛树：desktop/node_modules/@scope/.name-hash
    const island = path.join(dir, 'desktop', 'node_modules', '@esbuild');
    fs.mkdirSync(island, { recursive: true });
    // scope 层的 staging 目录（真实树里 124 个都是这种；顶层那个 `.khy-pty-verify.bundle.mjs`
    // 是文件，走另一分支 —— 判据是「`.`-前缀 + 非保留名 + 非 junction」）
    fs.mkdirSync(path.join(island, '.win32-x64-abc123'), { recursive: true });
    fs.writeFileSync(path.join(island, '.win32-x64-abc123', 'package.json'), '{"name":"@esbuild/win32-x64"}');
    // 正式孪生也放一个，证明判据不靠「有无孪生」而靠「`.`-前缀」
    fs.mkdirSync(path.join(island, 'win32-x64'), { recursive: true });
    fs.writeFileSync(path.join(island, 'win32-x64', 'package.json'), '{"name":"@esbuild/win32-x64"}');

    // 基线 = 当前实测值 ⇒ 只降不升棘轮此刻必须绿（这正是 bundleBytes:0 踩过的坑：
    // 拿 0 当基线会让一条本来正确的线永久红灯）。
    const b0 = readBaseline(dir);
    b0.budgets.residueCountIsland = 1;
    fs.writeFileSync(path.join(dir, 'core', 'scripts', 'ci', 'repo-size-baseline.json'), JSON.stringify(b0, null, 2));
    const green = runGuard(dir, ['--strict']);
    assert.strictEqual(green.status, 0, '基线等于实测值时不得假红：' + green.stdout);

    // 再塞一个 `.`-前缀**包目录** ⇒ 计数涨到 2 ⇒ 必须红
    // （必须是包目录：判据要求内含 package.json，否则 .cache 之类的运行时缓存会被误算）
    fs.mkdirSync(path.join(island, '.another-hash'), { recursive: true });
    fs.writeFileSync(path.join(island, '.another-hash', 'package.json'), '{"name":"@esbuild/another","version":"1.0.0"}');
    fs.writeFileSync(path.join(island, '.another-hash', 'index.js'), 'y');
    const red = runGuard(dir, ['--strict']);
    assert.strictEqual(red.status, 1, '残留变多必须让 --strict 失败');
    assert.match(red.stdout, /size-residue-island/);

    // --update 后基线跟上，重新变绿（人显式降/升基线的通道）
    const up = runGuard(dir, ['--update']);
    assert.strictEqual(up.status, 0);
    assert.strictEqual(readBaseline(dir).budgets.residueCountIsland, 2);
    assert.strictEqual(runGuard(dir, ['--strict']).status, 0, '更新基线后应恢复绿');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('基线带 BOM 不得静默解除武装（必须显式失败，而不是回落到空基线）', () => {
  // 实测踩过：PowerShell 5.1 的 `Set-Content -Encoding utf8` 会静默给 json 加 BOM，
  // 而 node 的 JSON.parse 不接受 U+FEFF。原实现用 try/catch 把它吞成「空基线」，
  // 后果是每一条预算线都读不到基线、永远不可能变红 —— 一道看起来全绿的门
  // 其实被解除了武装。修好后的契约：要么正常解析，要么 exit 2 明说，不许静默绿灯。
  const dir = makeSandbox({});
  try {
    const baselinePath = path.join(dir, 'core', 'scripts', 'ci', 'repo-size-baseline.json');
    const raw = fs.readFileSync(baselinePath);
    fs.writeFileSync(baselinePath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), raw]));

    // 带 BOM：现在必须能正常剥掉并继续（而不是崩）
    const ok = runGuard(dir, ['--json']);
    assert.strictEqual(ok.status, 0, '剥 BOM 后应正常工作：' + ok.stderr);
    const parsed = JSON.parse(ok.stdout);
    assert.ok(parsed.measured, '应产出 measured');

    // 基线彻底坏掉（不是 BOM，是内容坏）：必须 exit 2 明说，不许静默回落空基线
    fs.writeFileSync(baselinePath, '{ this is not json');
    const bad = runGuard(dir, ['--json']);
    assert.strictEqual(bad.status, 2, '基线不可用必须 exit 2，而不是静默绿灯');
    assert.match(bad.stderr + bad.stdout, /基线文件不可用/);
    assert.match(bad.stderr + bad.stdout, /拒绝以空基线继续/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('report 档只打表不进 findings；旧基线缺键不误报', () => {
  // workdir 故意远超基线，但 lineModes 是 report ⇒ 不得进 findings。
  const dir = makeSandbox({});
  try {
    // 模拟「这次改动之前」的基线：没有 bundleCopiesBudget 这个键。
    // 此时即使扫到未登记副本，也该线无量、不得误报成违规。
    const baselinePath = path.join(dir, 'core', 'scripts', 'ci', 'repo-size-baseline.json');
    const old = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    delete old.budgets.bundleCopiesBudget;
    fs.writeFileSync(baselinePath, JSON.stringify(old, null, 2));

    putBundle(dir, 'core/entries/executables/modules/khy/bundle.mjs', 3 * MB);
    const out = JSON.parse(runGuard(dir, ['--json']).stdout);

    const workdir = out.checks.find((c) => c.id === 'size-workdir');
    assert.strictEqual(workdir.mode, 'report');
    assert.strictEqual(workdir.over, false, 'report 档永不判超');

    const copies = out.checks.find((c) => c.id === 'size-bundle-copies');
    assert.strictEqual(copies.base, null, '旧基线缺键 ⇒ 该线无量');
    assert.strictEqual(copies.over, false, '无量不得误报成违规');
    assert.strictEqual(out.measured.bundleUnregistered, 1, '副本确实未登记');

    assert.ok(
      !out.findings.some((f) => f.id === 'size-workdir'),
      'report 档不得进 findings'
    );
    assert.ok(
      !out.findings.some((f) => f.id === 'size-bundle-copies'),
      '缺键的线不得进 findings'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('现行与旧版数据家都从项目体积中排除', () => {
  const dir = makeSandbox({});
  try {
    for (const rel of ['works/data/khy/T4-transient/probe.bin', 'core/works/data/khy/T4-transient/probe.bin']) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, Buffer.alloc(2 * MB, 3));
    }
    const out = JSON.parse(runGuard(dir, ['--json']).stdout);
    assert.strictEqual(out.measured.dataHomeBytes, 4 * MB);
    assert.strictEqual(out.measured.projectBytes, out.measured.workdirBytes - out.measured.dataHomeBytes);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
