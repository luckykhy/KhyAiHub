'use strict';

const { getRequestContext, isProfileRequest } = require('../familyRequestContext');

/**
 * Profile identity is part of every gateway state key. Legacy callers retain
 * their exact historical keys; profile callers can never read/write another
 * family's breaker or fast-fail state.
 */
function scopeKey(resource, context = getRequestContext()) {
  const key = String(resource || '');
  if (!isProfileRequest(context)) return key;
  return `profile:${encodeURIComponent(context.profileId)}:${key}`;
}

function normalizeKeyRefs(keyRefs) {
  if (keyRefs === undefined || keyRefs === null) return null;
  if (!Array.isArray(keyRefs)) return [];
  return [...new Set(keyRefs.map((ref) => String(ref || '').trim()).filter(Boolean))];
}

/** Filter raw pool entries without exposing credentials in returned metadata. */
function filterEntriesByKeyRefs(entries, keyRefs) {
  const refs = normalizeKeyRefs(keyRefs);
  if (refs === null) return entries;
  const allowed = new Set(refs);
  return entries.filter((entry) => allowed.has(entry.keyId) || allowed.has(entry.id));
}

module.exports = { scopeKey, normalizeKeyRefs, filterEntriesByKeyRefs };
