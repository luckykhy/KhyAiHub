/**
 * publish.js — Source snapshot publish, package, and restore handler
 *
 * @module cli/handlers/publish
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MANIFEST_EXPORT_KEY } = require('../commandManifest');

// 还原完整性对账（bundled 运行时纯叶）+ 磁盘落地文件枚举原语（既有 bundled 服务）。
// 把「快照头 fileCount 只被打印、从不与磁盘对账」这条死字段接上线，让 restore 横幅诚实。
// 解密前兼容性预检（bundled 运行时纯叶）：把 OPS-105 格式兼容 + OPS-110 加密套件可解密性
// 的诊断能力接进运行时 restore，让「套件不兼容」不再被误报成「用 --secret 口令错误」。
// 解密后、解包前的内层归档形制把关（bundled 运行时纯叶）：把 archiveExtractCompat 的诊断
// 能力接进运行时 restore。快照头的 plaintextFormat / layout 一直是死字段——解包器把
// `tar -xzf` 写死、从不读它们。本叶在盲目解包前确认本机认不认识这团解密归档，让未来
// tar.zst/zip 快照在旧机器上得到「请升级 khy」的精确成因，而非解出天书 / 半个目录。
// 还原成功、打横幅时的「来源可溯性」把关（bundled 运行时纯叶）：把快照头的 captureMode /
// includesUncommitted / dirty 这条死三字段接进横幅。dev 侧 core/scripts/lib/restoreProvenance.js
// 早已能裁决「这份还原源码等于哪个 git 状态」，但运行时横幅只印 gitCommit——默认的脏工作树
// 快照被印成「commit X · 目录布局原样」，让维护者误判「等于干净提交 X」。本叶把静默误导变成诚实标注。
// 解密后、解包前的「路径可移植性」把关（bundled 运行时纯叶）：快照条目名是在 Linux 上打的，
// 但 pip/npm 会把它发到 Windows / macOS 还原。运行时 `tar -xzf` 盲解包对「哪些条目名在目标
// 文件系统建不出来」一无所知——保留设备名(CON/NUL/COM1…)、非法字符(< > : " | ? *)、结尾点/空格、
// 超 MAX_PATH、大小写碰撞都会**静默少文件 / 改名**，唯一信号是 completeness 事后发现「少了」。
// 本叶在解包前枚举条目名、逐条分类，给出主动、指名道姓、按宿主系统分级的诚实横幅。
const {
  assessPathPortability,
  buildPortabilityBannerLine,
} = require('../../../../core/runtime/node/backend/src/services/restorePathPortabilityCheck');

// Pure project-version-state reader (project root + manifest version parsing)
// was extracted to the services layer (B1 god-file split). Imported back under
// the original names so all existing call sites are unchanged.
const {
  PYPROJECT_PATH,
  PYTHON_INIT_CANDIDATES,
  BACKEND_PKG_CANDIDATES,
  NPM_PKG_CANDIDATES,
  MODULES_JSON_CANDIDATES,
  _findProjectRoot,
  _resolveExisting,
  _readFileSafe,
  _extractProjectBlock,
  _extractProjectField,
  _readState,
  _isLikelyVersion,
} = require('../../../../core/runtime/node/backend/src/services/domain/deploy/publish/projectState.js');
// Generic dependency-free helpers, likewise extracted to the services layer.
const {
  _toInt,
  _formatDuration,
  _markFailure,
  _isTruthyFlag,
  _pickFirstNonEmpty,
} = require('../../../../core/runtime/node/backend/src/services/domain/deploy/publish/publishUtils.js');
// Pure deploy-bundle artifact generators (Dockerfile/compose/env/README + the
// filename timestamp), extracted to the services layer; imported back by name.
const {
  _writeDockerBundleDockerfile,
  _writeDockerBundleCompose,
  _writeDockerBundleEnvExample,
  _writeDockerBundleReadme,
  _writePipInstallBundleReadme,
  _timestampForFileName,
} = require('../../../../core/runtime/node/backend/src/services/domain/deploy/publish/bundleArtifacts.js');
// Print-free shared bundle helpers (JSON read, recursive copy, backend detection,
// ASCII tree, INSTALL_LAYOUT writer, archive packer) + the docker out-dir/skip-set
// constants, extracted to the services layer; imported back by their original names.
const {
  DOCKER_BUNDLE_DEFAULT_OUT_DIR,
  DOCKER_BUNDLE_SKIP_NAMES,
  _readJsonSafe,
  _copyDirForBundle,
  _isBackendRoot,
  _isSelfContainedBackend,
  _sortDirEntries,
  _buildAsciiTree,
  _writeInstallLayoutArtifacts,
  _buildDockerBundleArchive,
} = require('../../../../core/runtime/node/backend/src/services/domain/deploy/publish/bundleCommon.js');
// Docker deploy-bundle builder, extracted to the services layer with logger
// injection (the remote subsystem can now build a bundle without reaching up into
// cli/handlers). publish.js injects its own print* formatters below so the CLI
// output is unchanged; the lower-level helpers are imported back by name.
const {
  buildDockerBundle: _buildDockerBundleService,
  _resolveDockerBackendSource,
  _copyBackendForDockerBundle,
  _ensureSharedDependencyForBundle,
} = require('../../../../core/runtime/node/backend/src/services/domain/deploy/publish/dockerBundleBuilder.js');
// Install-layout resolution (pip/npm), extracted to the services layer so the
// restore path can reach it without a services→cli reverse edge. Imported back
// under the original names so every existing call site is unchanged;
// `_resolveInstallLayout` is wrapped below to inject publish.js's own print*
// formatters so the arbitration banner output is byte-for-byte unchanged.
const {
  _resolveInstallLayout: _resolveInstallLayoutService,
  _collectKhyDistInfoDirs,
  _detectPython,
} = require('../../../../core/runtime/node/backend/src/services/domain/deploy/publish/installLayout.js');
// Source-snapshot restore, extracted to the services layer so the heal
// escalation chain (`healEscalationService._runRestore`) can reach it without a
// services→cli reverse edge. Imported back under the original names; the two
// thin wrappers below inject publish.js's own print* formatters as the logger so
// every banner and progress line stays byte-for-byte unchanged.
const {
  handleRestore: handleRestoreService,
  _restoreFromSnapshot: _restoreFromSnapshotService,
} = require('../../../../core/runtime/node/backend/src/services/domain/deploy/restore/restoreSnapshot.js');
const { assessArchiveExtractCompat } = require('../../../../core/runtime/node/backend/src/services/restoreArchiveExtractCheck');
const { verifyRestoreCompleteness } = require('../../../../core/runtime/node/backend/src/services/restoreCompletenessCheck');
const { assessRestorePreflight } = require('../../../../core/runtime/node/backend/src/services/restorePreflightCheck');
const {
  assessRestoreProvenance,
  buildProvenanceBannerLine,
} = require('../../../../core/runtime/node/backend/src/services/restoreProvenanceCheck');
const { _collectRelFiles } = require('../../../../core/runtime/node/backend/src/services/sourceHealService');
const {
  SNAPSHOT_ENC_NAME,
  SNAPSHOT_META_NAME,
  RESTORE_DOC_NAME,
  DEFAULT_SOURCE_SECRET,
  resolveVersionSourceSecret,
  decrypt: _decryptSnapshot,
  sha256Hex: _sha256Hex,
  ALGO: _SNAPSHOT_ALGO,
} = require('../../../../core/runtime/node/backend/src/services/sourceSnapshotCrypto');
const { findPython } = require('../../../../core/runtime/node/backend/src/utils/pythonPath');
const { printError, printInfo, printSuccess, printWarn } = require('../formatters');
const { promptCompat } = require('../uiPrompt');

const HEARTBEAT_MS_DEFAULT = 10000;
const DIST_NAME_PATTERN = /\.whl$|\.tar\.gz$/i;
const ORIGIN_CODE_DEFAULT_OUT_DIR = path.join('dist', 'origin-code');
const DOCKER_BUNDLE_ACTIONS = new Set(['docker-bundle', 'bundle-docker', 'docker']);
const PIP_INSTALL_BUNDLE_ACTIONS = new Set([
  'pip-dir-bundle',
  'bundle-pip',
  'pip-bundle',
  'pipdir',
]);
const NPM_INSTALL_BUNDLE_ACTIONS = new Set([
  'npm-dir-bundle',
  'bundle-npm',
  'npm-bundle',
  'npmdir',
]);
const ORIGIN_CODE_ACTIONS = new Set(['origin-code', 'restore-origin', 'origin']);
const RESTORE_ACTIONS = new Set(['restore', 'restore-source']);
const GIT_PUSH_ACTIONS = new Set(['git-push', 'push-git', 'push']);
const SELF_FIX_ACTIONS = new Set(['self-fix', 'self-bugfix', 'autofix']);
const SELF_PUBLISH_ACTIONS = new Set(['self-pypi', 'self-testpypi', 'self-release']);
const PIP_INSTALL_BUNDLE_SKIP_NAMES = new Set([
  ...DOCKER_BUNDLE_SKIP_NAMES,
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
]);
const SUPPORTED_GIT_PLATFORMS = new Set(['github', 'gitee', 'gitlab']);
function _replaceOrThrow(content, regex, replacement, fileLabel) {
  if (!regex.test(content)) {
    throw new Error(`未在 ${fileLabel} 找到可更新的版本字段`);
  }
  return content.replace(regex, replacement);
}

function _updateVersions(projectRoot, nextVersion) {
  const version = String(nextVersion || '').trim();
  if (!_isLikelyVersion(version)) {
    throw new Error(`版本号格式不合法: ${version}（示例: 0.1.0, 1.2.3rc1）`);
  }

  const pyInitRel = _resolveExisting(projectRoot, PYTHON_INIT_CANDIDATES);
  const backendPkgRel = _resolveExisting(projectRoot, BACKEND_PKG_CANDIDATES);

  const pyprojectFile = path.join(projectRoot, PYPROJECT_PATH);
  const pyInitFile = path.join(projectRoot, pyInitRel);
  const backendPkgFile = path.join(projectRoot, backendPkgRel);

  // Validate-then-commit: compute EVERY payload before touching disk. The old
  // order interleaved write and parse per source, so a corrupt backend/npm
  // package.json failed AFTER pyproject.toml was already bumped — leaving the
  // G1 version sources drifted while the command reported failure.
  const pyproject = _readFileSafe(pyprojectFile);
  const updatedPyproject = _replaceOrThrow(
    pyproject,
    /(\[project\][\s\S]*?^\s*version\s*=\s*["'])([^"']+)(["']\s*$)/m,
    `$1${version}$3`,
    PYPROJECT_PATH
  );

  // core/runtime/substrate/platform/khy_platform/__init__.py resolves __version__ dynamically from
  // pyproject.toml / installed metadata (enforced by check-version-sync.js as
  // the single source of truth). Only rewrite when a literal
  // `__version__ = "x.y.z"` is actually present (legacy layout); never throw
  // when the version is computed at runtime — that is the canonical design.
  const pyInit = _readFileSafe(pyInitFile);
  const LITERAL_VERSION = /(^\s*__version__\s*=\s*["'])([^"']+)(["']\s*$)/m;
  const updatedPyInit = LITERAL_VERSION.test(pyInit)
    ? pyInit.replace(LITERAL_VERSION, `$1${version}$3`)
    : null;

  const backendPkgRaw = _readFileSafe(backendPkgFile);
  let backendPkg;
  try {
    backendPkg = JSON.parse(backendPkgRaw || '{}');
  } catch {
    throw new Error(`无法解析 ${backendPkgRel}`);
  }
  backendPkg.version = version;
  const updatedBackendPkg = `${JSON.stringify(backendPkg, null, 2)}\n`;

  // npm channel manifest (core/works/ship/npm/package.json) — the THIRD version-sync
  // red-line source (check-version-sync.js). Historically this bump lived only
  // in publish-dual.sh, so `khy publish --version` left the npm channel behind
  // and check:version-sync would fail. Mirror the backend bump exactly. When the
  // file is absent (unexpected layout), skip fail-soft rather than throw.
  const npmPkgRel = _resolveExisting(projectRoot, NPM_PKG_CANDIDATES);
  const npmPkgFile = path.join(projectRoot, npmPkgRel);
  let updatedNpmPkg = null;
  if (fs.existsSync(npmPkgFile)) {
    const npmPkgRaw = _readFileSafe(npmPkgFile);
    let npmPkg;
    try {
      npmPkg = JSON.parse(npmPkgRaw || '{}');
    } catch {
      throw new Error(`无法解析 ${npmPkgRel}`);
    }
    npmPkg.version = version;
    updatedNpmPkg = `${JSON.stringify(npmPkg, null, 2)}\n`;
  }

  // Modular-packaging manifest (core/works/ship/modules/modules.json) — the FOURTH
  // G1 source the version-sync gate compares, and now part of the alignment
  // set the guard reads. Without this write the single-knob remedy
  // `--version <x.y.z>` would leave modules.json behind and the revived guard
  // could never be satisfied by its own advertised fix. Fail-soft when absent,
  // mirroring the npm handling.
  const modulesRel = _resolveExisting(projectRoot, MODULES_JSON_CANDIDATES);
  const modulesFile = path.join(projectRoot, modulesRel);
  let updatedModules = null;
  if (fs.existsSync(modulesFile)) {
    const modulesRaw = _readFileSafe(modulesFile);
    let modulesDoc;
    try {
      modulesDoc = JSON.parse(modulesRaw || '{}');
    } catch {
      throw new Error(`无法解析 ${modulesRel}`);
    }
    modulesDoc.version = version;
    updatedModules = `${JSON.stringify(modulesDoc, null, 2)}\n`;
  }

  // All payloads are computed and every predictable failure has passed —
  // commit to disk now.
  fs.writeFileSync(pyprojectFile, updatedPyproject, 'utf-8');
  if (updatedPyInit !== null) {
    fs.writeFileSync(pyInitFile, updatedPyInit, 'utf-8');
  }
  fs.writeFileSync(backendPkgFile, updatedBackendPkg, 'utf-8');
  if (updatedNpmPkg !== null) {
    fs.writeFileSync(npmPkgFile, updatedNpmPkg, 'utf-8');
  }
  if (updatedModules !== null) {
    fs.writeFileSync(modulesFile, updatedModules, 'utf-8');
  }
}

function _moduleReady(pythonCmd, moduleName) {
  if (!pythonCmd) {
    return false;
  }
  try {
    const result = spawnSync(pythonCmd, ['-m', moduleName, '--version'], {
      encoding: 'utf-8',
      timeout: 8000,
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

function _collectDistArtifacts(projectRoot) {
  const distDir = path.join(projectRoot, 'dist');
  if (!fs.existsSync(distDir)) {
    return [];
  }
  const names = fs.readdirSync(distDir).filter((n) => DIST_NAME_PATTERN.test(n));
  return names.sort().map((n) => path.join('dist', n));
}

function _copyIfExists(srcDir, dstDir, skipNames) {
  if (!srcDir || !dstDir) {
    return false;
  }
  if (!fs.existsSync(srcDir)) {
    return false;
  }
  fs.mkdirSync(path.dirname(dstDir), { recursive: true });
  _copyDirForBundle(srcDir, dstDir, skipNames);
  return true;
}

function _writeOriginCodeReadme(bundleRoot, meta = {}) {
  const installKind = String(meta.installKind || 'pip').toLowerCase();
  const sourceLabel = installKind === 'npm' ? 'Source npm root' : 'Source pip root';
  const reconstructionNote =
    installKind === 'npm'
      ? 'This bundle is reconstructed from npm-installed payload/runtime paths.'
      : 'This bundle is reconstructed from pip payload (`khy_os/bundled`), not a Git clone.';
  const readme = `# KHY OS Origin Code Restore Bundle

Generated at: ${new Date().toISOString()}
${sourceLabel}: ${meta.siteRoot || '(unknown)'}
Version: ${meta.version || '(unknown)'}

## Purpose

Restore a source-like project tree from installed payload.

## Restored Top-level Paths

- \`khy_platform/\`
- \`backend/\`
- \`frontend/\`
- \`docs/\`
- \`alpine/\`
- \`core/delivery/extension/scripts/khy-alpine-iso/\`
- \`packages/shared/\`

## Notes

- ${reconstructionNote}
- Repository metadata such as \`.git/\`, CI cache files, and pruned artifacts are not included.
- See \`INSTALL_LAYOUT.md\` and \`INSTALL_LAYOUT.json\` for precise source mapping.
`;
  fs.writeFileSync(path.join(bundleRoot, 'README.md'), readme, 'utf-8');
}

function _buildOriginCodeBundle(projectRoot, state, options = {}) {
  const layout = _resolveInstallLayout(options);
  const installKind = String(layout.installKind || 'pip').toLowerCase() === 'npm' ? 'npm' : 'pip';
  const runtimePkgPath =
    installKind === 'npm'
      ? path.join(layout.npmBackendDir, 'package.json')
      : path.join(layout.bundledBackendDir, 'package.json');
  const runtimePkg = _readJsonSafe(runtimePkgPath);
  const version = String(
    runtimePkg.version || state?.versions?.backend || state?.versions?.pyproject || '0.0.0'
  ).trim();
  const safeVersion = String(version || '0.0.0').replace(/[^0-9A-Za-z._-]/g, '-');
  const bundleName = String(
    options.name || `khy-os-origin-code-${safeVersion}-${_timestampForFileName()}`
  ).replace(/[^0-9A-Za-z._-]/g, '-');

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-origin-code-bundle-'));
  const bundleRoot = path.join(stagingRoot, bundleName);
  fs.mkdirSync(bundleRoot, { recursive: true });
  printInfo(`还原 origin code(${installKind}): ${layout.siteRoot}`);

  const sourceLocations =
    installKind === 'npm'
      ? {
          khyQuantDir: '',
          bundledRoot: layout.projectLikeRoot,
          backendDir: layout.npmBackendDir,
          frontendDir: path.join(layout.projectLikeRoot, 'frontend'),
          docsDir: path.join(layout.projectLikeRoot, 'docs'),
          alpineDir: path.join(layout.projectLikeRoot, 'kernel', 'alpine'),
          scriptsAlpineDir: path.join(layout.projectLikeRoot, 'extensions', 'scripts', 'khy-alpine-iso'),
          packagesSharedDir: path.join(layout.projectLikeRoot, 'packages', 'shared'),
          backendSharedDir: path.join(layout.npmBackendDir, 'vendor', 'shared'),
        }
      : {
          khyQuantDir: layout.khyQuantDir,
          bundledRoot: path.join(layout.khyOsDir, 'bundled'),
          backendDir: path.join(layout.khyOsDir, 'bundled', 'backend'),
          frontendDir: path.join(layout.khyOsDir, 'bundled', 'frontend'),
          docsDir: path.join(layout.khyOsDir, 'bundled', 'docs'),
          alpineDir: path.join(layout.khyOsDir, 'bundled', 'alpine'),
          scriptsAlpineDir: path.join(layout.khyOsDir, 'bundled', 'extensions', 'scripts', 'khy-alpine-iso'),
          packagesSharedDir: path.join(layout.khyOsDir, 'bundled', 'packages', 'shared'),
          backendSharedDir: path.join(layout.khyOsDir, 'bundled', 'backend', 'vendor', 'shared'),
        };

  const sourceMappings = [];
  if (
    sourceLocations.khyQuantDir &&
    _copyIfExists(
      sourceLocations.khyQuantDir,
      path.join(bundleRoot, 'khy_platform'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    )
  ) {
    sourceMappings.push({
      target: 'khy_platform/',
      source: sourceLocations.khyQuantDir,
      note: 'python launcher package',
    });
  }
  if (
    _copyIfExists(
      sourceLocations.backendDir,
      path.join(bundleRoot, 'backend'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    )
  ) {
    sourceMappings.push({
      target: 'backend/',
      source: sourceLocations.backendDir,
      note:
        installKind === 'npm'
          ? 'restored from npm backend package'
          : 'restored from pip bundled backend',
    });
  }
  if (
    _copyIfExists(
      sourceLocations.frontendDir,
      path.join(bundleRoot, 'frontend'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    )
  ) {
    sourceMappings.push({
      target: 'frontend/',
      source: sourceLocations.frontendDir,
      note:
        installKind === 'npm'
          ? 'restored from npm installation root'
          : 'restored from pip bundled frontend',
    });
  }
  if (
    _copyIfExists(
      sourceLocations.docsDir,
      path.join(bundleRoot, 'docs'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    )
  ) {
    sourceMappings.push({
      target: 'docs/',
      source: sourceLocations.docsDir,
      note:
        installKind === 'npm'
          ? 'restored from npm installation root'
          : 'restored from pip bundled docs',
    });
  }
  if (
    _copyIfExists(
      sourceLocations.alpineDir,
      path.join(bundleRoot, 'alpine'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    )
  ) {
    sourceMappings.push({
      target: 'alpine/',
      source: sourceLocations.alpineDir,
      note:
        installKind === 'npm'
          ? 'restored from npm installation root'
          : 'restored from pip bundled alpine resources',
    });
  }
  if (
    _copyIfExists(
      sourceLocations.scriptsAlpineDir,
      path.join(bundleRoot, 'extensions', 'scripts', 'khy-alpine-iso'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    )
  ) {
    sourceMappings.push({
      target: 'core/delivery/extension/scripts/khy-alpine-iso/',
      source: sourceLocations.scriptsAlpineDir,
      note: 'ISO helper scripts',
    });
  }

  const sharedSrcCandidates = [sourceLocations.packagesSharedDir, sourceLocations.backendSharedDir];
  for (const sharedSrc of sharedSrcCandidates) {
    if (!sharedSrc) {
      continue;
    }
    if (
      _copyIfExists(
        sharedSrc,
        path.join(bundleRoot, 'packages', 'shared'),
        PIP_INSTALL_BUNDLE_SKIP_NAMES
      )
    ) {
      sourceMappings.push({
        target: 'packages/shared/',
        source: sharedSrc,
        note: 'shared package restored',
      });
      break;
    }
  }

  _writeOriginCodeReadme(bundleRoot, {
    siteRoot: layout.siteRoot,
    version,
    installKind,
  });
  _writeInstallLayoutArtifacts(bundleRoot, {
    bundleType: 'origin-code-bundle',
    version,
    focusSubdir: 'backend',
    sourceMappings,
  });

  const archivePath = _buildDockerBundleArchive(
    bundleRoot,
    options.out ||
      options.output ||
      options['out-dir'] ||
      options['output-dir'] ||
      ORIGIN_CODE_DEFAULT_OUT_DIR,
    bundleName
  );
  printSuccess(`origin code 还原包已生成: ${archivePath}`);
  printInfo('使用方式: 解压后即可得到接近源码仓库的目录结构');
  return {
    archivePath,
    bundleName,
    version,
    siteRoot: layout.siteRoot,
  };
}

// ── Full-source snapshot restore (khy restore) ─────────────────────
// The pip wheel / npm package embeds an ENCRYPTED `git archive` of the whole
// repo under a `_source/` dir (see core/scripts/makeSourceSnapshot.js). Restore
// decrypts it with the owner secret and extracts it verbatim — original layout,
// every tracked file (kernel source, docs, data …) that the pruned runtime
// bundle drops. This is the carrier that lets a cloud-dev-only project be fully
// reconstructed on any machine via pip/npm, with no USB / direct download.

// Thin wrapper over the extracted service resolver: injects publish.js's own
// print* formatters as the logger so the install-layout arbitration output is
// byte-for-byte unchanged, while the resolution logic lives in the services
// layer. Services-side callers get the services-layer default (no-op logger).
function _resolveInstallLayout(options = {}) {
  return _resolveInstallLayoutService(options, {
    info: printInfo,
    success: printSuccess,
    warn: printWarn,
    error: printError,
  });
}

// The restore logger injected into the extracted service module. An explicit
// options.logger (if a caller ever passes one) takes precedence.
function _restoreLogger(options = {}) {
  return (
    options.logger || {
      info: printInfo,
      success: printSuccess,
      warn: printWarn,
      error: printError,
    }
  );
}

// Thin CLI wrappers over the extracted service restore: inject publish.js's own
// print* formatters as the logger so every banner and progress line is
// byte-for-byte unchanged, while the decrypt/verify/extract logic lives in the
// services layer. Signatures are unchanged, so every existing call site —
// including the __khyCommandManifest handler and the module.exports below —
// keeps working.
async function handleRestore(args = [], options = {}) {
  return handleRestoreService(args, options, _restoreLogger(options));
}

async function _restoreFromSnapshot(targetDir, options = {}) {
  return _restoreFromSnapshotService(targetDir, options, _restoreLogger(options));
}

// Thin CLI wrapper over the extracted service builder: injects publish.js's own
// print* formatters as the logger so the CLI progress output is byte-for-byte
// unchanged, while the actual build logic lives in the services layer. An explicit
// options.logger (if a caller ever passes one) takes precedence.
function _buildDockerBundle(projectRoot, state, options = {}) {
  return _buildDockerBundleService(projectRoot, state, {
    ...options,
    logger: options.logger || {
      info: printInfo,
      success: printSuccess,
      warn: printWarn,
      error: printError,
    },
  });
}

function _buildPipInstallBundle(projectRoot, state, options = {}) {
  const layout = _resolveInstallLayout(options);
  const installKind = String(layout.installKind || 'pip').toLowerCase() === 'npm' ? 'npm' : 'pip';
  const runtimePkgPath =
    installKind === 'npm'
      ? path.join(layout.npmBackendDir, 'package.json')
      : path.join(layout.bundledBackendDir, 'package.json');
  const runtimePkg = _readJsonSafe(runtimePkgPath);
  const version = String(
    runtimePkg.version || state?.versions?.backend || state?.versions?.pyproject || '0.0.0'
  ).trim();
  const safeVersion = String(version || '0.0.0').replace(/[^0-9A-Za-z._-]/g, '-');
  const bundlePrefix = installKind === 'npm' ? 'khy-os-npm-install' : 'khy-os-pip-install';
  const bundleName = String(
    options.name || `${bundlePrefix}-${safeVersion}-${_timestampForFileName()}`
  ).replace(/[^0-9A-Za-z._-]/g, '-');

  const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), `khy-${installKind}-install-bundle-`));
  const bundleRoot = path.join(stagingRoot, bundleName);
  const installRootName = installKind === 'npm' ? 'npm-install' : 'pip-install';
  const installRoot = path.join(bundleRoot, installRootName);
  fs.mkdirSync(installRoot, { recursive: true });

  const sourceMappings = [];
  let backendInBundle = '';
  let backendSource = '';

  if (installKind === 'pip') {
    printInfo(`打包 pip 安装目录: ${layout.siteRoot}`);
    _copyDirForBundle(
      layout.khyQuantDir,
      path.join(installRoot, 'khy_platform'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    );
    _copyDirForBundle(
      layout.khyOsDir,
      path.join(installRoot, 'khy_os'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    );

    sourceMappings.push(
      {
        target: 'pip-install/khy_platform/',
        source: layout.khyQuantDir,
        note: 'Python launcher package from pip install',
      },
      {
        target: 'pip-install/khy_os/',
        source: layout.khyOsDir,
        note: 'bundled runtime payload from pip install',
      }
    );

    const distInfoDirs = _collectKhyDistInfoDirs(layout.siteRoot);
    for (const distInfoDir of distInfoDirs) {
      const name = path.basename(distInfoDir);
      _copyDirForBundle(distInfoDir, path.join(installRoot, name), PIP_INSTALL_BUNDLE_SKIP_NAMES);
      sourceMappings.push({
        target: `pip-install/${name}/`,
        source: path.join(layout.siteRoot, name),
        note: 'package metadata',
      });
    }

    backendInBundle = path.join(installRoot, 'khy_os', 'bundled', 'backend');
    backendSource = layout.bundledBackendDir;
  } else {
    printInfo(`打包 npm 安装目录: ${layout.siteRoot}`);
    _copyDirForBundle(
      layout.npmBackendDir,
      path.join(installRoot, 'backend'),
      PIP_INSTALL_BUNDLE_SKIP_NAMES
    );
    sourceMappings.push({
      target: 'npm-install/backend/',
      source: layout.npmBackendDir,
      note: 'Node backend package from npm install',
    });
    backendInBundle = path.join(installRoot, 'backend');
    backendSource = layout.npmBackendDir;
  }

  if (!_isBackendRoot(backendInBundle)) {
    throw new Error(`${installKind} 安装目录中缺少可用 backend，无法生成 Docker 部署包`);
  }
  _ensureSharedDependencyForBundle(backendInBundle, backendSource);
  _writeDockerBundleDockerfile(backendInBundle);
  const backendContext =
    installKind === 'npm' ? './npm-install/backend' : './pip-install/khy_os/bundled/backend';
  _writeDockerBundleCompose(bundleRoot, {
    backendContext,
    serviceName: 'khy-backend',
  });
  _writeDockerBundleEnvExample(bundleRoot);
  _writePipInstallBundleReadme(bundleRoot, {
    siteRoot: layout.siteRoot,
    version,
    serviceName: 'khy-backend',
    installKind,
  });
  _writeInstallLayoutArtifacts(bundleRoot, {
    bundleType: `${installKind}-install-bundle`,
    version,
    focusSubdir: installRootName,
    sourceMappings: [
      ...sourceMappings,
      { target: 'docker-compose.yml', source: '(generated)', note: 'Docker deploy entry' },
      { target: '.env.example', source: '(generated)', note: 'runtime env template' },
      { target: 'README.md', source: '(generated)', note: 'deploy guide' },
    ],
  });

  const archivePath = _buildDockerBundleArchive(
    bundleRoot,
    options.out || options.output || options['out-dir'] || options['output-dir'],
    bundleName
  );

  printSuccess(`${installKind} 安装目录部署包已生成: ${archivePath}`);
  printInfo('接收方部署: 解压后运行 `docker compose up -d --build`');
  return {
    archivePath,
    bundleName,
    siteRoot: layout.siteRoot,
    sourceBackend: backendSource,
    version,
    installKind,
  };
}

function _hasPypircSection(repoName) {
  const pypirc = path.join(os.homedir(), '.pypirc');
  const content = _readFileSafe(pypirc);
  if (!content) {
    return false;
  }
  const section = String(repoName || 'pypi').toLowerCase();
  const re = new RegExp(`^\\s*\\[\\s*${section}\\s*\\]\\s*$`, 'mi');
  return re.test(content);
}

function _resolveToken(targetRepo, options = {}) {
  const byOption = String(
    options.token || options['pypi-token'] || options.pypiToken || options.password || ''
  ).trim();
  if (byOption) {
    return byOption;
  }

  const envVars =
    targetRepo === 'testpypi'
      ? ['TEST_PYPI_TOKEN', 'PYPI_TEST_TOKEN', 'PYPI_TOKEN', 'TWINE_PASSWORD']
      : ['PYPI_TOKEN', 'TWINE_PASSWORD'];
  for (const key of envVars) {
    const val = String(process.env[key] || '').trim();
    if (val) {
      return val;
    }
  }
  return '';
}

function _buildUploadEnv(targetRepo, options = {}) {
  const env = { ...process.env };
  const token = _resolveToken(targetRepo, options);
  const explicitUser = String(options.username || process.env.TWINE_USERNAME || '').trim();
  const explicitPass = String(options.password || process.env.TWINE_PASSWORD || '').trim();

  if (token) {
    env.TWINE_USERNAME = '__token__';
    env.TWINE_PASSWORD = token;
  } else if (explicitUser && explicitPass) {
    env.TWINE_USERNAME = explicitUser;
    env.TWINE_PASSWORD = explicitPass;
  }

  return {
    env,
    hasCredential: !!(env.TWINE_USERNAME && env.TWINE_PASSWORD) || _hasPypircSection(targetRepo),
    fromToken: !!token,
  };
}

function _runGitCommandSync(cwd, args, options = {}) {
  const timeout = _toInt(options.timeout, 30000, 1000);
  let result;
  try {
    result = spawnSync('git', args, {
      cwd,
      encoding: 'utf-8',
      timeout,
    });
  } catch (err) {
    throw new Error(`执行 git 失败: ${err.message || err}`);
  }

  if (result.error) {
    throw new Error(`执行 git 失败: ${result.error.message || result.error}`);
  }
  if (result.status !== 0) {
    const stderr = String(result.stderr || '').trim();
    const stdout = String(result.stdout || '').trim();
    const detail = [stderr, stdout].filter(Boolean).join(' | ');
    throw new Error(`git ${args.join(' ')} 失败: ${detail || `exit ${result.status}`}`);
  }
  return String(result.stdout || '').trim();
}

function _canonicalGitRemoteUrl(raw = '') {
  return String(raw || '')
    .trim()
    .replace(/\.git$/i, '')
    .replace(/^https?:\/\//i, '')
    .replace(/^ssh:\/\/git@/i, '')
    .replace(/^git@([^:]+):/i, '$1/')
    .toLowerCase();
}

function _maskRemoteUrl(url = '') {
  return String(url || '').replace(/(:\/\/)([^@/]+)@/g, '$1***@');
}

function _inferGitPlatformFromRepo(repoInput = '') {
  const text = String(repoInput || '').toLowerCase();
  if (!text) {
    return '';
  }
  if (text.includes('gitee.com')) {
    return 'gitee';
  }
  if (text.includes('gitlab.com') || text.includes('gitlab')) {
    return 'gitlab';
  }
  if (text.includes('github.com')) {
    return 'github';
  }
  return '';
}

function _normalizeGitPlatform(rawPlatform = '', repoInput = '') {
  const direct = String(rawPlatform || '')
    .trim()
    .toLowerCase();
  if (direct) {
    if (!SUPPORTED_GIT_PLATFORMS.has(direct)) {
      throw new Error(`不支持的平台: ${rawPlatform}（支持: github | gitee | gitlab）`);
    }
    return direct;
  }
  return _inferGitPlatformFromRepo(repoInput) || 'github';
}

function _normalizeRepoSlug(repoInput = '') {
  const raw = String(repoInput || '').trim();
  if (!raw) {
    return '';
  }

  let slug = raw;
  slug = slug.replace(/^git@[^:]+:/i, '');
  slug = slug.replace(/^ssh:\/\/git@[^/]+\//i, '');
  slug = slug.replace(/^https?:\/\/[^/]+\//i, '');
  slug = slug.replace(/^\/*/, '').replace(/\/*$/, '');
  slug = slug.replace(/\.git$/i, '');
  return slug;
}

function _buildGitRemoteUrl(repoInput, platform, options = {}) {
  const raw = String(repoInput || '').trim();
  if (!raw) {
    return '';
  }
  if (/^[a-z]+:\/\//i.test(raw) || raw.startsWith('git@') || raw.startsWith('ssh://')) {
    return raw;
  }

  const slug = _normalizeRepoSlug(raw);
  if (!slug.includes('/')) {
    throw new Error(`仓库格式不合法: ${repoInput}（示例: owner/repo）`);
  }

  const hostByPlatform = {
    github: 'github.com',
    gitee: 'gitee.com',
    gitlab: 'gitlab.com',
  };
  const host = hostByPlatform[platform] || hostByPlatform.github;
  const preferSsh =
    _isTruthyFlag(options.ssh) ||
    String(options.protocol || '')
      .trim()
      .toLowerCase() === 'ssh';
  return preferSsh ? `git@${host}:${slug}.git` : `https://${host}/${slug}.git`;
}

async function _runPublishGitPush(projectRoot, args = [], options = {}) {
  const cwd = path.resolve(options.root || options['project-root'] || projectRoot || process.cwd());
  _runGitCommandSync(cwd, ['rev-parse', '--is-inside-work-tree']);

  const rawPositional = Array.isArray(args) ? args.slice() : [];
  if (rawPositional.length > 0 && GIT_PUSH_ACTIONS.has(String(rawPositional[0]).toLowerCase())) {
    rawPositional.shift();
  }

  const repoInput = String(options.repo || options.url || rawPositional[0] || '').trim();
  const explicitPlatform = String(options.platform || options.provider || '')
    .trim()
    .toLowerCase();
  const platform = _normalizeGitPlatform(explicitPlatform, repoInput);
  const remoteName =
    String(
      options.remote || options['remote-name'] || (explicitPlatform ? platform : 'origin')
    ).trim() || 'origin';

  const autoCommit = _isTruthyFlag(options['auto-commit']) || _isTruthyFlag(options.autocommit);
  const setUpstream =
    _isTruthyFlag(options['set-upstream']) ||
    _isTruthyFlag(options.upstream) ||
    _isTruthyFlag(options.u);
  const dryRun = _isTruthyFlag(options['dry-run']);
  const forceWithLease =
    _isTruthyFlag(options['force-with-lease']) || _isTruthyFlag(options['with-lease']);

  const currentBranch = _runGitCommandSync(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const branch = String(options.branch || options.b || currentBranch || 'main').trim() || 'main';

  const statusBefore = _runGitCommandSync(cwd, ['status', '--porcelain']);
  if (statusBefore && !dryRun) {
    if (!autoCommit) {
      throw new Error('检测到未提交改动。请先提交，或加 --auto-commit 自动提交后推送');
    }
    const commitMessage = String(
      options['commit-message'] ||
        options.m ||
        `chore: sync before publish push (${new Date().toISOString().slice(0, 10)})`
    ).trim();
    printInfo('检测到未提交改动，正在自动提交...');
    _runGitCommandSync(cwd, ['add', '-A']);
    _runGitCommandSync(cwd, ['commit', '-m', commitMessage], { timeout: 120000 });
    printSuccess(`已自动提交: ${commitMessage}`);
  }

  let remoteUrl = '';
  try {
    remoteUrl = _runGitCommandSync(cwd, ['remote', 'get-url', remoteName]);
  } catch {
    remoteUrl = '';
  }

  if (!remoteUrl) {
    if (!repoInput) {
      throw new Error(`远程 ${remoteName} 不存在，且未提供 --repo。示例: --repo owner/repo`);
    }
    const targetUrl = _buildGitRemoteUrl(repoInput, platform, options);
    _runGitCommandSync(cwd, ['remote', 'add', remoteName, targetUrl]);
    remoteUrl = targetUrl;
    printSuccess(`已添加远程: ${remoteName} -> ${_maskRemoteUrl(remoteUrl)}`);
  } else if (repoInput) {
    const targetUrl = _buildGitRemoteUrl(repoInput, platform, options);
    if (_canonicalGitRemoteUrl(remoteUrl) !== _canonicalGitRemoteUrl(targetUrl)) {
      const allowUpdateRemote =
        _isTruthyFlag(options['force-remote']) || _isTruthyFlag(options['update-remote']);
      if (!allowUpdateRemote) {
        throw new Error(
          `远程 ${remoteName} 已存在且地址不同。加 --force-remote 可自动更新远程地址`
        );
      }
      _runGitCommandSync(cwd, ['remote', 'set-url', remoteName, targetUrl]);
      remoteUrl = targetUrl;
      printWarn(`已更新远程 ${remoteName}: ${_maskRemoteUrl(remoteUrl)}`);
    }
  }

  const pushArgs = ['push'];
  if (setUpstream) {
    pushArgs.push('-u');
  }
  if (forceWithLease) {
    pushArgs.push('--force-with-lease');
  }
  pushArgs.push(remoteName, branch);

  printInfo(`准备推送: ${remoteName}/${branch} (${platform})`);
  printInfo(`远程地址: ${_maskRemoteUrl(remoteUrl || '(unknown)')}`);

  if (dryRun) {
    printInfo(`Dry run: git ${pushArgs.join(' ')}`);
    return {
      dryRun: true,
      remoteName,
      remoteUrl,
      branch,
      platform,
    };
  }

  await _runCommandLive('git', pushArgs, {
    cwd,
    activity: `推送到 ${remoteName}/${branch}`,
  });
  printSuccess(`推送完成: ${remoteName}/${branch}`);
  return {
    remoteName,
    remoteUrl,
    branch,
    platform,
  };
}

async function _runCommandLive(command, args, opts = {}) {
  const cwd = opts.cwd || process.cwd();
  const env = opts.env || process.env;
  const activity = opts.activity || `${command} ${args.join(' ')}`;
  const heartbeatMs = _toInt(
    process.env.KHY_ACTIVITY_PULSE_MS || process.env.GATEWAY_ACTIVITY_PULSE_MS,
    HEARTBEAT_MS_DEFAULT,
    3000
  );

  printInfo(`开始: ${activity}`);
  const startedAt = Date.now();

  await new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timer = setInterval(() => {
      const elapsed = _formatDuration(Date.now() - startedAt);
      printInfo(`${activity} 进行中 (${elapsed})`);
    }, heartbeatMs);
    timer.unref?.();

    const cleanup = () => clearInterval(timer);

    child.stdout.on('data', (buf) => {
      try {
        process.stdout.write(String(buf));
      } catch {
        /* ignore */
      }
    });
    child.stderr.on('data', (buf) => {
      try {
        process.stderr.write(String(buf));
      } catch {
        /* ignore */
      }
    });
    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      cleanup();
      if (code === 0) {
        printSuccess(`完成: ${activity}`);
        resolve();
      } else {
        reject(new Error(`${activity} 失败 (exit ${code})`));
      }
    });
  });
}

