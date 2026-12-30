'use strict';

/**
 * phoneLinkPush.js — `khy phone push` 的在线设备直连路径（PC → 手机）。
 *
 * 复用本机出向链路的 loopback admin 口（端口与 adminToken 只从
 * deviceLinkRuntime 提供的 runtime 文件读，绝不写死、绝不进日志）：
 *   GET  /state                 选目标在线设备（单在线直接用；多在线按 serial
 *                               精确匹配，匹配不到一律报 multiple_devices_online
 *                               并列出候选，绝不猜）
 *   POST /transfer/manifest     逐页提交清单（单页 ≤500 条且 ≤256KB），等 job ready
 *   POST /transfer/push         逐条 octet-stream 上传到 outbox，轮询 job 直到条目完成
 *
 * 任何传输层/链路层失败都返回 fallback:true，由 CLI handler 回落既有 adb 推送；
 * 多在线歧义与清单超限返回 fallback:false（回落 adb 也不会更正确）。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { DIRECTIONS } = require('@khy/core/contracts');
const defaults = require('../../../../constants/serviceDefaults');
const deviceLinkRuntime = require('../../../../utils/deviceLinkRuntime');
const { buildManifestPages } = require('../../../crossPlatform/ws/deviceFileTransferService');
const { resolvePhoneBridgeConfig } = require('./phoneBridgeConfig');

const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const DEFAULT_POLL_INTERVAL_MS = 150;
const DEFAULT_IDLE_TIMEOUT_MS = (Number(defaults.FILE_IDLE) > 0 ? Number(defaults.FILE_IDLE) : 60000);

function _defaultDeps() {
  let loopbackHost = '127.0.0.1';
  try {
    const cfg = resolvePhoneBridgeConfig(process.env);
    if (cfg && cfg.loopbackHost) loopbackHost = cfg.loopbackHost;
  } catch { /* keep loopback default */ }
  return {
    loopbackHost,
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  };
}

function _httpJson({ host, port, token, method, pathname, body, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const headers = {};
    if (token) headers['x-khy-admin-token'] = token;
    let payload = null;
    if (body !== undefined && body !== null) {
      payload = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8');
      headers['content-type'] = 'application/json';
      headers['content-length'] = String(payload.length);
    }
    let req;
    try {
      req = http.request({
        host,
        port,
        path: pathname,
        method,
        headers,
        timeout: timeoutMs,
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch { parsed = null; }
          done({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            body: parsed,
            raw: parsed ? '' : raw.slice(0, 200),
          });
        });
      });
    } catch (err) {
      done({ ok: false, status: 0, error: String((err && err.message) || err) });
      return;
    }
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* gone */ }
      done({ ok: false, status: 0, error: 'admin request timeout' });
    });
    req.on('error', (err) => done({ ok: false, status: 0, error: String((err && err.message) || err) }));
    if (payload) req.write(payload);
    req.end();
  });
}

function _httpUploadFile({ host, port, token, pathname, filePath, size, timeoutMs }) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    let req;
    try {
      req = http.request({
        host,
        port,
        path: pathname,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'x-khy-admin-token': token,
          'content-type': 'application/octet-stream',
          'content-length': String(size),
        },
      }, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(raw); } catch { parsed = null; }
          done({
            ok: res.statusCode >= 200 && res.statusCode < 300,
            status: res.statusCode,
            body: parsed,
            raw: parsed ? '' : raw.slice(0, 200),
          });
        });
      });
    } catch (err) {
      done({ ok: false, status: 0, error: String((err && err.message) || err) });
      return;
    }
    req.on('timeout', () => {
      try { req.destroy(); } catch { /* gone */ }
      done({ ok: false, status: 0, error: 'upload request timeout' });
    });
    req.on('error', (err) => done({ ok: false, status: 0, error: String((err && err.message) || err) }));
    const stream = fs.createReadStream(filePath);
    stream.on('error', (err) => {
      try { req.destroy(); } catch { /* gone */ }
      done({ ok: false, status: 0, error: `读取本地文件失败：${(err && err.message) || '不可读'}` });
    });
    stream.pipe(req);
  });
}

