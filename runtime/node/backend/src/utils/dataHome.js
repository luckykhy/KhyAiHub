/**
 * Resolve khy OS data home directory.
 *
 * Resolution order (system-drive-safe — see storageRoots.js):
 *   1. KHY_DATA_HOME environment variable (explicit override)
 *   2. pinned pointer (~/.khy/.location.json) — only when its target still exists
 *   3. established-wins: an existing non-empty ~/.khy is pinned in place
 *   4. fresh install: the largest-free NON-system drive (>=1GB), then pinned
 *   5. ~/.khy  (default fallback — never fails, never crashes)
 *
 * Legacy compatibility:
 *   - legacy data home: ~/.khyquant
 *
 * All services should use getDataHome() instead of hardcoding os.homedir().
 *
 * ── 生态架构路径所有权标准（khyos 生态）──────────────────────────────
 *   底座（khyos）归属: 便携部署并入项目数据家 works/data/khy/T1-domains/base
 *   （2026-10-08 用户裁决并入；2026-11-19 用户裁决仓库不再使用 junction/symlink，
 *   works/data/khyos 兼容 junction 不再维护，磁盘上的存量为历史残留）；
 *   非便携仍为 ~/.khyos   ← getBaseHome()
 *   应用（khyquant）归属: ~/.khyquant 或 ~/.khy（现状数据家）  ← getDataHome()
 *   红线：底座与应用各自独立，禁止互相直接读写对方目录/DB 文件；
 *         跨域取数须走对方暴露的公共 API，不得跨库直连 SQL。
 *
 *   注：getBaseHome() 为新增的「底座归属」解析器，当前后端主要承载 khyquant
 *   应用，应用数据维持在现有数据家（不迁移，保证运行系统不被破坏）。真正把
 *   混用的硬编码 ~/.khyquant 与解析器 ~/.khy 统一、以及底座/应用表物理拆分，
 *   涉及活体数据迁移，须人工评估后单独执行，见下方 [Eco-Arch-Unresolved]。
 *
 *   系统盘保护：本解析器只「选择」并「创建空目录」，绝不复制/移动既有数据。
 *   既有非空数据家一律 established-wins 原地钉死；把活体数据搬到非系统盘是
 *   `khy storage migrate` 的显式、可回滚职责，绝不在解析器里自动发生。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const MIN_FREE_BYTES = 1024 * 1024 * 1024; // 1 GB minimum (mirrors storageRoots.js)
const STORAGE_POINTER_VERSION = 1;

/* ── DATA_PATHS 查表（DESIGN-LAY-007 §5.2 代码引用改向单点）────────────────
 * 逻辑名 → 档位路径（相对项目数据家）。派生自
 * docs/10_规范/registry/DATA-LOCATIONS.json 的 tiers[1..4]；2026-10-09 归位后
 * getDataDir('conversations') 一类调用经此表直接解析到 T 档真目录。
 * 未列入的名字走老路径，数据家根即真目录——2026-11-19 用户裁决仓库不再使用
 * junction/symlink，不再为数据家维护任何可见别名。 */
