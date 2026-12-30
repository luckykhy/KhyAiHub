'use strict';

/**
 * ragRetrievalService.test.js — hermetic tests for the three RAG quality
 * upgrades: T-030 term coverage (anti keyword-only overlap), T-031
 * point-in-time staleness markers, T-032 session-level char budget.
 *
 * knowledge/session sources are jest-mocked so no DB or knowledge file is
 * touched. Gates are read per call, so scenarios toggle env directly and
 * reset module state via the exported hooks. Gate-off runs double as the
 * byte-fallback proof: they must reproduce the pre-change shape exactly.
 */

jest.mock('../src/services/knowledgeTeachingService', () => ({
  searchKnowledge: jest.fn(() => []),
}));

jest.mock('../src/services/sessionSearchIndex', () => ({
  init: jest.fn(),
  isAvailable: jest.fn(() => true),
  searchMessages: jest.fn(() => []),
}));

jest.mock('../src/services/embeddingClient', () => ({
  embedTexts: jest.fn(async () => null),
  maxTexts: jest.fn(() => 0),
  cosine: jest.fn(() => 0),
}));

const svc = require('../src/services/ragRetrievalService');
const knowledge = require('../src/services/knowledgeTeachingService');
const sessionIndex = require('../src/services/sessionSearchIndex');

const ENV_KEYS = [
  'KHY_RAG_ENABLED',
  'KHY_RAG_TERM_COVERAGE',
  'KHY_RAG_STALENESS_NOTE',
  'KHY_RAG_SESSION_BUDGET',
  'KHY_RAG_SESSION_CHAR_BUDGET',
  'KHY_RAG_EMBEDDING',
  'KHY_RAG_KNOWLEDGE_TOPK',
  'KHY_RAG_SESSION_TOPK',
  'KHY_RAG_TOPK',
  'KHY_RAG_MAX_CONTEXT_CHARS',
  'KHY_RAG_CACHE_TTL_MS',
];

const OLD_TAIL = '若上述上下文与当前问题冲突或信息不足，请明确说明不确定性并以当前问题为准。';
const MARKER = '[point-in-time|非实时状态]';
const STALE_TAIL = '带 point-in-time 标的条目是历史观察，可能与当前状态不符。';

let savedEnv;

beforeEach(() => {
  savedEnv = {};
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  svc._resetCacheForTest();
  svc._resetSessionBudget();
  knowledge.searchKnowledge.mockReset();
  knowledge.searchKnowledge.mockImplementation(() => []);
  sessionIndex.searchMessages.mockReset();
  sessionIndex.searchMessages.mockImplementation(() => []);
  sessionIndex.isAvailable.mockReset();
  sessionIndex.isAvailable.mockImplementation(() => true);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = savedEnv[k];
    }
  }
});

function setGates({ coverage, staleness, budget } = {}) {
  if (coverage !== undefined) process.env.KHY_RAG_TERM_COVERAGE = coverage ? '1' : '0';
  if (staleness !== undefined) process.env.KHY_RAG_STALENESS_NOTE = staleness ? '1' : '0';
  if (budget !== undefined) process.env.KHY_RAG_SESSION_BUDGET = budget ? '1' : '0';
}

// Gate-off baseline: today's ordering, no markers, no budget fields, old tail.
describe('byte fallback with all gates off', () => {
  test('single-word candidate stays present and ordering is unchanged', async () => {
    setGates({ coverage: false, staleness: false, budget: false });
    knowledge.searchKnowledge.mockImplementation(() => [
      {
        title: '止损方法',
        content: '止损是控制单笔亏损的关键手段',
        keywords: ['止损'],
        source: 'builtin',
        category: '风险管理',
        level: 'unknown',
      },
    ]);
    const r = await svc.buildRetrievalContext('止损 回测 对冲');
    expect(r.used).toBe(true);
    expect(r.context).toContain('止损方法');
    expect(r.context).not.toContain(MARKER);
    expect(r.context.endsWith(OLD_TAIL)).toBe(true);
    expect(Object.keys(r.meta).sort()).toEqual([
      'cacheHit',
      'contextChars',
      'knowledgeHits',
      'reason',
      'selectedCount',
      'sessionHits',
    ]);
  });
});

