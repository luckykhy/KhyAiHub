'use strict';

/**
 * idleShutdownPolicy.js — 纯策略叶子（零依赖、可单测）。
 *
 * 旧行为：IDLE_SHUTDOWN !== 'false' 且非 DOCKER 时，无前端 WS 客户端超过
 * IDLE_SHUTDOWN_MS 就退出。出向链路常驻后手机走独立 WSS（不计入前端 WS），
 * 必须让 idle 回收在 autostart 启用时关闭；KHY_DEVICE_LINK_AUTOSTART=0 恢复旧行为。
 */
function _flagEnabled(raw, defaultValue) {
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  return !/^(?:0|false|off|no)$/i.test(String(raw).trim());
}

function isDeviceLinkAutostartEnabled(env = process.env) {
  return _flagEnabled(env && env.KHY_DEVICE_LINK_AUTOSTART, true);
}

function shouldEnableIdleShutdown(env = process.env, { deviceLinkAutostartEnabled } = {}) {
  const e = env || {};
  if (e.DOCKER) return false;
  if (String(e.IDLE_SHUTDOWN === undefined || e.IDLE_SHUTDOWN === null ? '' : e.IDLE_SHUTDOWN)
    .trim().toLowerCase() === 'false') {
    return false;
  }
  if (deviceLinkAutostartEnabled === true) return false;
  return true;
}

module.exports = {
  isDeviceLinkAutostartEnabled,
  shouldEnableIdleShutdown,
};