const DATA_PATHS = {
  conversations: 'T1-domains/sessions/conversations',
  sessions: 'T1-domains/sessions/sessions',
  checkpoints: 'T1-domains/sessions/checkpoints',
  turn_checkpoints: 'T1-domains/sessions/turn_checkpoints',
  'sessions.db': 'T2-regenerable/sessions.db',
  'taskboard.db': 'T0-authoritative/state/taskboard.db',
  // 模型注册真源（[DESIGN-ARCH-228]）：默认绑定 / 上下文窗口 / 能力 / 退役的单一真源。
  // 与 taskboard.db 同档（T0-authoritative/state）：丢了不能从代码重建，只能从
  // bundled snapshot 重新播种，而 snapshot 是快照不是真源。
  'model-registry.db': 'T0-authoritative/state/model-registry.db',
  // 跨会话消息中心真源：消息、未读游标、回放游标与通知偏好均不可由代码重建。
  'message-center.db': 'T0-authoritative/state/message-center.db',
  khyquant: 'T1-domains/_unsorted/khyquant',
  memory: 'T1-domains/memory/memory',
  cognitive_snapshots: 'T1-domains/memory/cognitive_snapshots',
  gateway: 'T1-domains/ai/gateway',
  ai_gateway_logs: 'T1-domains/ai/ai_gateway_logs',
  prompts: 'T1-domains/ai/prompts',
  training: 'T1-domains/ai/training',
  'instruction-review': 'T1-domains/ai/instruction-review',
  'ai_gateway_pricing.json': 'T1-domains/ai/ai_gateway_pricing.json',
  'ai_gateway_customer_usage.json': 'T1-domains/ai/ai_gateway_customer_usage.json',
  agents: 'T1-domains/agents/agents',
  'agent-workspaces': 'T1-domains/agents/agent-workspaces',
  orchestrator: 'T1-domains/agents/orchestrator',
  arena: 'T1-domains/agents/arena',
  evo_engine: 'T1-domains/agents/evo_engine',
  approvals: 'T1-domains/agents/approvals',
  instances: 'T1-domains/agents/instances',
  jobs: 'T1-domains/agents/jobs',
  plans: 'T1-domains/agents/plans',
  projects: 'T1-domains/agents/projects',
  tasks: 'T1-domains/agents/tasks',
  skills: 'T1-domains/tools/skills',
  generated_tools: 'T1-domains/tools/generated_tools',
  commands: 'T1-domains/tools/commands',
  hooks: 'T1-domains/tools/hooks',
  bin: 'T1-domains/tools/bin',
  devEnv: 'T1-domains/tools/env',
  desktopControl: 'T1-domains/desktop/desktopControl',
  computerUse: 'T1-domains/desktop/computerUse',
  browser: 'T1-domains/desktop/browser',
  'clipboard-img2file': 'T1-domains/desktop/clipboard-img2file',
  'desktop-audit': 'T1-domains/desktop/desktop-audit',
  telemetry: 'T1-domains/telemetry/telemetry',
  reports: 'T1-domains/telemetry/reports',
  events: 'T1-domains/telemetry/events',
  receipts: 'T1-domains/telemetry/receipts',
  ruleguard: 'T1-domains/telemetry/ruleguard',
  feedback: 'T1-domains/telemetry/feedback',
  audit: 'T1-domains/telemetry/audit',
  credentials: 'T1-domains/secrets/credentials',
  cache: 'T2-regenerable/cache',
  'learn-cache': 'T2-regenerable/learn-cache',
  'break-cache': 'T2-regenerable/break-cache',
  'audit-trajectory': 'T3-archives/audit-trajectory',
  logs: 'T3-archives/logs',
  backups: 'T3-archives/backups',
  db_backup: 'T3-archives/db_backup',
  tmphq_backup: 'T3-archives/tmphq_backup',
  'tui-nightlog': 'T3-archives/tui-nightlog',
  trajectory_replay: 'T3-archives/trajectory_replay',
  tmp: 'T4-transient/tmp',
  diag: 'T4-transient/diag',
  'r231-sb': 'T4-transient/r231-sb',
  file_history: 'T1-domains/_unsorted/file_history',
  toolLoop: 'T1-domains/_unsorted/toolLoop',
  tool_results: 'T1-domains/_unsorted/tool_results',
  bridge: 'T1-domains/_unsorted/bridge',
  sync: 'T1-domains/_unsorted/sync',
  updates: 'T1-domains/_unsorted/updates',
  'pr-subscriptions': 'T1-domains/_unsorted/pr-subscriptions',
  growth: 'T1-domains/_unsorted/growth',
  apps: 'T1-domains/_unsorted/apps',
  boulder: 'T1-domains/_unsorted/boulder',
  'change-watch': 'T1-domains/_unsorted/change-watch',
  'file-sync': 'T1-domains/_unsorted/file-sync',
  im: 'T1-domains/_unsorted/im',
  node: 'T1-domains/_unsorted/node',
  resources: 'T1-domains/_unsorted/resources',
  trajectoryGuide: 'T1-domains/_unsorted/trajectoryGuide',
  'cli-anything': 'T1-domains/_unsorted/cli-anything',
  khyanything: 'T1-domains/_unsorted/khyanything',
  deployments: 'T1-domains/_unsorted/deployments',
  extensions: 'T1-domains/_unsorted/extensions',
  monitor: 'T1-domains/_unsorted/monitor',
  remotedev: 'T1-domains/_unsorted/remotedev',
  templates: 'T1-domains/_unsorted/templates',
  workflows: 'T1-domains/_unsorted/workflows',
  'ycode-borrowing': 'T1-domains/_unsorted/ycode-borrowing',
  taste: 'T1-domains/base/taste',
};

// Only the first segment participates in the lookup; a rehomed root dir keeps
// its inner shape. Unmapped names resolve exactly as before.
function _applyDataPaths(segments) {
  if (segments.length > 0) {
    const mapped = DATA_PATHS[segments[0]];
    if (mapped) {
      return [mapped, ...segments.slice(1)];
    }
  }
  return segments;
}

/**
 * Pure path resolution over DATA_PATHS — same mapping as getDataDir, no mkdir.
 * 供探测/候选取型使用：存在性检查不能有建目录副作用，否则「目录是否存在」
 * 永远为真，探测失去意义。
 */
function resolveDataPath(...segments) {
  return _resolveUnder(getDataHome(), segments);
}

let _cached = null;
let _cachedBaseHome = null;
let _cachedAppHome = null;
let _cachedPortable = null;

function getLegacyDataHome() {
  return path.join(os.homedir(), '.khyquant');
}

// The base home sibling of the legacy app territory. Consumers that migrate
// OLD base-home-relative state (e.g. learningCurriculum's
// `~/.khyquant/growth/learning_progress.json`) must resolve the legacy home
// through here instead of a bare os.homedir(), so the same home overrides that
// steer getBaseHome() (KHYOS_HOME / jest temp data home) apply uniformly and an
// isolated run never reads the real user's live ~/.khyquant files.
function getLegacyBaseHome() {
  // Legacy base-home territory sat beside the base home's parent. Since the
  // 2026-10-08 base-home merge the portable base home lives INSIDE the project
  // data home (works/data/khy/T1-domains/base), so anchor on works/data/
  // instead of the base home's parent there; non-portable keeps the ~/.khyos
  // sibling resolution.
  //
  // KHYOS_HOME wins unconditionally over the base home (see getBaseHome), so
  // when it IS set the legacy territory must sit beside THAT home — otherwise
  // the uniform-override contract above breaks and an isolated run (jest temp
  // data home) would read the real install tree instead of its own fixture.
  if (isPortableDeployment() && !process.env.KHYOS_HOME) {
    return path.join(getAppRoot(), 'works', 'data', '.khyquant');
  }
  return path.join(path.dirname(getBaseHome()), '.khyquant');
}

