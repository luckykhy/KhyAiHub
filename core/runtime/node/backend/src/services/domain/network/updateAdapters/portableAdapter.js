'use strict';

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const StreamZip = require('node-stream-zip');
const { requireFromProvider } = require('../../extensions/extensions/providerModule');
const { validateUpdateIndex } = require('../../../updateIndexProtocol');
const { isFlagEnabled } = require('../../../../utils/flagRegistry');
const { hotCopySqlite } = require('../../backup/backup/sqliteHotCopy');
const { fetchMembers } = require('./zipMemberFetcher');
const { SWAP_SCRIPT_BODY } = require('./windowsSwapScript');

const { UPDATE } = require('../../../../constants/serviceDefaults');

// 便携版产物的校验件已迁为拓展（khy-portable，服务名 portable-artifact）。这里**惰性**解析，
// 且缺席时 **fail-closed**：这两个函数是更新落地前的校验闸，跳过它们就等于装一个没验过的
// 更新——那比「更新失败」严重得多。所以拓展缺席报错，不降级、不静默放行。
function _portableArtifact(file) {
  const mod = requireFromProvider('portable-artifact', file);
  if (!mod) {
    throw new Error(
      `portable update requires a provider of the "portable-artifact" service (${file}); ` +
        'none is installed, so the artifact cannot be verified'
    );
  }
  return mod;
}

function verifyArtifactManifest(target) {
  return _portableArtifact('artifact-manifest.js').verifyArtifactManifest(target);
}

function normalizeTarget(platform, arch) {
  return _portableArtifact('artifact-manifest.js').normalizeTarget(platform, arch);
}

function runHealthCheck(options) {
  return _portableArtifact('portable-health-check.js').runHealthCheck(options);
}

function rootFor(state, opts = {}) {
  const base = opts.cacheDir || require('../../../../utils/dataHome').getDataDir('updates', 'cache');
  const target = state.target && (state.target.version || state.target.commit) || 'unknown';
  return path.join(base, 'portable', String(target).replace(/[^A-Za-z0-9._-]/g, '_'));
}

function platformTarget() {
  return normalizeTarget(process.platform, process.arch === 'arm64' ? 'arm64' : 'x64');
}

function repositoryUrls(env = process.env) {
  const repository = env.KHY_UPDATE_GITHUB_REPOSITORY || UPDATE.GITHUB_REPOSITORY;
  // 原默认仓 luckykhy/khy_os 已于 2026-10-10 删除。没有配 repository 时不要拼
  // https://github.com//releases 这种坏地址 —— 返回空串，让调用方走「未配置」分支。
  // 2026-11-28 起 UPDATE.GITHUB_REPOSITORY 已有默认分发仓（serviceDefaults 的 UPDATE 块），
  // 所以「未配置」分支只在默认值被清空时可达；裸装走的是下面的派生地址。
  if (!repository && !env.KHY_UPDATE_GITHUB_RELEASES_API) {
    return { releasesApi: '', indexUrls: { stable: '', dev: '' } };
  }
  const releaseBase = `https://github.com/${repository}/releases`;
  return {
    releasesApi: env.KHY_UPDATE_GITHUB_RELEASES_API || (repository === UPDATE.GITHUB_REPOSITORY
      ? UPDATE.GITHUB_RELEASES_API
      : `https://api.github.com/repos/${repository}/releases`),
    indexUrls: {
      stable: `${releaseBase}/latest/download/update-index-stable.json`,
      dev: `${releaseBase}/download/dev-channel/update-index-dev.json`,
    },
  };
}

async function fetchResponse(url, init, opts = {}) {
  const fetchImpl = opts.fetch || global.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('portable update requires fetch');
  return fetchImpl(url, init);
}

async function fetchJson(url, opts = {}) {
  const response = await fetchResponse(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'khy-os-updater/1' },
    signal: opts.signal,
  }, opts);
  if (!response || !response.ok) throw new Error(`update index request failed: HTTP ${response && response.status}`);
  return response.json();
}

