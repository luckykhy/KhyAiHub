'use strict';

const fs = require('fs');
const path = require('path');

const { DATA_PATHS } = require('../storage/logicalPaths');

const ENVS = new Set(['dev', 'test', 'prod']);
const EXTRA_PATHS = { uploads: 'T1-domains/uploads', models: 'T1-domains/models' };
const CLI_FLAGS = {
  env: 'APP_ENV',
  'data-dir': 'APP_DATA_DIR',
  'config-dir': 'APP_CONFIG_DIR',
  'log-dir': 'APP_LOG_DIR',
  'tmp-dir': 'APP_TMP_DIR',
};
const INIT_DIRS = [
  'T0-authoritative/state',
  'T1-domains',
  'T2-regenerable/cache',
  'T3-archives/logs',
  'T4-transient/tmp',
  'uploads',
  'models',
];

class DataLayoutError extends Error {
  constructor(code, message, hint) {
    super(`[${code}] ${message}${hint ? `\n  ${hint}` : ''}`);
    this.name = 'DataLayoutError';
    this.code = code;
  }
}

function isAbsoluteLike(value) {
  return (
    typeof value !== 'string' ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:/.test(value)
  );
}

function realpathExisting(target) {
  let cur = path.resolve(target);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(cur), ...tail.reverse());
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function isInside(parent, child) {
  const rel = path.relative(realpathExisting(parent), realpathExisting(child));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function applyCliArgs(argv = process.argv.slice(2), env = process.env) {
  // CLI 参数在入口处写回同一份 env，不另建第二套真源；此处只注入、不校验，
  // 以免 --help / --version / repair 快速路径被 fail-fast 拦掉。
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].startsWith('--') ? argv[i].slice(2) : '';
    const target = CLI_FLAGS[key];
    if (target && i + 1 < argv.length && argv[i + 1] && !argv[i + 1].startsWith('--')) {
      env[target] = argv[i + 1];
      i += 1;
    }
  }
  return env;
}

function readConfig(argv = [], env = process.env) {
  applyCliArgs(argv, env);

  const cfg = {
    env: env.APP_ENV || 'dev',
    dataDir: env.APP_DATA_DIR || '',
    configDir: env.APP_CONFIG_DIR || '',
    logDir: env.APP_LOG_DIR || '',
    tmpDir: env.APP_TMP_DIR || '',
    secretsDir: env.APP_SECRETS_DIR || '',
    archiveDir: env.APP_ARCHIVE_DIR || '',
    transientDir: env.APP_TRANSIENT_DIR || '',
    strict: env.APP_STRICT_DATA_HOME !== '0',
    legacyRoots: {},
  };

  if (!ENVS.has(cfg.env)) {
    throw new DataLayoutError(
      'APP_ENV_INVALID',
      `APP_ENV 非法: ${cfg.env}`,
      '允许 dev / test / prod'
    );
  }
  if (cfg.strict && (!cfg.dataDir || !cfg.configDir)) {
    throw new DataLayoutError(
      'DATA_DIR_NOT_INJECTED',
      '数据根目录未注入，启动中止',
      '请设置 APP_DATA_DIR 与 APP_CONFIG_DIR（参见 .env.example），或由启动器 / 部署平台注入'
    );
  }
  for (const [label, value] of Object.entries({
    APP_DATA_DIR: cfg.dataDir,
    APP_CONFIG_DIR: cfg.configDir,
    APP_LOG_DIR: cfg.logDir,
    APP_TMP_DIR: cfg.tmpDir,
    APP_SECRETS_DIR: cfg.secretsDir,
    APP_ARCHIVE_DIR: cfg.archiveDir,
    APP_TRANSIENT_DIR: cfg.transientDir,
  })) {
    if (value && !path.isAbsolute(value)) {
      throw new DataLayoutError('DATA_DIR_NOT_ABSOLUTE', `${label} 必须是绝对路径: ${value}`);
    }
  }
  if (env.APP_LEGACY_DATA_ROOTS) {
    let parsed;
    try {
      parsed = JSON.parse(env.APP_LEGACY_DATA_ROOTS);
    } catch (e) {
      throw new DataLayoutError(
        'LEGACY_ROOTS_INVALID',
        'APP_LEGACY_DATA_ROOTS 只接受 JSON 字面量',
        e.message
      );
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DataLayoutError('LEGACY_ROOTS_INVALID', 'APP_LEGACY_DATA_ROOTS 必须是 JSON 对象');
    }
    for (const [name, rel] of Object.entries(parsed)) {
      if (isAbsoluteLike(rel) || String(rel).split(/[\\/]/).includes('..')) {
        throw new DataLayoutError(
          'LEGACY_ROOTS_INVALID',
          `旧路径映射必须是相对路径: ${name} -> ${rel}`
        );
      }
    }
    cfg.legacyRoots = parsed;
  }
  return cfg;
}

