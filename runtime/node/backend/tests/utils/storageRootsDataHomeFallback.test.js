'use strict';

/**
 * storageRoots.resolveGeneratedFileDir — system-drive fallback (branch 4)
 * honors KHY_DATA_HOME. [T-062 批45]
 *
 * 治的病：src/utils/storageRoots.js 的系统盘兜底分支曾引用一个**未定义标识符**
 * `bag`（某次 DI 两形认袋重构的残留，旧名已改成 deps）——KHY_DATA_HOME 缺席时
 * 求值即 ReferenceError，且该行不在任何 try 内（下方 try 只包 _ensureDir），
 * 「系统盘默认（never crashes）」兜底整个崩坏。修复把 `bag` 恢复为 deps（最小
 * diff，语义按原注释意图，不发明新契约）。本文件钉住修复后的三态：
 *   ① KHY_DATA_HOME 全缺席（注入 env 与 live process.env 均无）→ 不抛，落
 *      <homedir>/.khy（source: 'system'）；
 *   ② 仅 live process.env 有（调用方未注入任何 env）→ process.env 的值生效
 *      （dataHome 解析出钉位后写回 process.env.KHY_DATA_HOME，靠的就是这条）；
 *   ③ 注入 env 袋里有（嵌套 deps 形）→ 注入值优先于 process.env。
 *
 * 构造说明：分支 4 只有在 1（KHY_OUTPUT_HOME）、2（cwd）、3（非系统盘）全部
 * 落空时可达，因此每态都注入 fsImpl 双仆（win32 盘扫描 existsSync 恒假 ⇒ 分支
 * 3 空名单）、preferCwd:false 与合成 homedir，把解析完全钉死在分支 4；env 隔离
 * （KHY_DATA_HOME / KHY_OUTPUT_HOME 保存-删除-还原）保证不污染真实进程环境
 * （node:test 侧还有 tests/nodeTestEnvPin.cjs 的全局钉选，同样只借不占、原样
 * 还原）。修复前①会以 ReferenceError 红——能走到断言即证明不再抛。
 *
 * 形制与 tests/utils/dataHomePointer.test.js 同款：jest / node:test 双跑垫片。
 * 注意文件含 require('node:test') 字样 ⇒ jest 侧按 jest.config.js 的发现规则
 * 主动跳过本文件，实跑入口是
 * `node --test tests/utils/storageRootsDataHomeFallback.test.js`
 * （或经 --require ./tests/nodeTestEnvPin.cjs 的 test:node 入口）。
 */

const os = require('os');
const path = require('path');

const { resolveGeneratedFileDir } = require('../../src/utils/storageRoots');

/* ── jest-or-node:test shim（同 dataHomePointer.test.js）──────────────────── */
let _describe = global.describe;
let _test = global.test || global.it;
let _expect = global.expect;
let _beforeEach = global.beforeEach;
let _afterEach = global.afterEach;
if (typeof _describe !== 'function' || typeof _expect !== 'function') {
  const assert = require('assert');
  const nt = require('node:test');
  _describe = nt.describe;
  _test = nt.test;
  _beforeEach = nt.beforeEach;
  _afterEach = nt.afterEach;
  _expect = (actual) => ({
    toBe: (e) => assert.strictEqual(actual, e),
    toEqual: (e) => assert.deepStrictEqual(actual, e),
    toContain: (e) => assert.ok(String(actual).includes(e), `expected to contain ${e}`),
    toBeTruthy: () => assert.ok(actual, 'expected truthy'),
    toBeFalsy: () => assert.ok(!actual, 'expected falsy'),
  });
}

// 只借不占：这两个键决定分支 1 是否短路。保存-删除-还原，绝不让测试值漏进
// 真实进程环境（全局钉选自带的值也原样还原）。
const SAVE_KEYS = ['KHY_DATA_HOME', 'KHY_OUTPUT_HOME'];
let saved;

_beforeEach(() => {
  saved = {};
  for (const k of SAVE_KEYS) saved[k] = process.env[k];
  for (const k of SAVE_KEYS) delete process.env[k];
});