/** 选在线设备：单在线直接用；多在线按 serial 精确匹配；不猜。 */
function pickOnlineDevice(state, serial) {
  const devices = Array.isArray(state && state.devices) ? state.devices : [];
  if (devices.length === 0) {
    return {
      ok: false,
      code: 'offline',
      message: '电脑端出向链路当前没有在线手机：请确认手机已连接后重试，回落 adb 推送',
    };
  }
  if (devices.length === 1) {
    const dev = devices[0];
    return { ok: true, deviceId: String(dev.deviceId || ''), device: dev, single: true };
  }
  const wanted = String(serial || '').trim().toLowerCase();
  if (wanted) {
    const matches = devices.filter((dev) => {
      const values = [dev.serial, dev.deviceSerial, dev.deviceName, dev.name, dev.label, dev.deviceId]
        .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
        .map((v) => String(v).trim().toLowerCase());
      return values.includes(wanted);
    });
    if (matches.length === 1) {
      const dev = matches[0];
      return { ok: true, deviceId: String(dev.deviceId || ''), device: dev, matchedBy: 'serial' };
    }
  }
  const candidates = devices.map((dev) => ({
    deviceId: String(dev.deviceId || ''),
    platform: dev.platform || '',
    deviceName: dev.deviceName || '',
    serial: dev.serial || null,
  }));
  return {
    ok: false,
    code: 'multiple_devices_online',
    fallback: false,
    message: `检测到 ${devices.length} 台手机同时在线，无法按串号确定目标：请设置 KHY_PHONE_BRIDGE_SERIAL 指定其中一台后重试`,
    candidates,
  };
}

function _remoteBaseName(remotePath, fallbackName) {
  const raw = String(remotePath || '').trim();
  if (!raw) return fallbackName;
  const cleaned = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleaned || cleaned === '/' || cleaned === '.') return fallbackName;
  const base = path.posix.basename(cleaned);
  return base && base !== '/' && base !== '.' && base !== '..' ? base : fallbackName;
}

function _walkDirectory(rootDir, prefix, out) {
  const entries = fs.readdirSync(rootDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(rootDir, entry.name);
    const rel = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      const children = fs.readdirSync(full, { withFileTypes: true });
      if (children.length === 0) {
        out.entries.push({ path: rel, size: 0, is_dir: true });
      } else {
        _walkDirectory(full, rel, out);
      }
      continue;
    }
    if (!entry.isFile()) continue;
    let stat;
    try { stat = fs.statSync(full); } catch { continue; }
    out.entries.push({ path: rel, size: stat.size, is_dir: false });
    out.files.push({ path: rel, localPath: full, size: stat.size });
    out.totalBytes += stat.size;
  }
}

/**
 * 枚举本地待推文件/目录成清单条目。目录条目路径以「远端 basename 或本地
 * basename」为顶层目录（落手机端独立目录）；文件条目落在接收目录下。
 */
function enumerateLocalEntries(localPath, remotePath, opts = {}) {
  const maxTotal = Number(opts.maxTotalEntries) > 0 ? Number(opts.maxTotalEntries) : defaults.MANIFEST_MAX_TOTAL_ENTRIES;
  const maxFileBytes = Number(opts.maxFileBytes) > 0 ? Number(opts.maxFileBytes) : defaults.FILE_MAX_BYTES;
  const quotaBytes = Number(opts.quotaBytes) > 0 ? Number(opts.quotaBytes) : defaults.FILE_QUOTA;
  let stat;
  try {
    stat = fs.statSync(localPath);
  } catch (err) {
    return {
      ok: false,
      code: 'local_file_missing',
      fallback: true,
      message: `本地路径读不到：${localPath}（${(err && err.message) || '不存在'}）`,
    };
  }
  if (stat.isFile()) {
    if (stat.size > maxFileBytes) {
      return {
        ok: false,
        code: 'MANIFEST_TOO_LARGE',
        fallback: false,
        message: `文件 ${localPath} 大小 ${stat.size} 字节超过单文件上限 ${maxFileBytes}：请压缩或分卷后重试`,
      };
    }
    const name = _remoteBaseName(remotePath, path.basename(localPath));
    const entries = [{ path: name, size: stat.size, is_dir: false }];
    return {
      ok: true,
      mode: 'file',
      entries,
      files: [{ path: name, localPath, size: stat.size }],
      totalBytes: stat.size,
    };
  }
  if (!stat.isDirectory()) {
    return { ok: false, code: 'invalid_path', fallback: false, message: `本地路径既不是文件也不是目录：${localPath}` };
  }
  const prefix = _remoteBaseName(remotePath, path.basename(localPath)) || 'files';
  const out = { entries: [], files: [], totalBytes: 0 };
  try {
    _walkDirectory(localPath, prefix, out);
  } catch (err) {
    return { ok: false, code: 'local_read_failed', fallback: false, message: `读取本地目录失败：${localPath}（${(err && err.message) || '不可读'}）` };
  }
  if (out.entries.length > maxTotal) {
    return {
      ok: false,
      code: 'MANIFEST_TOO_LARGE',
      fallback: false,
      message: `目录条目 ${out.entries.length} 超过清单总量上限 ${maxTotal}：请分批推送或压缩目录后重试`,
    };
  }
  if (out.totalBytes > quotaBytes) {
    return {
      ok: false,
      code: 'MANIFEST_TOO_LARGE',
      fallback: false,
      message: `目录总大小 ${out.totalBytes} 字节超过配额 ${quotaBytes}：请分批推送或清理手机接收目录后重试`,
    };
  }
  const oversize = out.files.find((f) => f.size > maxFileBytes);
  if (oversize) {
    return {
      ok: false,
      code: 'MANIFEST_TOO_LARGE',
      fallback: false,
      message: `文件 ${oversize.path} 大小 ${oversize.size} 字节超过单文件上限 ${maxFileBytes}：请分段或压缩后重试`,
    };
  }
  return { ok: true, mode: 'dir', entries: out.entries, files: out.files, totalBytes: out.totalBytes };
}

