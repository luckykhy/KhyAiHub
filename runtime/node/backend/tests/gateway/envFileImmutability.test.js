'use strict';

/**
 * envFileImmutability.test.js — [T-059] 防回归锁：跑完网关相关套件后，
 * **用户真实 .env 一个字节都不许变**（sha256 逐文件对比）。
 *
 * 背景（台账 T-059，2026-11-23 批36）：
 *   测试卫生硬伤——网关测试套件未隔离 KHY_ENV_FILE，跑测试即覆写用户真实 .env：
 *   ① 批31 t056ModelStringLeak.test.js 缺隔离，租约自愈写回路径
 *      （aiGatewayGenerateMethod.js → gatewayEnvFile.writeEnvPatch）把
 *      GATEWAY_PREFERRED_ADAPTER 从 api 改成 auto；
 *   ② JWT_SECRET 今晨 2c35… 今变成 7a84…（ensureAuthSecret 自 provisioning 路径）。
 *   产品代码写 .env 是设计内功能（租约自愈 / picker 持久化），本锁治的是
 *   「测试别碰真的」。
 *
 * 形态：
 *   1. 用仓库 SSOT（gatewayEnvFile.resolveEnvPaths，与 writeEnvPatch 同一解析器）
 *      解析真实 canonical + mirror 路径——锁守护的正是那个写手的靶子；
 *      解析前临时摘掉 KHY_ENV_FILE，保证拿到的是仓库真实 .env 而非临时文件。
 *   2. 对每个目标算 sha256 快照；
 *   3. 以**子进程**跑网关相关套件（node --test，继承本进程环境——子套件必须
 *      自己隔离，锁不代劳）；
 *   4. 复算快照，逐字节对比。任何变化（覆写 / 新增 mirror / 删除）即红。
 *
 * [T-059 批43] 形态 5（数据家 guard，治批42 漏网④）：本锁此前只 sha256 判
 *   .env，成员套件经 getDataDir() 落**真实数据家**的写（route_latency.json /
 *   events 目录 / ~/.khy/.location.json 指针）完全无感知。新增第二道对比：
 *   子 runner 前后对真实数据家的关键写入点做快照断言——
 *     · 指针文件（dh._pointerFile()，纯读 SSOT）；
 *     · 各候选数据家根（~/.khy、<appRoot>/works/data/khy、指针登记的
 *       dataHome/projectDataHome）下的 getDataDir('gateway')/route_latency.json
 *       （sha256，缺失记 '<absent>'）；
 *     · 同根下 getDataDir('events') 目录（排序条目名 + 各条目 size 摘要；
 *       目录缺失记 '<absent>'。用 size 摘要而非纯条目数，是为抓住「向既有
 *       文件追加」——eventLog 按日期追加写，纯计数对追加免疫）。
 *   真实数据家根的枚举全程只读：临时摘掉 KHY_DATA_HOME（与 .env 侧摘
 *   KHY_ENV_FILE 同纪律）后，只用 dataHome 的纯读导出（_readPointer /
 *   _pointerFile / getAppRoot / DATA_PATHS）枚举候选根；绝不调 getDataHome()
 *   ——它会 _pinDataHome 写指针，锁自己绝不变污染源。锁自身运行入口已被 npm
 *   链覆盖（批40 --require），本 guard 是给「从无钉选入口跑锁」的场景上保险：
 *   那种场景下成员套件必须自钉（批43 已给全部会写数据家的成员补 KHY_DATA_HOME
 *   / KHY_PROJECT_DATA_HOME，含 route*E2E 四件此前的漏网面），漏一个即在此判红。
 *
 * 自隔离纪律（锁自己绝不变污染源）：
 *   - 本文件只**读** .env（hash），不写、不 require 任何会写 .env 的模块；
 *   - resolveEnvPaths 是纯读（process.env + existsSync），require 它安全；
 *   - 子进程的环境原样继承，锁不设置/不清理 KHY_ENV_FILE 之外的任何变量。
 *   - [T-059 批43] 数据家 guard 只读：require src/utils/dataHome 无模块级 IO；
 *     _readPointer/_pointerFile/getAppRoot/DATA_PATHS 均为纯读导出；KHY_DATA_HOME
 *     仅在枚举候选根时临时摘除、用完即还，绝不禁用/改写任何钉选。
 *
 * 反向实证程序（环境恢复后必跑，批36 因 spawn ENOENT 阵发未实跑）：
 *   临时注释掉 relayDeadEndpointRelax.test.js 第一个 beforeEach 里的两行
 *   KHY_ENV_FILE/KHY_ENV_SYNC_ROOT 钉选 → 重跑本锁 → 必须红（真实 .env 被租约
 *   写回改写，hash 不符）→ 恢复钉选 → 重跑 → 必须绿。能红能绿，锁才可信。
 * [T-059 批43] 数据家 guard 的反向实证（同纪律；便携态下观测点不同，注意）：
 *   a) 临时注释掉 routeJoinE2E.test.js 顶层（批43 新增）的 KHY_DATA_HOME /
 *      KHY_PROJECT_DATA_HOME 两行钉选 → 从无钉选入口重跑本锁 → 数据家 guard
 *      必须红（route_latency.json / events 落进真实数据家）；
 *   b) 便携态注意：本机仓库根带 .portable marker 时 getDataHome() 走便携分支
 *      （不写 ~/.khy/.location.json），a) 的可观测变化落在
 *      <appRoot>/works/data/khy 下的 route_latency.json / events，指针文件
 *      hash 不变；非便携环境（干净检出无 marker）下指针 hash 亦会变。两种
 *      环境下 guard 都必须能红，才证明它盯的是写面而不是某一台机器的形态。
 *
 * ── [T-059 批43] 登记在案的未量化黑域（P2-6，环境恢复后 Glob 补做）──────────
 *   ① standalone 无 marker 套件：tests/ 下既不 require('node:test') 也不被
 *      jest 捞走的套件（无 marker ⇒ jest.config.js 的 findNodeTestFiles 排除
 *      不到它，它也不在 jest 的 testMatch 里）——jest 与 test-summary 双盲，
 *      任何自动入口都不跑，污染面零覆盖。数量未 Glob 量化。补做方法：环境
 *      恢复后 Glob tests 目录下所有 *.test.js（及 src 目录下所有 *.test.js），逐文件判
 *      `require('node:test')` marker 有无 + jest testMatch 命中，差集即黑域，
 *      按批37 同款判据审计每个黑域文件的污染面。
 *   ② src/ 383 套件逐体污染面：test:node:src（--require 钉选，批40）已覆盖
 *      执行，但逐套件的自钉状态未审计——批37 对 tests/ 的全树审计（Glob 枚举
 *      → Read 扫 generate(+GATEWAY_PREFERRED_* / writer 模块 require / .env
 *      直写 / JWT_SECRET 操作 / KHY_ENV_FILE 有无钉选）未对 src/ 跑过。补做
 *      方法：同判据 Glob + Read 审计，产出「已自钉 / 靠 --require / 裸奔」
 *      三态清单；裸奔项按本批同款修法补。
 *
 * node:test 方言（jest.config.js 按 marker 自动跳过；`node --test tests/gateway/` 跑）。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const BE = path.resolve(__dirname, '..', '..');

// ── 真实 .env 目标解析（SSOT：与 writeEnvPatch 同一解析器）────────────────────
// 临时摘掉 KHY_ENV_FILE：锁要守护的是仓库真实 .env（用户实际在用的那份），
// 不是某个测试临时文件。解析完立即还原,不影响本进程其余逻辑。
const _savedEnvFile = process.env.KHY_ENV_FILE;
delete process.env.KHY_ENV_FILE;
const { resolveEnvPaths } = require(path.join(BE, 'src/services/gatewayEnvFile'));
const { canonicalPath, targets } = resolveEnvPaths();
if (_savedEnvFile !== undefined) process.env.KHY_ENV_FILE = _savedEnvFile;

// ── [T-059 批43] 数据家 guard：真实数据家候选根（只读枚举，详见头注形态 5）──
// 纪律同 .env 侧：临时摘掉 KHY_DATA_HOME，保证枚举的是真实落点而非钉选的临时
// 目录；枚举只用 dataHome 的纯读导出，绝不调 getDataHome()（它会 _pinDataHome
// 写指针——锁自己绝不变污染源）。
const _savedDataHomeEnv = process.env.KHY_DATA_HOME;
delete process.env.KHY_DATA_HOME;
const dh = require(path.join(BE, 'src/utils/dataHome'));
const _realPointer = dh._readPointer();
const DATA_HOME_ROOTS = (() => {
  const roots = new Set([
    path.join(os.homedir(), '.khy'), // 非便携默认 + 指针文件所在
    path.join(dh.getAppRoot(), 'works', 'data', 'khy'), // 便携/项目数据家
  ]);
  if (_realPointer && typeof _realPointer.dataHome === 'string') roots.add(_realPointer.dataHome);
  if (_realPointer && typeof _realPointer.projectDataHome === 'string') roots.add(_realPointer.projectDataHome);
  return [...roots];
})();
const REAL_POINTER_FILE = dh._pointerFile();
if (_savedDataHomeEnv !== undefined) process.env.KHY_DATA_HOME = _savedDataHomeEnv;
// 关键写入点相对数据家根的段位：取 SSOT 导出而不硬编码，防 DATA_PATHS 漂移。
const _GATEWAY_SEG = dh.DATA_PATHS.gateway; // 'T1-domains/ai/gateway'
const _EVENTS_SEG = dh.DATA_PATHS.events; // 'T1-domains/telemetry/events'

function hashFile(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
  } catch (err) {
    if (err && err.code === 'ENOENT') return '<absent>';
    throw err;
  }
}

function snapshotTargets() {
  const snap = {};
  for (const t of targets) snap[t] = hashFile(t);
  return snap;
}

// 目录摘要：排序条目名 + 各条目 size。size 而非纯条目数——追加写既有文件
// 不改计数（eventLog 按日期追加正是此形态）；条目新增/消失/变大全部可感知。
// 目录缺失记 '<absent>'（子 runner 把整个目录建出来也一样判红）。
function digestDir(dirPath) {
  let names;
  try {
    names = fs.readdirSync(dirPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return '<absent>';
    throw err;
  }
  return names
    .sort()
    .map((n) => {
      let size = -1;
      try {
        size = fs.statSync(path.join(dirPath, n)).size;
      } catch {
        /* 扫描期间消失——记 -1；前后一致即无写入 */
      }
      return `${n}:${size}`;
    })
    .join('|');
}

