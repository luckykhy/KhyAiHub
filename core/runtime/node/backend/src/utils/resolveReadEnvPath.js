'use strict';

/**
 * resolveReadEnvPath.js — 读取面 .env 落点(B2.2)。
 *
 * 与写入面 resolveGatewayEnvPaths.js 分工:那边管写,这边管读;strict 外置模式下
 * 两边都解析到 <APP_CONFIG_DIR>/<APP_ENV>/.env。读写同源的调用方(admin 配置保存)
 * 共用本函数的返回值,否则会读外置、写仓内,把配置复制回源码目录。
 *
 * 优先级:KHY_ENV_FILE 显式覆盖 > strict 且外置 .env 存在 > 旧仓内路径(只读 + 一次 warning)。
 * APP_STRICT_DATA_HOME=0 与未注入 APP_* 时保持旧行为,与写入面契约一致。
 */

const fs = require('fs');
const path = require('path');

const _warned = new Set();

/** 外置配置目录;逃生门 / 未注入 / 自检失败一律返回 ''。 */
function externalConfigDir() {
  if (process.env.APP_STRICT_DATA_HOME === '0') return '';
  try {
    // 与 ensureProxyCoreEnv._overlayPath() / init.js 的 userEnvPath 同源。
    const { createDataPaths, readConfig } = require('../bootstrap/dataPaths');
    const { configDir } = createDataPaths(readConfig());
    return configDir || '';
  } catch {
    return '';
  }
}

function warnFallback(legacyPath, externalPath) {
  if (_warned.has(legacyPath)) return;
  _warned.add(legacyPath);
  console.warn(
    `[data-layout] 读取面 .env 回退源码目录(只读): ${legacyPath}` +
      `(外置落点 ${externalPath} 不存在;此提示每个路径只打一次)`
  );
}

/**
 * @param {string} legacyPath 旧仓内 .env 绝对路径(各调用方 __dirname 深度不同,由调用方给出)
 * @returns {string} 本次读取应使用的 .env 绝对路径
 */
function resolveReadEnvPath(legacyPath) {
  const legacy = path.resolve(legacyPath);
  if (process.env.KHY_ENV_FILE) return path.resolve(process.env.KHY_ENV_FILE);
  if (process.env.APP_STRICT_DATA_HOME === '0') return legacy;
  const configDir = externalConfigDir();
  if (!configDir) return legacy;
  const externalPath = path.join(configDir, '.env');
  if (fs.existsSync(externalPath)) return externalPath;
  warnFallback(legacy, externalPath);
  return legacy;
}

/** 测试钩子:清空「每个路径只打一次」的记录。 */
function _resetWarnings() {
  _warned.clear();
}

module.exports = resolveReadEnvPath;
module.exports._resetWarnings = _resetWarnings;