async function _runSelfBugFix(options = {}) {
  const maxRounds = _toInt(options['max-rounds'] || options.maxRounds, 5, 1);
  const autoFix =
    options['auto-fix'] !== false && String(options['auto-fix'] || '').toLowerCase() !== 'false';
  const autoApprove =
    _isTruthyFlag(options.yes) ||
    _isTruthyFlag(options['auto-approve']) ||
    _isTruthyFlag(options.autoApprove);

  printInfo(`自修复流程启动: review -> fix -> verify (maxRounds=${maxRounds})`);
  const { handleReview } = require('./review');
  await handleReview({
    maxRounds,
    autoFix,
    autoApprove,
    yes: autoApprove,
  });
}

async function _runSelfPipPublish(selfAction, options = {}) {
  const skipFix = _isTruthyFlag(options['skip-fix']) || _isTruthyFlag(options.skipFix);
  if (!skipFix) {
    await _runSelfBugFix(options);
  } else {
    printWarn('已跳过自修复阶段（--skip-fix）');
  }

  const targetRepo =
    String(selfAction || '').toLowerCase() === 'self-testpypi' ? 'testpypi' : 'pypi';
  const nextOptions = {
    ...options,
    yes: options.yes !== undefined ? options.yes : true,
  };
  delete nextOptions['skip-fix'];
  delete nextOptions.skipFix;

  printInfo(`进入自发布阶段: 发布到 ${targetRepo}`);
  return handlePublish(targetRepo, [], nextOptions);
}

