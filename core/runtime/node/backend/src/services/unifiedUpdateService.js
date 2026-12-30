'use strict';

/**
 * unifiedUpdateService.js — F-13 unified update check.
 *
 * Reads a signed unified update manifest from a local file
 * (`KHY_UPDATE_MANIFEST_FILE`) or an HTTPS URL / injected fetcher, verifies the
 * Ed25519 signature over the canonical payload, and decides whether this device
 * should be offered the update. It never downloads or installs anything: every
 * result keeps `manualConfirmationRequired: true`.
 *
 * Fail-closed rules:
 *   - parse error, missing/invalid public key, or invalid signature => ok:false,
 *     available:false, verified:false; the manifest is not returned as usable.
 *   - fetch/read/timeout errors are fail-soft result objects, never throws.
 *   - timeout is a bounded single-request timeout (≤ LIMITS.UPDATE_CHECK_TIMEOUT_MS,
 *     a legal short I/O timeout under RUNTIME-003); it does not kill any long
 *     running task.
 */

const fs = require('fs');
const path = require('path');

const {
  LIMITS,
  parseUpdateManifest,
  verifyUpdateManifestSignatureDetailed,
  shouldOfferUpdate,
  isRolloutEligible,
  rolloutBucket,
  compareSemver,
  UPDATE_MANIFEST_VERSION,
  UPDATE_MANIFEST_PLATFORMS,
  UPDATE_MANIFEST_DECISION_REASONS,
} = require('@khy/core/contracts');

const MAX_TIMEOUT_MS = Number.isFinite(Number(LIMITS && LIMITS.UPDATE_CHECK_TIMEOUT_MS))
  && Number(LIMITS.UPDATE_CHECK_TIMEOUT_MS) > 0
  ? Number(LIMITS.UPDATE_CHECK_TIMEOUT_MS)
  : 15000;

function clampTimeout(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return MAX_TIMEOUT_MS;
  return Math.max(1, Math.min(Math.floor(numeric), MAX_TIMEOUT_MS));
}

function timeoutLabel(timeoutMs) {
  return timeoutMs >= 1000 ? `${Math.ceil(timeoutMs / 1000)}s` : `${timeoutMs}ms`;
}

function timeoutError(timeoutMs) {
  const error = new Error(`拉取更新清单超时 (${timeoutLabel(timeoutMs)})：未收到响应，请检查网络或本地清单配置后重试。`);
  error.code = 'UPDATE_CHECK_TIMEOUT';
  return error;
}

function taggedError(reason, error) {
  const wrapped = error instanceof Error ? error : new Error(String(error));
  wrapped.reason = reason;
  return wrapped;
}

/**
 * Bounded timeout for a single manifest request. The timer is unref'd so it
 * cannot keep the process alive; this is not a kill-timeout on a task loop.
 */
