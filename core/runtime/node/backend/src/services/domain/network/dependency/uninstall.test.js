'use strict';

/**
 * Co-located tests for uninstall.js — 卸载计划的单一真源。
 *
 * 只锁数据与判定，不执行任何命令：runInstall 在这里一次都不调用，
 * 所以本套件零副作用、零网络。
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { buildUninstallPlan, describeUninstall } = require('./uninstall');
const { DEV_ENV_CATALOG, assertUninstallable } = require('./inventory');

const WIN = { platform: 'win32' };
const DARWIN = { platform: 'darwin' };
const LINUX = { platform: 'linux' };

describe('卸载计划：winget 形状', () => {
  test('win32 用与安装同一个包 ID，并且只在卸载侧加 --silent', () => {
    const plan = buildUninstallPlan('python3', WIN);
    assert.deepStrictEqual(plan.command, [
      'winget',
      'uninstall',
      '--id',
      'Python.Python.3.12',
      '-e',
      '--silent',
    ]);
    assert.equal(plan.packageId, 'Python.Python.3.12');
  });

  test('版本覆盖只换包 ID，其余 token 原样保留', () => {
    const plan = buildUninstallPlan('python3', WIN, { version: '3.10' });
    assert.equal(plan.packageId, 'Python.Python.3.10');
    assert.equal(plan.version, '3.10');
    assert.equal(plan.requiresElevation, true);
    assert.ok(plan.command.includes('--silent'));
  });

  test('registry 原数组不被计划改写', () => {
    buildUninstallPlan('python3', WIN, { version: '3.10' });
    assert.deepStrictEqual(buildUninstallPlan('python3', WIN).command.slice(2, 5), [
      '--id',
      'Python.Python.3.12',
      '-e',
    ]);
  });

  test('全局 npm 包走 npm uninstall -g，没有包 ID', () => {
    const plan = buildUninstallPlan('typescript', WIN);
    assert.deepStrictEqual(plan.command, ['npm', 'uninstall', '-g', 'typescript']);
    assert.equal(plan.packageId, null);
  });
});

describe('共用安装包的联动', () => {
  test('gcc 与 g++ 互相报出联动移除项', () => {
    assert.deepStrictEqual(
      buildUninstallPlan('gcc', WIN).alsoRemoves.map((x) => x.depId),
      ['gpp']
    );
    assert.deepStrictEqual(
      buildUninstallPlan('gpp', WIN).alsoRemoves.map((x) => x.depId),
      ['gcc']
    );
  });

  test('不共用包的条目没有联动项', () => {
    assert.deepStrictEqual(buildUninstallPlan('openjdk', WIN).alsoRemoves, []);
    assert.deepStrictEqual(buildUninstallPlan('typescript', WIN).alsoRemoves, []);
  });
});

describe('平台缺省不得回退到 apt', () => {
  test('darwin 显式 null 判为「系统组件不可卸」', () => {
    const d = describeUninstall('gcc', DARWIN);
    assert.equal(d.ok, false);
    assert.equal(d.code, 'DEV_ENV_NO_UNINSTALL');
    assert.match(d.message, /系统组件/);
    assert.equal(buildUninstallPlan('gcc', DARWIN), null);
  });

  test('darwin 有覆盖的条目走 brew', () => {
    assert.deepStrictEqual(buildUninstallPlan('openjdk', DARWIN).command, [
      'brew',
      'uninstall',
      'openjdk',
    ]);
  });

  test('没有覆盖的平台回退到 curated command', () => {
    assert.deepStrictEqual(buildUninstallPlan('openjdk', LINUX).command, [
      'apt-get',
      'remove',
      '-y',
      'default-jdk',
    ]);
  });

  test('未知依赖给出明确归因，不是「无可用命令」', () => {
    const d = describeUninstall('nope', WIN);
    assert.equal(d.code, 'DEV_ENV_UNKNOWN_DEP');
  });
});

describe('机制闸', () => {
  test('manual 项（脚本安装）不代卸', () => {
    const g = assertUninstallable('moonbit');
    assert.equal(g.ok, false);
    assert.equal(g.code, 'DEV_ENV_MANUAL_ONLY');
  });

  test('informational 项本来就没有可卸的东西', () => {
    const g = assertUninstallable('html');
    assert.equal(g.ok, false);
    assert.equal(g.code, 'DEV_ENV_NOT_APPLICABLE');
  });

  test('未知依赖被拒', () => {
    assert.equal(assertUninstallable('nope').code, 'DEV_ENV_UNKNOWN_DEP');
  });

  test('可安装项放行', () => {
    assert.equal(assertUninstallable('openjdk').ok, true);
  });
});

describe('棘轮：目录里每个可安装项都必须有卸载计划', () => {
  // 新增工具链只登记 install 不登记 uninstall 时，这条会红——
  // 页面上的「卸载」按钮才不会在某一行凭空消失。
  test('installable 条目在 win32 上都能构建卸载计划', () => {
    const missing = DEV_ENV_CATALOG.filter((e) => e.kind === 'installable')
      .filter((e) => !buildUninstallPlan(e.depId, WIN))
      .map((e) => e.depId);
    assert.deepStrictEqual(missing, []);
  });
});
