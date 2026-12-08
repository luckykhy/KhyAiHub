'use strict';

const DEFAULT_TIERS = {
  normal: {
    id: 'normal',
    name: '普通会员',
    level: 1,
    description: '云同步、私有空间、社区互动与标准 AI 额度',
    benefits: {
      cloudSync: true,
      communityPublish: true,
      advancedStats: false,
      batchOperations: false,
      aiDailyRequests: 50,
      maxImportItems: 1000,
    },
  },
  premium: {
    id: 'premium',
    name: '高级会员',
    level: 2,
    description: '更高 AI 额度、批量操作、高级统计与优先体验',
    benefits: {
      cloudSync: true,
      communityPublish: true,
      advancedStats: true,
      batchOperations: true,
      aiDailyRequests: 500,
      maxImportItems: 10000,
    },
  },
};

const GUEST = {
  id: 'guest',
  name: '游客',
  level: 0,
  description: '公开内容与本地体验，受限 AI 额度',
  benefits: {
    cloudSync: false,
    communityPublish: false,
    advancedStats: false,
    batchOperations: false,
    aiDailyRequests: 5,
    maxImportItems: 100,
  },
};

function parseTierOverride(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const next = {};
    for (const [id, tier] of Object.entries(parsed)) {
      if (!['normal', 'premium'].includes(id) || !tier || typeof tier !== 'object') continue;
      next[id] = {
        ...DEFAULT_TIERS[id],
        ...tier,
        id,
        level: id === 'premium' ? 2 : 1,
        benefits: { ...DEFAULT_TIERS[id].benefits, ...(tier.benefits || {}) },
      };
    }
    return next.normal && next.premium ? next : null;
  } catch {
    return null;
  }
}

function getTiers() {
  return parseTierOverride(process.env.KHY_MEMBERSHIP_TIERS_JSON) || DEFAULT_TIERS;
}

function normalizeTier(value) {
  return value === 'premium' ? 'premium' : 'normal';
}

function getMembership(user) {
  const tiers = getTiers();
  if (!user) {
    return {
      role: 'guest',
      membershipTier: 'guest',
      accessTier: 'guest',
      authenticated: false,
      ...GUEST,
      benefits: { ...GUEST.benefits },
    };
  }
  const role = user.role === 'admin' ? 'admin' : 'user';
  const membershipTier = normalizeTier(user.membershipTier);
  const tier = tiers[membershipTier];
  return {
    role,
    membershipTier,
    accessTier: role === 'admin' ? 'admin' : membershipTier,
    authenticated: true,
    ...tier,
    benefits: role === 'admin' ? { ...tier.benefits, aiDailyRequests: -1, maxImportItems: -1 } : { ...tier.benefits },
  };
}

function hasBenefit(user, benefit) {
  const membership = getMembership(user);
  if (membership.role === 'admin') return true;
  return Boolean(membership.benefits?.[benefit]);
}

module.exports = {
  DEFAULT_TIERS,
  GUEST,
  getTiers,
  getMembership,
  hasBenefit,
  normalizeTier,
};
