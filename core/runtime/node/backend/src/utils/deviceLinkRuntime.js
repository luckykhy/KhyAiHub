'use strict';

/**
 * deviceLinkRuntime.js — 出向链路 runtime 文件的单一读写口。
 *
 * 字段：{adminPort, wssPort, adminToken, fingerprint, publicKeyB64, pinMatch,
 *        pid, startedAt}
 * 落点：getProjectDataPath('bridge', 'device-link-runtime.json')（项目数据家）。
 * 跨进程（server / CLI / phoneBridgeClient / 桌面主进程）只认这一份，不另起
 * 第二个 dataHome。token 是本地权限门不是密文：同用户可读，绝不进日志/错误。
 */

const fs = require('fs');
const path = require('path');

function runtimeFilePath() {
  try {
    const { getProjectDataPath } = require('./dataHome');
    return getProjectDataPath('bridge', 'device-link-runtime.json');
  } catch {
    const os = require('os');
    return path.join(os.tmpdir(), 'khy-device-link-runtime.json');
  }
}

function readDeviceLinkRuntime() {
  try {
    const raw = fs.readFileSync(runtimeFilePath(), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeDeviceLinkRuntime(payload) {
  const file = runtimeFilePath();
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  const body = JSON.stringify(payload || {}, null, 2);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch { /* Windows ignores POSIX mode */ }
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows ignores POSIX mode */ }
  return file;
}

function mergeDeviceLinkRuntime(patch) {
  const prev = readDeviceLinkRuntime() || {};
  const next = { ...prev, ...(patch || {}) };
  writeDeviceLinkRuntime(next);
  return next;
}

function clearDeviceLinkRuntime(expectedPid = null) {
  try {
    if (expectedPid !== null && expectedPid !== undefined) {
      const current = readDeviceLinkRuntime();
      if (current && current.pid && Number(current.pid) !== Number(expectedPid)) return false;
    }
    fs.unlinkSync(runtimeFilePath());
    return true;
  } catch {
    return false;
  }
}

/** admin 调用参数：优先 runtime 文件，缺省回退 serviceDefaults 的 admin 端口。 */
function readAdminConnection(env = process.env) {
  const defaults = require('../constants/serviceDefaults');
  const runtime = readDeviceLinkRuntime();
  const envPort = parseInt(String(env && env.KHY_DEVICE_LINK_ADMIN_PORT || ''), 10);
  const port = runtime && Number.isFinite(Number(runtime.adminPort))
    ? Number(runtime.adminPort)
    : (Number.isInteger(envPort) && envPort > 0 ? envPort : defaults.DEVICE_LINK_ADMIN_PORT);
  const token = runtime && typeof runtime.adminToken === 'string' ? runtime.adminToken : '';
  return {
    adminPort: port,
    adminToken: token,
    runtime,
  };
}

function adminHeaders(extra = {}) {
  const { adminToken } = readAdminConnection();
  const headers = { ...extra };
  if (adminToken) headers['x-khy-admin-token'] = adminToken;
  return headers;
}

/** 安全物：只暴露可展示字段，绝不回显 adminToken。 */
function publicRuntimeView() {
  const rt = readDeviceLinkRuntime();
  if (!rt) return null;
  return {
    adminPort: rt.adminPort,
    wssPort: rt.wssPort,
    fingerprint: rt.fingerprint,
    publicKeyB64: rt.publicKeyB64,
    pinMatch: rt.pinMatch === true,
    pid: rt.pid,
    startedAt: rt.startedAt || null,
  };
}

module.exports = {
  runtimeFilePath,
  readDeviceLinkRuntime,
  writeDeviceLinkRuntime,
  mergeDeviceLinkRuntime,
  clearDeviceLinkRuntime,
  readAdminConnection,
  adminHeaders,
  publicRuntimeView,
};
