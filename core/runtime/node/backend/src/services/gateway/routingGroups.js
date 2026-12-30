'use strict';

/**
 * routingGroups.js — Routing group abstraction + conversation affinity.
 *
 * A routing group bundles several candidate members (provider/model) and picks
 * one per request according to a mode. Conversation affinity keeps a
 * conversation pinned to the member that answered it while the upstream prompt
 * cache is still worth keeping.
 *
 * Modes (magpie parity):
 *   - smart:  among members with quota left, use the one whose quota renews soonest
 *   - order:  first usable member, then next on failure
 *   - rotate: advance to next member on every turn
 *   - usage:  least-used member first
 *   - pace:   member with most of its week left per hour until reset
 *
 * Pure module: no I/O, no global state beyond the affinity map passed in.
 */

const MODES = ['smart', 'order', 'rotate', 'usage', 'pace'];

function normalizeMode(mode) {
  return MODES.includes(mode) ? mode : 'order';
}

function createRoutingGroup(options) {
  const opts = options || {};
  const id = opts.id || ('group-' + Math.random().toString(36).slice(2, 8));
  const name = opts.name || id;
  const members = Array.isArray(opts.members) ? opts.members.map((m, i) => ({
    id: (m && m.id) || ('m' + i),
    provider: m && m.provider,
    model: m && m.model,
    quotaLeft: (m && typeof m.quotaLeft === 'number') ? m.quotaLeft : 1,
    renewsAt: (m && typeof m.renewsAt === 'number') ? m.renewsAt : 0,
    used: (m && typeof m.used === 'number') ? m.used : 0,
    weekLeft: (m && typeof m.weekLeft === 'number') ? m.weekLeft : 1,
    hoursUntilReset: (m && typeof m.hoursUntilReset === 'number') ? m.hoursUntilReset : 1,
  })) : [];
  const mode = normalizeMode(opts.mode);
  const affinityTtlMs = (typeof opts.affinityTtlMs === 'number') ? opts.affinityTtlMs : 300000;
  return { id, name, members, mode, affinityTtlMs };
}

function _usable(m) {
  return m && m.quotaLeft > 0;
}

function pickByMode(group, ctx) {
  const members = group.members;
  const usable = members.filter(_usable);
  const pool = usable.length ? usable : members;
  if (pool.length === 0) return null;
  switch (group.mode) {
    case 'smart': {
      // renews soonest among usable
      return pool.reduce((a, b) => (a.renewsAt <= b.renewsAt ? a : b));
    }
    case 'order': {
      return pool[0];
    }
    case 'rotate': {
      const idx = (ctx && typeof ctx.turn === 'number') ? (ctx.turn % pool.length) : 0;
      return pool[idx];
    }
    case 'usage': {
      return pool.reduce((a, b) => (a.used <= b.used ? a : b));
    }
    case 'pace': {
      // most week-left per hour until reset
      return pool.reduce((a, b) => {
        const pa = a.weekLeft / Math.max(a.hoursUntilReset, 1);
        const pb = b.weekLeft / Math.max(b.hoursUntilReset, 1);
        return pa >= pb ? a : b;
      });
    }
    default:
      return pool[0];
  }
}

/**
 * Pick a member for a request, honoring conversation affinity.
 * ctx: { conversationId, turn, now }
 * affinity: Map conversationId -> { memberId, expiresAt }
 */
function pickMember(group, ctx, affinity) {
  const now = (ctx && typeof ctx.now === 'number') ? ctx.now : Date.now();
  const convId = ctx && ctx.conversationId;
  if (convId && affinity instanceof Map) {
    const entry = affinity.get(convId);
    if (entry && entry.expiresAt > now) {
      const m = group.members.find(x => x.id === entry.memberId);
      if (m) return { member: m, affinity: true };
    }
  }
  const member = pickByMode(group, ctx);
  if (!member) return { member: null, affinity: false };
  if (convId && affinity instanceof Map) {
    affinity.set(convId, { memberId: member.id, expiresAt: now + group.affinityTtlMs });
  }
  return { member, affinity: false };
}

function resetAffinity(affinity, conversationId) {
  if (!(affinity instanceof Map)) return;
  if (conversationId) affinity.delete(conversationId);
  else affinity.clear();
}

module.exports = {
  MODES,
  createRoutingGroup,
  pickMember,
  resetAffinity,
};
