'use strict';

const fs = require('fs');
const maskToken = require('../../utils/maskToken');

function persistedAuthTokenCandidates(files = []) {
  const out = [];
  for (const filePath of files) {
    try {
      if (!fs.existsSync(filePath)) continue;
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
      const token = String(raw.authToken || '').trim();
      if (token) out.push({ filePath, token });
    } catch {
      /* unreadable candidate is reported by the caller's auth loader */
    }
  }
  return out;
}

function authConflictMessage(envToken, candidates) {
  const parts = [];
  if (envToken) parts.push(`PROXY_AUTH_TOKEN=${maskToken(envToken)}`);
  for (const c of candidates) parts.push(`${c.filePath}=${maskToken(c.token)}`);
  return (
    `Token 来源冲突：检测到多个不同的网关 token（${parts.join('；')}）。` +
    '请 unset PROXY_AUTH_TOKEN 或设置 KHY_PROXY_TOKEN_SOURCE=env|persisted 后重试。'
  );
}

function strictAuthSourceError({ envToken, sourceHint, persistedTokens, candidates }) {
  if (sourceHint && sourceHint !== 'env' && sourceHint !== 'persisted') {
    return `KHY_PROXY_TOKEN_SOURCE 无效：${sourceHint}（只接受 env 或 persisted）`;
  }
  if (sourceHint === 'env' && !envToken) {
    return 'KHY_PROXY_TOKEN_SOURCE=env 但 PROXY_AUTH_TOKEN 未设置';
  }
  if (sourceHint === 'persisted' && persistedTokens.length === 0) {
    return 'KHY_PROXY_TOKEN_SOURCE=persisted 但没有已保存的 auth token';
  }
  if (persistedTokens.length > 1) {
    return authConflictMessage(envToken, candidates);
  }
  if (!sourceHint && envToken && persistedTokens.length === 1 && persistedTokens[0] !== envToken) {
    return authConflictMessage(envToken, candidates);
  }
  return null;
}

module.exports = {
  persistedAuthTokenCandidates,
  authConflictMessage,
  strictAuthSourceError,
};