// TODO: [Eco-Arch-Unresolved] 现状存在两类「应用数据家」混用：
//   - 统一解析器 getDataHome() 默认 ~/.khy
//   - 多个服务（cleanupService/skillRegistry/adminService 等）硬编码 ~/.khyquant
// 将二者收敛到单一应用数据家、并将真正归属底座的表/文件迁出到 ~/.khyos，
// 属活体数据迁移，需人工设计迁移脚本（含回滚），不在无人值守流程内盲目执行。
//
// 收敛第一步（停止新增分叉，零数据丢失）：getAppHome() 是「应用数据家」的
// 唯一解析器。新增/改造的写入点必须经它而非再硬写 os.homedir()+'.khyquant'。
// 语义：legacy ~/.khyquant 若已有真实数据则 established-wins 原地继续读写
// （现有安装行为完全不变、绝不迁移）；否则收敛到统一解析器 getDataHome()
// 默认 ~/.khy。这样应用数据家只在「无遗留数据」的全新安装上收敛，老用户零感知。

/* ── pinned pointer (breadcrumb) ──────────────────────────────────────────────
 * The pointer ALWAYS lives on the system drive (under ~/.khy) so that, even when
 * the data home itself is relocated to e.g. D:\.khy, the breadcrumb is never lost
 * (no circular dependency). It records the resolved location so reboots / drive
 * enumeration changes never flip-flop the home, and a relocated home is never
 * "forgotten". */
function _pointerFile() {
  if (process.env.KHY_LOCATION_FILE) {
    return path.resolve(process.env.KHY_LOCATION_FILE);
  }
  return path.join(os.homedir(), '.khy', '.location.json');
}

/* ── portable-relative pointer form（便携相对指针）──────────────────────────
 * 整目录迁移自愈：位于便携根（KHYQUANT_PORTABLE_ROOT 或项目根）之下的指针路径
 * 写成 `~PORTABLE~/<相对路径>`（正斜杠分隔），读取时基于当前便携根还原为绝对
 * 路径。旧格式绝对路径保持可读（向后兼容）；当旧绝对路径已不存在时，按「路径
 * 中与当前便携根同名目录之后的尾部」拼到当前根尝试重定位（拖拽迁移后自动接上）。 */
const PORTABLE_POINTER_PREFIX = '~PORTABLE~';
const _POINTER_PATH_KEYS = ['dataHome', 'projectDataHome'];

function _portableRoot() {
  try {
    const configuredRoot = process.env.KHY_PORTABLE_ROOT || process.env.KHYQUANT_PORTABLE_ROOT;
    if (configuredRoot) {
      return path.resolve(configuredRoot);
    }
  } catch {
    /* fall through */
  }
  return getAppRoot();
}

/** 写入方向：便携根之下的绝对路径 → `~PORTABLE~/rel`；根外路径原样保留。 */
function _toPortablePointerValue(value) {
  try {
    if (typeof value !== 'string' || !value) {
      return value;
    }
    if (value.startsWith(PORTABLE_POINTER_PREFIX)) {
      return value;
    }
    const root = _portableRoot();
    const rel = path.relative(root, value);
    if (rel === '') {
      return PORTABLE_POINTER_PREFIX;
    }
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return PORTABLE_POINTER_PREFIX + '/' + rel.split(path.sep).join('/');
    }
  } catch {
    /* 保留绝对路径 */
  }
  return value;
}

/** 读取方向：`~PORTABLE~/rel` → 按当前便携根还原；旧绝对路径缺失时按尾部重定位自愈。 */
function _fromPortablePointerValue(value) {
  try {
    if (typeof value !== 'string' || !value) {
      return value;
    }
    if (value === PORTABLE_POINTER_PREFIX) {
      return _portableRoot();
    }
    if (
      value.startsWith(PORTABLE_POINTER_PREFIX + '/') ||
      value.startsWith(PORTABLE_POINTER_PREFIX + '\\')
    ) {
      return path.join(_portableRoot(), value.slice(PORTABLE_POINTER_PREFIX.length + 1));
    }
    if (path.isAbsolute(value) && !_exists(value)) {
      const root = _portableRoot();
      const marker = path.basename(root).toLowerCase();
      const parts = value.split('\\').join('/').split('/').filter(Boolean);
      const idx = parts.findIndex((p) => p.toLowerCase() === marker);
      if (idx !== -1 && idx < parts.length - 1) {
        const candidate = path.join(root, ...parts.slice(idx + 1));
        if (_exists(candidate)) {
          return candidate;
        }
      }
    }
  } catch {
    /* 原样返回 */
  }
  return value;
}

function _readPointer() {
  try {
    const raw = fs.readFileSync(_pointerFile(), 'utf8');
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object') {
      for (const key of _POINTER_PATH_KEYS) {
        if (typeof obj[key] === 'string') {
          obj[key] = _fromPortablePointerValue(obj[key]);
        }
      }
      return obj;
    }
  } catch {
    /* missing/corrupt → treated as no pointer */
  }
  return null;
}

