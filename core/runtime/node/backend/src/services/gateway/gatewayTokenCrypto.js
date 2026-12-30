'use strict';

const crypto = require('crypto');

const MANAGED_TOKEN_HASH_PREFIX = 'sha256:';

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

function tokenMatches(presented, tokens) {
  const candidate = String(presented || '');
  if (!candidate) {
    return false;
  }
  const candidateDigest = crypto.createHash('sha256').update(candidate).digest();
  const candidateHex = candidateDigest.toString('hex');
  let matched = false;
  for (const token of tokens) {
    const raw = String(token);
    if (raw.startsWith(MANAGED_TOKEN_HASH_PREFIX)) {
      const stored = raw.slice(MANAGED_TOKEN_HASH_PREFIX.length);
      if (stored.length === candidateHex.length) {
        if (crypto.timingSafeEqual(Buffer.from(candidateHex), Buffer.from(stored))) {
          matched = true;
        }
      }
      continue;
    }
    const digest = crypto.createHash('sha256').update(raw).digest();
    if (crypto.timingSafeEqual(candidateDigest, digest)) {
      matched = true;
    }
  }
  return matched;
}

module.exports = {
  MANAGED_TOKEN_HASH_PREFIX,
  hashToken,
  tokenMatches,
};
