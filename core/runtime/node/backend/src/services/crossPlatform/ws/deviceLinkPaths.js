'use strict';

/**
 * deviceLinkPaths.js — 出向链路证书 / 登记表 / runtime 的单一落点解析。
 *
 * 成对约束：certDir 与 registryFile 必须落在同一个 dataDir（同一个源、同一对）。
 * 拆分配置（证书指一处、登记表指另一处）一律拒绝 registry_cert_split——拆散之后
 * 链路重启就会「证书还在、登记表丢了」或反之。
 *
 * 候选顺序（首个带完整证书材料的候选胜出，且整对返回）：
 *   1. KHY_DEVICE_LINK_DATA_DIR（显式单一 dataDir，不回退）
 *   2. KHY_DEVICE_LINK_MIGRATE_FROM（目标项目 dataDir 无完整证书时，校验源指纹 === pin 并
 *      复制 p12/pem/meta 到项目 dataDir；目标已有登记表保留）
 *   3. 项目数据家 getProjectDataDir('bridge','device-link')
 *   4. legacyDeviceLinkDir（显式 KHY_DEVICE_LINK_LEGACY_DIR，或便携部署的 <root>/works/data/khy/mobile-link）
 *
 * 无证书：默认 cert_missing（带交付指引）；ALLOW_NEW_CERT=1 时生成持久证书并
 * 回报 pin_match=false + 警告（新指纹必须两端同步改 pin 并重建 App）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const {
  DEVICE_LINK_CERT_FINGERPRINT_PIN,
} = require('../../../constants/serviceDefaults');
const runtime = require('../../../utils/deviceLinkRuntime');

const REGISTRY_FILENAME = 'device-keys.json';
const CORE_FILES = [
  'device-link.p12',
  'device-link-cert.pem',
  'device-link-cert-meta.json',
  REGISTRY_FILENAME,
];

function normalizeFingerprint(fp) {
  return String(fp || '').replace(/:/g, '').trim().toLowerCase();
}

function _readMeta(dataDir) {
  try {
    const raw = fs.readFileSync(path.join(dataDir, 'device-link-cert-meta.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 以 PEM 现算指纹为准；PEM 缺失/不可解析返回 null，绝不回退 meta。
 * 只剩 meta 时 ensureDeviceLinkCert 会重新生成新密钥，旧 meta 指纹正是
 * 「pin 一致」假状态的来源。
 */
function certFingerprintOf(dataDir) {
  if (!dataDir) return null;
  const pemPath = path.join(dataDir, 'device-link-cert.pem');
  try {
    if (!fs.existsSync(pemPath)) return null;
    const cert = new crypto.X509Certificate(fs.readFileSync(pemPath));
    return normalizeFingerprint(cert.fingerprint256);
  } catch {
    return null;
  }
}

/** 完整可用材料 = 可解析 pem + p12 私钥 + 带 passphrase 的 meta（WSS 复用的前提）。 */
function inspectCertMaterial(dataDir) {
  if (!dataDir) {
    return { complete: false, fingerprint: null, reason: 'missing_dir' };
  }
  const fingerprint = certFingerprintOf(dataDir);
  const hasP12 = fs.existsSync(path.join(dataDir, 'device-link.p12'));
  const meta = _readMeta(dataDir);
  const hasMeta = Boolean(meta);
  const hasPassphrase = Boolean(meta && typeof meta.passphrase === 'string' && meta.passphrase.trim());
  const missing = [];
  if (!fingerprint) missing.push('可解析的 device-link-cert.pem');
  if (!hasP12) missing.push('device-link.p12');
  if (!hasMeta) missing.push('device-link-cert-meta.json');
  else if (!hasPassphrase) missing.push('device-link-cert-meta.json 的 passphrase');
  return {
    complete: missing.length === 0,
    fingerprint,
    hasP12,
    hasMeta,
    hasPassphrase,
    reason: missing.length ? missing.join(' / ') : null,
  };
}

function hasCertMaterial(dataDir) {
  return inspectCertMaterial(dataDir).complete;
}

function _appRoot(env) {
  if (env && env.KHY_OS_ROOT) return path.resolve(env.KHY_OS_ROOT);
  if (process.env && process.env.KHY_OS_ROOT) return path.resolve(process.env.KHY_OS_ROOT);
  return path.resolve(__dirname, '../../../../../../../..');
}

