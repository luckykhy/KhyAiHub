'use strict';

/**
 * Jest global setup — pin every suite's data home to a throwaway temp dir.
 *
 * （T-059 批37 起本文件兼管第三处钉选：`KHY_ENV_FILE`/`KHY_ENV_SYNC_ROOT`，
 *   理由与清理策略见文件末尾那一大段。此处只说明它与前两处的关系：三者都是
 *   「setupFiles 每测试文件重跑一次 ⇒ 每个文件都拿到全新临时领地」，互不影响。）
 *
 * The task tools (`TaskCreate`/`TaskUpdate`/`TaskList`) go through
 * `src/tools/_taskStore`, which is backed by the persistent large-task runtime
 * store. That store instantiates a module-load-time singleton
 * (`largeTaskRuntimeStore.js`: `const defaultStore = createLargeTaskRuntimeStore()`)
 * whose path is resolved eagerly from `getDataDir('tasks')`, with a
 * `process.cwd()/.khy-runtime/tasks` fallback.
 *
 * Without an override that resolves to the REAL data home, so suites that call
 * `taskStore.add(...)` wrote fixtures straight into the live task list — they
 * surfaced in the TUI task panel mid-session — and their `taskStore.clear()`
 * teardown wiped whatever real tasks the user had. Several suites already
 * isolate themselves by hand (see aiUploadStore / apiKeyPoolHotReload); doing it
 * here covers every suite, including ones added later.
 *
 * A fresh dir per test file (setupFiles runs once per file) also stops fixtures
 * from bleeding between files that share a worker process.
 *
 * Both the unified data home AND the project-scoped data home are pinned:
 * several consumers resolve through getProjectDataHome()/getProjectDataDir()
 * (sessionSearchIndex → <home>/sessions.db, sessionPersistence, memoryEngine,
 * trajectories). Without the project pin those tests would read/write the LIVE
 * project home — on a running install the file is locked (EBUSY on Windows) by
 * the daemon and assertions read real user data (e.g. sessionSearchIndex stats).
 *
 * NOT guarded on `KHY_DATA_HOME === undefined` on purpose: `getDataHome()`
 * exports that var as a memoization side effect, so running the suite from
 * inside a khy session inherits it — precisely the case that caused the leak.
 * Isolation is therefore unconditional, with one explicit escape hatch:
 * `KHY_TEST_USE_REAL_DATA_HOME=1 npx jest` leaves resolution untouched.
 */