function _printState(state) {
  printInfo(`项目目录: ${state.projectRoot}`);
  printInfo(`包名: ${state.packageName || '(未读取到)'}`);
  printInfo(`版本(pyproject): ${state.versions.pyproject || '-'}`);
  // The dynamic-version design forbids a literal __version__ in
  // core/runtime/substrate/platform/khy_platform/__init__.py, so an empty read there is health, not
  // a fault — print it as such instead of the shared '-' failure glyph.
  const pythonTrack =
    state.versions.python || (state.pythonDynamic ? '(动态解析，无字面量)' : '-');
  printInfo(`版本(khy_platform): ${pythonTrack}`);
  printInfo(`版本(backend): ${state.versions.backend || '-'}`);
  // Panel must show every source the alignment comparison uses — a track that
  // participates silently is how r58-style false greens hide.
  printInfo(`版本(npm渠道): ${state.versions.npm || '-'}`);
  printInfo(`版本(modules清单): ${state.versions.modules || '-'}`);
  if (!state.versionAligned) {
    // Name only the sources that ACTUALLY took part in the comparison — the
    // dynamic khy_platform track has no value to disagree with (r59 panel
    // printed it as healthy while this warning listed it as a culprit).
    const parties = [
      ['pyproject', state.versions.pyproject],
      ['khy_platform', state.versions.python],
      ['backend', state.versions.backend],
      ['npm', state.versions.npm],
      ['modules', state.versions.modules],
    ].filter(([, v]) => v);
    printWarn(
      `版本号未对齐（${parties.map(([k, v]) => `${k}=${v}`).join(' / ')} 不一致）`
    );
    printInfo('可用 --version <x.y.z> 一键同步版本');
  }
}