function _isPortable(env) {
  if (env && (env.KHY_PORTABLE_ROOT || env.KHYQUANT_PORTABLE_ROOT)) return true;
  try {
    return fs.existsSync(path.join(_appRoot(env), '.portable'));
  } catch {
    return false;
  }
}

/** legacy 落点：显式 env 优先；否则仅便携部署且目录存在时返回。 */
function legacyDeviceLinkDir(env = process.env) {
  const explicit = String((env && env.KHY_DEVICE_LINK_LEGACY_DIR) || '').trim();
  if (explicit) return path.resolve(explicit);
  if (!_isPortable(env)) return null;
  const root = _appRoot(env);
  const dir = path.join(root, 'works', 'data', 'khy', 'mobile-link');
  if (!fs.existsSync(dir)) return null;
  // 隔离运行（KHY_PROJECT_DATA_HOME 显式指到临时目录/其它根）不得读真实安装树
  // 的 legacy 资产；未显式覆盖时（含只靠指针解析的便携安装）仍认本机 legacy。
  if (env && env.KHY_PROJECT_DATA_HOME) {
    try {
      const expectedHome = path.join(root, 'works', 'data', 'khy');
      if (path.resolve(env.KHY_PROJECT_DATA_HOME) !== path.resolve(expectedHome)) return null;
    } catch {
      return null;
    }
  }
  return dir;
}

function _projectDataDir(env) {
  const e = env || process.env;
  const explicitHome = e && e.KHY_PROJECT_DATA_HOME;
  const osRootOverride = e && e.KHY_OS_ROOT && e.KHY_OS_ROOT !== process.env.KHY_OS_ROOT;
  // 传入 env 覆盖了目录根且与进程环境不同时按该值算（纯函数评测夹具不一定要
  // 改 process.env / 清 dataHome 缓存）；否则走 dataHome 的既有解析（含指针）。
  if ((explicitHome && explicitHome !== process.env.KHY_PROJECT_DATA_HOME) || osRootOverride) {
    const root = explicitHome
      ? path.resolve(explicitHome)
      : path.join(path.resolve(e.KHY_OS_ROOT), 'works', 'data', 'khy');
    let mapped = 'T1-domains/_unsorted/bridge';
    try { mapped = require('../../../utils/dataHome').DATA_PATHS.bridge || mapped; } catch { /* default */ }
    const dir = path.join(root, mapped, 'device-link');
    try { fs.mkdirSync(dir, { recursive: true }); } catch { /* best effort */ }
    return dir;
  }
  const { getProjectDataDir } = require('../../../utils/dataHome');
  return getProjectDataDir('bridge', 'device-link');
}

function _allowNewCert(env) {
  const stamp = (value) => String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  return stamp(env && env.KHY_DEVICE_LINK_ALLOW_NEW_CERT) === '1'
    || stamp(env && env.ALLOW_NEW_CERT) === '1'
    || stamp(env && env.KHY_DEVICE_LINK_ALLOW_NEW_CERT) === 'true';
}

function _pairOf(dataDir, source) {
  return {
    source,
    dataDir,
    certDir: dataDir,
    registryFile: path.join(dataDir, REGISTRY_FILENAME),
  };
}

function _checkPinned(pair, env, pinOverride) {
  const material = inspectCertMaterial(pair.dataDir);
  const fingerprint = material.fingerprint;
  const pin = normalizeFingerprint(pinOverride || DEVICE_LINK_CERT_FINGERPRINT_PIN);
  if (!material.complete) {
    const guidance = [
      '预置证书：把带 pin 的 device-link.p12 / device-link-cert.pem / device-link-cert-meta.json（meta 需含 passphrase）放到该目录（或 legacy 目录）。',
      '或设置 KHY_DEVICE_LINK_MIGRATE_FROM=<带证书的旧目录> 做原子迁移（要求指纹与 pin 一致）。',
      '或设置 KHY_DEVICE_LINK_ALLOW_NEW_CERT=1 生成新持久证书；新指纹需与手机端 pin 同步改值并重建 App。',
    ].join(' ');
    return {
      ok: false,
      code: 'cert_missing',
      message: `出向链路证书缺失或不完整（目录 ${pair.dataDir}，缺 ${material.reason}）：${guidance} 拒绝启动以免重新生成证书导致手机端 pin 校验失败。`,
      guidance,
      ...pair,
      fingerprint: fingerprint || null,
      pin,
      pinMatch: false,
      pin_match: false,
      generated: false,
      warnings: [],
    };
  }
  if (normalizeFingerprint(fingerprint) !== normalizeFingerprint(pin)) {
    return {
      ok: false,
      code: 'cert_pin_mismatch',
      message: `证书指纹与内置 pin 不一致：${fingerprint} !== ${pin}。拒绝启动以免手机端 fail-closed 一直握手失败。`,
      ...pair,
      fingerprint,
      pin,
      pinMatch: false,
      pin_match: false,
      generated: false,
      warnings: [],
    };
  }
  return {
    ok: true,
    ...pair,
    fingerprint,
    pin,
    pinMatch: true,
    pin_match: true,
    generated: false,
    warnings: [],
  };
}

