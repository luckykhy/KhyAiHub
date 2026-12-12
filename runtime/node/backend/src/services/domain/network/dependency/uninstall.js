'use strict';

/**
 * dependency/uninstall.js —— 卸载计划的单一真源。
 *
 * 卸载**不是**安装的机械反向，三条差异决定了必须单独成文件：
 *
 *   1) 平台缺省不能回退。安装侧 `platform[os] || command` 是安全的（base
 *      command 是 apt，win32 上有覆盖就够了）；卸载侧同一写法会把 apt 命令
 *      送到 macOS 上执行——因为 macOS 根本没有可用的卸载命令（Apple 命令行
 *      工具是系统组件）。所以这里用「显式 null = 该平台不支持」而不是 `||`。
 *   2) 版本是包 ID 的函数。安装时装 3.10 与 3.12 是两个不同 winget 包；卸载
 *      必须指向同一个包，否则 winget 报「没有已安装的包」，用户以为卸载坏了。
 *      版本经白名单校验后，从 curated 安装 argv 里**取**包 ID，不另抄一份表。
 *   3) 包可以共用。gcc 与 g++ 在 Windows 上是同一个 WinLibs 包，卸一个必然
 *      带走另一个。这种联动只能从数据里算出来，写死在文案里迟早漏。
 *
 * 执行仍复用 installRunner.runInstall：它是个通用的 argv 执行器（不走 shell、
 * 有超时与归因），卸载没有理由再造一套。
 */

const registry = require('./registry');
const toolchainVersions = require('./toolchainVersions');

const ID_FLAG = '--id';

/** 从 curated argv 里取 winget 包 ID；不是 winget 形状返回 null。 */
function _wingetIdOf(argv) {
  if (!Array.isArray(argv)) return null;
  const i = argv.indexOf(ID_FLAG);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : null;
}

/** 把 argv 里的包 ID 换成另一个（防御性拷贝，绝不改写 registry 原数组）。 */
function _withPackageId(argv, packageId) {
  const out = argv.slice();
  const i = out.indexOf(ID_FLAG);
  if (i >= 0 && out[i + 1]) out[i + 1] = packageId;
  return out;
}

/**
 * 解析某平台该用哪条卸载 argv。
 * @returns {{argv:(string[]|null), explicit:boolean}}
 *   argv 为 null 表示该平台明确不支持卸载（不得再回退）。
 */
function resolveUninstallArgv(dep, platform) {
  const um = dep && dep.uninstall;
  if (!um) return { argv: null, explicit: false };
  const byPlat = um.platform || null;
  if (byPlat && Object.prototype.hasOwnProperty.call(byPlat, platform)) {
    return { argv: Array.isArray(byPlat[platform]) ? byPlat[platform] : null, explicit: true };
  }
  return { argv: Array.isArray(um.command) ? um.command : null, explicit: false };
}

/**
 * 同一平台下与本包共用安装包的其他工具链（如 gcc ↔ g++）。
 * 只对 winget 包成立——apt 的 remove 语义本来就按包粒度，无需额外提示。
 */
function _siblingsSharingPackage(depId, platform, packageId) {
  if (!packageId) return [];
  const out = [];
  for (const id of registry.listDependencyIds()) {
    if (id === depId) continue;
    const other = registry.getDependency(id);
    if (!other || !other.install) continue;
    const inst = other.install;
    const byPlat = inst.platform || null;
    const argv =
      byPlat && Object.prototype.hasOwnProperty.call(byPlat, platform)
        ? byPlat[platform]
        : inst.command;
    if (_wingetIdOf(argv) === packageId) {
      out.push({ depId: id, label: other.label });
    }
  }
  return out;
}

/**
 * 构建卸载计划。与 buildInstallPlan 同构，便于 job/CLI/前端复用同一套渲染。
 * @param {string} depId
 * @param {object} [env] defaultEnv()
 * @param {{version?:string}} [opts]
 * @returns {object|null} 无卸载能力或该平台不支持时返回 null
 */
function buildUninstallPlan(depId, env = {}, opts = {}) {
  const dep = registry.getDependency(depId);
  if (!dep || !dep.uninstall) return null;
  const platform = (env && env.platform) || process.platform;

  const resolved = resolveUninstallArgv(dep, platform);
  if (!resolved.argv || resolved.argv.length === 0) return null;

  const um = dep.uninstall;
  let argv = resolved.argv.slice();
  let version = null;
  let requestedVersion = null;
  let versionUnavailable = false;

  const asked = opts && opts.version != null ? String(opts.version).trim() : '';
  if (asked) {
    requestedVersion = asked;
    // 版本只在安装矩阵里登记过时才可信；否则退回默认包 ID 并如实标记。
    const versioned = toolchainVersions.resolveVersionedCommand({
      depId: dep.id,
      version: asked,
      platform,
      env: process.env,
    });
    const versionedId = _wingetIdOf(versioned);
    if (versionedId && _wingetIdOf(argv)) {
      argv = _withPackageId(argv, versionedId);
      version = asked;
    } else {
      versionUnavailable = true;
    }
  }

  const packageId = _wingetIdOf(argv);
  const command = argv.slice();

  return {
    depId: dep.id,
    label: dep.label,
    manager: um.manager || null,
    command,
    scope: um.scope || 'global',
    risk: um.risk || 'high',
    requiresElevation: !!um.requiresElevation,
    notes: Array.isArray(um.notes) ? um.notes.slice() : [],
    packageId,
    alsoRemoves: _siblingsSharingPackage(dep.id, platform, packageId),
    displayCommand: command.join(' '),
    docsUrl: dep.docsUrl || null,
    platform,
    version,
    requestedVersion,
    versionUnavailable,
  };
}

/**
 * 给确认弹窗 / CLI 用的一句话结论：能做就带计划，不能做就说清是哪一类不能。
 * @returns {{ok:true, plan:object}|{ok:false, code:string, message:string}}
 */
function describeUninstall(depId, env = {}, opts = {}) {
  const dep = registry.getDependency(depId);
  if (!dep) {
    return { ok: false, code: 'DEV_ENV_UNKNOWN_DEP', message: `未知依赖：${depId}` };
  }
  if (!dep.uninstall) {
    return {
      ok: false,
      code: 'DEV_ENV_NO_UNINSTALL',
      message: `${dep.label || depId} 未登记卸载命令，khy 不代卸（请用其官方卸载器）`,
    };
  }
  const platform = (env && env.platform) || process.platform;
  const resolved = resolveUninstallArgv(dep, platform);
  if (!resolved.argv) {
    return {
      ok: false,
      code: 'DEV_ENV_NO_UNINSTALL',
      message:
        resolved.explicit
          ? `${dep.label || depId} 在 ${platform} 上是系统组件，没有单独的卸载命令（macOS 的 Apple 命令行工具属此列）`
          : `${dep.label || depId} 在 ${platform} 上没有可用的卸载命令`,
    };
  }
  const plan = buildUninstallPlan(depId, { ...(env || {}), platform }, opts);
  if (!plan) {
    return {
      ok: false,
      code: 'DEV_ENV_NO_UNINSTALL',
      message: `${dep.label || depId} 在 ${platform} 上没有可用的卸载命令`,
    };
  }
  return { ok: true, plan };
}

module.exports = {
  buildUninstallPlan,
  describeUninstall,
  resolveUninstallArgv,
  _internal: { _wingetIdOf, _withPackageId, _siblingsSharingPackage },
};