/** Merge `patch` into the pointer and write atomically (temp + rename). */
function _writePointer(patch) {
  // Portable deployment: never write the system-drive breadcrumb. The data
  // home is always <portable root>/.khy — self-describing and moving with the
  // package — so a pointer under ~/.khy would only recreate files on the
  // system drive, violating the "portable leaves nothing on C:" contract.
  // (Pointer READS are unchanged; the portable branches never consult it.)
  if (isPortableDeployment()) {
    return null;
  }
  try {
    const file = _pointerFile();
    _ensureDir(path.dirname(file));
    const prev = _readPointer() || {};
    const next = {
      version: STORAGE_POINTER_VERSION,
      ...prev,
      ...patch,
      pinnedAt: new Date().toISOString(),
    };
    for (const key of _POINTER_PATH_KEYS) {
      if (typeof next[key] === 'string') {
        next[key] = _toPortablePointerValue(next[key]);
      }
    }
    const tmp = `${file}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
    fs.renameSync(tmp, file);
    return next;
  } catch {
    return null;
  }
}

function _exists(p) {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/** A data home is "established" if it exists and holds real content. */
function _isEstablished(dir) {
  try {
    if (!fs.existsSync(dir)) {
      return false;
    }
    const ignore = new Set(['.location.json', '.location-note-shown']);
    return fs.readdirSync(dir).some((n) => !ignore.has(n));
  } catch {
    return false;
  }
}

/**
 * Print a yellow warning line. Low-level util: render the color HERE via chalk
 * rather than reaching up into the cli layer (`cli/formatters`). That upward
 * import is a layering inversion that would drag this leaf util — and every
 * module that imports it — into a giant require cycle. chalk is a leaf npm dep.
 */
function _warnLine(msg) {
  try {
    const chalk = require('chalk');
    console.warn(chalk.yellow('  ⚠ ') + msg);
  } catch {
    try {
      console.warn('  ⚠ ' + msg);
    } catch {
      /* ignore */
    }
  }
}

/** Loud, truthful warning when a pinned target is currently unreachable. */
function _warnPointerTargetMissing(missingPath, fallback) {
  _warnLine(`khy 数据家位置 ${missingPath} 当前不可访问（可能是可移动盘未挂载）。`);
  _warnLine(
    `本次临时使用 ${fallback}；重新挂载该盘即恢复（不会迁移或新建数据，运行 \`khy storage status\` 查看）。`
  );
}

/**
 * Get the khy OS data home directory path.
 *
 * 不变式（T-061 批44 补记，改动本函数前必读）：**每个分支都在返回前 _ensureDir
 * 建目录**（1/2/2b 直接 ensure，3/4/5 经 _pinDataHome，1.5 经 getProjectDataHome
 * 的同构保证）—— 首次解析永不返回不存在的路径。副作用即契约：上百处方按
 * 「getDataHome() 返回的目录已存在」书写（apiKeyPool/baseSelfCheckService 等在
 * 模块加载期解析后直接往里面写文件）。唯一例外是 `_cached` 命中分支：缓存路径
 * 不重复 ensure——若目录在首次解析后被外部删除，后续解析不会重建它，需要目录
 * 的调用方应经 getDataDir()（自带 ensure）或自行 mkdir。
 * 该不变式的一个下游后果：envRepair._repairConfigHome 的「全新缺失 → 创建」
 * 分支在任何单次解析内都被本函数抢先（详见该函数 REACHABILITY 注释）——拆分
 * 「解析/建目录」职责前必须评估这条不变式的全部依赖方。
 *
 * @returns {string} Absolute path to data directory (created if necessary)
 */
function getDataHome() {
  if (_cached) {
    return _cached;
  }

  // 1. Explicit override
  if (process.env.KHY_DATA_HOME) {
    _cached = process.env.KHY_DATA_HOME;
    _ensureDir(_cached);
    return _cached;
  }

  // 1.5 Portable deployment: all khy data lives under the project-scoped data
  // home (<install root>/.khy) so nothing is written to the system drive. The
  // pointer is intentionally neither consulted nor written here; the env var
  // is exported so child processes inherit the same resolution.
  if (isPortableDeployment()) {
    _cached = getProjectDataHome();
    process.env.KHY_DATA_HOME = _cached;
    return _cached;
  }

  const systemDefault = path.join(os.homedir(), '.khy');

  // 2. Pinned pointer — honor only if the target still exists on disk.
  const pointer = _readPointer();
  if (pointer && pointer.dataHome) {
    if (_exists(pointer.dataHome)) {
      _cached = pointer.dataHome;
      _ensureDir(_cached);
      process.env.KHY_DATA_HOME = _cached;
      return _cached;
    }
    // Target missing (removable drive unplugged): warn LOUDLY, fall back to the
    // system default for THIS run only. DO NOT rewrite the pointer and DO NOT
    // auto-pick a new drive — re-attaching restores; never fork a divergent home.
    _warnPointerTargetMissing(pointer.dataHome, systemDefault);
    _cached = systemDefault;
    _ensureDir(_cached);
    process.env.KHY_DATA_HOME = _cached;
    return _cached;
  }

  // 3. Established-wins: an existing non-empty ~/.khy is pinned in place.
  if (_isEstablished(systemDefault)) {
    return _pinDataHome(systemDefault, 'established-wins', 'system');
  }

  // 4. Fresh install: auto-pick the largest-free non-system drive, if any.
  try {
    const sr = require('./storageRoots');
    const best = sr.pickBestNonSystemDrive();
    if (best) {
      const dir = path.join(best.root, '.khy');
      const result = _pinDataHome(dir, 'fresh-auto-pick', 'non-system-drive');
      try {
        sr.noteIfOutsideSystemDrive({ dir, source: 'non-system-drive' });
      } catch {
        /* best-effort */
      }
      return result;
    }
  } catch {
    /* storageRoots unavailable → system default */
  }

  // 5. System-drive default.
  return _pinDataHome(systemDefault, 'system-default', 'system');
}

function _pinDataHome(dir, reason, source) {
  _ensureDir(dir);
  _cached = dir;
  process.env.KHY_DATA_HOME = dir;
  _writePointer({ dataHome: dir, source, pinnedReason: reason });
  return dir;
}

/**
 * Get a subdirectory under data home.
 * @param {...string} segments Path segments relative to data home
 * @returns {string} Absolute path (directory created)
 */
function getDataDir(...segments) {
  const home = getDataHome();
  const dir = _resolveUnder(home, segments);
  _ensureDir(dir);
  return dir;
}

let _cachedAppRoot = null;
let _cachedProjectDataHome = null;