async function resolveIndexUrl(channel, opts = {}) {
  const configured = opts.indexUrl || (opts.env || process.env).KHY_UPDATE_INDEX_URL;
  const defaults = repositoryUrls(opts.env || process.env);
  if (configured) {
    if (!/^https:\/\//i.test(configured)) throw new Error('portable update index URL must use HTTPS');
    return configured;
  }
  if (defaults.indexUrls[channel]) return defaults.indexUrls[channel];
  if (!defaults.releasesApi) {
    throw new Error('未配置更新源：设 KHY_UPDATE_GITHUB_REPOSITORY 后重试');
  }
  const releases = await fetchJson(defaults.releasesApi, opts);
  const release = Array.isArray(releases)
    ? releases.find(item => item && item.prerelease && !item.draft && Array.isArray(item.assets) &&
      item.assets.some(asset => asset && asset.name === 'update-index-preview.json'))
    : null;
  const asset = release && release.assets.find(item => item && item.name === 'update-index-preview.json');
  if (!asset || !/^https:\/\//i.test(asset.browser_download_url || '')) {
    throw new Error('preview update index is unavailable');
  }
  return asset.browser_download_url;
}

async function downloadFile(url, destination, expected, opts = {}) {
  if (!/^https:\/\//i.test(url)) throw new Error('portable artifact URL must use HTTPS');
  const response = await fetchResponse(url, { signal: opts.signal }, opts);
  if (!response || !response.ok || !response.body) throw new Error(`portable artifact request failed: HTTP ${response && response.status}`);
  const temporary = `${destination}.${process.pid}.tmp`;
  const hash = crypto.createHash('sha256');
  const idleTimeoutMs = Number(opts.downloadIdleTimeoutMs || UPDATE.DOWNLOAD_IDLE_TIMEOUT_MS);
  // Plan §2.5 #4: the renderer needs a denominator. For the whole-zip route that is
  // archive.size; the members route already reports its own planned total.
  const total = Number.isSafeInteger(opts.total) ? opts.total : (Number.isSafeInteger(expected.size) ? expected.size : null);
  let size = 0;
  let startedAt = Date.now();
  const output = fs.createWriteStream(temporary, { flags: 'wx' });
  try {
    if (typeof response.body.getReader === 'function') {
      const reader = response.body.getReader();
      for (;;) {
        let timer;
        const read = reader.read();
        const idle = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`portable download idle timeout (${Math.ceil(idleTimeoutMs / 1000)}s)`)), idleTimeoutMs);
          if (typeof timer.unref === 'function') timer.unref();
        });
        let packet;
        try {
          packet = await Promise.race([read, idle]);
        } catch (error) {
          try { await reader.cancel(error.message); } catch { /* best effort */ }
          throw error;
        } finally {
          clearTimeout(timer);
        }
        if (packet.done) break;
        const chunk = Buffer.from(packet.value);
        size += chunk.length;
        hash.update(chunk);
        if (!output.write(chunk)) await new Promise(resolve => output.once('drain', resolve));
        if (typeof opts.onProgress === 'function') {
          const elapsedSeconds = Math.max((Date.now() - startedAt) / 1000, 0.001);
          opts.onProgress({ size, total, rate: Math.round(size / elapsedSeconds) });
        }
      }
    } else if (typeof response.arrayBuffer === 'function') {
      const chunk = Buffer.from(await response.arrayBuffer());
      size = chunk.length;
      hash.update(chunk);
      output.write(chunk);
    } else {
      throw new Error('portable artifact response body is unreadable');
    }
    await new Promise((resolve, reject) => output.end(error => error ? reject(error) : resolve()));
    if (Number.isSafeInteger(expected.size) && size !== expected.size) throw new Error('portable artifact size mismatch');
    const digest = hash.digest('hex');
    if (digest !== String(expected.sha256).toLowerCase()) throw new Error('portable artifact sha256 mismatch');
    fs.renameSync(temporary, destination);
    return { size, sha256: digest };
  } catch (error) {
    output.destroy();
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

async function extractZip(zipPath, destination) {
  const zip = new StreamZip.async({ file: zipPath });
  try {
    const entries = await zip.entries();
    for (const entry of Object.values(entries)) {
      const name = String(entry.name || '').replace(/\\/g, '/');
      if (!name || name.startsWith('/') || name.split('/').includes('..')) throw new Error(`portable archive path escapes root: ${name}`);
      const target = path.resolve(destination, ...name.split('/'));
      if (target !== path.resolve(destination) && !target.startsWith(path.resolve(destination) + path.sep)) throw new Error(`portable archive path escapes root: ${name}`);
      if (entry.isDirectory) fs.mkdirSync(target, { recursive: true });
      else {
        fs.mkdirSync(path.dirname(target), { recursive: true });
        await zip.extract(entry.name, target);
      }
    }
  } finally {
    await zip.close();
  }
}

function locatePayload(root) {
  if (fs.existsSync(path.join(root, 'MANIFEST.json'))) return root;
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const dirs = entries.filter(entry => entry.isDirectory()).map(entry => path.join(root, entry.name));
  const match = dirs.find(dir => fs.existsSync(path.join(dir, 'MANIFEST.json')));
  return match || null;
}

function selectArtifact(index, installation, opts = {}) {
  const target = platformTarget();
  const kind = installation.kind || 'portable-runtime';
  const matches = (index.portable || []).filter(item => item.kind === kind && item.target.platform === target.platform && item.target.arch === target.arch);
  if (matches.length !== 1) throw new Error(`no unique portable artifact for ${target.platform}-${target.arch}/${kind}`);
  const artifact = matches[0];
  if (artifact.version !== index.release.version || artifact.commit !== index.release.commit) throw new Error('portable index artifact does not match release metadata');
  return artifact;
}

async function checkPortable(installation, opts = {}) {
  try {
    const indexUrl = await resolveIndexUrl(opts.channel || installation.channel || 'stable', opts);
    const index = await fetchJson(indexUrl, opts);
    const validation = validateUpdateIndex(index, { channel: opts.channel, indexUrl });
    if (!validation.ok) return { indeterminate: true, error: `invalid portable update index: ${validation.errors.join('; ')}` };
    const artifact = selectArtifact(index, installation, opts);
    const current = installation.version || '0.0.0';
    const compare = require('../../../versionService').compareVersions;
    return {
      available: compare(index.release.version, current) > 0,
      current,
      targetVersion: index.release.version,
      targetCommit: index.release.commit,
      detail: { index, artifact },
    };
  } catch (error) {
    return { indeterminate: true, error: error.message };
  }
}

// The only diff baseline the plan allows is the live tree's own MANIFEST.json
// (plan §3.1/§3.4-3); no second hash index exists to fall back on.
function livePayload(installation) {
  const root = installation && installation.root;
  if (!root) return null;
  try {
    return locatePayload(root);
  } catch {
    return null;
  }
}

function readLiveManifest(liveRoot) {
  if (!liveRoot) return null;
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(liveRoot, 'MANIFEST.json'), 'utf8'));
    return manifest && Array.isArray(manifest.files) ? manifest : null;
  } catch {
    return null;
  }
}

