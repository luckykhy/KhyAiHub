'use strict';

const {
  DataLayoutError,
  applyCliArgs,
  applyLegacyDataEnv,
  createDataPaths,
  readConfig,
} = require('./dataPaths');

const STRICT_OFF = '0';

function _warn(err, warn) {
  const log = typeof warn === 'function' ? warn : (msg) => console.warn(msg);
  log(`[data-layout] ${err.message}`);
}

/**
 * 启动前自检：env 加载后、任何数据家解析之前调用。
 * strict 下任一失败即抛 DataLayoutError；逃生门只降级告警，不回写老变量。
 */
function run(opts = {}) {
  const env = opts.env || process.env;
  if (opts.argv && opts.argv.length) applyCliArgs(opts.argv, env);
  const strict = String(env.APP_STRICT_DATA_HOME ?? '') !== STRICT_OFF;
  let cfg;
  try {
    cfg = readConfig([], env);
  } catch (err) {
    if (strict || !(err instanceof DataLayoutError)) throw err;
    _warn(err, opts.warn);
    return { degraded: true, error: err };
  }
  const paths = createDataPaths(cfg, opts);
  if (!strict) {
    try {
      paths.init();
      applyLegacyDataEnv(paths, env);
    } catch (err) {
      // Explicit legacy data-home contract (launcher pinned KHY_DATA_HOME and
      // set APP_STRICT_DATA_HOME=0): no APP_* roots are expected, so this is
      // the configured path, not a misconfiguration. Stay quiet; dataHome.js
      // resolves through the KHY_* legacy chain.
      if (env && env.KHY_DATA_HOME && !env.APP_DATA_DIR) {
        return { degraded: true, paths };
      }
      _warn(err, opts.warn);
      return { degraded: true, error: err, paths };
    }
    return { degraded: true, paths };
  }
  const layout = paths.init();
  applyLegacyDataEnv(paths, env);
  return { cfg, paths, layout };
}

module.exports = { run };
