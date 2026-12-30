'use strict';

/**
 * dataHome pinned-pointer resolution — the [Eco-Arch-Unresolved] red line.
 *
 * getDataHome() uses the real fs/os.homedir() (not DI), so we steer it via env
 * (KHY_LOCATION_FILE, KHY_DATA_HOME, KHY_OS_ROOT) and real temp dirs, asserting
 * the contracts that protect live data:
 *   - a pinned pointer is honored only while its target exists,
 *   - a MISSING pinned target → loud fallback that does NOT rewrite the pointer
 *     and does NOT auto-pick another drive (re-attach restores; no divergent home),
 *   - an established (non-empty) home is pinned in place, never relocated,
 *   - pointer write/read round-trips and merges.
 *
 * Runs under jest or `node --test` via the shim (no jest binary in this checkout).
 *
 * ── [T-063 批45] 便携形态错配修法 ────────────────────────────────────────────
 * 病灶（批44 登记）：本机仓库根带 `.portable` marker ⇒ isPortableDeployment()
 * 为真 ⇒ _writePointer 整体 no-op（dataHome.js 的**设计行为**：便携版数据家恒
 * 为便携根下的项目数据家、自描述随包迁移，不在系统盘留 ~/.khy 面包屑）。于是
 * 本文件所有「先 _writePointer、再断言 round-trip / pin-and-honor」的用例在
 * 便携形态下必挂（_readPointer 恒 null、getDataHome 走便携分支不认指针）。
 * 判定：这是**测试形态错配**，不是产品腐坏——指针契约在非便携形态下完好，便携
 * no-op 是设计内的真行为。修法（与批43 dataHome.baseHome.test.js 同物种同纪律）：
 *   ① beforeEach 把套件钉到**非便携形态**：KHY_OS_ROOT 指到一个全新的无 marker
 *      临时根（isPortableDeployment 的 marker 探测落点就是 getAppRoot()），并删
 *      除 KHY_PORTABLE_ROOT / KHYQUANT_PORTABLE_ROOT——指针读/写/钉位契约全部
 *      可达，断言逐字不动；
 *   ② os.homedir 桩到每用例一个全新合成 HOME：系统盘缺省（~/.khy）两侧同源，
 *      落点全在临时目录，不读不写真实用户家；established-wins 红线改为在合成
 *      HOME 里构造「已建立」现场，确定性地走该分支（不再依赖本机存量状态）；
 *   ③ 新增「便携形态」区块，把设计内的真行为钉成断言（_writePointer no-op 且
 *      不落盘、getDataHome 既不 consult 也不 rewrite 指针、_readPointer 把
 *      `~PORTABLE~/rel` 还原为当前便携根下的真路径）——反映产品事实，不是放宽。
 * afterEach 还原 os.homedir、KHY_OS_ROOT 与整个 process.env（SAVE_KEYS）。
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

const dh = require('../../src/utils/dataHome');

/* ── jest-or-node:test shim ─────────────────────────────────────────────── */
let _describe = global.describe;
let _test = global.test || global.it;
let _expect = global.expect;
let _afterEach = global.afterEach;
let _beforeEach = global.beforeEach;
if (typeof _describe !== 'function' || typeof _expect !== 'function') {
  const assert = require('assert');
  const nt = require('node:test');
  _describe = nt.describe;
  _test = nt.test;
  _afterEach = nt.afterEach;
  _beforeEach = nt.beforeEach;
  _expect = (actual) => ({
    toBe: (e) => assert.strictEqual(actual, e),
    toEqual: (e) => assert.deepStrictEqual(actual, e),
    toContain: (e) => assert.ok(String(actual).includes(e), `expected to contain ${e}`),
    toBeTruthy: () => assert.ok(actual, 'expected truthy'),
    toBeFalsy: () => assert.ok(!actual, 'expected falsy'),
  });
}

const SAVE_KEYS = [
  'KHY_DATA_HOME',
  'KHY_LOCATION_FILE',
  'KHY_OS_ROOT',
  'KHY_PROJECT_DATA_HOME',
  // [T-063] 便携形态区块在用例体内显式钉这两个键，天然后置生效；一并纳入
  // 保存-还原，避免测试值漏进真实进程环境。
  'KHY_PORTABLE_ROOT',
  'KHYQUANT_PORTABLE_ROOT',
];
let saved;
let tmpRoot;
// [T-063] 合成 HOME 与非便携形态锚点（均每用例全新、afterEach 清理）。
let syntheticHome;
let portableSafeRoot;
let _origHomedir;