describe('T-030 term coverage', () => {
  // Gate-off order: C outranks D via title/keyword boosts; gate-on: C (single
  // word hit out of two) is demoted ×0.6 below D (full coverage).
  const C_SINGLE = {
    title: '止损',
    content: 'stop_loss 止损方法与离场规则',
    keywords: ['止损'],
    source: 'builtin',
  };
  const D_BOTH = {
    title: '组合',
    content: '回测 止损',
    keywords: [],
    source: 'builtin',
  };

  test('partial-coverage candidate is demoted below a full-coverage one', async () => {
    setGates({ coverage: false });
    knowledge.searchKnowledge.mockImplementation(() => [C_SINGLE, D_BOTH]);
    const off = await svc.buildRetrievalContext('止损 回测');
    const offIdx = (needle) => off.context.indexOf(needle);
    expect(offIdx('止损')).toBeLessThan(offIdx('组合'));

    svc._resetCacheForTest();
    setGates({ coverage: true });
    const on = await svc.buildRetrievalContext('止损 回测');
    expect(on.context).toContain('止损');
    expect(on.context).toContain('组合');
    expect(on.context.indexOf('组合')).toBeLessThan(on.context.indexOf('止损'));
  });

  test('candidate below half coverage is dropped (gate off keeps it)', async () => {
    const A_ONE_OF_THREE = {
      title: '止损方法',
      content: '止损是控制单笔亏损的关键手段',
      keywords: ['止损'],
      source: 'builtin',
    };
    const B_ALL = {
      title: '风控组合',
      content: '回测 止损 对冲',
      keywords: [],
      source: 'builtin',
    };

    setGates({ coverage: false });
    knowledge.searchKnowledge.mockImplementation(() => [A_ONE_OF_THREE, B_ALL]);
    const off = await svc.buildRetrievalContext('止损 回测 对冲');
    expect(off.context).toContain('止损方法');
    expect(off.context).toContain('风控组合');

    svc._resetCacheForTest();
    setGates({ coverage: true });
    const on = await svc.buildRetrievalContext('止损 回测 对冲');
    expect(on.used).toBe(true);
    expect(on.context).toContain('风控组合');
    expect(on.context).not.toContain('止损方法');
    expect(on.meta.knowledgeHits).toBe(1);
  });

  test('single-content-word query is exempt from the rule', async () => {
    setGates({ coverage: true });
    knowledge.searchKnowledge.mockImplementation(() => [
      {
        title: '止损方法',
        content: '止损是控制单笔亏损的关键手段',
        keywords: ['止损'],
        source: 'builtin',
      },
    ]);
    const r = await svc.buildRetrievalContext('止损');
    expect(r.used).toBe(true);
    expect(r.context).toContain('止损方法');
  });

  test('stopwords are excluded from content words (denominator stays 2)', async () => {
    // 怎么 is a stopword run: content words are 止损/回测 only. F hits one of
    // the two → coverage 0.5 → demoted but kept (would be 1/3 → dropped if
    // 怎么 counted). H matches only the stopword run → dropped.
    const F_ONE = {
      title: '止损入门',
      content: '止损指退出机制',
      keywords: [],
      source: 'builtin',
    };
    const G_BOTH = {
      title: '组合',
      content: '回测 止损',
      keywords: [],
      source: 'builtin',
    };
    const H_STOPWORD_ONLY = {
      title: '怎么办',
      content: '怎么办都行啊',
      keywords: [],
      source: 'builtin',
    };

    setGates({ coverage: false });
    knowledge.searchKnowledge.mockImplementation(() => [F_ONE, G_BOTH, H_STOPWORD_ONLY]);
    const off = await svc.buildRetrievalContext('怎么 止损 回测');
    expect(off.context).toContain('止损入门');
    expect(off.context).toContain('怎么办都行啊');

    svc._resetCacheForTest();
    setGates({ coverage: true });
    const on = await svc.buildRetrievalContext('怎么 止损 回测');
    expect(on.context).toContain('止损入门');
    expect(on.context).toContain('组合');
    expect(on.context).not.toContain('怎么办都行啊');
  });
});