async function _resolveSerial(client, env) {
  try {
    if (client && typeof client.detectSerial === 'function') {
      const detected = await client.detectSerial();
      if (detected && detected.ok && detected.serial) return String(detected.serial);
    }
  } catch { /* fall through to env */ }
  const envSerial = env && env.KHY_PHONE_BRIDGE_SERIAL ? String(env.KHY_PHONE_BRIDGE_SERIAL).trim() : '';
  return envSerial;
}

async function _waitForJob({
  host, port, token, jobId, timeoutMs, pollIntervalMs, idleTimeoutMs, now, sleep, until,
}) {
  let lastKey = '';
  let lastActivity = now();
  for (;;) {
    const res = await _httpJson({
      host, port, token, method: 'GET', pathname: `/transfer/job/${encodeURIComponent(jobId)}`, timeoutMs,
    });
    if (res.ok && res.body && res.body.job) {
      const job = res.body.job;
      const itemKey = Array.isArray(job.items)
        ? job.items.map((i) => `${i.path}:${i.state}:${i.offset || 0}:${i.error ? i.error.code || '' : ''}`).join(',')
        : '';
      const key = `${job.state}:${job.pages_acked || 0}:${job.pages_sent || 0}:${job.offset || 0}:${itemKey}:${job.error ? job.error.code || '' : ''}`;
      if (key !== lastKey) {
        lastKey = key;
        lastActivity = now();
      }
      const verdict = until(job);
      if (verdict) return { ok: true, job, verdict };
    } else if (res.status === 404) {
      return { ok: false, code: 'NOT_FOUND', fallback: true, message: '电脑端传输任务不存在或已过期：请重新推送' };
    } else if (res.status >= 400 && res.status < 500) {
      return {
        ok: false,
        code: (res.body && res.body.code) || 'job_query_failed',
        fallback: false,
        message: (res.body && res.body.error) || `查询传输任务失败（HTTP ${res.status}）`,
      };
    }
    if (now() - lastActivity > idleTimeoutMs) {
      return {
        ok: false,
        code: 'TRANSFER_TIMEOUT',
        fallback: true,
        message: `等待电脑端传输任务超过 ${Math.round(idleTimeoutMs / 1000)}s 无进展：请确认手机在线与存储空间后重试`,
      };
    }
    await sleep(pollIntervalMs);
  }
}

/**
 * 经设备直连（admin loopback）把本地文件/目录推到手机。
 * @returns {Promise<{ok:boolean, code?:string, fallback?:boolean, message?:string, ...}>}
 */
