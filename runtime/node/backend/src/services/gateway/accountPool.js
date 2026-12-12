'use strict';

/**
 * accountPool.js — Subscription account pool with failover (magpie parity).
 *
 * Multiple accounts per provider; acquire returns a healthy account, release
 * returns it, markExhausted removes it from rotation until reset time.
 */

function createAccountPool(options) {
  const opts = options || {};
  const accounts = new Map();
  const list = Array.isArray(opts.accounts) ? opts.accounts : [];
  for (const a of list) {
    accounts.set(a.id, {
      id: a.id,
      provider: a.provider,
      quotaLeft: (typeof a.quotaLeft === 'number') ? a.quotaLeft : 1,
      resetAt: (typeof a.resetAt === 'number') ? a.resetAt : 0,
      healthy: a.healthy !== false,
      exclusive: false,
    });
  }
  let cursor = 0;

  function _refresh() {
    const now = Date.now();
    for (const a of accounts.values()) {
      if (a.quotaLeft <= 0 && a.resetAt && now >= a.resetAt) a.quotaLeft = 1;
    }
  }

  function addAccount(a) {
    accounts.set(a.id, {
      id: a.id, provider: a.provider,
      quotaLeft: (typeof a.quotaLeft === 'number') ? a.quotaLeft : 1,
      resetAt: (typeof a.resetAt === 'number') ? a.resetAt : 0,
      healthy: a.healthy !== false, exclusive: false,
    });
  }

  function removeAccount(id) { accounts.delete(id); }

  function acquire(provider) {
    _refresh();
    const cands = Array.from(accounts.values()).filter(a =>
      (!provider || a.provider === provider) && a.healthy && a.quotaLeft > 0 && !a.exclusive);
    if (!cands.length) return null;
    const a = cands[cursor % cands.length];
    cursor++;
    a.exclusive = true;
    return a;
  }

  function release(id) {
    const a = accounts.get(id);
    if (a) a.exclusive = false;
  }

  function markExhausted(id, resetAt) {
    const a = accounts.get(id);
    if (!a) return;
    a.quotaLeft = 0;
    a.resetAt = resetAt || 0;
    a.exclusive = false;
  }

  function markUnhealthy(id) {
    const a = accounts.get(id);
    if (a) { a.healthy = false; a.exclusive = false; }
  }

  function failover(provider, fromId) {
    if (fromId) markExhausted(fromId);
    return acquire(provider);
  }

  function snapshot() {
    return Array.from(accounts.values()).map(a => ({ ...a }));
  }

  function reset() { accounts.clear(); cursor = 0; }

  return { addAccount, removeAccount, acquire, release, markExhausted, markUnhealthy, failover, snapshot, reset };
}

module.exports = { createAccountPool };