function freshTmp(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `khy-ptr-${label}-`));
}

_beforeEach(() => {
  saved = {};
  for (const k of SAVE_KEYS) saved[k] = process.env[k];
  for (const k of SAVE_KEYS) delete process.env[k];
  tmpRoot = freshTmp('loc');
  // [T-063] ① 合成 HOME：系统盘缺省 ~/.khy 两侧同源，落点全在临时目录。
  syntheticHome = freshTmp('home');
  _origHomedir = os.homedir;
  os.homedir = () => syntheticHome;
  // [T-063] ② 非便携形态锚点：无 .portable marker 的临时根吃下 KHY_OS_ROOT，
  // isPortableDeployment() 的 marker 探测（getAppRoot()/.portable）随之落空，
  // 指针写/读/钉位契约恢复可达。环境变量先于 _resetStorageCaches 设置，让
  // _cachedAppRoot / _cachedPortable 在新值上重解析。
  portableSafeRoot = freshTmp('osroot');
  process.env.KHY_LOCATION_FILE = path.join(tmpRoot, '.location.json');
  process.env.KHY_OS_ROOT = portableSafeRoot;
  dh._resetStorageCaches();
});

_afterEach(() => {
  for (const k of SAVE_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
  if (_origHomedir) os.homedir = _origHomedir;
  dh._resetStorageCaches();
  for (const d of [tmpRoot, syntheticHome, portableSafeRoot]) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

_describe('dataHome._writePointer / _readPointer', () => {
  _test('round-trips and merges patches without losing prior keys', () => {
    dh._writePointer({ dataHome: '/a/.khy', source: 'system', pinnedReason: 'system-default' });
    dh._writePointer({ projectDataHome: '/a/.khy-project', projectSource: 'system' });
    const ptr = dh._readPointer();
    _expect(ptr.dataHome).toBe('/a/.khy');               // preserved across the 2nd write
    _expect(ptr.projectDataHome).toBe('/a/.khy-project'); // added by the 2nd write
    _expect(ptr.version).toBe(1);
  });

  _test('_readPointer returns null when no pointer file exists', () => {
    _expect(dh._readPointer()).toBe(null);
  });
});

_describe('dataHome._isEstablished', () => {
  _test('true for a dir with real content, false for empty / pointer-only', () => {
    const empty = freshTmp('est-empty');
    const full = freshTmp('est-full');
    const ptrOnly = freshTmp('est-ptr');
    try {
      fs.writeFileSync(path.join(full, 'sessions.db'), 'x');
      fs.writeFileSync(path.join(ptrOnly, '.location.json'), '{}');
      fs.writeFileSync(path.join(ptrOnly, '.location-note-shown'), 'x');
      _expect(dh._isEstablished(empty)).toBeFalsy();
      _expect(dh._isEstablished(full)).toBeTruthy();
      _expect(dh._isEstablished(ptrOnly)).toBeFalsy(); // breadcrumbs don't count as content
      _expect(dh._isEstablished(path.join(empty, 'nope'))).toBeFalsy();
    } finally {
      for (const d of [empty, full, ptrOnly]) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } }
    }
  });
});

_describe('dataHome.getDataHome pointer resolution', () => {
  _test('honors a pinned pointer whose target exists', () => {
    const target = freshTmp('honor');
    try {
      dh._writePointer({ dataHome: target, source: 'migrated', pinnedReason: 'migrate' });
      dh._resetStorageCaches();
      const r = dh.getDataHome();
      _expect(r).toBe(target);
    } finally {
      try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  _test('missing pinned target → falls back WITHOUT rewriting the pointer or auto-picking', () => {
    const ghost = path.join(tmpRoot, 'unplugged-drive', '.khy'); // never created
    dh._writePointer({ dataHome: ghost, source: 'migrated', pinnedReason: 'migrate' });
    dh._resetStorageCaches();

    const systemDefault = path.join(os.homedir(), '.khy');
    const r = dh.getDataHome();
    _expect(r).toBe(systemDefault); // temporary system fallback for this run

    // Red line: the pointer is UNCHANGED — re-attaching the drive restores it.
    const ptr = dh._readPointer();
    _expect(ptr.dataHome).toBe(ghost);
    _expect(ptr.source).toBe('migrated');
  });

  _test('established home is pinned in place and never relocated (red-line regression)', () => {
    const systemDefault = path.join(os.homedir(), '.khy');
    // [T-063] 合成 HOME 下系统缺省家必然崭新：按红线语义构造「已建立」现场
    // （写入真实内容），让 established-wins 分支确定性地可达——原双形态写法
    // 的 if 支依赖「本机 ~/.khy 恰好已有存量」，在隔离套件里永不成立，红线
    // 也就从来没被真正跑到过。构造后断言与原 if 支逐字相同。
    if (!dh._isEstablished(systemDefault)) {
      fs.mkdirSync(systemDefault, { recursive: true });
      fs.writeFileSync(path.join(systemDefault, 'memory.json'), '{}');
    }
    dh._resetStorageCaches();
    const r = dh.getDataHome();
    _expect(r).toBe(systemDefault);
    const ptr = dh._readPointer();
    _expect(ptr.dataHome).toBe(systemDefault);
    _expect(ptr.pinnedReason).toBe('established-wins');
  });

  _test('resolution pins the pointer to whatever it returns (pin-and-honor)', () => {
    dh._resetStorageCaches();
    const r = dh.getDataHome();
    const ptr = dh._readPointer();
    _expect(r).toBeTruthy();
    _expect(ptr.dataHome).toBe(r); // recorded == returned, regardless of drive layout
  });
});

/* ── [T-063] 便携形态真行为（设计内，非腐坏）────────────────────────────────
 * 便携部署下 _writePointer 是整体 no-op（不在系统盘留面包屑），getDataHome 走
 * 便携分支直接返回项目数据家（指针既不 consult 也不 rewrite）；指针**读**方向
 * 不变，`~PORTABLE~/rel` 按当前便携根还原。这三条把「便携形态存量红」的真相
 * 钉住：红不是产品坏了，是旧断言钉错了形态。 */
_describe('portable form — pointer write is a designed no-op (T-063)', () => {
  _test('_writePointer no-ops and writes nothing (portable leaves nothing on C:)', () => {
    const portableRoot = freshTmp('portable-root');
    try {
      process.env.KHY_PORTABLE_ROOT = portableRoot;
      dh._resetStorageCaches();
      _expect(
        dh._writePointer({ dataHome: '/wherever/.khy', source: 'system', pinnedReason: 'system-default' })
      ).toBe(null);
      _expect(fs.existsSync(process.env.KHY_LOCATION_FILE)).toBe(false);
      _expect(dh._readPointer()).toBe(null);
    } finally {
      try { fs.rmSync(portableRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  _test('getDataHome never consults or rewrites the pointer under portable form', () => {
    const portableRoot = freshTmp('portable-root');
    const decoy = freshTmp('portable-decoy');
    try {
      process.env.KHY_PORTABLE_ROOT = portableRoot;
      process.env.KHY_PROJECT_DATA_HOME = path.join(portableRoot, 'project');
      // 预置一枚指向「存在目录」的指针：非便携形态下它会被 honored；便携形态下
      // 数据家恒为项目数据家，指针既不被 consult 也不被 rewrite。
      fs.writeFileSync(
        process.env.KHY_LOCATION_FILE,
        JSON.stringify({ version: 1, dataHome: decoy, source: 'migrated', pinnedReason: 'migrate' })
      );
      dh._resetStorageCaches();
      const r = dh.getDataHome();
      _expect(r).toBe(path.resolve(process.env.KHY_PROJECT_DATA_HOME));
      _expect(r === decoy).toBe(false);
      _expect(process.env.KHY_DATA_HOME).toBe(r); // exported so child processes inherit
      const ptr = dh._readPointer();
      _expect(ptr.dataHome).toBe(decoy);         // read direction unchanged
      _expect(ptr.pinnedReason).toBe('migrate'); // not re-pinned by resolution
    } finally {
      for (const d of [portableRoot, decoy]) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  });

  _test('_readPointer resolves ~PORTABLE~/rel against the current portable root', () => {
    const portableRoot = freshTmp('portable-root');
    try {
      process.env.KHY_PORTABLE_ROOT = portableRoot;
      dh._resetStorageCaches();
      fs.writeFileSync(
        process.env.KHY_LOCATION_FILE,
        JSON.stringify({ version: 1, dataHome: '~PORTABLE~/data/.khy' })
      );
      const ptr = dh._readPointer();
      _expect(ptr.dataHome).toBe(path.join(portableRoot, 'data', '.khy'));
    } finally {
      try { fs.rmSync(portableRoot, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });
});
