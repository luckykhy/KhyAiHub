'use strict';

/**
 * envRepair — SAFE create-missing-only self-repair registry (node:test, 确定性).
 *
 * Locks the SAFETY CONTRACT, not absolute machine state: repairs are
 * create-missing-only, idempotent, fail-soft, and NON-DESTRUCTIVE on corruption
 * (a path of the wrong type is never deleted). Uses a synthetic HOME (temp dir +
 * os.homedir monkeypatch) so tests never touch the real ~/.khy.
 *
 * [T-059 批43] 收尾漏网面：本文件此前有 5 个用例（两个 runRepairs 形状/子门用例、
 *   _REPAIRS 直调用例、注册表追加用例、聚合器隔离用例）**没包** withSyntheticHome
 *   —— _repairConfigHome 经 getDataHome() 解析真实数据家，非便携环境下
 *   _pinDataHome → _writePointer 会写用户真实 ~/.khy/.location.json（批42 审计
 *   漏网实证面；且本文件挂在根 package.json 的裸 node --test 入口
 *   test:maintainer:env-optimize 上，不经任何钉选）。本批把全部 runRepairs /
 *   _repairConfigHome 调用包进合成 HOME，断言逐条核对不变（它们只校验返回形状、
 *   长度差与不抛，与解析落点无关）。
 *
 * [T-061 批44] 配置目录用例三形态重写（修复存量红：原 :89/:110 两个用例在任何
 *   机器形态下至少红一条）。根因（诊断证据链全文见 envRepair.js 内
 *   _repairConfigHome 的 REACHABILITY 注释与 dataHome.js getDataHome 不变式注记）：
 *   getDataHome() 每个分支都在返回前 _ensureDir 建目录，「全新缺失」态在解析完成
 *   的瞬间即消失。原用例让 _repairConfigHome 经 getDataHome 解析后，再去找
 *   「缺失/被文件占用」的 <home>/.khy —— 看到的永远是健康目录：单盘非便携机器上
 *   由 _pinDataHome 现建、多盘机器上解析逃到非系统盘、本便携仓库上（根 .portable
 *   marker 存在 → 1.5 分支）落到真实 <root>/works/data/khy → r1/r 恒 null。
 *   另有一层跨用例串味：withSyntheticHome 不重置 dataHome 的模块级缓存，前一用例
 *   的 _cached 会跨用例存活（指向已删临时目录时，连「健康 → null」用例都会误判
 *   changed:true）。
 *   修法（产品代码零行为变化，只重写测试前提与 harness）：
 *     ① 两个 harness 都在前后调用 dataHome._resetStorageCaches()，每例从零解析；
 *     ② 新增 withPinnedDataHome：经 KHY_DATA_HOME override（getDataHome 的第一
 *         优先级分支，先于便携/指针/盘选判断）钉住解析落点 —— 机器形态无关，且
 *         不读不写指针、不碰真实 ~/.khy（与批43 dataHome.baseHome.test.js 同款
 *         钉选范式）；
 *     ③ 按可达性真相把配置目录用例拆成三种形态，各自锁死语义（见各用例注释）。
 */

const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const repair = require('../../src/services/envRepair');
const dataHome = require('../../src/utils/dataHome');

