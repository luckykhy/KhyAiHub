'use strict';

// phone-collect 落点：经数据家解析，不再锚 process.cwd()。
//
// 背景：phone.js 原有三处 `path.join(process.cwd(),'works','data','khy','phone-collect',…)`。
// 它们拼的是 works/data/khy 而不是 .khy，所以 check-data-layout 的 L-3 正则看不见，
// B8「数据家只有一个、一律经 utils/dataHome 解析」在这个类别上一直是漏的。
// 从仓库根以外的目录敲 khy phone，采下来的媒体落进那个 cwd 下另造的一棵树。
//
// 本用例钉住改后契约（每条用独立子进程，绕开 getProjectDataHome 的模块级缓存）：
//   1. cwd = 应用根时，解析结果与旧字面量**逐字节相同**（不迁移存量数据）；
//   2. cwd 改变时，解析结果**不变**（分叉缺陷已修）；
//   3. 设了 KHY_PROJECT_DATA_HOME 时整棵树跟着走（从此可外置）；
//   4. phone-collect 未登记进 DATA_PATHS —— 登记会搬移已落地存量，与本次不是一件事。

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const BACKEND_ROOT = path.resolve(__dirname, '..', '..');
// backend 住在 core/runtime/node/ 下，退三级才是应用根（与 getAppRoot() 同值）。
const APP_ROOT = path.resolve(BACKEND_ROOT, '..', '..', '..');
const SEGMENTS = ['camera', '2026-11-25'];

/** 旧字面量：改之前这三处拼出来的路径。 */
function legacyLiteral(cwd) {
  return path.join(cwd, 'works', 'data', 'khy', 'phone-collect', ...SEGMENTS);
}

/** 在子进程里问解析器要 phone-collect 的落点（纯字符串，不落盘）。 */
function resolveInChild(cwd, env) {
  const script = [
    "const path = require('path');",
    "const dh = require(" + JSON.stringify(path.join(BACKEND_ROOT, 'src', 'utils', 'dataHome')) + ");",
    "const home = dh.getProjectDataHome();",
    "process.stdout.write(JSON.stringify({",
    "  home,",
    "  target: path.join(home, 'phone-collect', 'camera', '2026-11-25'),",
    "  registered: Object.keys(dh.DATA_PATHS || {}).includes('phone-collect'),",
    "}));",
  ].join('\n');
  const res = spawnSync(process.execPath, ['-e', script], {
    cwd, encoding: 'utf8', timeout: 60000,
    env: { ...process.env, ...env },
  });
  assert.strictEqual(res.status, 0, `子进程应正常退出：${res.stderr}`);
  return JSON.parse(res.stdout);
}

test('cwd = 应用根时，解析结果与旧字面量逐字节相同', () => {
  const got = resolveInChild(APP_ROOT, {});
  assert.strictEqual(got.target, legacyLiteral(APP_ROOT));
});

test('cwd 改变时解析结果不变 —— 分叉缺陷已修', () => {
  const atRoot = resolveInChild(APP_ROOT, {});
  // 旧代码在这里会落到 <cwd>/works/data/khy/phone-collect/…，即另造一棵树。
  const elsewhere = resolveInChild(path.join(BACKEND_ROOT, 'src'), {});
  assert.strictEqual(elsewhere.target, atRoot.target, '落点不得随 cwd 漂移');
  assert.notStrictEqual(
    elsewhere.target,
    legacyLiteral(path.join(BACKEND_ROOT, 'src')),
    '旧字面量在非仓库根 cwd 下会分叉，改后不应再复现'
  );
});

test('设了 KHY_PROJECT_DATA_HOME 时整棵树跟着走', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-phone-collect-'));
  try {
    const got = resolveInChild(APP_ROOT, { KHY_PROJECT_DATA_HOME: tmp });
    assert.strictEqual(got.home, path.resolve(tmp));
    assert.strictEqual(got.target, path.join(path.resolve(tmp), 'phone-collect', ...SEGMENTS));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('phone-collect 未登记进 DATA_PATHS（不搬移存量）', () => {
  const got = resolveInChild(APP_ROOT, {});
  assert.strictEqual(got.registered, false, '登记会搬移已落地存量目录，本次刻意不做');
});

test('phone.js 里不再有锚在 cwd 的数据家字面量（除文档注释与受控回退外）', () => {
  const src = fs.readFileSync(path.join(BACKEND_ROOT, 'src', 'cli', 'handlers', 'phone.js'), 'utf8');
  const lines = src.split(/\r?\n/);
  const offenders = [];
  lines.forEach((line, i) => {
    if (!/process\.cwd\(\),\s*'works',\s*'data',\s*'khy'/.test(line)) return;
    const trimmed = line.trim();
    // 文档注释里引用旧写法是允许的（它就是在解释为什么改）。
    if (trimmed.startsWith('*') || trimmed.startsWith('//')) return;
    // 受控回退：解析器不可用时退回旧字面量，必须留在 try/catch 的 catch 里。
    offenders.push({ line: i + 1, text: trimmed });
  });
  assert.strictEqual(
    offenders.length,
    1,
    '只应剩 catch 里那一处受控回退；多出来的都是新引入的 cwd 锚点：'
    + JSON.stringify(offenders)
  );
  assert.match(offenders[0].text, /^return path\.join\(process\.cwd\(\)/, '回退必须是 return 形式');
});
