/**
 * Unit tests for dataHome ecosystem path ownership.
 *
 * Verifies the additive base (khyos) home resolver:
 *   - getBaseHome() resolves to ~/.khyos by default
 *   - KHYOS_HOME overrides it
 *   - base home stays physically separate from the app data home
 *
 * The base resolver is additive: it must not change the app data home, so a
 * running khyquant install keeps reading/writing its existing data.
 *
 * [T-059 批43] 隔离修法（此前本文件是 jest 侧自败钉选 + 已知红）：
 *   原 beforeEach 无条件 `delete process.env.KHY_DATA_HOME`，把 jest 全局钉选
 *   （jest.taskStoreIsolation.setup.js，每文件重跑）在本文件内作废，随后
 *   getBaseHome()/getDataHome() 直接踩真实用户家：mkdir 真实 ~/.khyos、
 *   解析真实 ~/.khy/.location.json（非便携环境下 established-wins 分支会
 *   _pinDataHome 写指针）。修法两件套，断言逐字不变：
 *     ① os.homedir 桩指每用例一个全新临时目录——「非便携用户家契约」断言的
 *        两侧（os.homedir() 与被测解析）同源，语义完全保持，落点全在临时目录；
 *     ② KHY_DATA_HOME 不删、改指 <合成 HOME>/.khy-app——本文件只在「底座/应用
 *        分离」红线对照里用 getDataHome()，不测它的指针/盘选解析序；走 override
 *        分支直接返临时家，不读指针、不盘选、不写指针。
 *   逃生门语义不受影响：全局钉选在本文件内被显式覆盖正是套件级隔离的既定形态
 *   （nodeTestEnvPin.cjs 头注「套件在文件体/before 里的显式钉选天然后置生效」
 *   的同款纪律），afterEach 还原 os.homedir 与整个 process.env。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

describe('dataHome — ecosystem base/app path isolation', () => {
  const OLD_ENV = { ...process.env };
  // [T-059 批43] 每用例一个全新合成 HOME（os.homedir 桩 + 数据家改指临时）。
  let _syntheticHome = null;
  let _origHomedir = null;

  beforeEach(() => {
    _syntheticHome = fs.mkdtempSync(path.join(os.tmpdir(), 'datahome-basetest-'));
    _origHomedir = os.homedir;
    os.homedir = () => _syntheticHome;
    // These tests assert the non-portable user-home contract. Clear global
    // worker overrides before loading dataHome so each case observes that
    // contract instead of the backend worker's project fixture.
    delete process.env.KHY_PORTABLE_ROOT;
    delete process.env.KHYQUANT_PORTABLE_ROOT;
    delete process.env.KHY_PROJECT_DATA_HOME;
    delete process.env.KHYOS_HOME;
    // [T-059 批43] 不再 delete KHY_DATA_HOME（那会把全局钉选作废、踩真实用户家），
    // 改指临时目录：getDataHome() 走 override 分支直接返回，不读指针、不盘选、
    // 不写 ~/.khy/.location.json。本文件只用 getDataHome() 做分离红线对照，
    // 不测其解析序——断言语义不变。
    process.env.KHY_DATA_HOME = path.join(_syntheticHome, '.khy-app');
  });

  afterEach(() => {
    process.env = { ...OLD_ENV };
    if (_origHomedir) os.homedir = _origHomedir;
    if (_syntheticHome) {
      try {
        fs.rmSync(_syntheticHome, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
    _syntheticHome = null;
    _origHomedir = null;
    jest.resetModules();
  });

  test('getBaseHome() defaults to ~/.khyos', () => {
    delete process.env.KHYOS_HOME;
    process.env.KHY_OS_ROOT = path.join(os.tmpdir(), 'khyos-nonportable-base-root');
    jest.resetModules();
    const d = require('../../src/utils/dataHome');
    expect(d.getBaseHome()).toBe(path.join(os.homedir(), '.khyos'));
  });

  test('KHYOS_HOME overrides the base home', () => {
    process.env.KHYOS_HOME = path.join(os.tmpdir(), 'khyos-base-test');
    jest.resetModules();
    const d = require('../../src/utils/dataHome');
    expect(d.getBaseHome()).toBe(path.resolve(process.env.KHYOS_HOME));
  });

  test('getBaseDataDir() nests under the base home', () => {
    delete process.env.KHYOS_HOME;
    process.env.KHY_OS_ROOT = path.join(os.tmpdir(), 'khyos-nonportable-data-root');
    jest.resetModules();
    const d = require('../../src/utils/dataHome');
    expect(d.getBaseDataDir('data')).toBe(path.join(os.homedir(), '.khyos', 'data'));
  });

  test('base home is physically separate from the app data home (red line)', () => {
    delete process.env.KHYOS_HOME;
    jest.resetModules();
    const d = require('../../src/utils/dataHome');
    const base = d.getBaseHome();
    const app = d.getDataHome();
    expect(base).not.toBe(app);
    expect(base.startsWith(app + path.sep)).toBe(false);
    expect(app.startsWith(base + path.sep)).toBe(false);
  });
});