async function withBoundedTimeout(task, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => {
        // Not unref'd: when the injected fetcher is the only pending handle,
        // the timeout timer must still fire and settle the call.
        timer = setTimeout(() => reject(timeoutError(timeoutMs)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve `KHY_UPDATE_MANIFEST_FILE` (or explicit `manifestFile`) to an absolute
 * path; returns null when no local manifest is configured. No absolute path is
 * hardcoded here — relative config paths resolve from cwd.
 */
function resolveUnifiedUpdateManifestPath(opts = {}) {
  const env = opts.env || process.env;
  const raw = opts.manifestFile !== undefined
    ? opts.manifestFile
    : (env && env.KHY_UPDATE_MANIFEST_FILE);
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const base = opts.cwd || process.cwd();
  return path.resolve(base, raw.trim());
}

function resolveUnifiedUpdateManifestUrl(opts = {}) {
  const env = opts.env || process.env;
  const raw = opts.manifestUrl !== undefined
    ? opts.manifestUrl
    : (env && env.KHY_UPDATE_MANIFEST_URL);
  if (typeof raw !== 'string' || !raw.trim()) return null;
  return raw.trim();
}

function resolvePublicKey(opts = {}) {
  const env = opts.env || process.env;
  const base = opts.cwd || process.cwd();
  let raw = opts.publicKey;
  if (typeof raw === 'function') {
    try {
      raw = raw();
    } catch {
      return { key: null, reason: 'public_key_unreadable' };
    }
  }
  if (Buffer.isBuffer(raw)) {
    const text = raw.toString('utf8').trim();
    if (text) return { key: text, reason: null };
  }
  if (typeof raw === 'string' && raw.trim()) {
    return { key: raw.trim(), reason: null };
  }
  if (env && typeof env.KHY_UPDATE_MANIFEST_PUBLIC_KEY === 'string' && env.KHY_UPDATE_MANIFEST_PUBLIC_KEY.trim()) {
    return { key: env.KHY_UPDATE_MANIFEST_PUBLIC_KEY.trim(), reason: null };
  }
  const keyFile = env && env.KHY_UPDATE_MANIFEST_PUBLIC_KEY_FILE;
  if (typeof keyFile === 'string' && keyFile.trim()) {
    try {
      const text = fs.readFileSync(path.resolve(base, keyFile.trim()), 'utf8').trim();
      if (!text) return { key: null, reason: 'public_key_unreadable' };
      return { key: text, reason: null };
    } catch {
      return { key: null, reason: 'public_key_unreadable' };
    }
  }
  return { key: null, reason: 'public_key_missing' };
}

async function defaultFetchManifest(url, timeoutMs) {
  if (!url) {
    throw new Error('未配置更新清单地址：设 KHY_UPDATE_MANIFEST_URL（HTTPS）或 KHY_UPDATE_MANIFEST_FILE（本地文件）');
  }
  if (!/^https:\/\//i.test(url)) {
    throw new Error('更新清单地址必须使用 HTTPS');
  }
  const fetchImpl = typeof fetch === 'function' ? fetch : null;
  if (typeof fetchImpl !== 'function') {
    throw new Error('当前运行时没有 fetch，无法拉取远程更新清单');
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer;
  if (controller) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  }
  try {
    const response = await fetchImpl(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'khy-os-unified-update/1' },
      signal: controller ? controller.signal : undefined,
    });
    if (!response || !response.ok) {
      const status = response && response.status;
      const error = new Error(`HTTP ${status || 'unknown'}`);
      error.status = status;
      throw error;
    }
    if (typeof response.json === 'function') return await response.json();
    return JSON.parse(await response.text());
  } catch (error) {
    if (error && error.name === 'AbortError') throw timeoutError(timeoutMs);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function normalizePlatform(value) {
  const text = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
  if (text === 'windows' || text === 'win32' || text === 'win') return 'windows';
  if (text === 'android') return 'android';
  return null;
}

function failureResult(reason, detail, extra = {}) {
  return {
    ok: false,
    available: false,
    reason,
    ...(detail ? { detail } : {}),
    verified: false,
    rolloutEligible: false,
    mandatory: false,
    manualConfirmationRequired: true,
    ...extra,
  };
}

function createUnifiedUpdateService(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const timeoutMs = clampTimeout(options.timeoutMs);

  const nowFn = () => {
    if (typeof options.now === 'function') {
      const value = options.now();
      return typeof value === 'number' ? value : Date.parse(value);
    }
    if (typeof options.now === 'number' && Number.isFinite(options.now)) return options.now;
    return Date.now();
  };

  async function loadRawManifest() {
    const manifestPath = resolveUnifiedUpdateManifestPath({ env, cwd, manifestFile: options.manifestFile });
    if (manifestPath) {
      try {
        return { raw: fs.readFileSync(manifestPath, 'utf8'), source: 'file', path: manifestPath };
      } catch (error) {
        throw taggedError(
          'manifest_read_failed',
          new Error(`读取更新清单失败：${(error && error.message) || error}。修复：检查 KHY_UPDATE_MANIFEST_FILE 路径与权限后重试。`)
        );
      }
    }

    const url = resolveUnifiedUpdateManifestUrl({ env, manifestUrl: options.manifestUrl });
    const injected = typeof options.fetchManifest === 'function' ? options.fetchManifest : null;
    const fetcher = injected || ((target) => defaultFetchManifest(target, timeoutMs));

    if (injected || url) {
      try {
        const raw = await withBoundedTimeout(() => fetcher(url), timeoutMs);
        return { raw, source: injected ? 'fetch' : 'remote', url: url || null };
      } catch (error) {
        if (error && error.code === 'UPDATE_CHECK_TIMEOUT') {
          throw taggedError(
            'manifest_fetch_timeout',
            new Error(`拉取更新清单超时 (${timeoutLabel(timeoutMs)})：未收到响应。修复：检查 KHY_UPDATE_MANIFEST_URL 与网络后重试。`)
          );
        }
        throw taggedError(
          'manifest_fetch_failed',
          new Error(`拉取更新清单失败：${(error && error.message) || error}。修复：检查 KHY_UPDATE_MANIFEST_URL 或 KHY_UPDATE_MANIFEST_FILE 配置后重试。`)
        );
      }
    }

    throw taggedError(
      'manifest_source_not_configured',
      new Error('未配置更新清单来源：设 KHY_UPDATE_MANIFEST_FILE（本地文件）或 KHY_UPDATE_MANIFEST_URL（HTTPS），或注入 fetchManifest。')
    );
  }

  async function checkForUpdate(params = {}) {
    try {
      const loaded = await loadRawManifest();
      const parsed = parseUpdateManifest(loaded.raw);
      if (!parsed.ok) {
        return failureResult(
          'invalid_manifest',
          `更新清单校验失败：${parsed.errors.join('; ')}。修复：重新生成并签名更新清单后再试。`,
          { errors: parsed.errors }
        );
      }

      const key = resolvePublicKey({ ...options, env, cwd });
      if (!key.key) {
        const detail = key.reason === 'public_key_unreadable'
          ? '更新清单公钥文件不可读：请检查 KHY_UPDATE_MANIFEST_PUBLIC_KEY_FILE 路径与权限后重试。'
          : '未配置更新清单公钥：设 KHY_UPDATE_MANIFEST_PUBLIC_KEY / KHY_UPDATE_MANIFEST_PUBLIC_KEY_FILE 后重试。';
        return failureResult(key.reason || 'public_key_missing', detail);
      }

      const verification = verifyUpdateManifestSignatureDetailed(parsed.manifest, key.key);
      if (!verification.verified) {
        const keyReasons = new Set(['public_key_invalid', 'public_key_alg_mismatch', 'public_key_missing']);
        const reason = keyReasons.has(verification.reason) ? 'public_key_invalid' : 'signature_invalid';
        return failureResult(
          reason,
          `更新清单签名校验失败 (${verification.reason})：清单可能被篡改或公钥不匹配。修复：核对 keyId=${parsed.manifest.keyId} 与发布公钥后重试。`
        );
      }

      const manifest = parsed.manifest;
      const channel = typeof params.channel === 'string' && params.channel.trim()
        ? params.channel.trim()
        : 'stable';
      const nowMs = nowFn();
      const decision = shouldOfferUpdate({
        manifest,
        currentVersion: params.currentVersion,
        deviceId: params.deviceId,
        channel,
        nowMs,
      });

      let selectedAsset = null;
      const requestedPlatform = normalizePlatform(params.targetPlatform);
      if (requestedPlatform) {
        selectedAsset = manifest.assets.find((asset) => asset.platform === requestedPlatform) || null;
      } else if (manifest.assets.length > 0) {
        selectedAsset = manifest.assets[0];
      }

      let available = decision.offer;
      let reason = decision.reason;
      if (decision.offer && params.targetPlatform !== undefined && params.targetPlatform !== null
          && String(params.targetPlatform).trim() && !selectedAsset) {
        available = false;
        reason = 'platform_asset_missing';
      }

      return {
        ok: true,
        manifest,
        ...(selectedAsset ? { asset: selectedAsset } : {}),
        available,
        reason,
        verified: true,
        rolloutEligible: decision.rolloutEligible,
        mandatory: decision.mandatory,
        manualConfirmationRequired: true,
      };
    } catch (error) {
      if (error && error.reason) {
        return failureResult(error.reason, error.message);
      }
      return failureResult(
        'check_failed',
        `检查统一更新失败：${(error && error.message) || error}。修复：确认更新清单配置与后端日志后重试。`
      );
    }
  }

  return {
    checkForUpdate,
    timeoutMs,
    resolveManifestPath: () => resolveUnifiedUpdateManifestPath({ env, cwd, manifestFile: options.manifestFile }),
    resolveManifestUrl: () => resolveUnifiedUpdateManifestUrl({ env, manifestUrl: options.manifestUrl }),
  };
}

let defaultService = null;
function getDefaultUnifiedUpdateService() {
  if (!defaultService) defaultService = createUnifiedUpdateService();
  return defaultService;
}

async function checkForUpdate(params = {}) {
  return getDefaultUnifiedUpdateService().checkForUpdate(params);
}

module.exports = {
  createUnifiedUpdateService,
  checkForUpdate,
  resolveUnifiedUpdateManifestPath,
  resolveUnifiedUpdateManifestUrl,
  resolvePublicKey,
  normalizePlatform,
  clampTimeout,
  withBoundedTimeout,
  defaultFetchManifest,
  MAX_TIMEOUT_MS,
  UPDATE_MANIFEST_VERSION,
  UPDATE_MANIFEST_PLATFORMS,
  UPDATE_MANIFEST_DECISION_REASONS,
  isRolloutEligible,
  rolloutBucket,
  compareSemver,
};
