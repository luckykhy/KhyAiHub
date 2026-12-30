/**
 * restoreSnapshot.js — source-snapshot restore (services layer)
 *
 * Extracted from `cli/handlers/publish.js` (2026-11-25) to break the
 * services→cli reverse edge at `healEscalationService.js:487`:
 *
 *     const { handleRestore } = require('../cli/handlers/publish');
 *
 * The escalation chain's `restore` L2 action needs this, so the implementation
 * had to live below the cli layer. publish.js imports `handleRestore` /
 * `_restoreFromSnapshot` back under their original names, so every existing
 * call site — including `cli/featureCapabilityMap.js:20`'s capability mapping
 * and the `__khyCommandManifest` export — is unchanged.
 *
 * This is a MOVE, not a rewrite. Every function body is byte-identical to the
 * original except:
 *   (a) require paths,
 *   (b) the `__dirname` anchor depth (see BACKEND_ROOT below),
 *   (c) `print*` → injected logger (same idiom as dockerBundleBuilder.js), so
 *       the CLI output stays byte-for-byte unchanged while the logic moves down.
 *
 * @module services/domain/deploy/restore/restoreSnapshot
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  assessPathPortability,
  buildPortabilityBannerLine,
} = require('../../../restorePathPortabilityCheck');
const { assessArchiveExtractCompat } = require('../../../restoreArchiveExtractCheck');
const { verifyRestoreCompleteness } = require('../../../restoreCompletenessCheck');
const { assessRestorePreflight } = require('../../../restorePreflightCheck');
const {
  assessRestoreProvenance,
  buildProvenanceBannerLine,
} = require('../../../restoreProvenanceCheck');
const { _collectRelFiles } = require('../../../sourceHealService');
const {
  SNAPSHOT_ENC_NAME,
  SNAPSHOT_META_NAME,
  RESTORE_DOC_NAME,
  DEFAULT_SOURCE_SECRET,
  resolveVersionSourceSecret,
  decrypt: _decryptSnapshot,
  sha256Hex: _sha256Hex,
  ALGO: _SNAPSHOT_ALGO,
} = require('../../../sourceSnapshotCrypto');
const {
  _pickFirstNonEmpty,
  _isTruthyFlag,
  _markFailure,
} = require('../publish/publishUtils');
const { _readJsonSafe } = require('../publish/bundleCommon');
const { _resolveInstallLayout } = require('../publish/installLayout');

// backendRoot = the package root (core/runtime/node/backend).
//
// In cli/handlers/publish.js this was `path.resolve(__dirname, '../../..')` —
// 3 levels up from src/cli/handlers. This module sits 4 levels deeper
// (src/services/domain/deploy/restore), so the same anchor is 5 levels up.
//
// DO NOT "simplify" this back to 3 levels: that resolves to
// src/services/domain/deploy and makes snapshot discovery fail SILENTLY
// (every candidate misses, `_snapshotDirHasFiles` just returns false, and the
// caller falls through to a network provision attempt instead of finding the
// snapshot that is sitting right there).
const BACKEND_ROOT = path.resolve(__dirname, '..', '..', '..', '..', '..');

// ── logger injection (same idiom as dockerBundleBuilder.js) ──────────────────
// The CLI passes its own print* formatters so terminal output is byte-for-byte
// unchanged; absent a logger (services-side callers, e.g. the heal escalation
// chain) a no-op is used.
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

const SOURCE_RELEASE_SECRET_ENV_KEYS = ['KHY_SOURCE_PUBLISH_SECRET', 'KHY_OWNER_SECRET'];

function _readSourceReleaseSecret(options = {}) {
  const direct = _pickFirstNonEmpty([
    options.secret,
    options['owner-secret'],
    options.ownerSecret,
    options['study-secret'],
    options.studySecret,
    options.pwd,
    options.password,
  ]);
  if (direct) {
    return direct;
  }

  for (const key of SOURCE_RELEASE_SECRET_ENV_KEYS) {
    const fromEnv = String(process.env[key] || '').trim();
    if (fromEnv) {
      return fromEnv;
    }
  }
  return '';
}

// 门控 KHY_RESTORE_VERIFY_COMPLETENESS（默认开；仅 env ∈ {0,false,off,no} 归一后关闭）。
// 关 → 不做对账、横幅字节等价旧行为。
const _RESTORE_VERIFY_OFF = new Set(['0', 'false', 'off', 'no']);
function _restoreVerifyEnabled() {
  const raw = process.env.KHY_RESTORE_VERIFY_COMPLETENESS;
  if (raw == null) {
    return true;
  }
  return !_RESTORE_VERIFY_OFF.has(String(raw).trim().toLowerCase());
}

// 门控 KHY_RESTORE_PREFLIGHT（默认开；仅 env ∈ {0,false,off,no} 归一后关闭）。
// 关 → 跳过解密前预检，直入 decrypt（字节等价旧行为）。
function _restorePreflightEnabled() {
  const raw = process.env.KHY_RESTORE_PREFLIGHT;
  if (raw == null) {
    return true;
  }
  return !_RESTORE_VERIFY_OFF.has(String(raw).trim().toLowerCase());
}

// 门控 KHY_RESTORE_ARCHIVE_CHECK（默认开；仅 env ∈ {0,false,off,no} 归一后关闭）。
// 关 → 跳过解包前归档形制把关，直入 tar -xzf（字节等价旧行为：盲目解包）。
function _restoreArchiveCheckEnabled() {
  const raw = process.env.KHY_RESTORE_ARCHIVE_CHECK;
  if (raw == null) {
    return true;
  }
  return !_RESTORE_VERIFY_OFF.has(String(raw).trim().toLowerCase());
}

// 门控 KHY_RESTORE_PROVENANCE（默认开；仅 env ∈ {0,false,off,no} 归一后关闭）。
// 关 → 横幅不附「来源可溯性」诚实行，字节等价旧行为（只印 commit）。
function _restoreProvenanceEnabled() {
  const raw = process.env.KHY_RESTORE_PROVENANCE;
  if (raw == null) {
    return true;
  }
  return !_RESTORE_VERIFY_OFF.has(String(raw).trim().toLowerCase());
}

// 门控 KHY_RESTORE_PATH_PORTABILITY（默认开；仅 env ∈ {0,false,off,no} 归一后关闭）。
// 关 → 跳过解包前路径可移植性枚举与横幅，字节等价旧行为（直入 tar -xzf、无枚举开销）。
function _restorePathPortabilityEnabled() {
  const raw = process.env.KHY_RESTORE_PATH_PORTABILITY;
  if (raw == null) {
    return true;
  }
  return !_RESTORE_VERIFY_OFF.has(String(raw).trim().toLowerCase());
}

// 宿主系统解析：默认 process.platform；KHY_RESTORE_PLATFORM_OVERRIDE 允许在单机上验证
// win32 / darwin 分支（横幅严重度是 host-aware 的，测试需要能模拟目标系统）。
function _restoreHostPlatform() {
  const ov = process.env.KHY_RESTORE_PLATFORM_OVERRIDE;
  if (ov != null && String(ov).trim()) {
    return String(ov).trim();
  }
  return process.platform;
}

function _snapshotDirHasFiles(dir) {
  return (
    !!dir &&
    fs.existsSync(path.join(dir, SNAPSHOT_META_NAME)) &&
    fs.existsSync(path.join(dir, SNAPSHOT_ENC_NAME))
  );
}

/**
 * Locate the embedded `_source/` snapshot directory across install shapes.
 * Primary anchors are derived from this backend's own location (robust for both
 * pip — bundled/services/backend → bundled/_source — and npm — package root
 * /_source). The resolved install layout is consulted best-effort as a fallback.
 */