function containedPath(root, relative) {
  const base = path.resolve(root);
  const target = path.resolve(base, ...String(relative).split('/'));
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error(`member path escapes payload root: ${relative}`);
  return target;
}

// §5.5: fill a clean payload root from the live tree / member cache. Member paths
// are already payload-relative (the generator stripped the zip top prefix), so no
// prefix guessing happens here.
function assembleMembers(entries, liveRoot, payloadRoot) {
  fs.rmSync(payloadRoot, { recursive: true, force: true });
  fs.mkdirSync(payloadRoot, { recursive: true });
  for (const entry of entries) {
    const source = entry.source === 'live' ? containedPath(liveRoot, entry.livePath) : entry.cachePath;
    const target = containedPath(payloadRoot, entry.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
  }
}

async function verifyStagedPayload(payload, index) {
  const manifest = await verifyArtifactManifest(payload);
  if (!manifest.ok) throw new Error(`portable manifest verification failed: ${manifest.issues.join('; ')}`);
  if (manifest.manifest.version !== index.release.version || manifest.manifest.source?.commit !== index.release.commit) throw new Error('portable manifest does not match update index');
}

// Any doubt on this path is answered with the whole zip — except a disk-space
// abort, which would hit the same volume on the zip route too, so reporting it is
// the honest outcome (plan §5.2-5).
async function stageMembers({ installation, artifact, opts, payloadRoot, indexUrl }) {
  const liveRoot = livePayload(installation);
  const liveManifest = readLiveManifest(liveRoot);
  if (!liveManifest) return { ok: false, reason: '已安装清单缺失或损坏，改用整包' };
  let result;
  try {
    result = await fetchMembers({
      artifact,
      indexUrl: indexUrl || '',
      liveManifest,
      // Never inside payload/ — verifyArtifactManifest reports untracked files and
      // the check would then fail forever (plan §3.5, risk 5).
      cacheDir: path.join(path.dirname(payloadRoot), 'members'),
    }, {
      fetch: opts.fetch,
      fs: opts.fs,
      signal: opts.signal,
      downloadIdleTimeoutMs: opts.downloadIdleTimeoutMs,
      freeSpaceRoot: path.dirname(payloadRoot),
      onProgress: opts.onProgress,
    });
  } catch (error) {
    return { ok: false, reason: `成员增量不可用：${error.message}` };
  }
  if (!result || result.unavailable) return { ok: false, reason: null };
  if (result.error && !result.fallbackReason) return { ok: false, fatal: true, error: result.error, transfer: result.transfer };
  if (!result.ok) return { ok: false, reason: result.fallbackReason || result.error || '成员增量回落', transfer: result.transfer };
  try {
    assembleMembers(result.members, liveRoot, payloadRoot);
  } catch (error) {
    // assembleMembers cleared the tree and then died part-way (a member the live tree was
    // supposed to provide is gone, disk full…). The whole-zip fallback extracts into this
    // same directory, and locatePayload() treats a leftover payload/MANIFEST.json as the
    // payload root — so the staging tree must go now, not after the fallback has run.
    fs.rmSync(payloadRoot, { recursive: true, force: true });
    return { ok: false, reason: `成员组装失败：${error.message}`, transfer: result.transfer };
  }
  return { ok: true, transfer: result.transfer };
}

function zipTransfer() {
  return {
    mode: 'zip',
    plannedCompressedBytes: null,
    downloadedBytes: 0,
    memberRequests: 0,
    reusedBytes: 0,
    assemblyBytes: null,
    freeSpaceBytes: null,
    fallbackReason: null,
    elapsedMs: 0,
  };
}

async function stagePortable(installation, opts = {}) {
  const indexUrl = opts.indexUrl || (opts.index ? null : await resolveIndexUrl(opts.channel || installation.channel || 'stable', opts));
  const index = opts.index || await fetchJson(indexUrl, opts);
  // indexUrl is the L1 baseline the member fetcher will use (§6.2); passing an index
  // without saying where it came from keeps the weaker artifact-origin check on purpose.
  const validation = validateUpdateIndex(index, { channel: opts.channel, indexUrl });
  if (!validation.ok) return { success: false, error: `invalid portable update index: ${validation.errors.join('; ')}` };
  const artifact = opts.artifact || selectArtifact(index, installation, opts);
  const root = rootFor({ target: { version: index.release.version } }, opts);
  const downloadDir = path.join(root, 'download');
  const extractDir = path.join(root, 'payload');
  const startedAt = Date.now();
  try {
    fs.rmSync(root, { recursive: true, force: true });
    fs.mkdirSync(downloadDir, { recursive: true });
    const archive = path.join(downloadDir, path.basename(new URL(artifact.url).pathname) || 'portable.zip');
    const transfer = zipTransfer();
    let payload = null;
    let downloadedArchive = null;
    if (artifact.members && isFlagEnabled('KHY_UPDATE_ZIP_MEMBERS', opts.env || process.env)) {
      const attempt = await stageMembers({ installation, artifact, opts, payloadRoot: extractDir, indexUrl });
      if (attempt.transfer) Object.assign(transfer, attempt.transfer);
      if (attempt.fatal) return { success: false, path: root, error: attempt.error };
      if (attempt.ok) {
        try {
          const assembled = locatePayload(extractDir);
          if (!assembled) throw new Error('members assembly has no MANIFEST.json payload');
          await verifyStagedPayload(assembled, index);
          payload = assembled;
          transfer.mode = 'members';
        } catch (error) {
          // §5.4: a failed assembly check drops this staging tree rather than
          // installing it; the whole zip is still a valid route.
          fs.rmSync(extractDir, { recursive: true, force: true });
          transfer.fallbackReason = `组装后校验失败：${error.message}`;
        }
      } else if (attempt.reason) {
        transfer.fallbackReason = attempt.reason;
      }
    }
    if (!payload) {
      const downloaded = await downloadFile(artifact.url, archive, artifact, { ...opts, total: artifact.size });
      // The member path may have left a half-built tree here (assembly failure, or a
      // check that dropped it). Extract into an empty directory so locatePayload() can
      // never mistake residue for the payload root.
      fs.rmSync(extractDir, { recursive: true, force: true });
      fs.mkdirSync(extractDir, { recursive: true });
      await extractZip(archive, extractDir);
      payload = locatePayload(extractDir);
      if (!payload) throw new Error('portable archive has no MANIFEST.json payload');
      await verifyStagedPayload(payload, index);
      transfer.mode = 'zip';
      transfer.plannedCompressedBytes = artifact.size;
      transfer.downloadedBytes = downloaded.size;
      // Nothing from the live tree ended up in this staging tree, so the reuse claim
      // must not survive a fallback (memberRequests keeps the attempt's real traffic).
      transfer.reusedBytes = 0;
      downloadedArchive = archive;
    }
    // Whole-staging wall clock, not just the transfer: assembly + verification are
    // part of what a member update costs.
    transfer.elapsedMs = Date.now() - startedAt;
    const descriptor = {
      schemaVersion: 1,
      type: 'portable',
      version: index.release.version,
      commit: index.release.commit,
      root: payload,
      archive: downloadedArchive,
      artifact,
      transfer,
    };
    const descriptorPath = path.join(root, 'STAGED.json');
    fs.writeFileSync(descriptorPath, `${JSON.stringify(descriptor, null, 2)}\n`, 'utf8');
    return { success: true, path: descriptorPath, detail: descriptor };
  } catch (error) {
    return { success: false, path: root, error: error.message };
  }
}

const SESSIONS_DB = 'sessions.db';
const SESSIONS_DB_SUFFIXES = ['-wal', '-shm', '-journal'];

// §3.5: updates/cache holds this staging's downloads and assembly tree. Copying it
// into the new tree would double the staging cost and reseed a cache that is meant
// to be thrown away — the live tree, not the cache, is the cross-version reuse source.
function isStagingCache(relative) {
  const parts = String(relative).split(/[\\/]+/).filter(Boolean);
  return parts.some((part, index) => part === 'updates' && parts[index + 1] === 'cache');
}

function isSessionsDbFile(name) {
  return name === SESSIONS_DB || SESSIONS_DB_SUFFIXES.some(suffix => name === `${SESSIONS_DB}${suffix}`);
}

function collectSessionsDbs(source) {
  const found = [];
  const walk = dir => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isStagingCache(path.relative(source, full))) walk(full);
      } else if (entry.name === SESSIONS_DB) {
        found.push(full);
      }
    }
  };
  walk(source);
  return found;
}