function ensureDir(dir, label, opts = {}) {
  if (!dir || !path.isAbsolute(dir)) {
    throw new DataLayoutError('DATA_DIR_NOT_ABSOLUTE', `${label} 必须是绝对路径: ${dir}`);
  }
  let st;
  try {
    st = fs.statSync(dir);
  } catch (e) {
    if (e.code !== 'ENOENT') {
      throw new DataLayoutError('DATA_DIR_STAT_FAILED', `${label} 不可访问: ${dir} (${e.code})`);
    }
    try {
      fs.mkdirSync(dir, { recursive: true, mode: opts.secret ? 0o700 : 0o750 });
    } catch (e2) {
      throw new DataLayoutError('DATA_DIR_CREATE_FAILED', `${label} 无法创建: ${dir} (${e2.code})`);
    }
    st = fs.statSync(dir);
  }
  if (!st.isDirectory()) {
    throw new DataLayoutError('DATA_DIR_NOT_DIRECTORY', `${label} 不是目录: ${dir}`);
  }
  if (opts.secret && process.platform !== 'win32') {
    try {
      fs.chmodSync(dir, 0o700);
    } catch (e) {
      throw new DataLayoutError(
        'DATA_DIR_PERMISSION_FAILED',
        `${label} 无法收紧权限: ${dir} (${e.code})`
      );
    }
  }
  // accessSync(W_OK) 在 Windows 只看只读属性，断网映射盘与虚拟挂载会误报；唯一可信的是真写一次
  const probe = path.join(
    dir,
    `.khy-write-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  try {
    fs.writeFileSync(probe, 'ok', { flag: 'wx', mode: 0o600 });
    try {
      fs.unlinkSync(probe);
    } catch (e) {
      if (!(process.platform === 'win32' && (e.code === 'EPERM' || e.code === 'EBUSY'))) throw e;
    }
  } catch (e) {
    throw new DataLayoutError(
      'DATA_DIR_NOT_WRITABLE',
      `${label} 不可写: ${dir} (${e.code})`,
      '检查目录属主 / ACL / 只读属性 / 挂载权限'
    );
  }
  return dir;
}

function createDataPaths(cfg = readConfig(), opts = {}) {
  const sourceRoot = path.resolve(
    opts.sourceRoot || path.resolve(__dirname, '../../../../../..')
  );
  // APP_DATA_DIR / APP_CONFIG_DIR 按 <根>/<APP_ENV> 隔离；其余外部根按完整根使用，不加 env
  const root = cfg.dataDir ? path.resolve(cfg.dataDir, cfg.env) : '';
  const configDir = cfg.configDir ? path.resolve(cfg.configDir, cfg.env) : '';
  const secretsDir = cfg.secretsDir
    ? path.resolve(cfg.secretsDir)
    : cfg.configDir
      ? path.resolve(cfg.configDir, cfg.env, 'secrets')
      : '';

  for (const [label, value] of [
    ['APP_DATA_DIR', cfg.dataDir],
    ['APP_CONFIG_DIR', cfg.configDir],
    ['APP_SECRETS_DIR', cfg.secretsDir],
    ['APP_LOG_DIR', cfg.logDir],
    ['APP_TMP_DIR', cfg.tmpDir],
    ['APP_ARCHIVE_DIR', cfg.archiveDir],
    ['APP_TRANSIENT_DIR', cfg.transientDir],
  ]) {
    if (!value) continue;
    try {
      if (isInside(sourceRoot, value)) {
        throw new DataLayoutError(
          'DATA_DIR_INSIDE_SOURCE',
          `${label} 落在源码目录内: ${value}`,
          '请将外置目录指向源码目录之外的独立位置'
        );
      }
    } catch (e) {
      if (e instanceof DataLayoutError) throw e;
      throw new DataLayoutError('DATA_DIR_STAT_FAILED', `${label} 不可访问: ${value} (${e.code})`);
    }
  }

  const map = { ...DATA_PATHS, ...EXTRA_PATHS, ...cfg.legacyRoots };

  function resolve(logicalName, ...segments) {
    const rel = map[logicalName] || logicalName;
    if (typeof rel !== 'string' || isAbsoluteLike(rel)) {
      throw new DataLayoutError(
        'LOGICAL_NAME_UNMAPPED',
        `未登记的逻辑名或非法映射: ${logicalName}`
      );
    }
    const parts = [
      ...rel.split('/').filter(Boolean),
      ...segments.flatMap((s) => String(s).split(/[\\/]/)).filter(Boolean),
    ];
    if (parts.some((p) => p === '..' || p.includes('\0'))) {
      throw new DataLayoutError('PATH_TRAVERSAL', `路径含越界段: ${logicalName}`);
    }

    let base;
    if (cfg.logDir && parts[0] === 'T3-archives' && parts[1] === 'logs') {
      base = path.resolve(cfg.logDir, ...parts.slice(2));
    } else if (cfg.tmpDir && parts[0] === 'T4-transient' && parts[1] === 'tmp') {
      base = path.resolve(cfg.tmpDir, ...parts.slice(2));
    } else if (cfg.archiveDir && parts[0] === 'T3-archives') {
      base = path.resolve(cfg.archiveDir, ...parts.slice(1));
    } else if (cfg.transientDir && parts[0] === 'T4-transient') {
      base = path.resolve(cfg.transientDir, ...parts.slice(1));
    } else {
      base = path.join(root, ...parts);
    }

    const allowed = [root, cfg.logDir, cfg.tmpDir, cfg.archiveDir, cfg.transientDir].filter(
      Boolean
    );
    if (!allowed.some((r) => isInside(r, base))) {
      throw new DataLayoutError('PATH_ESCAPE', `解析结果越出授权根: ${logicalName}`);
    }
    return base;
  }

  function init() {
    if (!root || !configDir) {
      throw new DataLayoutError(
        'DATA_DIR_NOT_INJECTED',
        '数据根目录未注入，启动中止',
        '请设置 APP_DATA_DIR 与 APP_CONFIG_DIR（参见 .env.example），或由启动器 / 部署平台注入'
      );
    }
    ensureDir(root, 'APP_DATA_DIR');
    ensureDir(configDir, 'APP_CONFIG_DIR', { secret: true });
    if (secretsDir && secretsDir !== configDir)
      ensureDir(secretsDir, 'APP_SECRETS_DIR', { secret: true });
    for (const logicalName of INIT_DIRS) ensureDir(resolve(logicalName), logicalName);
    for (const [label, value] of [
      ['APP_LOG_DIR', cfg.logDir],
      ['APP_TMP_DIR', cfg.tmpDir],
      ['APP_ARCHIVE_DIR', cfg.archiveDir],
      ['APP_TRANSIENT_DIR', cfg.transientDir],
    ]) {
      if (value) ensureDir(value, label);
    }
    return {
      env: cfg.env,
      root,
      configDir,
      secretsDir,
      logDir: cfg.logDir || resolve('logs'),
      tmpDir: cfg.tmpDir || resolve('tmp'),
      archiveDir: cfg.archiveDir || resolve('T3-archives'),
      transientDir: cfg.transientDir || resolve('T4-transient'),
    };
  }

  return { cfg, root, configDir, secretsDir, resolve, init };
}

function applyLegacyDataEnv(paths, env = process.env) {
  // 老 KHY_* 消费者只读这些变量；外置真源生效后统一回写，避免仓内旧路径分叉。
  const legacy = {
    KHY_DATA_HOME: paths.root,
    KHY_PROJECT_DATA_HOME: paths.root,
    KHYQUANT_DATA_HOME: paths.root,
    KHY_APP_HOME: paths.root,
    KHYOS_HOME: paths.resolve('T1-domains/base'),
    KHY_ARCHIVE_HOME: paths.resolve('T3-archives'),
    KHY_TRANSIENT_HOME: paths.resolve('T4-transient'),
    KHY_CACHE_HOME: paths.resolve('cache'),
    KHY_LOG_HOME: paths.resolve('logs'),
    KHY_TEMP_HOME: paths.resolve('tmp'),
  };
  Object.assign(env, legacy);
  return env;
}

module.exports = {
  DataLayoutError,
  isInside,
  applyCliArgs,
  applyLegacyDataEnv,
  readConfig,
  ensureDir,
  createDataPaths,
};
