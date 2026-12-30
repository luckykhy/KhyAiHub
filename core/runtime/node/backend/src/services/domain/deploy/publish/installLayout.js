/**
 * installLayout.js — pip/npm install-layout resolution (services layer)
 *
 * Extracted from `cli/handlers/publish.js` (2026-11-25) to break a
 * service→cli reverse edge: `healEscalationService._runRestore` needs the
 * restore path, the restore path needs `_findSnapshotSourceDir`, and that needs
 * `_resolveInstallLayout` — so the whole install-layout chain had to move down
 * with it. publish.js imports these back under their original names, so its own
 * call sites are unchanged.
 *
 * This is a MOVE, not a rewrite: every function body is byte-identical to the
 * original except (a) require paths, (b) the `__dirname` anchor depth noted
 * below, and (c) `printInfo` → injected logger.
 *
 * @module services/domain/deploy/publish/installLayout
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { findPython } = require('../../../../utils/pythonPath');
const { _isBackendRoot, _readJsonSafe } = require('./bundleCommon');

// backendRoot = the package root (core/runtime/node/backend).
//
// In cli/handlers/publish.js this was `path.resolve(__dirname, '../../..')` —
// 3 levels up from src/cli/handlers. This module sits 4 levels deeper
// (src/services/domain/deploy/publish), so the same anchor is 5 levels up.
//
// DO NOT "simplify" this back to 3 levels: that resolves to
// src/services/domain/deploy and makes install-layout / snapshot discovery fail
// SILENTLY (every candidate just misses, no error is thrown).
const BACKEND_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');

// ── logger injection (same idiom as dockerBundleBuilder.js) ──────────────────
// The CLI passes its own print* formatters so terminal output is byte-for-byte
// unchanged; absent a logger (services-side callers) a no-op is used.
const NOOP_LOGGER = { info() {}, success() {}, warn() {}, error() {} };

function _normalizeLogger(logger) {
  if (!logger || typeof logger !== 'object') {
    return NOOP_LOGGER;
  }
  return {
    info: typeof logger.info === 'function' ? logger.info : NOOP_LOGGER.info,
    success: typeof logger.success === 'function' ? logger.success : NOOP_LOGGER.success,
    warn: typeof logger.warn === 'function' ? logger.warn : NOOP_LOGGER.warn,
    error: typeof logger.error === 'function' ? logger.error : NOOP_LOGGER.error,
  };
}

function _detectPython() {
  return findPython() || '';
}

function _isPipSiteRoot(dirPath) {
  if (!dirPath) {
    return false;
  }
  const siteRoot = path.resolve(dirPath);
  return (
    fs.existsSync(path.join(siteRoot, 'khy_platform')) &&
    fs.existsSync(path.join(siteRoot, 'khy_os', 'bundled', 'backend', 'package.json'))
  );
}

function _collectKhyDistInfoDirs(siteRoot) {
  try {
    return fs
      .readdirSync(siteRoot)
      .filter((name) => /^(khy[-_](?:os|quant).*)\.dist-info$/i.test(name))
      .map((name) => path.join(siteRoot, name));
  } catch {
    return [];
  }
}

function _probePipInstallLayoutViaPython(pythonCmd) {
  if (!pythonCmd) {
    return null;
  }
  const probe = [
    'import importlib.util',
    'import json',
    'import pathlib',
    'import sys',
    'spec = importlib.util.find_spec("khy_platform")',
    'if spec is None or not getattr(spec, "origin", None):',
    '    print("{}")',
    '    sys.exit(0)',
    'pkg_dir = pathlib.Path(spec.origin).resolve().parent',
    'site_root = pkg_dir.parent',
    'khy_os_dir = site_root / "khy_os"',
    'backend = khy_os_dir / "bundled" / "backend"',
    'if backend.exists():',
    '    print(json.dumps({"site_root": str(site_root), "khy_platform": str(pkg_dir), "khy_os": str(khy_os_dir), "backend": str(backend)}))',
    'else:',
    '    print("{}")',
  ].join('\n');

  try {
    const result = spawnSync(pythonCmd, ['-c', probe], {
      encoding: 'utf-8',
      timeout: 10000,
    });
    if (result.status !== 0) {
      return null;
    }

    const lines = String(result.stdout || '')
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    if (lines.length === 0) {
      return null;
    }
    const parsed = JSON.parse(lines[lines.length - 1] || '{}');
    const siteRoot = String(parsed.site_root || '').trim();
    const khyQuantDir = String(parsed.khy_platform || '').trim();
    const khyOsDir = String(parsed.khy_os || '').trim();
    const bundledBackendDir = String(parsed.backend || '').trim();
    if (!siteRoot || !khyQuantDir || !khyOsDir || !bundledBackendDir) {
      return null;
    }
    return {
      source: 'python',
      siteRoot: path.resolve(siteRoot),
      khyQuantDir: path.resolve(khyQuantDir),
      khyOsDir: path.resolve(khyOsDir),
      bundledBackendDir: path.resolve(bundledBackendDir),
    };
  } catch {
    return null;
  }
}

function _probePipInstallLayoutViaRuntime() {
  const runtimeBackendRoot = BACKEND_ROOT;
  const bundledDir = path.resolve(runtimeBackendRoot, '..');
  const khyOsDir = path.resolve(bundledDir, '..');

  if (path.basename(runtimeBackendRoot) !== 'backend') {
    return null;
  }
  if (path.basename(bundledDir) !== 'bundled') {
    return null;
  }
  if (path.basename(khyOsDir) !== 'khy_os') {
    return null;
  }

  const siteRoot = path.resolve(khyOsDir, '..');
  const khyQuantDir = path.join(siteRoot, 'khy_platform');
  const bundledBackendDir = path.join(khyOsDir, 'bundled', 'backend');
  if (!fs.existsSync(path.join(khyQuantDir, 'cli.py'))) {
    return null;
  }
  if (!fs.existsSync(path.join(bundledBackendDir, 'package.json'))) {
    return null;
  }

  return {
    source: 'runtime',
    siteRoot,
    khyQuantDir,
    khyOsDir,
    bundledBackendDir,
  };
}

function _resolvePipInstallLayout(options = {}) {
  const explicitRoot = String(
    options['pip-root'] || options.pipRoot || options['site-packages'] || options.sitePackages || ''
  ).trim();
  if (explicitRoot) {
    const siteRoot = path.resolve(explicitRoot);
    if (!_isPipSiteRoot(siteRoot)) {
      throw new Error(`指定目录不是有效的 pip 安装根目录: ${siteRoot}`);
    }
    return {
      source: 'option',
      siteRoot,
      khyQuantDir: path.join(siteRoot, 'khy_platform'),
      khyOsDir: path.join(siteRoot, 'khy_os'),
      bundledBackendDir: path.join(siteRoot, 'khy_os', 'bundled', 'backend'),
    };
  }

  const pythonCmd = _detectPython();
  const fromPython = _probePipInstallLayoutViaPython(pythonCmd);
  if (fromPython && _isPipSiteRoot(fromPython.siteRoot)) {
    return fromPython;
  }

  const fromRuntime = _probePipInstallLayoutViaRuntime();
  if (fromRuntime && _isPipSiteRoot(fromRuntime.siteRoot)) {
    return fromRuntime;
  }

  throw new Error('未找到 pip 安装目录（可用 --pip-root <site-packages路径> 手动指定）');
}

function _resolveNpmInstallLayout(options = {}) {
  const explicitRoot = String(
    options['npm-root'] || options.npmRoot || options['node-root'] || options.nodeRoot || ''
  ).trim();

  const resolveBackendDirFromRoot = (rootPath) => {
    const abs = path.resolve(rootPath);
    if (_isBackendRoot(abs)) {
      return abs;
    }
    const backendSub = path.join(abs, 'backend');
    if (_isBackendRoot(backendSub)) {
      return backendSub;
    }
    return '';
  };

  let backendDir = '';
  if (explicitRoot) {
    backendDir = resolveBackendDirFromRoot(explicitRoot);
    if (!backendDir) {
      throw new Error(
        `指定目录不是有效的 npm 安装根目录: ${path.resolve(explicitRoot)}（未找到 backend）`
      );
    }
  } else {
    const runtimeBackendRoot = BACKEND_ROOT;
    if (_isBackendRoot(runtimeBackendRoot)) {
      backendDir = runtimeBackendRoot;
    }
  }

  if (!backendDir) {
    throw new Error('未找到 npm 安装目录（可用 --npm-root <path> 手动指定）');
  }

  const baseName = path.basename(backendDir).toLowerCase();
  const projectLikeRoot = baseName === 'backend' ? path.resolve(backendDir, '..') : backendDir;
  return {
    installKind: 'npm',
    source: explicitRoot ? 'option' : 'runtime',
    siteRoot: backendDir,
    npmBackendDir: backendDir,
    projectLikeRoot,
  };
}

function _parseLooseVersion(raw = '') {
  const text = String(raw || '').trim();
  const m = text.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?([A-Za-z].*)?$/);
  if (!m) {
    return null;
  }
  return {
    major: parseInt(m[1] || '0', 10) || 0,
    minor: parseInt(m[2] || '0', 10) || 0,
    patch: parseInt(m[3] || '0', 10) || 0,
    suffix: String(m[4] || ''),
  };
}

function _compareLooseVersions(a = '', b = '') {
  const av = _parseLooseVersion(a);
  const bv = _parseLooseVersion(b);
  if (!av && !bv) {
    return 0;
  }
  if (av && !bv) {
    return 1;
  }
  if (!av && bv) {
    return -1;
  }
  if (av.major !== bv.major) {
    return av.major > bv.major ? 1 : -1;
  }
  if (av.minor !== bv.minor) {
    return av.minor > bv.minor ? 1 : -1;
  }
  if (av.patch !== bv.patch) {
    return av.patch > bv.patch ? 1 : -1;
  }
  if (!av.suffix && bv.suffix) {
    return 1;
  }
  if (av.suffix && !bv.suffix) {
    return -1;
  }
  if (av.suffix === bv.suffix) {
    return 0;
  }
  return av.suffix > bv.suffix ? 1 : -1;
}

function _getFileMtimeMs(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return Number(stat.mtimeMs || 0);
  } catch {
    return 0;
  }
}

function _collectInstallLayoutMeta(layout, kind) {
  const installKind = kind === 'npm' ? 'npm' : 'pip';
  const pkgPath =
    installKind === 'npm'
      ? path.join(layout.npmBackendDir, 'package.json')
      : path.join(layout.bundledBackendDir, 'package.json');
  const pkg = _readJsonSafe(pkgPath);
  const version = String(pkg.version || '').trim();
  const mtimeMs = _getFileMtimeMs(pkgPath);
  return {
    installKind,
    layout,
    version,
    mtimeMs,
    pkgPath,
  };
}

function _resolveInstallLayoutCandidate(options = {}, kind = 'pip') {
  try {
    if (kind === 'npm') {
      return _resolveNpmInstallLayout(options);
    }
    return _resolvePipInstallLayout(options);
  } catch {
    return null;
  }
}

function _choosePreferredInstallLayout(pipLayout, npmLayout, logger) {
  const log = _normalizeLogger(logger);
  const pipMeta = _collectInstallLayoutMeta(pipLayout, 'pip');
  const npmMeta = _collectInstallLayoutMeta(npmLayout, 'npm');

  const versionCmp = _compareLooseVersions(pipMeta.version, npmMeta.version);
  if (versionCmp > 0) {
    log.info(
      `安装布局仲裁: 选择 pip（版本 ${pipMeta.version || '-'} > npm ${npmMeta.version || '-'}）`
    );
    return { ...pipLayout, installKind: 'pip' };
  }
  if (versionCmp < 0) {
    log.info(
      `安装布局仲裁: 选择 npm（版本 ${npmMeta.version || '-'} > pip ${pipMeta.version || '-'}）`
    );
    return npmLayout;
  }

  if (pipMeta.mtimeMs > npmMeta.mtimeMs) {
    log.info('安装布局仲裁: 版本相同，选择最近更新的 pip 安装目录');
    return { ...pipLayout, installKind: 'pip' };
  }
  if (npmMeta.mtimeMs > pipMeta.mtimeMs) {
    log.info('安装布局仲裁: 版本相同，选择最近更新的 npm 安装目录');
    return npmLayout;
  }

  log.info('安装布局仲裁: pip/npm 版本与时间一致，默认选择 pip 安装目录');
  return { ...pipLayout, installKind: 'pip' };
}

/**
 * Resolve the active install layout (pip / npm), best-effort arbitrated.
 *
 * @param {object} [options]  CLI-ish options (`--install`, `--pip-root`, `--npm-root`, …)
 * @param {object} [logger]   `{ info, success, warn, error }`; absent → no-op.
 *                            publish.js injects its own print* so CLI output is
 *                            byte-for-byte unchanged.
 */