function snapshotDataHome() {
  const snap = { pointer: hashFile(REAL_POINTER_FILE) };
  for (const root of DATA_HOME_ROOTS) {
    snap[`routeLatency:${root}`] = hashFile(path.join(root, _GATEWAY_SEG, 'route_latency.json'));
    snap[`events:${root}`] = digestDir(path.join(root, _EVENTS_SEG));
  }
  return snap;
}

// ── 目标套件：T-059 审计清单里**会写 .env 或驱动真实 generate()** 的网关族 ────
// （不含 OCR/tesseract 族与 modelMeshRoute——它们无 .env 写路径且慢；
//   接入标准=require.cache 桩驱动真实 generate() 或真实覆写器。）
//
// 【 curation 规矩 —— 新增套件时必须补入本清单 】
//   满足下面任一条，就把文件加进来（否则它就是锁的盲区，跑测试照旧改用户 .env）：
//     a) 驱动**真实** generate() 且设了 GATEWAY_PREFERRED_*（钉选租约到期会经
//        aiGatewayGenerateMethod → gatewayEnvFile.writeEnvPatch 写回 auto）；
//     b) 不经 DI/require.cache 桩而触达真实覆写器（gatewayEnvFile.* /
//        persistGatewayPreference / ensureJwtSecret / applyBuiltinProviderKey …）；
//     c) 直接读写 .env 文件本身。
//   判据（批37 全树审计用的同一套）：Glob 枚举 tests/** → Read 扫
//   `generate(`+GATEWAY_PREFERRED_* / writer 模块 require / `.env` 直写 /
//   JWT_SECRET 操作 / KHY_ENV_FILE 有无钉选。
//   注意 jest 方言套件进不了本清单（node --test 跑不了 jest 全局），
//   jest 侧的防线是 tests/jest.taskStoreIsolation.setup.js 的全局 KHY_ENV_FILE 钉选。
const GATEWAY_ENV_SENSITIVE_SUITES = [
  // ── 批36 已修（各自钉 KHY_ENV_FILE + KHY_ENV_SYNC_ROOT=false） ──
  't056ModelStringLeak.test.js',
  'apiPoolCascade.test.js',
  't058PoolSkipTrace.test.js',
  'relayDeadEndpointRelax.test.js',
  'preferredChannelPinning.test.js',
  'pinnedSkipRequestPath.test.js',
  't057EnvPinWriteGuard.test.js',
  'routePersistRoundTrip.test.js',
  'autoUrgencyCapabilityRouting.test.js',
  // ── 批37 新增 ──
  // [T-059.a] 已实证污染源：`khy provider use cmdc --key …` / `use claude`
  //   走 persistGatewayPreference → 真实 writeEnvPatch（本批已补隔离，
  //   入锁是为了盯住「隔离被删」这件事本身）。
  path.join('..', 'providerHandler.test.js'),
  // [T-059.b] 驱动真实 generate() + GATEWAY_PREFERRED_* 钉选，但未钉 KHY_ENV_FILE
  //   （当前池内适配器恒 available ⇒ 租约不计数，属潜伏面；一旦引入死通道即写 .env）。
  'routeRollbackMatrix.test.js',
  'routeJoinE2E.test.js',
  'routeCapabilityGate.test.js',
  'routeSoftFailE2E.test.js',
  // [T-059.c] require 真实内置厂商写入面（builtinProviderConfig.applyBuiltinProviderKey
  //   → writeEnvMap / mergeJsonEnvVar），目前靠导出打桩绕开；打桩脆弱，入锁兜底。
  path.join('..', 'tools', 'configureModelProvider.test.js'),
  path.join('..', 'tools', 'configureModelProviderActions.test.js'),
].map((f) => path.join(__dirname, f));

