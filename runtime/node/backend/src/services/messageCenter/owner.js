'use strict';

const crypto = require('crypto');

const { validation } = require('./errors');

function _localOwnerId() {
  try {
    const { getProjectDataHome } = require('../../utils/dataHome');
    const home = getProjectDataHome();
    return `local:${crypto.createHash('sha256').update(home).digest('hex').slice(0, 24)}`;
  } catch {
    return 'local:default';
  }
}

function resolveOwnerPrincipal(auth) {
  if (!auth || !auth.ok) throw validation('缺少可信用户身份');
  const rawId = auth.user && auth.user.id !== null && auth.user.id !== undefined ? auth.user.id : auth.userId;
  const numeric = Number(rawId);
  if (Number.isFinite(numeric) && numeric > 0) return `user:${numeric}`;
  if (numeric === 0) return _localOwnerId();
  const text = String(rawId === null || rawId === undefined ? '' : rawId).trim();
  if (!text) throw validation('缺少可信用户身份');
  return text.startsWith('user:') || text.startsWith('local:') ? text : `user:${text}`;
}

module.exports = {
  resolveOwnerPrincipal,
};