// A running WAL database copied as a bare .db silently loses committed
// transactions (services/domain/backup/backup/sqliteHotCopy.js:22-25), so sessions.db
// and its sidecars stay out of cpSync and are rebuilt through the hot-copy primitive.
function copyState(oldRoot, newRoot, opts = {}) {
  const source = path.join(oldRoot, 'state');
  const target = path.join(newRoot, 'state');
  const summary = { copied: false, sessionsDb: 'absent', hotCopyError: null };
  if (!fs.existsSync(source)) return summary;
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(source, target, {
    recursive: true,
    filter: srcPath => {
      const relative = path.relative(source, srcPath);
      if (relative && isStagingCache(relative)) return false;
      return !isSessionsDbFile(path.basename(srcPath));
    },
  });
  summary.copied = true;
  const hotCopy = typeof opts.hotCopy === 'function' ? opts.hotCopy : hotCopySqlite;
  for (const database of collectSessionsDbs(source)) {
    const destination = path.join(target, path.relative(source, database));
    const copied = hotCopy(database, destination, opts.hotCopyOptions);
    if (copied && copied.ok) {
      summary.sessionsDb = 'hot-copy';
      continue;
    }
    // Last resort: stale-but-present beats a database that disappears in the swap.
    // Recorded in the summary, which applyPortable returns as `stateCopy` → state.json →
    // `khy update status`, so nobody mistakes this for a clean copy.
    summary.sessionsDb = 'raw-fallback';
    summary.hotCopyError = (copied && copied.error) || 'hot copy failed';
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(database, destination);
    for (const suffix of SESSIONS_DB_SUFFIXES) {
      if (fs.existsSync(`${database}${suffix}`)) fs.copyFileSync(`${database}${suffix}`, `${destination}${suffix}`);
    }
  }
  return summary;
}