function _printHelp() {
  console.log('');
  console.log('  用法:');
  console.log('    khy publish check [--root <path>]');
  console.log('    khy publish build [--root <path>] [--clean]');
  console.log('    khy publish pypi [--version <x.y.z>] [--yes] [--skip-build]');
  console.log('    khy publish testpypi [--version <x.y.z>] [--yes] [--skip-build]');
  console.log('    khy publish docker-bundle [--out <dir>] [--name <bundle-name>]');
  console.log(
    '    khy publish pip-dir-bundle [--out <dir>] [--name <bundle-name>] [--pip-root <site-packages>]'
  );
  console.log(
    '    khy publish npm-dir-bundle [--out <dir>] [--name <bundle-name>] [--npm-root <path>]'
  );
  console.log(
    '    khy publish origin-code [--out <dir>] [--name <bundle-name>] [--pip-root <site-packages>] [--npm-root <path>]'
  );
  console.log('    khy publish self-fix [--max-rounds <n>] [--yes]');
  console.log('    khy publish self-pypi [--version <x.y.z>] [--skip-fix] [--yes]');
  console.log('    khy publish self-testpypi [--version <x.y.z>] [--skip-fix] [--yes]');
  console.log(
    '    khy publish git-push [<owner/repo|remote-url>] [--platform github|gitee|gitlab]'
  );
  console.log('');
  console.log('  常用参数:');
  console.log('    --version <x.y.z>     同步 3 处版本号后再构建');
  console.log('    --yes                 跳过上传确认（CI/自动化）');
  console.log('    --token <token>       指定 PyPI token（也可用环境变量）');
  console.log('    --skip-build          直接上传 dist/*');
  console.log('    --skip-db-preflight   跳过自动迁移预检');
  console.log('    --strict-db-preflight 自动迁移预检失败时中止');
  console.log('    --root <path>         指定项目根目录');
  console.log(
    '    --out <dir>           导出包输出目录（docker 默认 dist/docker-bundles，origin 默认 dist/origin-code）'
  );
  console.log('    --name <bundle-name>  导出包名称（不含扩展名）');
  console.log('    --install <auto|pip|npm> 安装布局探测模式（默认 auto）');
  console.log('    --pip-root <path>     指定 pip 安装根目录(site-packages)');
  console.log('    --npm-root <path>     指定 npm 安装根目录（backend 或其上级）');
  console.log('    --repo <owner/repo>   Git 远程仓库（也支持完整 SSH/HTTPS URL）');
  console.log('    --platform <name>     github | gitee | gitlab');
  console.log('    --remote <name>       Git 远程名（默认 origin 或平台名）');
  console.log('    --branch <name>       推送分支（默认当前分支）');
  console.log('    --auto-commit         推送前自动 add+commit 所有改动');
  console.log('    --set-upstream        push 时附加 -u');
  console.log('    --force-remote        远程同名但 URL 不同，自动 set-url');
  console.log(
    '    --dry-run             演练模式：git 仅打印推送命令；PyPI/TestPyPI 仅检查并打印上传命令，不实际上传'
  );
  console.log('    --max-rounds <n>      自修复轮数上限（self-fix/self-pypi）');
  console.log('    --skip-fix            自发布时跳过自修复阶段');
  console.log('    --auto-approve        自修复自动确认（与 --yes 等价）');
  console.log(
    '    --secret <value>      源码还原密钥（仅用于还原由自定义密钥加密的旧快照；发布不再需要密钥）'
  );
  console.log('    --owner-secret <value> 同 --secret');
  console.log('');
  console.log('  环境变量:');
  console.log('    PYPI_TOKEN / TEST_PYPI_TOKEN / TWINE_USERNAME / TWINE_PASSWORD');
  console.log('    KHY_SOURCE_PUBLISH_SECRET / KHY_OWNER_SECRET');
  console.log('    KHY_PYTHON / KHY_ACTIVITY_PULSE_MS / KHY_PUBLISH_SKIP_DB_PREFLIGHT');
  console.log('');
}

