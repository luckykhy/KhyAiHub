'use strict';

const fs = require('fs');
const path = require('path');

/**
 * resolveGatewayEnvPaths.js — 「解析网关 .env 写入目标(canonical + 可选 repo 镜像)」共享 helper。
 *
 * ⚠️ 非纯 IO 叶子:读 process.env(KHY_ENV_FILE / KHY_ENV_SYNC_ROOT)+ fs.existsSync 探测。
 *   刻意不标「纯叶子」。
 *
 * 收敛 5 处 body 语义等价的解析器(4 份 body-A 逐字节相同 + config.js 因 __dirname 更深
 *   而带补偿 `../` 但解析到同一对绝对路径)——
 *   services/gatewayEnvFile.resolveEnvPaths(既有 SSOT·经 shorthand 导出·gateway handler 经 _envFile 委托) ·
 *   services/baseSelfCheckService._resolveGatewayEnvPaths · services/configRepairService._resolveEnvPaths ·
 *   routes/aiGatewayAdmin.resolveEnvPathsForGateway · cli/handlers/config._resolveEnvPaths。
 *
 * 语义(数据与源码分离 B2.1 后):
 *   - 外置模式(strict 且 APP_CONFIG_DIR / APP_DATA_DIR 已注入):canonical =
 *     `<APP_CONFIG_DIR>/<APP_ENV>/.env`,与 bootstrap/init.js:184-191 的 overlay 落点同一处;
 *     targets 只含它,不再追加仓内 mirror —— 外置后写 `services/.env` 就是把配置写回源码目录。
 *   - 逃生门 APP_STRICT_DATA_HOME=0:保留旧 `services/backend/.env` + `services/.env` 镜像,
 *     并打一次 warning。
 *   - 未注入 APP_*(legacy 单机):保留旧路径,行为逐字节不变。
 *   - KHY_ENV_FILE 显式覆盖优先级最高(测试钉选 / 运维注入),其分支行为逐字节不变。
 *
 * 本 util 置于 `src/utils`,__dirname 相对深度与原 `src/services`·`src/routes` 消费方一致
 *   (`../../.env`→services/backend/.env·`../../../.env`→services/.env),故 config.js(src/cli/handlers·带额外 `../`)
 *   委托后解析路径逐字节一致。
 *   (forest 布局:__dirname=services/backend/src/utils,`../../.env` 落在 services/backend/.env。)
 *
 * 契约:确定性(给定 env + fs 状态)、不 mutate 入参、返回新对象。
 *   各消费方保留同名本地绑定 `const NAME = require('resolveGatewayEnvPaths.js')`→ 调用点逐字节不变。
 */

let _legacyWarned = false;

/** 外置配置目录;逃生门 / 未注入 / 自检失败一律返回 ''。 */
function externalConfigDir() {
  if (process.env.APP_STRICT_DATA_HOME === '0') return '';
  try {
    // 与 ensureProxyCoreEnv._overlayPath() 同源;readConfig 严格模式下缺根会抛,
    // 这里不替 bootstrap 做 fail-fast —— 解析 helper 必须保持可用。
    const { createDataPaths, readConfig } = require('../bootstrap/dataPaths');
    const { configDir } = createDataPaths(readConfig());
    return configDir || '';
  } catch {
    return '';
  }
}

function resolveGatewayEnvPaths() {
  const explicit = process.env.KHY_ENV_FILE ? path.resolve(process.env.KHY_ENV_FILE) : '';
  const configDir = explicit ? '' : externalConfigDir();
  if (configDir) {
    const canonicalPath = path.join(configDir, '.env');
    return { canonicalPath, targets: [canonicalPath] };
  }
  if (!explicit && process.env.APP_STRICT_DATA_HOME === '0' && !_legacyWarned) {
    _legacyWarned = true;
    console.warn(
      '[data-layout] APP_STRICT_DATA_HOME=0：gateway .env 回退源码目录（逃生门，仅排障用）'
    );
  }
  const canonicalPath = explicit || path.resolve(__dirname, '../../.env');
  const mirrorPath = path.resolve(__dirname, '../../../.env');
  const syncMirror = String(process.env.KHY_ENV_SYNC_ROOT || 'true').toLowerCase() !== 'false';

  const targets = [canonicalPath];
  if (
    syncMirror &&
    mirrorPath !== canonicalPath &&
    (fs.existsSync(mirrorPath) || fs.existsSync(canonicalPath))
  ) {
    targets.push(mirrorPath);
  }
  return { canonicalPath, targets };
}

module.exports = resolveGatewayEnvPaths;