async function pushViaAdminLink(options = {}) {
  const env = options.env || process.env;
  const client = options.client || null;
  const deps = { ..._defaultDeps(), ...(options.deps || {}) };
  const now = deps.now;
  const sleep = deps.sleep;
  const localPath = String(options.localPath || '').trim();
  const remotePath = String(options.remotePath || '').trim();
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : DEFAULT_REQUEST_TIMEOUT_MS;
  const pollIntervalMs = Number(options.pollIntervalMs) > 0 ? Number(options.pollIntervalMs) : DEFAULT_POLL_INTERVAL_MS;
  const idleTimeoutMs = Number(options.idleTimeoutMs) > 0 ? Number(options.idleTimeoutMs) : DEFAULT_IDLE_TIMEOUT_MS;

  let runtime = null;
  try {
    runtime = typeof deps.runtimeReader === 'function'
      ? deps.runtimeReader(env)
      : deviceLinkRuntime.readAdminConnection(env);
  } catch {
    runtime = null;
  }
  const port = Number(runtime && runtime.adminPort) > 0
    ? Number(runtime.adminPort)
    : defaults.DEVICE_LINK_ADMIN_PORT;
  const token = runtime && typeof runtime.adminToken === 'string' ? runtime.adminToken : '';
  if (!token) {
    return {
      ok: false,
      code: 'fallback_adb',
      fallback: true,
      message: '电脑端出向链路 admin runtime 未就绪（缺少 adminToken）：请先启动设备链路服务后重试',
    };
  }
  const host = deps.loopbackHost || '127.0.0.1';

  const stateRes = await _httpJson({
    host, port, token, method: 'GET', pathname: defaults.DEVICE_LINK_ADMIN_STATE_PATH || '/state', timeoutMs,
  });
  if (!stateRes.ok || !stateRes.body || stateRes.body.ok === false) {
    return {
      ok: false,
      code: 'admin_unreachable',
      fallback: true,
      message: `电脑端出向链路 admin 不可达（${stateRes.status || stateRes.error || '无响应'}）：请确认服务已启动后重试`,
    };
  }
  const serial = await _resolveSerial(client, env);
  const picked = pickOnlineDevice(stateRes.body, serial);
  if (!picked.ok) {
    if (picked.code === 'multiple_devices_online') {
      return {
        ok: false,
        code: picked.code,
        fallback: false,
        message: picked.message,
        candidates: picked.candidates,
      };
    }
    return { ok: false, code: 'fallback_adb', fallback: true, message: picked.message };
  }
  const deviceId = picked.deviceId;
  if (!deviceId) {
    return { ok: false, code: 'fallback_adb', fallback: true, message: '在线设备缺少 deviceId：请重新连接手机后重试' };
  }

  const enumerated = enumerateLocalEntries(localPath, remotePath);
  if (!enumerated.ok) {
    return {
      ok: false,
      code: enumerated.code,
      fallback: enumerated.fallback === true,
      message: enumerated.message,
    };
  }
  const jobId = `push-${now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
  const manifestId = jobId;
  const built = buildManifestPages(enumerated.entries, {
    manifestId,
    direction: DIRECTIONS.PC_TO_PHONE,
  });
  if (!built.ok) {
    return { ok: false, code: built.code || 'MANIFEST_TOO_LARGE', fallback: false, message: built.message };
  }

  // 逐页提交清单（每页 ≤500 条且 ≤256KB）；服务端按页 ack 后才发下一页。
  for (const pageFrame of built.pages) {
    const res = await _httpJson({
      host,
      port,
      token,
      method: 'POST',
      pathname: '/transfer/manifest',
      timeoutMs,
      body: {
        deviceId,
        jobId,
        direction: DIRECTIONS.PC_TO_PHONE,
        manifest: {
          manifest_id: manifestId,
          direction: DIRECTIONS.PC_TO_PHONE,
          page: pageFrame.page,
          page_count: pageFrame.page_count,
          total_entries: pageFrame.total_entries,
          total_bytes: pageFrame.total_bytes,
          entries: pageFrame.entries,
          final: pageFrame.final,
        },
        msg_id: `push-manifest-${jobId}-${pageFrame.page}`,
      },
    });
    if (!res.ok) {
      const code = (res.body && res.body.code) || 'manifest_failed';
      const fallback = res.status === 0 || res.status >= 500 || code === 'DEVICE_NOT_CONNECTED';
      return {
        ok: false,
        code,
        fallback: fallback || code === 'NOT_FOUND',
        message: (res.body && (res.body.error || res.body.message))
          || `提交清单第 ${pageFrame.page}/${pageFrame.page_count} 页失败（HTTP ${res.status || res.error || '无响应'}）`,
      };
    }
  }

  // 等 job ready（所有清单页均被手机 ack）。
  const readyWait = await _waitForJob({
    host,
    port,
    token,
    jobId,
    timeoutMs,
    pollIntervalMs,
    idleTimeoutMs,
    now,
    sleep,
    until: (job) => {
      if (job.state === 'ready') return 'ready';
      if (job.state === 'complete') return 'complete';
      if (['failed', 'partial', 'cancelled'].includes(job.state)) return 'failed';
      return null;
    },
  });
  if (!readyWait.ok) {
    return {
      ok: false,
      code: readyWait.code,
      fallback: readyWait.fallback !== false,
      message: readyWait.message || '等待电脑端清单确认失败',
    };
  }
  if (readyWait.verdict === 'failed') {
    const job = readyWait.job;
    const err = job.error || {};
    const code = err.code || 'manifest_failed';
    return {
      ok: false,
      code,
      fallback: code === 'DEVICE_NOT_CONNECTED',
      message: err.message || '电脑端清单确认失败：请检查设备在线状态与清单大小后重试',
    };
  }

  const failures = [];
  let succeededFiles = 0;
  let succeededBytes = 0;
  for (const file of enumerated.files) {
    const upload = await _httpUploadFile({
      host,
      port,
      token,
      pathname: `/transfer/push?jobId=${encodeURIComponent(jobId)}&path=${encodeURIComponent(file.path)}`,
      filePath: file.localPath,
      size: file.size,
      timeoutMs: Math.max(timeoutMs, idleTimeoutMs),
    });
    if (!upload.ok) {
      const code = (upload.body && upload.body.code) || 'upload_failed';
      const fallback = upload.status === 0 || upload.status >= 500 || code === 'DEVICE_NOT_CONNECTED' || code === 'NOT_FOUND';
      return {
        ok: false,
        code,
        fallback,
        message: (upload.body && (upload.body.error || upload.body.message))
          || `上传 ${file.path} 失败（HTTP ${upload.status || upload.error || '无响应'}）：请确认手机在线后重试`,
      };
    }
    const entryWait = await _waitForJob({
      host,
      port,
      token,
      jobId,
      timeoutMs,
      pollIntervalMs,
      idleTimeoutMs,
      now,
      sleep,
      until: (job) => {
        if (job.state === 'complete') return 'done';
        const item = Array.isArray(job.items) ? job.items.find((i) => i.path === file.path) : null;
        if (item && item.state === 'done') return 'done';
        if (item && item.state === 'failed') return 'failed';
        if (['failed', 'partial', 'cancelled'].includes(job.state)) return 'failed';
        return null;
      },
    });
    if (!entryWait.ok) {
      return {
        ok: false,
        code: entryWait.code,
        fallback: entryWait.fallback !== false,
        message: entryWait.message || `等待 ${file.path} 完成失败`,
      };
    }
    const item = Array.isArray(entryWait.job.items) ? entryWait.job.items.find((i) => i.path === file.path) : null;
    if (entryWait.verdict === 'done' && (!item || item.state === 'done' || entryWait.job.state === 'complete')) {
      succeededFiles += 1;
      succeededBytes += file.size;
      continue;
    }
    const err = (item && item.error) || entryWait.job.error || {};
    failures.push({
      path: file.path,
      code: err.code || 'entry_failed',
      message: err.message || `${file.path} 传输失败`,
    });
    // 手机侧拒绝/失败：继续尝试其余条目以给出部分成功汇总。
  }

  if (failures.length > 0) {
    const code = failures[0].code || 'online_push_failed';
    const firstMessage = failures[0].message || '设备直连推送失败';
    const partial = succeededFiles > 0;
    return {
      ok: false,
      code,
      fallback: !partial && enumerated.mode === 'file' && code === 'DEVICE_NOT_CONNECTED',
      partial,
      jobId,
      deviceId,
      entries: enumerated.files.length,
      succeeded: succeededFiles,
      bytes: succeededBytes,
      failures,
      message: partial
        ? `部分成功：${succeededFiles}/${enumerated.files.length} 个文件已送达手机，失败 ${failures.length} 个（${code}：${firstMessage}）`
        : `${firstMessage}（错误码 ${code}）：已上传 ${succeededFiles}/${enumerated.files.length} 个文件`,
    };
  }

  return {
    ok: true,
    mode: 'link',
    jobId,
    deviceId,
    entries: enumerated.files.length,
    dirEntries: enumerated.entries.length,
    bytes: succeededBytes || enumerated.totalBytes,
    remotePath,
  };
}

module.exports = {
  pushViaAdminLink,
  pickOnlineDevice,
  enumerateLocalEntries,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
};
