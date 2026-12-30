'use strict';

/**
 * nodeTestEntryGuard.test.js — [T-059 批41] node:test 入口自检哨兵。
 *
 * 治什么：node:test 没有 jest setupFiles 那样的全局钉选机制，批40 把钉选
 * 收进 `--require tests/nodeTestEnvPin.cjs`（KHY_ENV_FILE / KHY_ENV_SYNC_ROOT /
 * KHY_DATA_HOME / KHY_PROJECT_DATA_HOME 四键，只钉缺失），接上 package.json
 * 三条入口（test:node / test:node:src / test:routing-185），批41 再给
 * core/scripts/test-summary.js 的 spawn 补上同一份透传。但**裸跑**
 * （`node --test <路径>`，不经过任何脚本/npm 入口）必然不带钉选 ——
 * route*E2E 族驱动真实 generate()，只重定向了自己的观测账本，
 * routeLatencyStore / eventLog 仍会经 getDataDir 落进**真实数据家**
 * （route_latency.json 的 adaper:textonly 2269 条夹具键污染铁证）。
 *
 * 本文件是那道裸跑的兜底哨兵：进程里钉选键缺席且没有显式逃生门 ⇒ 判红，
 * 并把正确跑法贴在断言消息里。红在这里是**功能**：它只在「该钉没钉」时亮。
 *
 * 误伤面（落笔前逐条核过，2026-11-24）：
 *   - jest 捡不到本文件：jest.config.js 的 findNodeTestFiles 按
 *     require('node:test') marker 把它扫进 testPathIgnorePatterns。
 *   - test:node（tests/** glob）与 test-summary（marker 发现）都带钉选 ⇒ 恒绿。
 *   - test:node:src 是 src/ glob、test:routing-185 是显式清单 ⇒ 均不含本文件。
 *   - CI 的裸 node --test（pr-gate 的 leakGuard 单文件、gift-guards 两份显式
 *     清单、根 package.json 各 test:* 的显式文件）全部点名单文件 ⇒ 不含本文件。
 *   - git hook（core/works/build/githooks/*）不跑任何测试套件。
 *   - envFileImmutability 的子 runner 是显式清单且「锁不代劳」⇒ 不含本文件。
 *
 * 「该钉没钉」与「合法不钉」怎么分（哨兵自己也在 node --test 下跑）：
 *   判定式与钉选脚本同源 —— nodeTestEnvPin 用 `!process.env.X` 判「缺失」，
 *   本哨兵就用同一个谓词：键缺席 = 本进程没被钉。键在位而值是 ambient 真实
 *   值（CI / khy 会话导出）时判绿，与钉选脚本「只钉缺失、不覆盖运行者显式
 *   带入值」的纪律一致 —— 哨兵若比钉选更严，就会把「会话里导出过
 *   KHY_ENV_FILE 的开发机」判红，那是新的烦人红，不制造。
 *   合法不钉 = 逃生门（与 jest.taskStoreIsolation.setup.js /
 *   nodeTestEnvPin.cjs 同名同义）：
 *     KHY_TEST_USE_REAL_ENV_FILE=1   → 不判 .env 写目标
 *     KHY_TEST_USE_REAL_DATA_HOME=1  → 不判数据家
 *
 * 已知局限（诚实登记）：
 *   ① 单文件裸跑（node --test tests/gateway/routeJoinE2E.test.js）不会加载
 *      本哨兵 ⇒ 它救不了那一枪；那一枪靠文档命令（package.json 的
 *      test:summary_note）与 10 个套件自钉（.env 侧）。dataHome 侧的单文件
 *      裸跑仍是登记在案的残留面（批40 审计报告同款缺口）。
 *   ② 钉选预置自己失败（如 tmpdir 不可写）时也会走到这里判红 —— 那不是误伤：
 *      隔离确实没发生（到 stderr 找 [nodeTestEnvPin] 警告行），各套件自己的
 *      mkdtemp 那时也会挂，不会静默假绿。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

// 正确跑法（断言消息里原样贴出，开发者照抄即可；cwd = core/runtime/node/backend）。
const CORRECT_RUNS = [
  'npm run test:node                                        # 全量 tests/（推荐）',
  'npm run test:summary                                     # 全量回归（jest + node:test，输出有界）',
  'node --require ./tests/nodeTestEnvPin.cjs --test <文件>   # 单文件调试',
];

function failHint(kind) {
  return (
    `本进程未钉选 ${kind} —— 这是一个裸 node:test 跑法（没有 --require 预置）。` +
    ' route*E2E 族会经 getDataDir / resolveGatewayEnvPaths 写真实数据家 / 真实 .env。' +
    ` 正确跑法：\n    ${CORRECT_RUNS.join('\n    ')}\n` +
    ' 确需真实值就走逃生门（与 jest 侧同名同义）：' +
    ' KHY_TEST_USE_REAL_ENV_FILE=1 / KHY_TEST_USE_REAL_DATA_HOME=1。' +
    ' 若你走的是已钉选入口却看到本行，说明钉选预置执行失败' +
    '（如 tmpdir 不可写）—— 到 stderr 找 [nodeTestEnvPin] 警告行。'
  );
}

test('[T-059] node:test 入口自检：.env 写目标已钉选（或显式逃生）', () => {
  const pinned = Boolean(process.env.KHY_ENV_FILE);
  const escaped = process.env.KHY_TEST_USE_REAL_ENV_FILE === '1';
  assert.ok(pinned || escaped, failHint('KHY_ENV_FILE'));
});

test('[T-059] node:test 入口自检：数据家已钉选（或显式逃生）', () => {
  const pinned = Boolean(process.env.KHY_DATA_HOME);
  const escaped = process.env.KHY_TEST_USE_REAL_DATA_HOME === '1';
  assert.ok(pinned || escaped, failHint('KHY_DATA_HOME'));
});