// Run `fn` with os.homedir() pointing at a throwaway temp dir; always restores.
// [T-059 批43] 同时摘掉 KHY_DATA_HOME / KHY_PROJECT_DATA_HOME（finally 还原）：
// 本文件挂在根 package.json 的 test:maintainer:env-optimize 入口，批43 给该入口
// 补了 --require tests/nodeTestEnvPin.cjs 全局预置钉选；不摘这两个键的话
// getDataHome() 会走 override 分支直接返回钉选目录，os.homedir 猴子补丁被绕过、
// 合成 HOME 语义失效（:56-88 既有用例的 <home>/.khy 断言会先红）。摘掉后解析
// 照旧走 os.homedir()（本文件既定范式），指针/数据家写入全部落在临时目录。
// 只摘数据家两键：.env 侧本文件不写，无需碰 KHY_ENV_FILE/KHY_ENV_SYNC_ROOT。
// [T-061 批44] 前后补 dataHome._resetStorageCaches()：_cached 等是模块级单例，
// 不重置则前一用例的解析结果跨用例存活（曾让「健康 → null」用例误判 changed:true
// 的缓存串味面），重置后每例都从零解析，与 dataHomePointer.test.js 的既定范式一致。
function withSyntheticHome(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khyhome-'));
  const orig = os.homedir;
  const DATA_HOME_KEYS = ['KHY_DATA_HOME', 'KHY_PROJECT_DATA_HOME'];
  const savedDataHome = {};
  for (const k of DATA_HOME_KEYS) savedDataHome[k] = process.env[k];
  for (const k of DATA_HOME_KEYS) delete process.env[k];
  os.homedir = () => tmp;
  dataHome._resetStorageCaches();
  try {
    return fn(tmp);
  } finally {
    dataHome._resetStorageCaches();
    os.homedir = orig;
    for (const k of DATA_HOME_KEYS) {
      if (savedDataHome[k] === undefined) delete process.env[k];
      else process.env[k] = savedDataHome[k];
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// [T-061 批44] KHY_DATA_HOME override 钉住解析落点（机器形态无关 harness）。
// getDataHome() 的第一优先级分支（dataHome.js 文件内 override 判断，先于便携 /
// 指针 / established-wins / 盘选各分支）直接返回钉选值 —— 便携仓库、多盘/单盘
// 非便携下解析落点完全一致，且不经指针读写、不写 ~/.khy/.location.json、不盘选
// 建目录到非系统盘。这正是批43 dataHome.baseHome.test.js 采用的同款钉选范式
// （「走 override 分支直接返临时家，不读指针、不盘选、不写指针」）。
// 前后 _resetStorageCaches()：保证本用例的解析从零开始，且结束时不留指向已删
// 临时目录的 _cached 污染后续用例。
function withPinnedDataHome(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khyhome-pin-'));
  const home = path.join(tmp, 'data-home');
  const saved = process.env.KHY_DATA_HOME;
  process.env.KHY_DATA_HOME = home;
  dataHome._resetStorageCaches();
  try {
    return fn(tmp, home);
  } finally {
    dataHome._resetStorageCaches();
    if (saved === undefined) delete process.env.KHY_DATA_HOME;
    else process.env.KHY_DATA_HOME = saved;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test('runRepairs: 返回数组,每项形状 {key,label,ok,changed,detail}', () => {
  // [T-059 批43] runRepairs → _repairConfigHome → getDataHome()：不包合成 HOME
  // 时解析落真实数据家（非便携环境下 _pinDataHome 写 ~/.khy/.location.json，
  // 批42 漏网实证面）。断言只校验返回形状，与解析落点无关，包进去语义不变。
  process.env.KHY_ENV_OPTIMIZE_REPAIR = 'true';
  withSyntheticHome(() => {
    const out = repair.runRepairs();
    assert.ok(Array.isArray(out));
    for (const r of out) {
      assert.strictEqual(typeof r.key, 'string');
      assert.strictEqual(typeof r.label, 'string');
      assert.strictEqual(typeof r.ok, 'boolean');
      assert.strictEqual(typeof r.changed, 'boolean');
      assert.strictEqual(typeof r.detail, 'string');
    }
  });
});

test('runRepairs: 子门 KHY_ENV_OPTIMIZE_REPAIR=false → 恒空数组(检测-only)', () => {
  const prev = process.env.KHY_ENV_OPTIMIZE_REPAIR;
  try {
    process.env.KHY_ENV_OPTIMIZE_REPAIR = 'false';
    // [T-059 批43] 子门关时 runRepairs 恒返 []、不触达任何修复（无 FS 路径）；
    // 包合成 HOME 只为与其余 runRepairs 用例保持同一隔离姿态，语义不变。
    withSyntheticHome(() => {
      assert.deepStrictEqual(repair.runRepairs(), []);
    });
  } finally {
    process.env.KHY_ENV_OPTIMIZE_REPAIR = prev;
  }
});

// ── 配置目录修复：三种形态（T-061 批44）───────────────────────────────────────
// 原 :89「缺失 → 创建 changed:true」的前提（全新 ~/.khy 在修复调用时仍缺失）在
// 现行解析器下不成立：getDataHome() 解析即建目录，修复层看到的永远是健康态。
// 拆成可达性真相上的三形态，全部经 override 钉住落点，机器形态无关：

test('配置目录修复·形态A:全新缺失 → 解析器抢先创建,修复恒 null(哨兵形态)', () => {
  withPinnedDataHome((_tmp, home) => {
    // 全新机器：钉住的解析落点尚不存在（本形态的全部前提）。
    assert.strictEqual(fs.existsSync(home), false);
    // 修复层经 getDataHome() 解析 —— 解析器 override 分支在返回前 _ensureDir
    // 把目录建好。断言锁死这个腐坏不再复发：修复返回 null（无事可做），且目录
    // 确实存在——但创建者是解析器，不是修复层。
    const r1 = repair._repairConfigHome();
    assert.strictEqual(r1, null);
    assert.strictEqual(fs.statSync(home).isDirectory(), true);
    // idempotent — already healthy → null, no churn
    assert.strictEqual(repair._repairConfigHome(), null);
  });
});

test('配置目录修复·形态B:解析后被人删(唯一可达的缺失态) → 创建 changed:true,再跑幂等 null', () => {
  withPinnedDataHome((_tmp, home) => {
    // 先解析一次：_cached 钉住 home 且解析器已建好目录（正常首次解析）。
    assert.strictEqual(dataHome.getDataHome(), home);
    assert.strictEqual(fs.statSync(home).isDirectory(), true);
    // 再模拟「目录在同一进程生命周期内被外部删除」（长生命周期进程中唯一能让
    // 修复层看到「缺失」的路径：_cached 命中不再 ensure，缺失态得以存活）。
    fs.rmSync(home, { recursive: true, force: true });
    assert.strictEqual(fs.existsSync(home), false);
    // 修复层履行 create-missing-only：创建并如实报告 changed:true。
    const r1 = repair._repairConfigHome();
    assert.ok(r1 && r1.ok === true && r1.changed === true);
    assert.match(r1.detail, /已创建缺失的配置目录/);
    assert.strictEqual(fs.statSync(home).isDirectory(), true);
    // idempotent — already healthy → null, no churn
    const r2 = repair._repairConfigHome();
    assert.strictEqual(r2, null);
  });
});

test('配置目录修复·形态C:路径被文件占用(损坏)→ 拒绝删除,ok:false 交人工', () => {
  withPinnedDataHome((_tmp, home) => {
    fs.writeFileSync(home, 'i am a file, not a directory');
    // 解析落点被文件占用时，getDataHome 的 _ensureDir 静默失败（EEXIST 被吞）
    // 并原样返回该路径 —— 损坏态对修复层可见（这是该分支唯一活的入口）。
    assert.strictEqual(dataHome.getDataHome(), home);
    const r = repair._repairConfigHome();
    assert.ok(r && r.ok === false && r.changed === false);
    assert.match(r.detail, /需人工处理/);
    // NON-DESTRUCTIVE: the user's file must still be there.
    assert.strictEqual(fs.existsSync(home), true);
    assert.strictEqual(fs.readFileSync(home, 'utf8'), 'i am a file, not a directory');
  });
});

test('配置目录修复:已存在健康目录 → null(不动)', () => {
  // [T-061 批44] 原版经合成 HOME + mkdir <home>/.khy 构造健康态，但解析落点
  // 随机器形态漂移（便携仓库上根本不看 <home>/.khy），「不动」结论曾靠缓存串味
  // 碰对。改经 override 钉住落点：mkdir 钉选家 → 修复恒 null，语义逐字不变。
  withPinnedDataHome((_tmp, home) => {
    fs.mkdirSync(home, { recursive: true });
    assert.strictEqual(repair._repairConfigHome(), null);
  });
});

test('每个注册修复都不抛,且遵守 create-missing-only 契约(健康 → null)', () => {
  process.env.KHY_ENV_OPTIMIZE_REPAIR = 'true';
  // [T-059 批43] r.run() 直调各修复（含 _repairConfigHome → getDataHome），
  // 与 runRepairs 同一污染面，一并包进合成 HOME；断言只有 doesNotThrow，不变。
  withSyntheticHome(() => {
    for (const r of repair._REPAIRS) {
      assert.strictEqual(typeof r.key, 'string');
      assert.strictEqual(typeof r.run, 'function');
      assert.doesNotThrow(() => { r.run(); });
    }
  });
});

test('_REPAIRS 是可扩展注册表:追加一条即被 runRepairs 纳入', () => {
  process.env.KHY_ENV_OPTIMIZE_REPAIR = 'true';
  // [T-059 批43] before/after 两次 runRepairs 都经 getDataHome，包进同一段合成
  // HOME（before 在块内取，与 after 同一解析截面）；断言只比长度与注入项，不变。
  withSyntheticHome(() => {
    const before = repair.runRepairs().length;
    repair._REPAIRS.push({ key: 'synthetic-repair', label: '测试项', run: () => ({ ok: true, changed: true, detail: '合成修复' }) });
    try {
      const after = repair.runRepairs();
      assert.strictEqual(after.length, before + 1);
      const injected = after.find((r) => r.key === 'synthetic-repair');
      assert.ok(injected);
      assert.strictEqual(injected.changed, true);
      assert.strictEqual(injected.detail, '合成修复');
    } finally {
      repair._REPAIRS.pop(); // 复原,避免污染后续测试
    }
  });
});

test('聚合器隔离抛异常的修复,不中断整轮', () => {
  process.env.KHY_ENV_OPTIMIZE_REPAIR = 'true';
  // [T-059 批43] 两次 runRepairs 都经 getDataHome，包进合成 HOME；断言不变。
  withSyntheticHome(() => {
    repair._REPAIRS.push({ key: 'throwing', label: '抛异常项', run: () => { throw new Error('boom'); } });
    try {
      assert.doesNotThrow(() => repair.runRepairs());
      // the throwing repair contributes nothing, but does not abort the sweep
      const out = repair.runRepairs();
      assert.ok(Array.isArray(out));
      assert.ok(out.find((r) => r.key === 'throwing'), undefined);
    } finally {
      repair._REPAIRS.pop();
    }
  });
});

test('平台差异:config-home 修复排除沙盒系统(ios/harmonyos)', () => {
  // On sandboxed mobile-class platforms the app cannot freely create dotdirs in
  // HOME, so create-missing repairs are scoped away from ios/harmonyos.
  const cfg = repair._REPAIRS.find((r) => r.key === 'config-home');
  assert.ok(cfg, 'config-home 修复应存在');
  assert.ok(Array.isArray(cfg.platforms), 'config-home 应带 platforms 白名单');
  assert.ok(!cfg.platforms.includes('ios'), 'iOS(沙盒)不应在 config-home 白名单内');
  assert.ok(!cfg.platforms.includes('harmonyos'), 'HarmonyOS(沙盒)不应在 config-home 白名单内');
  assert.ok(cfg.platforms.includes('linux'), 'Linux 应在 config-home 白名单内');
});

test('平台差异:runRepairs 按 KHY_OS_PROFILE=ios 跳过 config-home', () => {
  process.env.KHY_ENV_OPTIMIZE_REPAIR = 'true';
  const prevPin = process.env.KHY_OS_PROFILE;
  process.env.KHY_OS_PROFILE = 'ios';
  const osProfileService = require('../../src/services/osProfileService');
  osProfileService.resetCache();
  try {
    withSyntheticHome(() => {
      const out = repair.runRepairs();
      assert.ok(!out.some((r) => r.key === 'config-home'), 'iOS 下不应执行 config-home 修复');
    });
  } finally {
    if (prevPin === undefined) delete process.env.KHY_OS_PROFILE;
    else process.env.KHY_OS_PROFILE = prevPin;
    osProfileService.resetCache();
  }
});