describe('T-031 point-in-time markers', () => {
  const LEARNED_OLD = {
    title: '凯利公式',
    content: '凯利公式给出数学上最优的仓位比例',
    keywords: ['仓位'],
    source: 'learned',
    category: '风险管理',
    level: '中级',
    learnedAt: '2020-01-01T00:00:00.000Z',
  };
  const BUILTIN_NO_TIME = {
    title: '凯利公式入门',
    content: '凯利公式与仓位管理入门',
    keywords: [],
    source: 'builtin',
    category: '风险管理',
    level: '初级',
  };

  test('learned entry gets the marker + tail sentence, builtin entry does not', async () => {
    setGates({ staleness: true });
    knowledge.searchKnowledge.mockImplementation(() => [LEARNED_OLD, BUILTIN_NO_TIME]);
    const r = await svc.buildRetrievalContext('凯利公式');
    expect(r.used).toBe(true);

    const learnedLine = r.context.split('\n').find((l) => l.includes('学习知识'));
    const builtinLine = r.context.split('\n').find((l) => l.includes('内置知识'));
    expect(learnedLine).toContain(MARKER);
    expect(builtinLine).not.toContain(MARKER);
    expect(r.context).toContain(STALE_TAIL);
    expect(r.context.indexOf(OLD_TAIL)).toBeLessThan(r.context.indexOf(STALE_TAIL));
  });

  test('unparseable learnedAt is treated as indeterminable (zero fabrication)', async () => {
    setGates({ staleness: true });
    knowledge.searchKnowledge.mockImplementation(() => [
      { ...LEARNED_OLD, learnedAt: 'not-a-date' },
    ]);
    const r = await svc.buildRetrievalContext('凯利公式');
    expect(r.context).not.toContain(MARKER);
    expect(r.context).not.toContain(STALE_TAIL);
    expect(r.context.endsWith(OLD_TAIL)).toBe(true);
  });

  test('old session message gets the marker; fresh one too (determinable age)', async () => {
    setGates({ staleness: true });
    sessionIndex.searchMessages.mockImplementation(() => [
      {
        sessionId: 's-old',
        title: '旧会话',
        role: 'user',
        content: '上周讨论了止损方案的细节',
        timestamp: Date.now() - 3 * 24 * 60 * 60 * 1000,
        uuid: 'u1',
        parentUuid: '',
        rank: 1,
      },
    ]);
    const r = await svc.buildRetrievalContext('止损方案');
    expect(r.used).toBe(true);
    const line = r.context.split('\n').find((l) => l.includes('历史会话'));
    expect(line).toContain(MARKER);
    expect(r.context).toContain(STALE_TAIL);

    svc._resetCacheForTest();
    sessionIndex.searchMessages.mockImplementation(() => [
      {
        sessionId: 's-new',
        title: '新会话',
        role: 'user',
        content: '上周讨论了止损方案的细节',
        timestamp: Date.now() - 60 * 1000,
        uuid: 'u2',
        parentUuid: '',
        rank: 1,
      },
    ]);
    const fresh = await svc.buildRetrievalContext('止损方案');
    const freshLine = fresh.context.split('\n').find((l) => l.includes('历史会话'));
    expect(freshLine).toContain(MARKER);
  });

  test('no markable entry ⇒ output byte-identical between gates', async () => {
    knowledge.searchKnowledge.mockImplementation(() => [BUILTIN_NO_TIME]);

    setGates({ staleness: true });
    const on = await svc.buildRetrievalContext('凯利公式');
    svc._resetCacheForTest();
    setGates({ staleness: false });
    const off = await svc.buildRetrievalContext('凯利公式');
    expect(on.context).toBe(off.context);
    expect(off.context.endsWith(OLD_TAIL)).toBe(true);
  });

  test('gate off removes marker and tail sentence', async () => {
    setGates({ staleness: false });
    knowledge.searchKnowledge.mockImplementation(() => [LEARNED_OLD]);
    const r = await svc.buildRetrievalContext('凯利公式');
    expect(r.context).not.toContain(MARKER);
    expect(r.context).not.toContain(STALE_TAIL);
    expect(r.context.endsWith(OLD_TAIL)).toBe(true);
  });
});