async function _runDbMigrationPreflight(options = {}) {
  const skip =
    _isTruthyFlag(options['skip-db-preflight']) ||
    _isTruthyFlag(process.env.KHY_PUBLISH_SKIP_DB_PREFLIGHT);
  if (skip) {
    printWarn('已跳过自动迁移预检');
    return { skipped: true };
  }

  const strict =
    _isTruthyFlag(options['strict-db-preflight']) ||
    _isTruthyFlag(process.env.KHY_PUBLISH_STRICT_DB_PREFLIGHT);
  try {
    const { runAutoDbMigration } = require('../../../../core/runtime/node/backend/src/bootstrap/dbAutoMigration');
    const result = await runAutoDbMigration({
      force: true,
      silent: true,
      reason: 'publish-preflight',
    });
    if (result && result.error) {
      const message = `自动迁移预检失败: ${result.error}`;
      if (strict) {
        throw new Error(message);
      }
      printWarn(`${message}（继续发布，可加 --strict-db-preflight 阻止发布）`);
      return { ok: false, error: result.error };
    }
    printInfo('自动迁移预检通过');
    return { ok: true };
  } catch (err) {
    const message = err && err.message ? err.message : String(err || 'unknown');
    if (strict) {
      throw new Error(`自动迁移预检失败: ${message}`);
    }
    printWarn(`自动迁移预检异常: ${message}（继续发布）`);
    return { ok: false, error: message };
  }
}