function isWindowsLockError(error, opts = {}) {
  const platform = opts.platform || process.platform;
  return platform === 'win32' && !!error && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code);
}

function scheduleDeferredSwap({ live, incoming, backup }, opts = {}) {
  if (typeof opts.scheduleDeferredSwap === 'function') {
    return {
      ...opts.scheduleDeferredSwap({ live, incoming, backup, parentPid: process.pid }),
      live,
      incoming,
      backup,
    };
  }
  const token = `${process.pid}-${Date.now()}`;
  const scriptPath = path.join(path.dirname(live), `.khy-update-${token}.ps1`);
  const resultPath = path.join(path.dirname(live), `.khy-update-${token}.json`);
  const script = SWAP_SCRIPT_BODY;
  fs.writeFileSync(scriptPath, script, 'utf8');
  const spawnImpl = opts.spawn || spawn;
  const child = spawnImpl('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy', 'Bypass',
    '-File', scriptPath,
    '-ParentPid', String(process.pid),
    '-Live', live,
    '-Incoming', incoming,
    '-Backup', backup,
    '-Result', resultPath,
  ], { detached: true, stdio: 'ignore', windowsHide: true });
  if (child && typeof child.unref === 'function') child.unref();
  return { scheduled: true, resultPath, live, incoming, backup };
}