_afterEach(() => {
  for (const k of SAVE_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

/**
 * fsImpl 双仆：win32 盘扫描逐字母 existsSync 恒假 ⇒ 分支 3（非系统盘）必然空
 * 名单；mkdirSync 只记账不落盘（分支 4 的 _ensureDir 目标可断言，且绝不往真实
 * 磁盘建目录）。其余方法一律抛——被走到即说明构造漂移，测试应红。
 */
function _makeFsDouble(mkdirLog) {
  return {
    existsSync: () => false,
    mkdirSync: (dir) => {
      mkdirLog.push(dir);
    },
    statSync: () => {
      throw new Error('fs double: statSync not expected on the branch-4 path');
    },
    readdirSync: () => {
      throw new Error('fs double: readdirSync not expected on the branch-4 path');
    },
    statfsSync: () => {
      throw new Error('fs double: statfsSync not expected on the branch-4 path');
    },
    accessSync: () => {
      throw new Error('fs double: accessSync not expected on the branch-4 path');
    },
  };
}

const SYNTHETIC_HOMEDIR = '/home/khy-t062-user';

_describe(
  'storageRoots.resolveGeneratedFileDir — system-drive fallback honors KHY_DATA_HOME (T-062)',
  () => {
    _test('KHY_DATA_HOME absent everywhere → ~/.khy fallback, no throw', () => {
      const mkdirLog = [];
      const result = resolveGeneratedFileDir({
        subdir: 'models',
        preferCwd: false,
        platform: 'win32',
        env: {}, // 注入的空 env 袋 = 「无覆盖」（非「继承宿主」）
        fsImpl: _makeFsDouble(mkdirLog),
        homedir: SYNTHETIC_HOMEDIR,
      });
      _expect(result.source).toBe('system');
      _expect(result.dir).toBe(path.join(SYNTHETIC_HOMEDIR, '.khy', 'models'));
      _expect(mkdirLog).toContain(path.join(SYNTHETIC_HOMEDIR, '.khy', 'models'));
      // 修复前：KHY_DATA_HOME 缺席 ⇒ 求值未定义的 `bag` ⇒ ReferenceError 直接
      // 逃出本函数。走到这条断言即证明兜底分支不再崩。
    });

    _test('only the live process.env has KHY_DATA_HOME → the process value is honored', () => {
      const procHome = path.join(os.tmpdir(), 'khy-t062-process-home');
      process.env.KHY_DATA_HOME = procHome; // beforeEach 已删原值 ⇒ 此刻「仅 process.env 有」
      const mkdirLog = [];
      const result = resolveGeneratedFileDir({
        subdir: 'models',
        preferCwd: false,
        platform: 'win32',
        // 刻意不传 env：未注入任何 env ⇒ 解析器回退 live process.env（dataHome
        // 解析出钉位后写回 process.env.KHY_DATA_HOME，依赖的正是这条路径）。
        fsImpl: _makeFsDouble(mkdirLog),
        homedir: SYNTHETIC_HOMEDIR,
      });
      _expect(result.source).toBe('system');
      _expect(result.dir).toBe(path.join(procHome, 'models'));
      _expect(result.dir === path.join(SYNTHETIC_HOMEDIR, '.khy', 'models')).toBe(false);
      _expect(mkdirLog).toContain(path.join(procHome, 'models'));
    });

    _test('an injected env bag wins over the live process.env (nested deps shape)', () => {
      const procHome = path.join(os.tmpdir(), 'khy-t062-process-home');
      const injectedHome = '/nested/injected/khy-data-home';
      process.env.KHY_DATA_HOME = procHome;
      const mkdirLog = [];
      const result = resolveGeneratedFileDir({
        subdir: 'models',
        preferCwd: false,
        // 嵌套 DI 形（文档契约 opts.deps）：注入 env 袋权威，宿主值不静默生效。
        deps: {
          platform: 'win32',
          env: { KHY_DATA_HOME: injectedHome },
          fsImpl: _makeFsDouble(mkdirLog),
          homedir: SYNTHETIC_HOMEDIR,
        },
      });
      _expect(result.source).toBe('system');
      _expect(result.dir).toBe(path.join(injectedHome, 'models'));
      _expect(result.dir === path.join(procHome, 'models')).toBe(false);
      _expect(mkdirLog).toContain(path.join(injectedHome, 'models'));
    });
  }
);