function _findSnapshotSourceDir(options = {}) {
  const explicit = _pickFirstNonEmpty([options['source-dir'], options.sourceDir, options.from]);
  const candidates = [];
  if (explicit) {
    candidates.push(path.resolve(explicit));
  }

  const backendRoot = BACKEND_ROOT; // services/backend
  candidates.push(
    path.join(backendRoot, '_source'), // npm package + standalone backend
    path.join(backendRoot, '..', '..', '..', '..', '_source'), // pip: bundled/core/runtime/node/backend → bundled/_source
    path.join(backendRoot, '..', '..', '_source'), // legacy pip layout: bundled/services/backend → bundled/_source
    path.join(backendRoot, '..', '_source') // defensive
  );

  try {
    const layout = _resolveInstallLayout(options);
    if (String(layout.installKind).toLowerCase() === 'npm') {
      if (layout.projectLikeRoot) {
        candidates.push(path.join(layout.projectLikeRoot, '_source'));
      }
      if (layout.npmBackendDir) {
        candidates.push(path.join(layout.npmBackendDir, '_source'));
      }
    } else {
      if (layout.khyOsDir) {
        candidates.push(path.join(layout.khyOsDir, 'bundled', '_source'));
      }
      if (layout.bundledBackendDir) {
        candidates.push(path.join(layout.bundledBackendDir, '..', '..', '_source'));
      }
    }
  } catch {
    /* install layout optional — backendRoot anchors usually suffice */
  }

  for (const c of candidates) {
    if (_snapshotDirHasFiles(c)) {
      return c;
    }
  }
  return null;
}

