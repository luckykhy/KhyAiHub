'use strict';

const crypto = require('crypto');

const { validation } = require('./errors');

/** 本地无账号 owner 的 canonical 标识：local:<sha256(projectDataHome) 前 24 位>。 */
function resolveLocalOwnerId() {
  try {
    const { getProjectDataHome } = require('../../utils/dataHome');
    const home = getProjectDataHome();
    return `local:${crypto.createHash('sha256').update(home).digest('hex').slice(0, 24)}`;
  } catch {
    return 'local:default';
  }
}

const LEGACY_LOCAL_OWNERS = Object.freeze(['user:local', 'local']);

function resolveOwnerPrincipal(auth) {
  if (!auth || !auth.ok) throw validation('缺少可信用户身份');
  const rawId = auth.user && auth.user.id !== null && auth.user.id !== undefined ? auth.user.id : auth.userId;
  const numeric = Number(rawId);
  if (Number.isFinite(numeric) && numeric > 0) return `user:${numeric}`;
  if (numeric === 0) return resolveLocalOwnerId();
  const text = String(rawId === null || rawId === undefined ? '' : rawId).trim();
  if (!text) throw validation('缺少可信用户身份');
  // 'local' / 'user:local' 是历史遗留写法，与新 owner（0/'0'）归一到同一 canonical 本地 owner。
  if (text === 'local' || text === 'user:local') return resolveLocalOwnerId();
  return text.startsWith('user:') || text.startsWith('local:') ? text : `user:${text}`;
}

module.exports = {
  resolveOwnerPrincipal,
  resolveLocalOwnerId,
  LEGACY_LOCAL_OWNERS,
};