async function _confirmUpload(targetRepo, packageName, version, options) {
  if (options.yes || options.confirm) {
    return true;
  }
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    printError('非交互环境请加 --yes 确认上传');
    return false;
  }
  const answer = await promptCompat([
    {
      type: 'confirm',
      name: 'ok',
      default: false,
      message: `确认上传 ${packageName || 'package'} ${version || ''} 到 ${targetRepo} ?`,
    },
  ]);
  return !!answer.ok;
}

async function _runBuildAndCheck(projectRoot, pythonCmd, cleanDist) {
  if (cleanDist) {
    const distPath = path.join(projectRoot, 'dist');
    if (fs.existsSync(distPath)) {
      fs.rmSync(distPath, { recursive: true, force: true });
      printInfo('已清理 dist/');
    }
  }

  try {
    await _runCommandLive(pythonCmd, ['-m', 'build'], {
      cwd: projectRoot,
      activity: '构建 Python 包',
    });
  } catch (firstErr) {
    printWarn('隔离构建失败，尝试使用 --no-isolation 离线构建...');
    await _runCommandLive(pythonCmd, ['-m', 'build', '--no-isolation'], {
      cwd: projectRoot,
      activity: '构建 Python 包(无隔离)',
    });
  }

  const artifacts = _collectDistArtifacts(projectRoot);
  if (artifacts.length === 0) {
    throw new Error('构建完成但 dist/ 下未找到可发布产物');
  }
  printInfo(`构建产物: ${artifacts.join(', ')}`);

  await _runCommandLive(pythonCmd, ['-m', 'twine', 'check', ...artifacts], {
    cwd: projectRoot,
    activity: '校验构建产物(twine check)',
  });
  return artifacts;
}