/** Extract a tar.gz buffer into destDir, preserving the original layout. */
function _extractTarGz(tarGzBuffer, destDir) {
  const tmp = path.join(os.tmpdir(), `khy-restore-${process.pid}-${Date.now()}.tar.gz`);
  fs.writeFileSync(tmp, tarGzBuffer);
  try {
    // `tar` is present on Linux/macOS and on Windows 10 1803+ (bsdtar as tar.exe).
    const result = spawnSync('tar', ['-xzf', tmp, '-C', destDir], { encoding: 'utf-8' });
    if (result.error && result.error.code === 'ENOENT') {
      throw new Error(
        '未找到 tar 命令。Windows 10/11 自带 tar；旧系统请先安装 tar 或 7-Zip 再重试。'
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `解包失败(tar): ${String(result.stderr || result.stdout || '').trim() || `exit ${result.status}`}`
      );
    }
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

/**
 * List entry names inside a tar.gz buffer WITHOUT extracting (`tar -tzf`).
 * Used by the path-portability pre-scan: enumeration succeeds even for names that
 * would FAIL to extract on Windows/macOS, so we can warn about them before unpack.
 *
 * Bounded + fail-soft: a hard timeout guarantees this never hangs (the whole point
 * of the restore honesty family is never to block), and ANY failure (missing tar,
 * timeout, non-zero exit, malformed output) returns `null` → caller silently skips
 * the portability banner (byte-equivalent to old behavior). Only reads entry-name
 * strings — never touches any secret.
 *
 * @param {Buffer} tarGzBuffer  the decrypted, integrity-verified inner archive
 * @returns {(string[]|null)}   entry names (leading './' and trailing '/' stripped) or null
 */
function _listTarGzEntries(tarGzBuffer) {
  const tmp = path.join(os.tmpdir(), `khy-restore-list-${process.pid}-${Date.now()}.tar.gz`);
  try {
    fs.writeFileSync(tmp, tarGzBuffer);
    const result = spawnSync('tar', ['-tzf', tmp], {
      encoding: 'utf-8',
      timeout: 20000,
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.error || result.status !== 0 || typeof result.stdout !== 'string') {
      return null;
    }
    const names = [];
    for (const raw of result.stdout.split('\n')) {
      let n = raw.replace(/\r$/, '');
      if (!n) {
        continue;
      }
      n = n.replace(/^\.\//, '').replace(/\/+$/, '');
      if (n) {
        names.push(n);
      }
    }
    return names;
  } catch {
    return null;
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

/**
 * Resolve the restore secret. Restore is no longer password-gated: an explicit
 * --secret / KHY_SOURCE_PUBLISH_SECRET still wins (needed for legacy snapshots
 * built with a custom key), but absent that we fall back to the password-free
 * DEFAULT_SOURCE_SECRET the build now embeds under — so `khy restore` just works.
 */
async function _resolveRestoreSecrets(options = {}, header = {}) {
  const explicit = _readSourceReleaseSecret(options);
  if (explicit) return [explicit];
  const versioned = header && header.version ? resolveVersionSourceSecret(header.version) : '';
  return Array.from(new Set([versioned, DEFAULT_SOURCE_SECRET].filter(Boolean)));
}

/**
 * Decrypt + verify + extract the embedded snapshot into targetDir.
 * The encryption IS the access gate: a wrong secret fails GCM authentication.
 * @returns {{ok:boolean, reason?:string, dest?:string, header?:object, srcDir?:string}}
 */
async function _restoreFromSnapshot(targetDir, options = {}, logger) {
  const log = _normalizeLogger(logger);
  let srcDir = _findSnapshotSourceDir(options);
  let provision = null;
  if (!srcDir && !options['source-dir'] && !options.sourceDir && !options.from) {
    const { ensurePayload } = require('../../../payloadProvisioner');
    provision = await ensurePayload('source-snapshot', {
      onProgress: options.onPayloadProgress,
    });
    if (provision.ok) srcDir = provision.targetDir;
  }
  if (!srcDir) {
    return { ok: false, reason: 'no-snapshot', provision };
  }

  const header = _readJsonSafe(path.join(srcDir, SNAPSHOT_META_NAME), null);
  if (!header || !header.crypto) {
    throw new Error(`快照元数据缺失或损坏: ${path.join(srcDir, SNAPSHOT_META_NAME)}`);
  }

  // 解密前兼容性预检（OPS-105 格式 + OPS-110 加密套件）。
  // block = 本机 khy 可证明解不开（缺/不支持 algo、不支持 kdf、缺 salt/iv/authTag）→
  //   抛出精确成因，取代下方误导性的「请用 --secret 口令错误」；zero false-block。
  // warn  = 仍可能解开（格式异形/版本偏差）→ 只提示、继续，绝不假阻断。
  // 门关或异常 → 退化为旧行为（字节等价直入 decrypt）。红线：预检只读 algo/kdf/format
  //   字符串与 salt/iv/authTag 的存在性布尔，绝不触碰其值。
  if (_restorePreflightEnabled()) {
    const pf = assessRestorePreflight(header, { supportedAlgos: [_SNAPSHOT_ALGO] });
    if (pf.block) {
      throw new Error(pf.message);
    }
    if (pf.warn) {
      log.warn(pf.message);
    }
  }

  const secrets = await _resolveRestoreSecrets(options, header);

  const ciphertext = fs.readFileSync(path.join(srcDir, SNAPSHOT_ENC_NAME));
  let plaintext = null;
  for (const secret of secrets) {
    try {
      plaintext = _decryptSnapshot(ciphertext, header, secret);
      break;
    } catch {
      /* try the legacy built-in key after the version key */
    }
  }
  if (!plaintext) {
    throw new Error(
      '解密失败：该快照由自定义密钥加密，请用 --secret <密钥> 指定；或快照已损坏/篡改。'
    );
  }
  if (header.sha256 && _sha256Hex(plaintext) !== header.sha256) {
    throw new Error('完整性校验失败：解密后的 sha256 与快照头不一致。');
  }

  // 解包前把关（OPS-128）：解密 + sha256 均已通过，密文是真的、完整的——但本机的
  // `tar -xzf` 认不认识这团解密出来的内层归档？把关 header.plaintextFormat / layout。
  // block = 格式不受支持（未来 tar.zst/zip 快照遇上旧 khy）→ 抛精确「请升级 khy」成因，
  //   在**创建目标目录 / 盲目解包之前**拦下，取代下方解出天书 / 半个目录的误导失败。
  // warn  = layout 陌生 → 只提示、仍解包，绝不 false-block 一个其实能解出字节的快照。
  // 门关或异常 → 退化为旧行为（字节等价直入 tar -xzf）。红线：只读归档形制串，绝不碰密钥。
  if (_restoreArchiveCheckEnabled()) {
    const ac = assessArchiveExtractCompat(header);
    if (ac.block) {
      throw new Error(ac.message);
    }
    if (ac.warn) {
      log.warn(ac.message);
    }
  }

  const dest = path.resolve(_pickFirstNonEmpty([targetDir]) || path.join(process.cwd(), 'Khy-OS'));
  const force = _isTruthyFlag(options.force) || _isTruthyFlag(options.f);
  if (fs.existsSync(dest) && fs.readdirSync(dest).length > 0 && !force) {
    throw new Error(`目标目录非空: ${dest}（加 --force 覆盖写入）`);
  }
  fs.mkdirSync(dest, { recursive: true });

  // 解包前路径可移植性预扫（门 default-on）：在盲目 `tar -xzf` 之前把归档条目名枚举出来，
  // 逐条按五类跨 OS 命名危害分类（Windows 保留名 / 非法字符 / 结尾点空格 / 超 MAX_PATH / 大小写碰撞）。
  // 纯诊断叠加——绝不改变还原成败、绝不阻拦解包：超长 / 保留名 / 碰撞是**目标系统**的命名限制，
  // 不是这团归档坏了（Linux 上还原它照样完整）。枚举有界超时、fail-soft，异常/门关 → 不带 verdict
  // （横幅字节等价旧行为）。红线：只读条目名字符串，绝不碰密钥。
  let pathPortability = null;
  if (_restorePathPortabilityEnabled()) {
    try {
      const _entries = _listTarGzEntries(plaintext);
      if (Array.isArray(_entries)) {
        pathPortability = assessPathPortability(_entries);
      }
    } catch {
      pathPortability = null;
    }
  }

  _extractTarGz(plaintext, dest);

  // 落地对账：把磁盘上真正解出的文件数与快照头 fileCount 对账（门 default-on）。
  // 纯诊断叠加层——绝不让还原失败，异常/证据不足则不附带 verdict（横幅回退旧行为）。
  let completeness = null;
  if (_restoreVerifyEnabled()) {
    try {
      const actualFileCount = _collectRelFiles(dest).length;
      completeness = verifyRestoreCompleteness({
        expectedFileCount: header.fileCount,
        actualFileCount,
      });
    } catch {
      completeness = null;
    }
  }

  return { ok: true, dest, header, srcDir, completeness, pathPortability };
}

/** Top-level `khy restore [dir] [--into <dir>] [--secret <s>] [--force]`. */
async function handleRestore(args = [], options = {}, logger) {
  const log = _normalizeLogger(logger);
  const positional = (Array.isArray(args) ? args : []).find((a) => a && !String(a).startsWith('-'));
  const targetDir = _pickFirstNonEmpty([
    options.into,
    options.to,
    options.dir,
    options.target,
    positional,
  ]);

  try {
    let lastProgressBytes = -1;
    const restoreOptions = {
      ...options,
      onPayloadProgress(progress) {
        const received = Number(progress.received) || 0;
        const total = Number(progress.total) || 0;
        if (received !== total && received - lastProgressBytes < 512 * 1024) return;
        lastProgressBytes = received;
        const done = (received / 1024 / 1024).toFixed(1);
        const all = total > 0 ? `/${(total / 1024 / 1024).toFixed(1)}MB` : 'MB';
        log.info(`下载源码快照 ${progress.asset}（${done}${all}）`);
      },
    };
    const result = await _restoreFromSnapshot(targetDir, restoreOptions, log);

    if (!result.ok && result.reason === 'no-snapshot') {
      log.warn('未找到本地加密源码快照，自动获取未完成。');
      if (result.provision) {
        log.info(`手动获取清单: ${result.provision.manualUrl}`);
        log.info(`放置目录: ${result.provision.targetDir}`);
        if (result.provision.reason) log.info(`获取状态: ${result.provision.reason}`);
      }
      log.info('离线时可在联网设备下载上述清单及其 source-snapshot 文件后复制到放置目录。');
      log.info('也可从已安装运行时负载重建：khy publish origin-code --secret <密钥>');
      _markFailure();
      return false;
    }

    const _cq = result.completeness;
    const _commit = String(result.header.gitCommit || '').slice(0, 12);
    if (_cq && _cq.status === 'incomplete') {
      // 落地数 < 清单数：把假绿降级为诚实告警（仍算还原成功，不 _markFailure）。
      log.warn(`源码已还原到: ${result.dest}（⚠ 文件数对账不完整）`);
      log.warn(
        `落地 ${_cq.actual} 个文件 · 快照清单 ${_cq.expected} 个 · 缺 ${_cq.missing} 个` +
          ` · commit ${_commit}`
      );
      log.info(
        '可能磁盘空间不足 / 路径过长(Windows MAX_PATH) / tar 跳过条目；' +
          '建议清空目标目录后加 --force 重试。'
      );
    } else if (_cq && _cq.status === 'over-extracted') {
      // 落地数 > 清单数：目标目录疑有残留文件，据实提示。
      log.success(`源码已还原到: ${result.dest}`);
      log.warn(
        `落地 ${_cq.actual} 个文件 · 多于快照清单 ${_cq.expected} 个（目标目录可能有残留）` +
          ` · commit ${_commit}`
      );
    } else {
      // complete（已对账一致）/ unverifiable（证据不足）/ 门关 → 保持原横幅（字节等价旧行为）。
      log.success(`源码已完整还原到: ${result.dest}`);
      log.info(
        `共 ${result.header.fileCount || '?'} 个文件 · ` + `commit ${_commit} · 目录布局原样`
      );
    }
    // 来源可溯性诚实行（门 default-on）：把「commit X · 目录布局原样」这句会误导的横幅补上
    // 「这份源码到底等于哪个 git 状态」——默认的脏工作树快照 = 提交 X + 未提交增量，不等于干净提交 X。
    // 纯诊断叠加：绝不改变还原成败、绝不 _markFailure；证据不足 / 门关 → 不打行（字节等价）。
    if (_restoreProvenanceEnabled()) {
      try {
        const _pv = assessRestoreProvenance(result.header);
        const _pl = buildProvenanceBannerLine(_pv);
        if (_pl && _pl.line) {
          if (_pl.severity === 'warn') {
            log.warn(_pl.line);
          } else {
            log.info(_pl.line);
          }
        }
      } catch {
        /* 来源把关异常 → 不打行，横幅字节等价旧行为 */
      }
    }
    // 路径可移植性诚实行（门 default-on）：把「哪些条目名在本机文件系统建不出来」从 completeness
    // 事后猜测（"可能路径过长…"）升级为解包前的主动、指名道姓、按宿主系统分级的提示。
    // 纯诊断叠加：绝不改变还原成败、绝不 _markFailure；无危害 / 证据不足 / 门关 → 不打行（字节等价）。
    if (_restorePathPortabilityEnabled() && result.pathPortability) {
      try {
        const _pb = buildPortabilityBannerLine(result.pathPortability, {
          hostPlatform: _restoreHostPlatform(),
        });
        if (_pb && _pb.line) {
          if (_pb.severity === 'warn') {
            log.warn(_pb.line);
          } else {
            log.info(_pb.line);
          }
        }
      } catch {
        /* 可移植性把关异常 → 不打行，横幅字节等价旧行为 */
      }
    }
    const docInDest = path.join(result.dest, 'docs', RESTORE_DOC_NAME);
    const docInSrc = path.join(result.srcDir, RESTORE_DOC_NAME);
    const docHint = fs.existsSync(docInDest)
      ? docInDest
      : fs.existsSync(docInSrc)
        ? docInSrc
        : null;
    log.info('下一步: 进入该目录 → `git init` → 在仓库根 `npm install`。');
    if (docHint) {
      log.info(`Windows/Linux 重建说明: ${docHint}`);
    }
    return true;
  } catch (err) {
    log.error(`源码还原失败: ${err.message || err}`);
    _markFailure();
    return false;
  }
}

module.exports = {
  handleRestore,
  _restoreFromSnapshot,
  // 供测试 / 复算用的内部件
  _findSnapshotSourceDir,
  _snapshotDirHasFiles,
  _readSourceReleaseSecret,
  _resolveRestoreSecrets,
  _extractTarGz,
  _listTarGzEntries,
  _restoreHostPlatform,
  _restoreVerifyEnabled,
  _restorePreflightEnabled,
  _restoreArchiveCheckEnabled,
  _restoreProvenanceEnabled,
  _restorePathPortabilityEnabled,
  BACKEND_ROOT,
};
