'use strict';

// check-delivery-size.js 的契约回归（全部用沙箱假树，不碰真仓库）。
//
// 为什么要有这条守卫：仓库此前**没有任何一道门**管「用户到底下载了多大一坨」。
// 桌面端 Electron 基座 321.5 MB、monaco 94.2 MB 都不在任何预算线内 —— 仓库瘦了
// 用户无感、安装包胖了用户有感。本用例钉住五条判据：
//
//   1. 棘轮：实测 > 锚点 ⇒ 即红并指名渠道（涨了即红，不吃容差）；
//   2. 天花板：实测 > ceiling ⇒ 红；
//   3. 产物没构建（路径不存在 / 空目录）⇒ **无量**，不算违规、也不记 0 字节
//      （0 作锚点会让这条线永久红灯 —— check-repo-size 的 bundleBytes 踩过）；
//   4. 登记表不可用 ⇒ exit 2 明说，**不许静默回落成「全绿」**；
//   5. ceilingBytes: null 必须读成「没设天花板」，而不是 Number(null)===0。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const GUARD = path.join(REPO_ROOT, 'scripts', 'ci', 'check-delivery-size.js');
const MB = 1024 * 1024;

/** 造一个沙箱：把真守卫拷进去，登记表也落在沙箱内。 */
function makeSandbox(channels) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-delivery-size-'));
  const ciDir = path.join(dir, 'scripts', 'ci');
  const regDir = path.join(dir, 'docs', '10_规范', 'registry');
  fs.mkdirSync(ciDir, { recursive: true });
  fs.mkdirSync(regDir, { recursive: true });
  fs.copyFileSync(GUARD, path.join(ciDir, 'check-delivery-size.js'));
  fs.writeFileSync(
    path.join(regDir, 'DELIVERY-SIZE.json'),
    JSON.stringify(
      {
        meta: { version: '1.0.0', updated: '2026-11-28' },
        channels: channels || [],
      },
      null,
      2
    )
  );
  return dir;
}

function put(dir, rel, bytes) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, Buffer.alloc(bytes, 3));
  return abs;
}

function runGuard(dir, args) {
  return spawnSync(process.execPath, [path.join(dir, 'scripts', 'ci', 'check-delivery-size.js'), ...args], {
    encoding: 'utf8',
    cwd: dir,
    timeout: 120000,
  });
}

const CH = (over) => ({
  id: 'web',
  label: 'Web 端',
  artifact: 'dist/',
  measurePaths: ['dist'],
  measureCommand: 'npm run build',
  measuredWhen: '构建之后',
  ratchetBytes: 10 * MB,
  ceilingBytes: null,
  ...over,
});

test('棘轮：实测超过锚点即红，并指名渠道', () => {
  const dir = makeSandbox([CH()]);
  try {
    put(dir, 'dist/a.bin', 13 * MB);
    const res = runGuard(dir, ['--strict']);
    assert.strictEqual(res.status, 1, '超过棘轮锚点必须失败');
    assert.match(res.stdout, /delivery-size-ratchet/);
    assert.match(res.stdout, /Web 端/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('天花板：超过硬天花板即红', () => {
  const dir = makeSandbox([CH({ ceilingBytes: 8 * MB })]);
  try {
    put(dir, 'dist/a.bin', 13 * MB);
    const res = runGuard(dir, ['--strict']);
    assert.strictEqual(res.status, 1, '超过硬天花板必须失败');
    assert.match(res.stdout, /delivery-size-ceiling/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('产物没构建 ⇒ 无量：不红、也不记 0 字节', () => {
  const dir = makeSandbox([CH({ ratchetBytes: null })]);
  try {
    // dist/ 根本不存在
    const res = runGuard(dir, ['--strict']);
    assert.strictEqual(res.status, 0, '产物没构建不该判违规：' + res.stdout);
    assert.match(res.stdout, /未构建/);
    const json = JSON.parse(runGuard(dir, ['--json']).stdout);
    assert.strictEqual(json.measured[0].measured, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('空目录算「未构建」而不是「0 字节」', () => {
  const dir = makeSandbox([CH({ ratchetBytes: null })]);
  try {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true }); // 空壳目录
    const res = runGuard(dir, ['--strict']);
    assert.strictEqual(res.status, 0, '空目录不该判违规：' + res.stdout);
    const json = JSON.parse(runGuard(dir, ['--json']).stdout);
    assert.strictEqual(json.measured[0].measured, false, '空目录必须判为未构建');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ceilingBytes: null 读成「没设天花板」，不是 0', () => {
  const dir = makeSandbox([CH({ ceilingBytes: null, ratchetBytes: null })]);
  try {
    put(dir, 'dist/a.bin', 13 * MB);
    const res = runGuard(dir, ['--strict']);
    assert.strictEqual(res.status, 0, '没设天花板就不该判 ceiling 违规：' + res.stdout);
    assert.ok(!/delivery-size-ceiling/.test(res.stdout), '不得凭空长出一条天花板红线');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('登记表不可用 ⇒ exit 2 明说，不许静默全绿', () => {
  const dir = makeSandbox([CH()]);
  try {
    fs.writeFileSync(path.join(dir, 'docs', '10_规范', 'registry', 'DELIVERY-SIZE.json'), '{ broken');
    const res = runGuard(dir, ['--strict']);
    assert.strictEqual(res.status, 2, '登记表坏掉必须 exit 2，而不是静默绿灯');
    assert.match(res.stderr + res.stdout, /拒绝以空登记表继续/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--update 只降棘轮锚点，且绝不改天花板', () => {
  const dir = makeSandbox([CH({ ceilingBytes: 50 * MB })]);
  try {
    put(dir, 'dist/a.bin', 13 * MB);
    const res = runGuard(dir, ['--update']);
    assert.strictEqual(res.status, 0, '报告态下 --update 不因违规而失败');
    const reg = JSON.parse(
      fs.readFileSync(path.join(dir, 'docs', '10_规范', 'registry', 'DELIVERY-SIZE.json'), 'utf8')
    );
    assert.strictEqual(reg.channels[0].ratchetBytes, 10 * MB, '实测涨了也不许抬高锚点');
    assert.strictEqual(reg.channels[0].ceilingBytes, 50 * MB, '天花板永不被 --update 改动');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