/**
 * 第三处钉选（T-059，批37）：`KHY_ENV_FILE` → 本 worker 生命周期内的临时 .env，
 * 并强制 `KHY_ENV_SYNC_ROOT=false`。
 *
 * 为什么必须在这里钉（批36 只修了 node:test 侧，jest 侧裸奔）：
 *   jest **不加载 dotenv**，所以 `KHY_ENV_FILE` 未钉时，任何触达 .env 写手的套件
 *   都会落到仓库真实文件上：
 *     · `src/services/gatewayEnvFile.js` → `writeEnvPatch/writeEnvMap/unsetEnvKeys/
 *       mergeJsonEnvVar/removeJsonEnvVarKey`：写时经 `resolveGatewayEnvPaths()` 动态
 *       解析，canonical 缺省 = `services/backend/.env`；
 *     · `src/bootstrap/ensureAuthSecret.js` → `ensureJwtSecret()`：env 与 canonical
 *       .env 都没有 ≥32 位 secret 时**生成并持久化**（正是「JWT_SECRET 今晨还是
 *       2c35… 今变成 7a84…」那条路径）；
 *     · 入口面：`cli/handlers/gateway.js:persistGatewayPreference`、
 *       `cli/handlers/config.js:_writeEnvPatch`、`cli/handlers/provider.js`（`khy
 *       provider use …`）、`services/agnesProvisioner.js`、
 *       `services/customProviderRegistrar.js`、`services/gateway/
 *       builtinProviderConfig.js`、`services/gateway/aiGatewayGenerateMethod.js`
 *       （钉选租约到期写回 auto）……
 *   这些写手全部**写时解析**（不是加载时快照），所以在 setupFiles 里钉一次即对
 *   整个测试文件生效，与上面两处钉选同一时机。
 *
 * `KHY_ENV_SYNC_ROOT=false` 不是可选项：`resolveGatewayEnvPaths()` 在
 * `syncMirror !== false && mirror !== canonical && (mirror 或 canonical 存在)` 时
 *   会把 repo 级 `services/.env` 追加进 targets——临时 canonical 一旦存在就会被
 *   判「需要镜像」，真实镜像文件随即被改。只钉 KHY_ENV_FILE 不断 SYNC_ROOT 等于
 *   没钉（这正是 T-057/t056/apiPoolCascade 等套件都成对写这两个键的原因）。
 *
 * 粒度与清理：每测试文件一个全新目录（与上面 KHY_DATA_HOME 的 mkdtemp 同一纪律：
 *   夹具不跨文件串），worker 退出时一次性删掉整个 `khy-jest-env/w<pid>` 父目录。
 *   setupFiles 没有对应的 teardown 钩子，且 jest.config.js 在 tests/ 之外、本批不许改，
 *   故用 `process.on('exit')` 自清理（只注册一次，靠进程级哨兵守重复注册）。
 *
 * 逃生门（与既有两处对齐）：`KHY_TEST_USE_REAL_ENV_FILE=1 npx jest` 完全不动
 *   KHY_ENV_FILE / KHY_ENV_SYNC_ROOT。
 *
 * 需要读**真实** .env 的套件怎么办：在本文件内**显式覆盖**这两个键（照
 *   tests/agnesProvisioner.test.js / cli/config.handler.test.js 的既有写法），
 *   不要指望全局钉选不存在。注意这些套件的 afterEach 常是 `delete
 *   process.env.KHY_ENV_FILE` 而不还原——因为 setupFiles 每个测试文件都会重跑一遍，
 *   下一个文件会重新拿到钉选，污染不会跨文件存活。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const SOURCE_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');

function _isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

if (process.env.KHY_TEST_USE_REAL_DATA_HOME !== '1') {
  const parent = path.join(os.tmpdir(), 'khy-jest-data');
  fs.mkdirSync(parent, { recursive: true });
  const dataHome = fs.mkdtempSync(path.join(parent, `w${process.pid}-`));
  process.env.KHY_DATA_HOME = dataHome;
  process.env.KHY_PROJECT_DATA_HOME = path.join(dataHome, 'project');

  // 外置 APP_* 与老 home 键无条件指向本 worker 的临时领地（jest 侧既有契约），
  // 并在覆盖前拒绝任何指向源码目录或真实用户数据家的污染值。
  const appRoot = fs.mkdtempSync(path.join(parent, `app-w${process.pid}-`));
  const realHomes = ['.khy', '.khyquant', '.khyos', '.khy-project'].map((n) =>
    path.join(os.homedir(), n)
  );
  const keys = [
    'APP_ENV',
    'APP_DATA_DIR',
    'APP_CONFIG_DIR',
    'APP_SECRETS_DIR',
    'APP_LOG_DIR',
    'APP_TMP_DIR',
    'APP_ARCHIVE_DIR',
    'APP_TRANSIENT_DIR',
    'KHY_APP_HOME',
    'KHYOS_HOME',
    'KHY_LOCATION_FILE',
  ];
  const problems = [];
  for (const key of keys) {
    const value = process.env[key];
    if (!value) continue;
    if (key === 'APP_ENV') {
      if (value !== 'test') problems.push(`${key}=${value}（测试进程必须为 test）`);
      continue;
    }
    if (!path.isAbsolute(value)) continue;
    const abs = path.resolve(value);
    if (_isInside(SOURCE_ROOT, abs)) problems.push(`${key}=${abs}（落在源码目录内）`);
    if (realHomes.some((home) => _isInside(home, abs))) {
      problems.push(`${key}=${abs}（指向真实用户数据家）`);
    }
  }
  if (problems.length) {
    process.stderr.write(
      `[TEST_DATA_HOME_POLLUTION] 测试数据目录受污染：${problems.join('；')}\n` +
        '  请使用 os.tmpdir() 下的独立临时目录，或设置 KHY_TEST_USE_REAL_DATA_HOME=1 显式放行。\n'
    );
    process.exit(1);
  }

  process.env.APP_ENV = 'test';
  process.env.APP_DATA_DIR = path.join(appRoot, 'data');
  process.env.APP_CONFIG_DIR = path.join(appRoot, 'config');
  process.env.APP_SECRETS_DIR = path.join(appRoot, 'secrets');
  process.env.APP_LOG_DIR = path.join(appRoot, 'logs');
  process.env.APP_TMP_DIR = path.join(appRoot, 'tmp');
  process.env.APP_ARCHIVE_DIR = path.join(appRoot, 'archive');
  process.env.APP_TRANSIENT_DIR = path.join(appRoot, 'transient');
  process.env.KHY_APP_HOME = path.join(appRoot, 'app');
  process.env.KHYOS_HOME = path.join(appRoot, 'base');
  process.env.KHY_LOCATION_FILE = path.join(appRoot, 'location.json');
}

// ── [T-059] .env 写目标钉选（见上方说明）──────────────────────────────────────
// 每测试文件一个全新目录（与上面 KHY_DATA_HOME 的 mkdtemp 同纪律：夹具不跨文件串），
// 但 worker 退出时一次性清掉整个 w<pid> 父目录。
// `setupFiles` 每测试文件都会重跑一遍，故退出侦听只能注册一次——用进程级哨兵守
// （jest 的 process.env 在同 worker 内跨文件共享，这正是「env 会跨文件泄漏」的
//  同一事实，这里反过来用它避免重复注册触发 MaxListenersExceededWarning）。
if (process.env.KHY_TEST_USE_REAL_ENV_FILE !== '1') {
  const workerRoot = path.join(os.tmpdir(), 'khy-jest-env', `w${process.pid}`);
  fs.mkdirSync(workerRoot, { recursive: true });
  const envDir = fs.mkdtempSync(path.join(workerRoot, 'f-'));
  const envFile = path.join(envDir, '.env');
  // 空文件即可：写手（patchEnvContent）会把现有内容当空串合并；读手读不到任何键，
  // 这正是隔离想要的样子（真实 .env 的键一个都不该被测试看到）。
  fs.writeFileSync(envFile, '', 'utf8');
  process.env.KHY_ENV_FILE = envFile;
  process.env.KHY_ENV_SYNC_ROOT = 'false';

  if (!process.env.__KHY_JEST_ENV_CLEANUP_ARMED) {
    process.env.__KHY_JEST_ENV_CLEANUP_ARMED = '1';
    // worker 退出即清（best-effort：绝不因为清理失败而影响测试结果）。
    process.on('exit', () => {
      try {
        fs.rmSync(workerRoot, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    });
  }
}