function _copyAtomic(src, dst) {
  if (!fs.existsSync(src)) return false;
  const tmp = `${dst}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, tmp);
  fs.renameSync(tmp, dst);
  return true;
}

function _generateNewCert(pair, pinOverride) {
  try {
    // 延迟 require：deviceLinkWss 间接依赖本文件，顶层互引会在加载期成环。
    const { ensureDeviceLinkCert } = require('./deviceLinkWss');
    const cert = ensureDeviceLinkCert({ dir: pair.dataDir });
    const pin = normalizeFingerprint(pinOverride || DEVICE_LINK_CERT_FINGERPRINT_PIN);
    const pinMatch = normalizeFingerprint(cert.fingerprint) === normalizeFingerprint(pin);
    const warnings = pinMatch
      ? []
      : [`新生成证书指纹 ${cert.fingerprint} 与 App 内置 pin ${pin} 不一致：请同步更新 bridge_link_tls.dart 与 serviceDefaults 的 DEVICE_LINK_CERT_FINGERPRINT_PIN 并重建 App。`];
    return {
      ok: true,
      ...pair,
      source: 'generated',
      fingerprint: cert.fingerprint,
      pin,
      pinMatch,
      pin_match: pinMatch,
      generated: true,
      warnings,
    };
  } catch (err) {
    return {
      ok: false,
      code: 'cert_generation_failed',
      message: `生成持久证书失败：${(err && err.message) || err}。请安装 JDK 或用 KHY_KEYTOOL 指定 keytool，或预置证书。`,
      ...pair,
      fingerprint: null,
      pin: DEVICE_LINK_CERT_FINGERPRINT_PIN,
      pinMatch: false,
      pin_match: false,
      generated: false,
      warnings: [],
    };
  }
}

function _migrateFrom(sourceDir, targetDir, pinOverride) {
  const pin = normalizeFingerprint(pinOverride || DEVICE_LINK_CERT_FINGERPRINT_PIN);
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    return { ok: false, code: 'cert_missing', message: `迁移源目录不存在：${sourceDir}` };
  }
  const srcMaterial = inspectCertMaterial(sourceDir);
  if (!srcMaterial.fingerprint) {
    return { ok: false, code: 'cert_missing', message: `迁移源目录没有可解析的 device-link-cert.pem：${sourceDir}` };
  }
  if (!srcMaterial.complete) {
    return { ok: false, code: 'cert_missing', message: `迁移源目录证书材料不完整（缺 ${srcMaterial.reason}）：${sourceDir}` };
  }
  const srcFp = srcMaterial.fingerprint;
  if (normalizeFingerprint(srcFp) !== pin) {
    return {
      ok: false,
      code: 'cert_pin_mismatch',
      message: `迁移源证书指纹与内置 pin 不一致：${srcFp} !== ${pin}`,
      fingerprint: srcFp,
      pin,
      sourceDir,
    };
  }
  fs.mkdirSync(targetDir, { recursive: true });
  for (const name of CORE_FILES) {
    const src = path.join(sourceDir, name);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(targetDir, name);
    // 登记表是活数据：目标已有时保留，迁移只补缺失，否则旧快照会覆盖新登记设备。
    if (name === REGISTRY_FILENAME && fs.existsSync(dst)) continue;
    _copyAtomic(src, dst);
  }
  const targetMaterial = inspectCertMaterial(targetDir);
  if (!targetMaterial.complete || normalizeFingerprint(targetMaterial.fingerprint) !== pin) {
    return {
      ok: false,
      code: 'cert_pin_mismatch',
      message: '迁移后目标目录证书指纹校验失败',
      fingerprint: targetMaterial.fingerprint || null,
      pin,
    };
  }
  return { ok: true, fingerprint: targetMaterial.fingerprint, pin };
}

function _splitConfigError(env, baseDataDir) {
  const certDirRaw = String((env && env.KHY_DEVICE_LINK_CERT_DIR) || '').trim();
  const registryRaw = String(
    (env && (env.KHY_DEVICE_LINK_REGISTRY_FILE || env.KHY_DEVICE_LINK_KEYS_FILE)) || '',
  ).trim();
  if (!certDirRaw && !registryRaw) return null;
  if (certDirRaw) {
    const certDir = path.resolve(certDirRaw);
    if (certDir !== path.resolve(baseDataDir)) {
      return {
        ok: false,
        code: 'registry_cert_split',
        message: `证书目录（${certDir}）与数据目录（${baseDataDir}）被拆到两处：证书与登记表必须同目录成对`,
        dataDir: path.resolve(baseDataDir),
        certDir,
      };
    }
  }
  if (registryRaw) {
    const registryFile = path.resolve(registryRaw);
    if (
      path.dirname(registryFile) !== path.resolve(baseDataDir)
      || path.basename(registryFile) !== REGISTRY_FILENAME
    ) {
      return {
        ok: false,
        code: 'registry_cert_split',
        message: `登记表文件（${registryFile}）不在数据目录（${baseDataDir}）内：证书与登记表必须同目录成对`,
        dataDir: path.resolve(baseDataDir),
        registryFile,
      };
    }
  }
  return null;
}

/**
 * @param {object} [env]
 * @returns {object} 成功 {ok:true, source, dataDir, certDir, registryFile, fingerprint,
 *                   pin, pinMatch, generated, warnings}；失败 {ok:false, code, message, ...}
 */
function resolveDeviceLinkPaths(env = process.env, opts = {}) {
  const e = env || {};
  // 测试夹具可注入 pin（生产不读 env）；校验口径与生产一致，只换预期指纹。
  const pinOverride = opts && opts.pin ? opts.pin : null;
  const pin = normalizeFingerprint(pinOverride || DEVICE_LINK_CERT_FINGERPRINT_PIN);
  const explicitDataDir = String(e.KHY_DEVICE_LINK_DATA_DIR || '').trim();
  const migrateFrom = String(e.KHY_DEVICE_LINK_MIGRATE_FROM || '').trim();

  // 拆分检查的基准目录：显式 DATA_DIR 优先，否则项目 dataDir。
  const baseDataDir = explicitDataDir ? path.resolve(explicitDataDir) : _projectDataDir(e);
  const splitErr = _splitConfigError(e, baseDataDir);
  if (splitErr) return splitErr;

  if (explicitDataDir) {
    const pair = _pairOf(baseDataDir, 'env-data-dir');
    const resolved = _checkPinned(pair, e, pin);
    if (resolved.ok || resolved.code !== 'cert_missing') return resolved;
    // DATA_DIR 空而 MIGRATE_FROM 也在：把旧目录原子复制进显式 DATA_DIR（成对）。
    if (migrateFrom) {
      const migrated = _migrateFrom(path.resolve(migrateFrom), baseDataDir, pin);
      if (!migrated.ok) return migrated;
      return {
        ok: true,
        ...pair,
        source: 'migrate-from',
        fingerprint: migrated.fingerprint,
        pin,
        pinMatch: true,
        pin_match: true,
        generated: false,
        warnings: [],
        migratedFrom: path.resolve(migrateFrom),
      };
    }
    if (_allowNewCert(e)) return _generateNewCert(pair, pin);
    return resolved;
  }

  if (migrateFrom) {
    const sourceDir = path.resolve(migrateFrom);
    const targetDir = _projectDataDir(e);
    // 迁移是一次性的：目标已有完整且 pin 一致的证书时直接复用，
    // 否则每次重启都会用旧快照覆盖新登记的 device-keys.json。
    const existing = _checkPinned(_pairOf(targetDir, 'project-bridge'), e, pin);
    if (existing.ok || existing.code !== 'cert_missing') return existing;
    const migrated = _migrateFrom(sourceDir, targetDir, pin);
    if (!migrated.ok) return migrated;
    return {
      ok: true,
      ..._pairOf(targetDir, 'migrate-from'),
      fingerprint: migrated.fingerprint,
      pin,
      pinMatch: true,
      pin_match: true,
      generated: false,
      warnings: [],
      migratedFrom: sourceDir,
    };
  }

  const projectDir = _projectDataDir(e);
  const legacyDir = legacyDeviceLinkDir(e);
  const projectHasCert = hasCertMaterial(projectDir);
  const legacyHasCert = Boolean(legacyDir) && hasCertMaterial(legacyDir);

  if (projectHasCert) {
    return _checkPinned(_pairOf(projectDir, 'project-bridge'), e, pin);
  }
  if (legacyHasCert) {
    return _checkPinned(_pairOf(legacyDir, 'legacy-portable'), e, pin);
  }

  const missingPair = _pairOf(projectDir, 'project-bridge');
  if (_allowNewCert(e)) {
    return _generateNewCert(missingPair, pin);
  }
  return _checkPinned(missingPair, e, pin);
}

function readDeviceLinkRuntime() {
  return runtime.readDeviceLinkRuntime();
}

/**
 * 给 HTTPS 监听（手机远控 /r）取证书材料：p12 + passphrase + pinned 指纹校验。
 *
 * pin 默认取 serviceDefaults（生产路径不读 env 覆盖，否则 pin 可被环境变量绕过）；
 * 测试可经 opts.pin 注入夹具证书的指纹。缺文件 / 读不了 / 指纹不符都返回
 * { ok:false, code, message }，调用方据此禁用 TLS 并在状态里说明原因。
 */
function resolveDeviceLinkTlsMaterial(env = process.env, opts = {}) {
  const pin = normalizeFingerprint(opts.pin || DEVICE_LINK_CERT_FINGERPRINT_PIN);
  const resolved = resolveDeviceLinkPaths(env, { pin });
  if (!resolved || resolved.ok !== true) {
    return {
      ok: false,
      code: (resolved && resolved.code) || 'cert_missing',
      message: (resolved && resolved.message) || '出向链路证书不可用',
      dataDir: resolved && resolved.dataDir,
      pin,
    };
  }
  const dataDir = resolved.dataDir;
  const p12Path = path.join(dataDir, 'device-link.p12');
  const pemPath = path.join(dataDir, 'device-link-cert.pem');
  const meta = _readMeta(dataDir);
  const passphrase = meta && typeof meta.passphrase === 'string' ? meta.passphrase : '';
  if (!fs.existsSync(p12Path)) {
    return {
      ok: false,
      code: 'cert_missing',
      message: `HTTPS 证书私钥文件缺失（${p12Path}）：请预置或迁移带 pin 的 device-link.p12 / pem / meta 后重启。`,
      dataDir,
      pin,
    };
  }
  if (!fs.existsSync(pemPath)) {
    return {
      ok: false,
      code: 'cert_missing',
      message: `HTTPS 证书链文件缺失（${pemPath}）：请预置或迁移带 pin 的 device-link.p12 / pem / meta 后重启。`,
      dataDir,
      pin,
    };
  }
  if (!passphrase) {
    return {
      ok: false,
      code: 'cert_meta_missing',
      message: `证书口令缺失（${path.join(dataDir, 'device-link-cert-meta.json')} 无法读取 passphrase）：请重新预置或迁移出向链路证书。`,
      dataDir,
      pin,
    };
  }
  let observed = null;
  try {
    observed = normalizeFingerprint(new crypto.X509Certificate(fs.readFileSync(pemPath)).fingerprint256);
  } catch (err) {
    return {
      ok: false,
      code: 'cert_invalid',
      message: `证书 PEM 无法解析（${(err && err.message) || err}）：请重新预置或迁移出向链路证书。`,
      dataDir,
      pin,
    };
  }
  const resolvedFp = normalizeFingerprint(resolved.fingerprint);
  if (observed !== pin || (resolvedFp && observed !== resolvedFp)) {
    return {
      ok: false,
      code: 'cert_pin_mismatch',
      message: `证书指纹与内置 pin 不一致（${observed} !== ${pin}）：已禁用 HTTPS，请把两端证书指纹同步为同一张证书后重启。`,
      dataDir,
      fingerprint: observed,
      pin,
    };
  }
  return {
    ok: true,
    source: resolved.source,
    dataDir,
    p12Path,
    pemPath,
    passphrase,
    fingerprint: observed,
    pin,
    pinMatch: true,
  };
}

module.exports = {
  DEVICE_LINK_CERT_FINGERPRINT_PIN,
  REGISTRY_FILENAME,
  CORE_FILES,
  normalizeFingerprint,
  certFingerprintOf,
  hasCertMaterial,
  legacyDeviceLinkDir,
  resolveDeviceLinkPaths,
  resolveDeviceLinkTlsMaterial,
  readDeviceLinkRuntime,
};