describe('T-032 session char budget', () => {
  function oneKnowledgeEntry() {
    knowledge.searchKnowledge.mockImplementation(() => [
      {
        title: '止损指南',
        content: '止损 止损 止损组合回测对冲风控仓位管理资金离场纪律执行标准流程',
        keywords: ['止损'],
        source: 'builtin',
      },
    ]);
  }

  test('injection counts cumulatively; cache hits count too', async () => {
    process.env.KHY_RAG_SESSION_CHAR_BUDGET = '10000';
    setGates({ budget: true });
    oneKnowledgeEntry();

    const first = await svc.buildRetrievalContext('止损指南', { sessionId: 'sA' });
    expect(first.used).toBe(true);
    expect(first.meta.sessionBudgetBucket).toBe('sA');
    expect(first.meta.sessionBudgetUsed).toBe(first.context.length);

    const second = await svc.buildRetrievalContext('止损指南', { sessionId: 'sA' });
    expect(second.used).toBe(true);
    expect(second.meta.cacheHit).toBe(true);
    expect(second.meta.sessionBudgetUsed).toBe(first.context.length * 2);
  });

  test('exhausted budget refuses whole (no half context), per-session buckets are independent', async () => {
    process.env.KHY_RAG_SESSION_CHAR_BUDGET = '100';
    setGates({ budget: true });
    oneKnowledgeEntry();

    const first = await svc.buildRetrievalContext('止损指南', { sessionId: 'sA' });
    expect(first.used).toBe(true);
    // Crossing injection went out whole — full formatted context, not clipped
    // to the tiny budget.
    expect(first.context.endsWith(OLD_TAIL) || first.context.endsWith(STALE_TAIL)).toBe(true);
    expect(first.context).toContain('以下是检索增强上下文（RAG）');

    const refused = await svc.buildRetrievalContext('止损指南', { sessionId: 'sA' });
    expect(refused.used).toBe(false);
    expect(refused.context).toBe('');
    expect(refused.meta.reason).toBe('session_budget_exhausted');
    expect(refused.meta.sessionBudgetBucket).toBe('sA');
    expect(refused.meta.sessionBudgetUsed).toBeGreaterThanOrEqual(100);
    expect(refused.meta.sessionBudgetLimit).toBe(100);

    // Another session has its own bucket.
    const other = await svc.buildRetrievalContext('止损指南', { sessionId: 'sB' });
    expect(other.used).toBe(true);
    expect(other.meta.sessionBudgetBucket).toBe('sB');

    // Reset restores the exhausted bucket (count restarts from zero) and the
    // refusal itself was never cached — the same query injects again.
    svc._resetSessionBudget('sA');
    const after = await svc.buildRetrievalContext('止损指南', { sessionId: 'sA' });
    expect(after.used).toBe(true);
    expect(after.meta.cacheHit).toBe(true);
    expect(after.meta.sessionBudgetUsed).toBe(first.context.length);
  });

  test('no sessionId shares the process bucket and meta says so', async () => {
    process.env.KHY_RAG_SESSION_CHAR_BUDGET = '100';
    setGates({ budget: true });
    oneKnowledgeEntry();

    const first = await svc.buildRetrievalContext('止损指南');
    expect(first.meta.sessionBudgetBucket).toBe('__process__');
    const second = await svc.buildRetrievalContext('止损指南');
    expect(second.used).toBe(false);
    expect(second.meta.reason).toBe('session_budget_exhausted');
    expect(second.meta.sessionBudgetBucket).toBe('__process__');
  });

  test('gate off: no counting, no refusal, no budget meta fields', async () => {
    process.env.KHY_RAG_SESSION_CHAR_BUDGET = '100';
    setGates({ budget: false });
    oneKnowledgeEntry();

    const first = await svc.buildRetrievalContext('止损指南');
    const second = await svc.buildRetrievalContext('止损指南');
    expect(first.used).toBe(true);
    expect(second.used).toBe(true);
    expect(second.meta.cacheHit).toBe(true);
    expect(Object.keys(second.meta)).not.toContain('sessionBudgetUsed');
    expect(Object.keys(second.meta)).not.toContain('sessionBudgetBucket');
  });
});