function _resolveInstallLayout(options = {}, logger) {
  const forced = String(options.install || options['install-type'] || options.target || '')
    .trim()
    .toLowerCase();

  if (forced === 'pip') {
    const pip = _resolvePipInstallLayout(options);
    return { ...pip, installKind: 'pip' };
  }
  if (forced === 'npm') {
    return _resolveNpmInstallLayout(options);
  }

  const pip = _resolveInstallLayoutCandidate(options, 'pip');
  const npm = _resolveInstallLayoutCandidate(options, 'npm');

  if (pip && npm) {
    return _choosePreferredInstallLayout(pip, npm, logger);
  }
  if (pip) {
    return { ...pip, installKind: 'pip' };
  }
  if (npm) {
    return npm;
  }

  throw new Error('未找到可用安装布局（可用 --install pip|npm + --pip-root/--npm-root 手动指定）');
}

module.exports = {
  _resolveInstallLayout,
  // 供测试 / 复算用的内部件
  _resolveInstallLayoutCandidate,
  _choosePreferredInstallLayout,
  _collectInstallLayoutMeta,
  _compareLooseVersions,
  _parseLooseVersion,
  _getFileMtimeMs,
  _isPipSiteRoot,
  _collectKhyDistInfoDirs,
  _probePipInstallLayoutViaPython,
  _probePipInstallLayoutViaRuntime,
  _resolvePipInstallLayout,
  _resolveNpmInstallLayout,
  _detectPython,
  BACKEND_ROOT,
};
