'use strict';

/**
 * nodeTestEnvPin.cjs — node:test 全局预置钉选（T-059 批40：补完 node 侧最后缺口）。
 *
 * 背景：jest 有 tests/jest.taskStoreIsolation.setup.js 做全局钉选（jest setupFiles
 * 每测试文件重跑一次），node:test **没有等价机制** —— 批36/37 只能逐个套件自钉
 * （t057/t056/apiPoolCascade/relayDeadEndpointRelax/preferredChannelPinning/
 *   pinnedSkipRequestPath/t058PoolSkipTrace/routePersistRoundTrip/
 *   autoUrgencyCapabilityRouting/providerHandler 共 10 个自钉；routeJoinE2E/
 *   routeSoftFailE2E/routeRollbackMatrix/routeCapabilityGate 四个 route* 族是
 *   未钉 KHY_ENV_FILE 的潜伏面；configureModelProvider* 两个靠导出打桩绕开）。
 * 漏一个套件 = 一个真实 .env / 真实数据家写入面。批37 的结论是把 node:test 入口
 * 包一层 `node --require <本脚本>`，本文件即该预置钉选。
 *
 * 接法（package.json，本批只改这三行 + 一条 note；glob 原文见 package.json
 *   的 _test_node_env_pin_note，此处不重复书写）：
 *   "test:node" / "test:node:src" / "test:routing-185" 三条脚本行，各自在
 *   `node --test` 之前插入 `--require ./tests/nodeTestEnvPin.cjs`，其余字节不动。
 * jest 不走这条路（jest 的全局钉选仍在 jest.taskStoreIsolation.setup.js），不受影响。
 *
 * 钉选集合（四个键）与理由（全部**写时解析**，不是加载时快照 —— 批37 已实证）：
 *   1. KHY_ENV_FILE → 本进程临时空 .env（os.tmpdir()/khy-node-test-env/p<pid>-<随机串>/.env）。
 *      src/services/gatewayEnvFile.js 的写手（writeEnvPatch/writeEnvMap/unsetEnvKeys/
 *      mergeJsonEnvVar/removeJsonEnvVarKey）每次调用都经 resolveGatewayEnvPaths()
 *      重新解析：canonical 缺省 = 仓库真实 .env；入口面含 cli/handlers/gateway.js
 *      persistGatewayPreference、cli/handlers/provider.js（khy provider use …）、
 *      agnesProvisioner、customProviderRegistrar、builtinProviderConfig、
 *      aiGatewayGenerateMethod（钉选租约到期写回 auto）。
 *   2. KHY_ENV_SYNC_ROOT → 'false'。不是可选项：syncMirror !== false 且 mirror ≠
 *      canonical 且两者任一存在时，仓库级 services/.env 会被追加进 targets ——
 *      只钉 canonical 不断 SYNC_ROOT 等于没钉（jest 侧同款论证，见该文件长注释）。
 *   3. KHY_DATA_HOME → 本进程临时目录。src/utils/dataHome.js：无该变量时
 *      getDataHome() 会读 ~/.khy/.location.json 指针、established-wins，甚至
 *      _pinDataHome() **写指针**；routeLatencyStore（getDataDir('gateway')/
 *      route_latency.json）、observability/eventLog（getDataDir('events')）、
 *      autoModelRouting 的 auto-route.jsonl（getDataDir('ruleguard')）、
 *      taskStore（getDataDir('tasks')）全走这条链。
 *   4. KHY_PROJECT_DATA_HOME → <临时数据家>/project。getProjectDataHome() 无该变量时
 *      同样会 established-wins 钉 <appRoot>/works/data/khy 并写指针。
 *
 * 保守纪律（本批与 jest 侧的刻意分歧，review 时先看这条）：
 *   **只钉缺失的** —— 进程环境里已有值的键一律不覆盖。node:test 的 --require 预置
 *   跑在任何套件代码之前，套件在文件体/before 里的显式钉选天然后置生效（t057 的
 *   顶层三行、routePersistRoundTrip 的显式 envPath 都不受影响）；此处不覆盖的是
 *   「运行者显式带进环境的值」（CI / 调试 / khy 会话导出）。jest 侧选的是无条件
 *   覆盖（其 setupFiles 无法区分「会话导出」与「显式调试」）；node 侧本批选保守，
 *   要真实值就显式走逃生门，不留模糊地带。
 *   KHY_ENV_SYNC_ROOT 是唯一例外：仅当 canonical 由本脚本自钉时无条件置 'false'
 *   （否则自钉的临时 canonical 会被判「需要镜像」，真实 services/.env 被改）；
 *   ambient 显式带了 KHY_ENV_FILE 的分支整体不碰任何一键，见 pinEnvFile()。
 *
 * 逃生门（与 jest 侧同名同义）：
 *   KHY_TEST_USE_REAL_DATA_HOME=1 → 不碰 KHY_DATA_HOME / KHY_PROJECT_DATA_HOME
 *   KHY_TEST_USE_REAL_ENV_FILE=1  → 不碰 KHY_ENV_FILE / KHY_ENV_SYNC_ROOT
 *
 * 进程模型（Node ≥20 每测试文件一个子进程；本仓实测 Node 22.18）：
 *   --require 预置在主进程跑一次。若 node 把 execArgv 透传给子进程，预置在子进程
 *   再跑一次 —— 那时四个键已被主进程经环境继承带上，本脚本按「只钉缺失」跳过，
 *   不会建第二套临时目录。两种传播路径下语义一致（环境继承兜底）。
 *
 * 清理：process.on('exit') best-effort 删本进程**自建**的目录（模块级哨兵保证
 *   一个进程只注册一次；不删父/子进程的领地）。清理失败绝不影响测试结论。
 *   被 SIGKILL 时来不及清 —— 临时目录留在 os.tmpdir()，与 jest 侧同待遇。
 *
 * 失败策略：钉选失败（如 tmpdir 不可写）不抛 —— 预置脚本一抛就是整个 node:test
 *   全部套件的 bootstrap 错误，改为向 stderr 打一行警告后放行（该场景下各套件
 *   自己的 mkdtempSync 也会挂，不会静默假绿）。
 *
 * 已知不覆盖（与 jest 侧同款缺口，列此备查，不在本批范围）：
 *   KHY_APP_HOME（getAppHome 的 established-wins  legacy ~/.khyquant）与
 *   KHYOS_HOME（getBaseHome 的 ~/.khyos）不受这四个键控制；~/.khy/.location.json
 *   指针在「套件自己删掉 KHY_DATA_HOME 后重新解析」的边角下仍可能被写。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// 本进程自建的临时领地（'exit' 时清理；null = 本进程没有自建任何东西）。
let _ownedEnvDir = null;
let _ownedDataHome = null;
let _ownedProjectHome = null;
let _cleanupArmed = false;

function _mkdtemp(prefix) {
  const root = path.join(os.tmpdir(), prefix);
  fs.mkdirSync(root, { recursive: true });
  return fs.mkdtempSync(path.join(root, `p${process.pid}-`));
}

// ── 钉选一：数据家（KHY_DATA_HOME / KHY_PROJECT_DATA_HOME）────────────────────
function pinDataHome() {
  if (!process.env.KHY_DATA_HOME) {
    const dataHome = _mkdtemp('khy-node-test-data');
    process.env.KHY_DATA_HOME = dataHome;
    _ownedDataHome = dataHome;
  }
  if (!process.env.KHY_PROJECT_DATA_HOME) {
    if (_ownedDataHome) {
      // 常规形态：项目家贴在我们自钉的数据家下面（与 jest 侧同布局）。
      process.env.KHY_PROJECT_DATA_HOME = path.join(_ownedDataHome, 'project');
    } else {
      // 数据家是运行者显式带的（只钉缺失纪律不覆盖）—— 项目家绝不贴到它下面，
      // 另起临时目录，避免「半隔离」：写进真实数据家的子目录。
      const projectHome = _mkdtemp('khy-node-test-project');
      process.env.KHY_PROJECT_DATA_HOME = projectHome;
      _ownedProjectHome = projectHome;
    }
  }
}

// ── 钉选二：.env 写目标（KHY_ENV_FILE / KHY_ENV_SYNC_ROOT）────────────────────
function pinEnvFile() {
  // 运行者显式带了 canonical —— 整组不碰（其 mirror 策略视为运行者意图）。
  if (process.env.KHY_ENV_FILE) return;
  const envDir = _mkdtemp('khy-node-test-env');
  const envFile = path.join(envDir, '.env');
  // 空文件即可：写手（patchEnvContent）会把现有内容当空串合并；读手读不到任何键，
  // 这正是隔离想要的样子（真实 .env 的键一个都不该被测试看到）。
  fs.writeFileSync(envFile, '', 'utf8');
  process.env.KHY_ENV_FILE = envFile;
  // 与 canonical 成对：只钉 FILE 不断 SYNC_ROOT，临时 canonical 一存在就会被判
  // 「需要镜像」，真实 services/.env 随即被改。仅在本脚本自钉 canonical 时补这一键
  // （ambient 显式带 canonical 的分支已在上面整体返回，不会走到这里）。
  process.env.KHY_ENV_SYNC_ROOT = 'false';
  _ownedEnvDir = envDir;
}

function armCleanup() {
  if (_cleanupArmed) return;
  _cleanupArmed = true;
  process.on('exit', () => {
    for (const dir of [_ownedEnvDir, _ownedDataHome, _ownedProjectHome]) {
      if (!dir) continue;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort：清理失败绝不影响测试结论 */
      }
    }
  });
}

function run() {
  if (process.env.KHY_TEST_USE_REAL_DATA_HOME !== '1') {
    try {
      pinDataHome();
    } catch (err) {
      process.stderr.write(
        `[nodeTestEnvPin] KHY_DATA_HOME 钉选失败（${err && err.message}）—— 本进程不隔离数据家\n`
      );
    }
  }
  if (process.env.KHY_TEST_USE_REAL_ENV_FILE !== '1') {
    try {
      pinEnvFile();
    } catch (err) {
      process.stderr.write(
        `[nodeTestEnvPin] KHY_ENV_FILE 钉选失败（${err && err.message}）—— 本进程不隔离 .env 写目标\n`
      );
    }
  }
  armCleanup();
}

run();

// 导出仅供单测/VM 沙箱验证用（require 本文件即执行钉选，无 require.main 判空 —
// --require 预置时 require.main 不是本模块，自执行必须无条件）。
module.exports = { pinDataHome, pinEnvFile, armCleanup };