async function handlePublish(subCommand, args = [], options = {}) {
  const fallbackAction = String(args[0] || '').toLowerCase();
  const action = String(subCommand || fallbackAction || '').toLowerCase() || 'pypi';
  if (
    ![
      'check',
      'build',
      'pypi',
      'testpypi',
      'help',
      ...DOCKER_BUNDLE_ACTIONS,
      ...PIP_INSTALL_BUNDLE_ACTIONS,
      ...NPM_INSTALL_BUNDLE_ACTIONS,
      ...ORIGIN_CODE_ACTIONS,
      ...RESTORE_ACTIONS,
      ...GIT_PUSH_ACTIONS,
      ...SELF_FIX_ACTIONS,
      ...SELF_PUBLISH_ACTIONS,
    ].includes(action)
  ) {
    printError(`未知 publish 子命令: ${action}`);
    _printHelp();
    _markFailure();
    return false;
  }
  if (action === 'help') {
    _printHelp();
    return true;
  }

  const startDir = options.root || options['project-root'] || process.cwd();
  const projectRoot = _findProjectRoot(startDir);

  let state = _readState(projectRoot);

  if (DOCKER_BUNDLE_ACTIONS.has(action)) {
    printInfo(`项目目录: ${projectRoot}`);
    try {
      _buildDockerBundle(projectRoot, state, options);
      return true;
    } catch (err) {
      printError(`Docker 部署包生成失败: ${err.message || err}`);
      _markFailure();
      return false;
    }
  }

  if (PIP_INSTALL_BUNDLE_ACTIONS.has(action)) {
    printInfo(`项目目录: ${projectRoot}`);
    try {
      _buildPipInstallBundle(projectRoot, state, options);
      return true;
    } catch (err) {
      printError(`pip 安装目录部署包生成失败: ${err.message || err}`);
      _markFailure();
      return false;
    }
  }

  if (NPM_INSTALL_BUNDLE_ACTIONS.has(action)) {
    printInfo(`项目目录: ${projectRoot}`);
    try {
      _buildPipInstallBundle(projectRoot, state, {
        ...options,
        install: options.install || 'npm',
      });
      return true;
    } catch (err) {
      printError(`npm 安装目录部署包生成失败: ${err.message || err}`);
      _markFailure();
      return false;
    }
  }

  if (RESTORE_ACTIONS.has(action)) {
    // `khy publish restore` — same code path as the top-level `khy restore`.
    return handleRestore(args.slice(1), options);
  }

  if (ORIGIN_CODE_ACTIONS.has(action)) {
    printInfo(`项目目录: ${projectRoot}`);
    try {
      // Source publishing is no longer password-gated — always emit the full,
      // real source bundle.
      _buildOriginCodeBundle(projectRoot, state, { ...options });
      return true;
    } catch (err) {
      printError(`origin code 还原包生成失败: ${err.message || err}`);
      _markFailure();
      return false;
    }
  }

  if (GIT_PUSH_ACTIONS.has(action)) {
    printInfo(`项目目录: ${projectRoot}`);
    try {
      // No password gate: push the real source for real (no forced dry-run).
      await _runPublishGitPush(projectRoot, args, { ...options });
      return true;
    } catch (err) {
      printError(`Git 推送失败: ${err.message || err}`);
      _markFailure();
      return false;
    }
  }

  if (SELF_FIX_ACTIONS.has(action)) {
    printInfo(`项目目录: ${projectRoot}`);
    try {
      await _runSelfBugFix(options);
      printSuccess('自修复流程执行完成');
      return true;
    } catch (err) {
      printError(`自修复失败: ${err.message || err}`);
      _markFailure();
      return false;
    }
  }

  if (SELF_PUBLISH_ACTIONS.has(action)) {
    printInfo(`项目目录: ${projectRoot}`);
    try {
      const normalized = action === 'self-release' ? 'self-pypi' : action;
      const ok = await _runSelfPipPublish(normalized, options);
      return !!ok;
    } catch (err) {
      printError(`自发布失败: ${err.message || err}`);
      _markFailure();
      return false;
    }
  }

  _printState(state);

  if (options.version) {
    try {
      _updateVersions(projectRoot, options.version);
    } catch (err) {
      // Own the error here: letting it escape reaches the registry's generic
      // catch (jargon header + handled:false), which re-forwards the raw
      // publish text to the AI gateway and leaves exitCode at 0. Return true
      // to block that second processing (r39 pattern); rc stays honest via
      // _markFailure, which sets process.exitCode independently.
      printError(`版本同步失败: ${err.message || err}`);
      printInfo('修复: 版本号需形如 0.1.0 / 1.2.3rc1；可运行 khy publish check 查看版本对齐状态后重试');
      _markFailure();
      return true;
    }
    printSuccess(`版本已同步为 ${options.version}`);
    state = _readState(projectRoot);
    _printState(state);
  }

  const pythonCmd = _detectPython();
  if (!pythonCmd) {
    printError('未找到 Python 解释器（python3/python）');
    _markFailure();
    return false;
  }
  printInfo(`Python: ${pythonCmd}`);

  if (!_moduleReady(pythonCmd, 'build')) {
    printError('未安装 build 模块');
    printInfo(`运行: ${pythonCmd} -m pip install build`);
    _markFailure();
    return false;
  }
  if (!_moduleReady(pythonCmd, 'twine')) {
    printError('未安装 twine 模块');
    printInfo(`运行: ${pythonCmd} -m pip install twine`);
    _markFailure();
    return false;
  }

  if (!state.versionAligned && !options.force) {
    printError('版本未对齐，已中止。请使用 --version <x.y.z> 同步后重试，或加 --force 跳过。');
    _markFailure();
    return false;
  }

  try {
    await _runDbMigrationPreflight(options);
  } catch (err) {
    printError(err.message || String(err));
    _markFailure();
    return false;
  }

  if (action === 'check') {
    printSuccess('发布前检查通过');
    return true;
  }

  try {
    const cleanDist =
      options.clean !== false && String(options.clean || '').toLowerCase() !== 'false';
    if (action === 'build') {
      await _runBuildAndCheck(projectRoot, pythonCmd, cleanDist);
      printSuccess('构建流程完成');
      return true;
    }

    const targetRepo = action === 'testpypi' ? 'testpypi' : 'pypi';
    const uploadReady = _buildUploadEnv(targetRepo, options);
    if (!uploadReady.hasCredential) {
      printError(`未检测到 ${targetRepo} 上传凭据`);
      printInfo('可用方式:');
      printInfo('  1) 设置 PYPI_TOKEN / TEST_PYPI_TOKEN');
      printInfo('  2) 或配置 ~/.pypirc');
      printInfo('  3) 或命令加 --token <token>');
      _markFailure();
      return false;
    }

    const confirmed = await _confirmUpload(
      targetRepo,
      state.packageName,
      state.versions.pyproject,
      options
    );
    if (!confirmed) {
      printWarn('已取消上传');
      _markFailure();
      return false;
    }

    let artifacts = _collectDistArtifacts(projectRoot);
    const skipBuild =
      options['skip-build'] === true ||
      String(options['skip-build'] || '').toLowerCase() === 'true';
    if (!skipBuild) {
      artifacts = await _runBuildAndCheck(projectRoot, pythonCmd, cleanDist);
    } else if (artifacts.length === 0) {
      printError('指定了 --skip-build，但 dist/ 下没有可上传文件');
      _markFailure();
      return false;
    }

    const uploadArgs = ['-m', 'twine', 'upload'];
    if (targetRepo === 'testpypi') {
      uploadArgs.push('--repository', 'testpypi');
    } else {
      uploadArgs.push('--repository', 'pypi');
    }
    const skipExisting =
      options['skip-existing'] !== false &&
      String(options['skip-existing'] || '').toLowerCase() !== 'false';
    if (skipExisting) {
      uploadArgs.push('--skip-existing');
    }
    if (options['non-interactive'] || options.nonInteractive) {
      uploadArgs.push('--non-interactive');
    }
    uploadArgs.push(...artifacts);

    const uploadDryRun = _isTruthyFlag(options['dry-run']) || _isTruthyFlag(options.dryRun);
    if (uploadDryRun) {
      printInfo(`Dry run: ${pythonCmd} ${uploadArgs.join(' ')}`);
      printInfo(`Dry run: 目标仓库=${targetRepo}，产物数量=${artifacts.length}`);
      printSuccess('发布演练完成（未执行上传）');
      return true;
    }

    await _runCommandLive(pythonCmd, uploadArgs, {
      cwd: projectRoot,
      env: uploadReady.env,
      activity: `上传到 ${targetRepo}`,
    });

    const ver = state.versions.pyproject || '(unknown version)';
    printSuccess(`发布完成: ${state.packageName || 'package'} ${ver} -> ${targetRepo}`);
    // Close the release loop: post-verify all-green now auto-blesses (登记稳定版),
    // so the rollback target is recorded without the maintainer remembering it.
    // We point at it rather than auto-running heavy verification inside upload.
    printInfo('下一步（闭环「发布即登记稳定版」）：node maintenance/lib/ops.js post-verify');
    printInfo(
      '  验证全绿会自动 bless，把本次版本登记为回滚目标（关闭自动登记设 KHY_AUTO_BLESS=0）。'
    );
    return true;
  } catch (err) {
    printError(`发布失败: ${err.message || err}`);
    _markFailure();
    return false;
  }
}

module.exports = {
  handlePublish,
  // Top-level `khy restore` — decrypt + extract the embedded full-source snapshot.
  handleRestore,
  _restoreFromSnapshot,
  // Exposed for testability / reuse
  _findProjectRoot,
  _readState,
  _updateVersions,
  _detectPython,
  _runDbMigrationPreflight,
  // Exposed so the deploy orchestrator can build a Docker bundle and read back
  // its archivePath/bundleName directly instead of parsing CLI stdout.
  _buildDockerBundle,
  [MANIFEST_EXPORT_KEY]: {
    name: 'restore',
    aliases: ['restore-source'],
    description: '解密 + 提取 pip/npm 包中嵌入的完整源码快照到目标目录',
    usage: 'restore [target-dir]',
    category: 'system',
    handler: async (parsed) => {
      await handleRestore(parsed.subCommand ? [parsed.subCommand, ...parsed.args] : parsed.args, parsed.options);
      return true;
    },
  },
};