function scheduleDeferredRollback({ live, backup }, opts = {}) {
  if (!live || !backup) return { scheduled: false, error: 'deferred rollback paths are missing' };
  const rollbackBackup = `${live}.khy-rollback-${process.pid}-${Date.now()}`;
  return scheduleDeferredSwap({ live, incoming: backup, backup: rollbackBackup }, opts);
}

async function applyPortable(state, opts = {}) {
  const descriptor = JSON.parse(fs.readFileSync(state.stagedPath, 'utf8'));
  if (descriptor.schemaVersion !== 1 || descriptor.type !== 'portable' || descriptor.version !== state.target.version || !fs.existsSync(descriptor.root)) return { success: false, error: 'staged portable descriptor is invalid' };
  const live = state.source.root;
  const parent = path.dirname(live);
  const backup = path.join(parent, `.khy-old-${process.pid}-${Date.now()}`);
  const incoming = path.join(parent, `.khy-new-${process.pid}`);
  let postApplyStarted = false;
  let postApplyResult = null;
  let stateCopy = null;
  try {
    fs.rmSync(incoming, { recursive: true, force: true });
    fs.cpSync(descriptor.root, incoming, { recursive: true });
    const verification = await verifyArtifactManifest(incoming);
    if (!verification.ok) throw new Error(`portable manifest verification failed: ${verification.issues.join('; ')}`);
    // 热备失败会悄悄退回「裸拷 .db」（§5.6 点名的既有缺陷），所以摘要必须往上传：
    // 返回体 → updateCoordinator.writeState → state.json，并由 `khy update status`
    // 打出来（routerDispatchOps.js）。丢了它，等于热备失败与干净复制在输出上同形。
    stateCopy = copyState(live, incoming, opts);
    const healthCheck = typeof opts.healthCheck === 'function'
      ? opts.healthCheck
      : async root => (await runHealthCheck({ artifactRoot: root })).ok;
    if (!(await healthCheck(incoming))) throw new Error('portable health check failed');
    try {
      fs.renameSync(live, backup);
      try {
        fs.renameSync(incoming, live);
      } catch (error) {
        if (isWindowsLockError(error, opts)) {
          const deferred = scheduleDeferredSwap({ live, incoming, backup }, opts);
          return {
            success: true,
            changed: false,
            deferred: true,
            pendingRestart: true,
            to: descriptor.version,
            detail: deferred,
            stateCopy,
          };
        }
        fs.renameSync(backup, live);
        throw error;
      }
    } catch (error) {
      if (isWindowsLockError(error, opts)) {
        const deferred = scheduleDeferredSwap({ live, incoming, backup }, opts);
        return {
          success: true,
          changed: false,
          deferred: true,
          pendingRestart: true,
          to: descriptor.version,
          detail: deferred,
          stateCopy,
        };
      }
      throw error;
    }
    const postApply = typeof opts.postApply === 'function' ? opts.postApply : null;
    if (postApply) {
      postApplyStarted = true;
      postApplyResult = await postApply({ live, backup, incoming, descriptor, state });
      if (!postApplyResult || postApplyResult.success === false) {
        throw new Error((postApplyResult && postApplyResult.error) || 'portable post-apply validation failed');
      }
    }
    fs.rmSync(backup, { recursive: true, force: true });
    return { success: true, changed: true, to: descriptor.version, postApply: postApplyResult, stateCopy };
  } catch (error) {
    fs.rmSync(incoming, { recursive: true, force: true });
    if (fs.existsSync(backup)) {
      fs.rmSync(live, { recursive: true, force: true });
      fs.renameSync(backup, live);
    }
    if (postApplyStarted && typeof opts.rollbackPostApply === 'function') {
      try { await opts.rollbackPostApply(); } catch { /* preserve original failure */ }
    }
    return { success: false, error: error.message, stateCopy };
  }
}

module.exports = {
  checkPortable,
  stagePortable,
  applyPortable,
  _extractZip: extractZip,
  _selectArtifact: selectArtifact,
  _resolveIndexUrl: resolveIndexUrl,
  _downloadFile: downloadFile,
  _rootFor: rootFor,
  _copyState: copyState,
  _scheduleDeferredRollback: scheduleDeferredRollback,
};