for (const f of GATEWAY_ENV_SENSITIVE_SUITES) {
  assert.ok(fs.existsSync(f), `目标套件缺失: ${f}`);
}

test('[T-059] 网关相关套件整跑后，用户真实 .env（canonical + mirror）逐字节不变', () => {
  const before = snapshotTargets();
  // [T-059 批43] 数据家 guard：同一轮子 runner 前后，真实数据家的关键写入点
  // （指针 / route_latency.json / events 目录）也不许变。
  const dataBefore = snapshotDataHome();

  // 子进程原样继承环境（含未设置的 KHY_ENV_FILE）——目标套件必须自己隔离。
  // 绝不传 KHY_ENV_FILE 覆盖:那会把「套件没隔离」这个事实藏掉。
  //
  // 唯一例外：清掉 NODE_TEST_CONTEXT。父 runner 会把它设给所有子进程；子进程
  // 再跑 `node --test` 时若继承它，会以 test-child 身份静默退出（status=0、
  // 零 TAP），本锁随即把「没跑」误判成「跑过了、没变」。只删这一个键，
  // 其余环境（KHY_ENV_FILE 等）仍原样继承。
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  const run = spawnSync(
    process.execPath,
    ['--test', '--test-force-exit', ...GATEWAY_ENV_SENSITIVE_SUITES],
    {
      cwd: BE,
      encoding: 'utf8',
      timeout: 240 * 1000,
      maxBuffer: 64 * 1024 * 1024,
      env: childEnv,
    }
  );

  assert.ok(!run.error, `子 runner 未能启动: ${run.error && run.error.message}`);

  // 覆盖率底线：子 runner 必须真跑出 TAP 结论。spawn 被环境故障（cmd.exe
  // ENOENT 阵发）吞掉时 stdout/stderr 双空,pass+fail=0——此时判红而不是
  // 渲染成「测过了,没变」(那正是本锁要防的假阴性)。
  const out = String(run.stdout || '') + String(run.stderr || '');
  const passCount = Number((out.match(/(?:^|\n)\s*(?:ℹ|#)\s*pass\s+(\d+)/) || [])[1] || 0);
  const failCount = Number((out.match(/(?:^|\n)\s*(?:ℹ|#)\s*fail\s+(\d+)/) || [])[1] || 0);
  assert.ok(
    passCount + failCount >= 1,
    `子 runner 未产出任何 TAP 结论（pass=0 fail=0）——不能据此宣称 .env 未变。` +
      `status=${run.status} signal=${run.signal}`
  );

  const after = snapshotTargets();
  assert.deepStrictEqual(
    after,
    before,
    `用户真实 .env 被测试改动！before=${JSON.stringify(before, null, 2)} ` +
      `after=${JSON.stringify(after, null, 2)} ` +
      `（子 runner pass=${passCount} fail=${failCount}——子套件红是既有基线问题，` +
      `本锁只判 .env 字节；修法=给肇事套件补 KHY_ENV_FILE 临时隔离，参照 t057）`
  );

  const dataAfter = snapshotDataHome();
  assert.deepStrictEqual(
    dataAfter,
    dataBefore,
    `真实数据家被测试改动！before=${JSON.stringify(dataBefore, null, 2)} ` +
      `after=${JSON.stringify(dataAfter, null, 2)} ` +
      `（子 runner pass=${passCount} fail=${failCount}——子套件红是既有基线问题，` +
      `本锁只判数据家写入面；修法=给肇事套件补 KHY_DATA_HOME/KHY_PROJECT_DATA_HOME ` +
      `临时钉选，参照 t057EnvPinWriteGuard.test.js:39-43）`
  );
}, { timeout: 300 * 1000 });
