'use strict';

/**
 * deviceLinkConnections.js — 设备连接表的身份绑定纯操作。
 *
 * 重连竞态的核心：state.devices 的每条记录绑定它所属的 ws。旧 socket 的
 * close/error 晚于新连接 auth 时，必须按 ws 身份判断「已经不是当前连接」而
 * 静默忽略；新 auth 替换旧 ws 时显式关旧连接，但关闭不能反删新记录。
 */

function isCurrentConnection(devices, deviceId, ws) {
  if (!devices || !deviceId) return false;
  const current = devices.get(deviceId);
  return Boolean(current && current.ws === ws);
}

/** 只有当前记录的 ws === 触发回调的 ws 才删除；返回是否删除。 */
function deleteIfCurrentConnection(devices, deviceId, ws) {
  if (!isCurrentConnection(devices, deviceId, ws)) return false;
  devices.delete(deviceId);
  return true;
}

/**
 * 绑定/替换连接。返回 {replaced, previous}；replaced=true 时旧连接被显式
 * close（1008 replaced），但新记录先写入，所以旧 close 回调删不到新记录。
 */
function replaceDeviceConnection(devices, deviceId, nextRecord, opts = {}) {
  const previous = devices.get(deviceId) || null;
  const replaced = Boolean(previous && previous.ws && nextRecord.ws && previous.ws !== nextRecord.ws);
  devices.set(deviceId, nextRecord);
  if (replaced && opts.closePrevious !== false) {
    try {
      if (opts.closeCode !== undefined) previous.ws.close(opts.closeCode, opts.closeReason || 'replaced');
      else previous.ws.close();
    } catch {
      /* old socket already gone */
    }
  }
  return { replaced, previous };
}

module.exports = {
  isCurrentConnection,
  deleteIfCurrentConnection,
  replaceDeviceConnection,
};