/**
 * Resolve the KHY-OS project/install root.
 *
 * ⚠ 路径层数随目录物理化变过 —— 改之前先核对本文件的**实际**落点：
 *   · 旧布局 `<root>/services/backend/src/utils/dataHome.js` → 上溯 **4** 层
 *   · 现布局 `<root>/runtime/node/backend/src/utils/dataHome.js` → 上溯 **5** 层
 *     （utils → src → backend → node → runtime → root）
 * BUG-018 的根因就是方案 P 迁移时「代码回溯层数已改、注释没改」，
 * 后来者照注释把 5 改回 4 → 数据家锚到 `runtime/works/data/khy` 空壳。
 * 现值 5 层由实测校验：`getAppRoot()` 必须等于仓库根。
 * Overridable via KHY_OS_ROOT.
 *
 * @returns {string} Absolute path to the KHY-OS project root
 */
function getAppRoot() {
  if (_cachedAppRoot) {
    return _cachedAppRoot;
  }
  if (process.env.KHY_OS_ROOT) {
    _cachedAppRoot = path.resolve(process.env.KHY_OS_ROOT);
    return _cachedAppRoot;
  }
  _cachedAppRoot = path.resolve(__dirname, '..', '..', '..', '..', '..');
  return _cachedAppRoot;
}

/**
 * Get the project-scoped data home (sessions/trajectories/memory).
 *
 * Same system-drive-safe policy as getDataHome(), but MORE CONSERVATIVE because
 * it hosts live sessions/DB/memory: an existing non-empty <appRoot>/.khy is
 * always pinned in place (the common case for existing installs — never moved).
 * Only a truly fresh project home relocates to a non-system drive.
 * Overridable via KHY_PROJECT_DATA_HOME (takes precedence over KHY_OS_ROOT).
 *
 * @returns {string} Absolute path (created if necessary)
 */
function getProjectDataHome() {
  if (_cachedProjectDataHome) {
    return _cachedProjectDataHome;
  }

  // 1. Explicit override
  if (process.env.KHY_PROJECT_DATA_HOME) {
    _cachedProjectDataHome = path.resolve(process.env.KHY_PROJECT_DATA_HOME);
    _ensureDir(_cachedProjectDataHome);
    return _cachedProjectDataHome;
  }

  // B档 W9′（2026-10-02）：项目数据家迁入 works/data/（§22 R1）；旧路径无别名——全仓经访问器解析，无其他硬编码（实测）。存量数据随本批搬移。
  const appDefault = path.join(getAppRoot(), 'works', 'data', 'khy');

  // 2. Pinned pointer — honor only if the target still exists.
  const pointer = _readPointer();
  if (pointer && pointer.projectDataHome) {
    if (_exists(pointer.projectDataHome)) {
      _cachedProjectDataHome = pointer.projectDataHome;
      _ensureDir(_cachedProjectDataHome);
      return _cachedProjectDataHome;
    }
    _warnPointerTargetMissing(pointer.projectDataHome, appDefault);
    _cachedProjectDataHome = appDefault;
    _ensureDir(_cachedProjectDataHome);
    return _cachedProjectDataHome;
  }

  // 3. Established-wins: existing non-empty <appRoot>/.khy pinned in place.
  if (_isEstablished(appDefault)) {
    return _pinProjectDataHome(appDefault, 'established-wins', 'system');
  }

  // 4. Fresh: auto-pick the largest-free non-system drive, if any.
  try {
    const sr = require('./storageRoots');
    const best = sr.pickBestNonSystemDrive();
    if (best) {
      const dir = path.join(best.root, '.khy-project');
      const result = _pinProjectDataHome(dir, 'fresh-auto-pick', 'non-system-drive');
      try {
        sr.noteIfOutsideSystemDrive({ dir, source: 'non-system-drive' });
      } catch {
        /* best-effort */
      }
      return result;
    }
  } catch {
    /* storageRoots unavailable → default */
  }

  // 5. Default <appRoot>/.khy
  return _pinProjectDataHome(appDefault, 'system-default', 'system');
}

function _pinProjectDataHome(dir, reason, source) {
  _ensureDir(dir);
  _cachedProjectDataHome = dir;
  _writePointer({ projectDataHome: dir, projectSource: source, projectPinnedReason: reason });
  return dir;
}

/* ── 档位根外迁：T3 归档 / T4 暂存可移出仓库（2026-11-26 用户裁决）──────────
 *
 * 背景：仓库体积治理的实测结论是——**膨胀的主因不是「产物没清」，而是数据家
 * 长在仓库里**（T3 归档 + T4 暂存实测 451 MB）。T0/T1 是活体数据
 * （session / memory / credentials），搬动风险高，本轮不动；T3/T4 语义上
 * 是「归档」与「暂存」，搬出去不影响活体读写。
 *
 * 解析顺序（从高到低）：
 *   1. env 覆盖：KHY_ARCHIVE_HOME / KHY_TRANSIENT_HOME
 *   2. **仓内标记文件** `<projectDataHome>/tier-roots.json`（主机制）
 *   3. 系统盘指针：~/.khy/.location.json 的 archiveHome / transientHome 键
 *   4. 默认：项目数据家内的 T3-archives / T4-transient
 *
 * 为什么标记文件是主机制而不是 env：env 的生效时刻取决于 dotenv 何时加载，
 * 而本仓有模块在**导入期**就解析数据家（见 getDataHome() 的不变式注释）——
 * 顺序一旦错开，就会出现「旧路径在写、新路径在读」的分脑。标记文件是
 * 同步读取的，与进程启动顺序无关。
 *
 * **关键不变量**：默认解析值与改动前逐字节同值，所以「不迁出」= 零行为变化；
 * 只有显式登记了外部落点时，T3/T4 才改指别处。
 *
 * 注意：应用数据家（getDataHome）与项目数据家同源时（便携模式，实测本机即如此）
 * 才一起改指；两者分离时应用家保持原样——否则用户级与应用级归档会混到一处。
 */

/** 仓内标记文件：记录 T3/T4 的（可能仓外的）落点。 */
function _tierRootsMarker() {
  return path.join(getProjectDataHome(), 'tier-roots.json');
}

/** 读仓内标记文件（不存在 / 解析失败 → 空对象，不抛）。 */
function _readTierRootsMarker() {
  try {
    const raw = fs.readFileSync(_tierRootsMarker(), 'utf8').replace(/^﻿/, '');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** 档位根解析：env → 仓内标记 → 系统盘指针 → 项目数据家内的默认落点。 */
function _tierHome(envKey, markerKey, pointerKey, fallbackRel) {
  const override = process.env[envKey];
  if (override) return path.resolve(override);
  const marker = _readTierRootsMarker();
  if (typeof marker[markerKey] === 'string' && marker[markerKey]) {
    return path.resolve(marker[markerKey]);
  }
  const pointer = _readPointer();
  if (pointer && typeof pointer[pointerKey] === 'string' && _exists(pointer[pointerKey])) {
    return pointer[pointerKey];
  }
  return path.join(getProjectDataHome(), fallbackRel);
}

/** T3 归档根（logs / backups / db_backup / audit-trajectory …）。 */
function getArchiveHome() {
  return _tierHome('KHY_ARCHIVE_HOME', 'archiveHome', 'archiveHome', 'T3-archives');
}

/** T4 暂存根（tmp / diag / r231-sb …）。 */
function getTransientHome() {
  return _tierHome('KHY_TRANSIENT_HOME', 'transientHome', 'transientHome', 'T4-transient');
}

/**
 * 把 T3/T4 档位根改指到（可能仓外的）归档根 / 暂存根。
 * 默认解析到项目数据家内——与旧实现同值，故未外迁时行为逐字节不变。
 *
 * 注意 DATA_PATHS 的值是**带斜杠的单串**（'T3-archives/logs'），所以档位名要
 * 按第一个 '/' 切出来，不能直接拿 segments[0] 比。
 */
function _applyTierRoots(segments) {
  if (segments.length === 0) return segments;
  const first = segments[0];
  const slash = first.indexOf('/');
  const tier = slash === -1 ? first : first.slice(0, slash);
  const tail = slash === -1 ? [] : [first.slice(slash + 1)];
  if (tier === 'T3-archives') return [getArchiveHome(), ...tail, ...segments.slice(1)];
  if (tier === 'T4-transient') return [getTransientHome(), ...tail, ...segments.slice(1)];
  return segments;
}

/** 档位根可能是绝对路径（仓外落点），此时不能拼在 home 底下。 */
function _joinHome(home, segments) {
  if (segments.length && path.isAbsolute(segments[0])) return path.join(...segments);
  return path.join(home, ...segments);
}

/**
 * 统一的落点解析：逻辑名 → 档位相对路径 → 必要时改指档位根 → 绝对路径。
 * @param home 该调用方所属的数据家
 */
function _resolveUnder(home, segments) {
  const mapped = _applyDataPaths(segments);
  const rooted = home === getProjectDataHome() ? _applyTierRoots(mapped) : mapped;
  return _joinHome(home, rooted);
}

/* ── 可见别名已废除（2026-11-19 用户裁决）────────────────────────────────────
 * 仓库不再使用 junction/symlink：khy-Trajectory 可见别名机制
 * （_ensureVisibleAlias / _linkTargetOf）已整体拆除。项目数据家就是
 * works/data/khy 真目录，文件管理器与 ls 直接看真目录，无需别名中转。
 * .gitignore 的 khy-Trajectory 条目留作历史兜底；磁盘上的存量别名不会被
 * 重建，也不再被任何消费方依赖，摘除留待人工。 */

/**
 * Get a subdirectory under the project-scoped data home.
 * @param {...string} segments Path segments relative to the project data home
 * @returns {string} Absolute path (directory created)
 */
function getProjectDataDir(...segments) {
  const dir = _resolveUnder(getProjectDataHome(), segments);
  _ensureDir(dir);
  return dir;
}

/**
 * Resolve a path under the project data home **without creating anything**.
 *
 * getProjectDataDir() 把末级也当**目录**建出来 —— 拿它解析文件路径
 * （sessions.db / taskboard.db / *.json 这类登记在 DATA_PATHS 里的文件项）
 * 会在全新数据家里造出一个同名目录：SQLite 随后报「unable to open database
 * file」，搜索索引与分组功能整个静默停用（没有任何报错可循）。
 * 文件路径走这个解析器：只算路径 + 建父目录，不建末级。
 *
 * @param {...string} segments Path segments relative to the project data home
 * @returns {string} Absolute path (parent directory ensured, target not created)
 */
function getProjectDataPath(...segments) {
  const target = _resolveUnder(getProjectDataHome(), segments);
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
  } catch {
    /* best-effort: the caller gets the real error when opening the file */
  }
  return target;
}

// Memo of directories already ensured this process: getDataDir()-style
// helpers run on hot request paths, and a redundant mkdirSync is still a
// synchronous syscall (~1-15ms each on Windows) that adds up per request.
const _ensuredDirs = new Set();

function _ensureDir(dir) {
  if (_ensuredDirs.has(dir)) {
    return;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    _ensuredDirs.add(dir);
  } catch {
    /* ignore */
  }
}

/**
 * Gate: KHY_APP_HOME_LIVE_RESOLVE (default ON). When on, getAppHome() does NOT
 * cache the non-established fallback, so a reader re-checks legacy establishment
 * on every call and converges onto ~/.khyquant once a producer writes it (timely
 * admin↔user sync). Off ({0,false,off,no}) → historical freeze-on-first-call.
 */
function _appHomeLiveResolveEnabled() {
  const raw = process.env.KHY_APP_HOME_LIVE_RESOLVE;
  if (raw == null) {
    return true;
  }
  const v = String(raw).trim().toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

/**
 * Get the APPLICATION data home — the single source of truth for service data
 * that historically hardcoded `os.homedir()/.khyquant`.
 *
 * Resolution (legacy-safe, zero migration):
 *   1. KHY_APP_HOME explicit override.
 *   2. established-wins: if legacy ~/.khyquant already holds real data, keep
 *      reading it in place (existing installs behave EXACTLY as before — no
 *      data is moved, copied, or hidden).
 *   3. otherwise converge on the unified resolver getDataHome() (~/.khy).
 *
 * This stops new write sites from forking onto a fourth divergent root: every
 * service that used to do `path.join(os.homedir(), '.khyquant', …)` should call
 * getAppHome()/getAppDataDir() instead. See [Eco-Arch-Unresolved] above.
 *
 * @returns {string} Absolute path to the application data home (created)
 */
function getAppHome() {
  if (_cachedAppHome) {
    return _cachedAppHome;
  }
  if (process.env.KHY_APP_HOME) {
    _cachedAppHome = path.resolve(process.env.KHY_APP_HOME);
    _ensureDir(_cachedAppHome);
    return _cachedAppHome;
  }
  // Portable deployment: skip the legacy ~/.khyquant established-wins probe
  // and converge directly onto the unified resolver (which resolves to the
  // project-scoped data home in portable mode). The portable decision is
  // stable within a process, so caching here is safe.
  if (isPortableDeployment()) {
    _cachedAppHome = getDataHome();
    return _cachedAppHome;
  }
  const legacy = getLegacyDataHome();
  if (_isEstablished(legacy)) {
    // Legacy establishment is monotonic within a process (content is not
    // removed) → this decision is stable, so cache it.
    _cachedAppHome = legacy;
    _ensureDir(_cachedAppHome);
    return _cachedAppHome;
  }
  // Legacy ~/.khyquant not yet established → fall back to the unified resolver.
  //
  // 及时同步(admin↔user data):this fallback is NOT stable — a data producer
  // (growthService/tokenUsageService/userProfile/… which write ~/.khyquant) may
  // establish the legacy home LATER in the same process. If we cache the
  // fallback here, an early reader (e.g. adminService, resolved at require time)
  // is pinned to the empty ~/.khy for the whole process and never converges onto
  // the user data — the admin dashboard shows empty/parallel stores until a
  // restart. Leaving it uncached lets the NEXT call upgrade to the now-established
  // legacy home, so admin and user data converge in a timely manner.
  //
  // Gate off (KHY_APP_HOME_LIVE_RESOLVE={0,false,off,no}) → byte-revert to the
  // historical freeze-on-first-call behavior.
  if (_appHomeLiveResolveEnabled()) {
    return getDataHome();
  }
  _cachedAppHome = getDataHome();
  return _cachedAppHome;
}

/**
 * Get a subdirectory under the application data home.
 * @param {...string} segments Path segments relative to the application home
 * @returns {string} Absolute path (directory created)
 */
function getAppDataDir(...segments) {
  const dir = path.join(getAppHome(), ...segments);
  _ensureDir(dir);
  return dir;
}

/**
 * Get the ECOSYSTEM BASE (khyos) data home.
 *
 * Non-portable: ~/.khyos (historical, unchanged). Portable deployments resolve
 * to <portable root>/.khyos instead, so base-owned data travels with the install
 * directory instead of being pinned to the system drive (~/.khyos). Override via
 * KHYOS_HOME (wins unconditionally, mirroring KHY_DATA_HOME semantics).
 *
 * Additive by design: nothing is migrated here automatically — it establishes
 * the standard location for genuinely base-owned data going forward. Legacy
 * ~/.khyos data on portable installs is migrated once by `khy storage migrate`
 * (server-driven, rollbackable); the resolver only selects the location.
 *
 * @returns {string} Absolute path to the base data home (created if necessary)
 */
function getBaseHome() {
  if (_cachedBaseHome) {
    return _cachedBaseHome;
  }
  // KHYOS_HOME override wins unconditionally (matches KHY_DATA_HOME behavior).
  if (process.env.KHYOS_HOME) {
    _cachedBaseHome = path.resolve(process.env.KHYOS_HOME);
  } else if (isPortableDeployment()) {
    // Portable: keep base data inside the install tree. 2026-10-08 (user
    // adjudication): the base home merged INTO the project data home at
    // works/data/khy/T1-domains/base. Nothing in-tree maintains the
    // works/data/khyos compatibility junction any more (2026-11-19
    // no-junction/symlink adjudication); disk remnants are stale artifacts.
    // Resolved lazily (never at require time) so the portable decision is
    // always final by the time any base store reads it.
    _cachedBaseHome = path.join(getAppRoot(), 'works', 'data', 'khy', 'T1-domains', 'base');
  } else {
    _cachedBaseHome = path.join(os.homedir(), '.khyos');
  }
  _ensureDir(_cachedBaseHome);
  return _cachedBaseHome;
}

/**
 * Get a subdirectory under the base (khyos) data home.
 * @param {...string} segments Path segments relative to the base home
 * @returns {string} Absolute path (directory created)
 */
function getBaseDataDir(...segments) {
  const dir = path.join(getBaseHome(), ...segments);
  _ensureDir(dir);
  return dir;
}

/**
 * Build a read-only report of where every home currently resolves, plus disk
 * facts. Backs `khy storage status`. Resolving the homes pins the pointer (the
 * status command intentionally reports the real, stable location).
 */
function getStorageReport() {
  let sr = null;
  try {
    sr = require('./storageRoots');
  } catch {
    /* optional */
  }
  const systemRoot = sr
    ? sr.getSystemDriveRoot()
    : process.platform === 'win32'
      ? `${process.env.SystemDrive || 'C:'}\\`
      : '/';
  return {
    homes: {
      dataHome: getDataHome(),
      projectDataHome: getProjectDataHome(),
      baseHome: getBaseHome(),
    },
    pointer: _readPointer(),
    pointerFile: _pointerFile(),
    systemRoot,
    systemFree: sr ? sr.freeBytesFor(systemRoot) : 0,
    systemTotal: sr ? sr.totalBytesFor(systemRoot) : 0,
    nonSystemDrives: sr ? sr.listNonSystemDrives() : [],
  };
}

/**
 * Detect a portable deployment: KHYQUANT_PORTABLE_ROOT is set explicitly, or
 * the install root carries a `.portable` marker file. Portable installs keep
 * per-install data (e.g. memory) under the project-scoped data home so the
 * whole directory can be moved across machines/drives without leaving data
 * behind on the system drive.
 * @returns {boolean}
 */
function isPortableDeployment() {
  if (_cachedPortable !== null) {
    return _cachedPortable;
  }
  try {
    if (process.env.KHY_PORTABLE_ROOT || process.env.KHYQUANT_PORTABLE_ROOT) {
      _cachedPortable = true;
      return _cachedPortable;
    }
    _cachedPortable = fs.existsSync(path.join(_portableRoot(), '.portable'));
  } catch {
    _cachedPortable = false;
  }
  return _cachedPortable;
}

/**
 * Get the canonical MEMORY data directory (created), shared by the dreaming/
 * consolidation side. Portable deployments (.portable marker or
 * KHYQUANT_PORTABLE_ROOT) resolve to getProjectDataHome()/memory — the same
 * root memdir/paths.js resolves to — so memory travels with the install
 * directory instead of being pinned to the system-drive data home by the
 * pointer. Regular installs keep the historical getDataDir('memory') behavior
 * unchanged.
 *
 * @param {...string} segments Extra path segments under the memory dir
 * @returns {string} Absolute path (directory created)
 */
function getMemoryDataDir(...segments) {
  if (isPortableDeployment()) {
    return getProjectDataDir('memory', ...segments);
  }
  return getDataDir('memory', ...segments);
}

/**
 * Resolve the user's Desktop folder path.
 *
 * Resolution order:
 *   1. KHY_DESKTOP_PATH env var (explicit override)
 *   2. Windows: read from registry key HKCU\...\User Shell Folders\Desktop
 *      (handles users who moved Desktop to a non-default location)
 *   3. Fallback: os.homedir()/Desktop
 *
 * Fail-soft: any error → fallback to homedir/Desktop.
 * @returns {string} Absolute path to the Desktop folder
 */
function getDesktopPath() {
  // 1. Explicit override
  const override = process.env.KHY_DESKTOP_PATH;
  if (override && String(override).trim()) {
    return path.resolve(String(override).trim());
  }

  // 2. Windows: query the registry for the real Desktop location
  if (process.platform === 'win32') {
    try {
      const { execSync } = require('child_process');
      const out = execSync(
        'reg query "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders" /v Desktop 2>nul',
        { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] }
      );
      const match = out.match(/REG_EXPAND_SZ\s+([^\r\n]+)/);
      if (match && match[1]) {
        let desktop = match[1].trim();
        // Expand environment variables like %USERPROFILE%
        desktop = desktop.replace(/%([^%]+)%/g, (_, key) => process.env[key] || '');
        const resolved = path.resolve(desktop);
        if (fs.existsSync(resolved)) {
          return resolved;
        }
      }
    } catch {
      /* fall through to fallback */
    }
  }

  // 3. Fallback
  return path.join(os.homedir(), 'Desktop');
}

/** Test helper: clear all resolution caches so policy re-runs from scratch. */
function _resetStorageCaches() {
  _cached = null;
  _cachedBaseHome = null;
  _cachedAppHome = null;
  _cachedAppRoot = null;
  _cachedProjectDataHome = null;
  _cachedPortable = null;
}

module.exports = {
  // Logical-name → tier-relative path table; consumers that resolve an explicit
  // dataHome (tests, desktop overrides) need the same mapping getDataDir uses.
  DATA_PATHS,
  getDataHome,
  getDataDir,
  resolveDataPath,
  getLegacyDataHome,
  getLegacyBaseHome,
  getAppHome,
  getAppDataDir,
  _appHomeLiveResolveEnabled,
  getAppRoot,
  getProjectDataHome,
  getProjectDataDir,
  getProjectDataPath,
  // 档位根外迁（T3 归档 / T4 暂存）—— 见文件内「档位根外迁」段
  getArchiveHome,
  getTransientHome,
  getMemoryDataDir,
  isPortableDeployment,
  getBaseHome,
  getBaseDataDir,
  getStorageReport,
  // pointer/internal helpers (used by cli/handlers/storage.js and tests)
  _readPointer,
  _writePointer,
  _pointerFile,
  _portableRoot,
  _toPortablePointerValue,
  _fromPortablePointerValue,
  _isEstablished,
  _resetStorageCaches,
  getDesktopPath,
};
