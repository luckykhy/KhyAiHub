'use strict';

/**
 * RAG Retrieval Service — lightweight hybrid retrieval for chat augmentation.
 *
 * Goals:
 * - Keep retrieval local and fast
 * - Blend structured knowledge base + session history search
 * - Return compact, source-tagged context snippets for prompt augmentation
 *
 * 2026-11-05 (P0-1): the lexical path stays the recall floor; an optional embedding
 * rerank (KHY_RAG_EMBEDDING, default off) reorders the lexical candidates without
 * narrowing them, and any embedding failure degrades byte-for-byte back to the
 * lexical order — the recipe is the one already used by learningRetrieval.buildContext.
 */

const MAX_CACHE_ENTRIES = 120;
const DEFAULT_CACHE_TTL_MS = 90_000;
const DEFAULT_KNOWLEDGE_TOPK = 4;
const DEFAULT_SESSION_TOPK = 3;
const DEFAULT_TOTAL_TOPK = 6;
const DEFAULT_MAX_CONTEXT_CHARS = 2_400;
// Snippet length fed to the embedding model — same order as memory-side vectorRecall:
// model context is limited and the long tail adds little semantics.
const DEFAULT_EMBED_SNIPPET_CHARS = 500;
// T-032: session-wide injected-character budget, value aligned with ZCode's
// MEMORY_RECALL_SESSION_CHARACTER_LIMIT. Per-call maxChars bounds a single
// injection only; without a cumulative cap a long session keeps growing the
// RAG prefix turn after turn.
const DEFAULT_SESSION_CHAR_BUDGET = 61_440;
// Bucket key for callers that pass no sessionId.
const PROCESS_BUDGET_KEY = '__process__';
// T-030 coverage thresholds: <0.5 of the query's content words covered ⇒ drop,
// partial coverage that still reaches half ⇒ demote. Rationale lives with
// _coverageAdjust below.
const TERM_COVERAGE_DROP = 0.5;
const TERM_COVERAGE_DEMOTE = 0.6;

const _cache = new Map();

const embeddingClient = require('./embeddingClient');
// Low-level fix: hoist hot-path requires to module level to avoid per-call cache lookups.
let _knowledgeTeachingService = null;
let _sessionSearchIndex = null;

function _getKnowledgeTeachingService() {
  if (!_knowledgeTeachingService) {
    try {
      _knowledgeTeachingService = require('./knowledgeTeachingService');
    } catch {
      _knowledgeTeachingService = null;
    }
  }
  return _knowledgeTeachingService;
}

function _getSessionSearchIndex() {
  if (!_sessionSearchIndex) {
    try {
      _sessionSearchIndex = require('./sessionSearchIndex');
    } catch {
      _sessionSearchIndex = null;
    }
  }
  return _sessionSearchIndex;
}

function _envBool(value, fallback = false) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const raw = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on', 'y'].includes(raw)) {
    return true;
  }
  if (['0', 'false', 'no', 'off', 'n'].includes(raw)) {
    return false;
  }
  return fallback;
}

function _envInt(value, fallback, min, max) {
  const n = parseInt(String(value ?? '').trim(), 10);
  if (!Number.isFinite(n)) {
    return fallback;
  }
  if (typeof min === 'number' && n < min) {
    return min;
  }
  if (typeof max === 'number' && n > max) {
    return max;
  }
  return n;
}

function isEnabled() {
  return _envBool(process.env.KHY_RAG_ENABLED, true);
}

/**
 * Embedding rerank gate, off by default. This is a new mechanism, so it starts at the
 * S1 observer posture (PROCESS-008): turning it on costs one batched embedding call per
 * turn, and the recall gain has to be measured against the paraphrased-query baseline in
 * [RESEARCH-028] §4.3 before it should apply to every user.
 */
function _embeddingEnabled() {
  return _envBool(process.env.KHY_RAG_EMBEDDING, false);
}

function _embedSnippetChars() {
  return _envInt(process.env.KHY_RAG_EMBED_SNIPPET_CHARS, DEFAULT_EMBED_SNIPPET_CHARS, 80, 8000);
}

// T-030/T-031/T-032 gates, default on. Turning one off must fall back
// byte-for-byte to the pre-change behavior, so every branch below reads its
// gate at call time instead of memoizing it.
function _termCoverageEnabled() {
  return _envBool(process.env.KHY_RAG_TERM_COVERAGE, true);
}

function _stalenessNoteEnabled() {
  return _envBool(process.env.KHY_RAG_STALENESS_NOTE, true);
}

function _sessionBudgetEnabled() {
  return _envBool(process.env.KHY_RAG_SESSION_BUDGET, true);
}

function _sessionCharBudget() {
  return _envInt(
    process.env.KHY_RAG_SESSION_CHAR_BUDGET,
    DEFAULT_SESSION_CHAR_BUDGET,
    1,
    10_000_000
  );
}

function _isGreetingLike(text = '') {
  const raw = String(text || '')
    .trim()
    .toLowerCase();
  return /^(hi|hello|hey|yo|你好|您好|在吗|在么|嗨)$/.test(raw);
}

function _shouldRetrieve(query = '', options = {}) {
  if (!isEnabled()) {
    return false;
  }
  if (options && options.isFollowUp) {
    return false;
  }
  const text = String(query || '').trim();
  if (!text) {
    return false;
  }
  if (text.startsWith('/')) {
    return false;
  }
  if (_isGreetingLike(text)) {
    return false;
  }
  if (text.length < 4 && !/[\u4e00-\u9fff]/.test(text)) {
    return false;
  }
  return true;
}

// 收敛到 utils/collapseWhitespaceLoose 单一真源(逐字节委托,调用点不变)
const _normalizeSpace = require('../utils/collapseWhitespaceLoose');

function _truncate(text = '', maxLen = 220) {
  const normalized = _normalizeSpace(text);
  if (normalized.length <= maxLen) {
    return normalized;
  }
  return `${normalized.slice(0, maxLen - 3)}...`;
}

// ── Synonym map for query expansion ──
const _SYNONYMS = {
  量化: ['quant', '程序化'],
  quant: ['量化'],
  止损: ['stop_loss', '离场'],
  stop_loss: ['止损'],
  均线: ['ma', '移动平均'],
  ma: ['均线'],
  回测: ['backtest'],
  backtest: ['回测'],
  仓位: ['position', '资金管理'],
  position: ['仓位'],
  因子: ['factor'],
  factor: ['因子'],
  回撤: ['drawdown'],
  drawdown: ['回撤'],
  波动率: ['volatility'],
  volatility: ['波动率'],
  对冲: ['hedge'],
  hedge: ['对冲'],
  夏普: ['sharpe'],
  sharpe: ['夏普'],
  流动性: ['liquidity'],
  liquidity: ['流动性'],
  高频: ['hft'],
  hft: ['高频'],
  alpha: ['超额收益'],
  beta: ['系统性风险'],
  rsi: ['相对强弱'],
  macd: ['异同移动平均'],
  策略: ['strategy'],
  strategy: ['策略'],
  风险: ['risk'],
  risk: ['风险'],
  模型: ['model'],
  网关: ['gateway'],
  适配器: ['adapter'],
  工具: ['tool'],
  代理: ['proxy', 'agent'],
  proxy: ['代理'],
};

function _tokenize(text = '') {
  const lower = String(text || '').toLowerCase();
  const parts = lower.match(/[\u4e00-\u9fff]+|[a-z0-9_]+/g) || [];
  const tokens = [];

  for (const part of parts) {
    if (/^[\u4e00-\u9fff]+$/.test(part)) {
      for (let i = 0; i < part.length; i++) {
        tokens.push(part[i]);
        if (i < part.length - 1) {
          tokens.push(part.slice(i, i + 2));
        }
        if (i < part.length - 2) {
          tokens.push(part.slice(i, i + 3));
        }
      }
    } else {
      tokens.push(part);
      if (part.length >= 6) {
        tokens.push(part.slice(0, 4));
      }
      if (part.endsWith('ing') && part.length > 4) {
        tokens.push(part.slice(0, -3));
      }
      if (part.endsWith('tion') && part.length > 5) {
        tokens.push(part.slice(0, -4));
      }
      if (part.endsWith('ed') && part.length > 3) {
        tokens.push(part.slice(0, -2));
      }
    }
  }
  return [...new Set(tokens.filter(Boolean))];
}

function _expandWithSynonyms(tokens) {
  const expanded = new Set(tokens);
  for (const t of tokens) {
    const syns = _SYNONYMS[t];
    if (syns) {
      for (const s of syns) {
        expanded.add(s.toLowerCase());
      }
    }
  }
  return [...expanded];
}

// ── T-030: term coverage for multi-content-word queries ──
// ZCode's selector prompt explicitly says to avoid picking memories on
// keyword-only overlap; the lexical floor here shares that failure mode (a
// single gram hit can carry a candidate past the score threshold). Content
// words are the query's runs (CJK spans / latin words) minus stopwords. There
// is no Chinese segmenter, so the filter can only drop runs that are entirely
// a function word — mixed runs like "怎么在" stay in, keeping the rule
// conservative (it fires less, never on fabricated word boundaries).
const _CONTENT_STOPWORDS = new Set([
  '的', '了', '呢', '吧', '吗', '啊', '呀', '在', '和', '与', '或', '请', '帮',
  '我', '你', '他', '她', '它', '这个', '那个', '什么', '怎么', '怎样', '如何',
  '为什么', '为啥', '哪', '哪个', '哪些', '请问', '麻烦', '关于', '还是', '以及',
  '就是', '可以', '应该', '需要', '看看', '一下', '一些',
  'the', 'a', 'an', 'of', 'to', 'in', 'on', 'for', 'and', 'or', 'is', 'are',
  'was', 'were', 'be', 'what', 'how', 'why', 'when', 'where', 'which', 'who',
  'that', 'this', 'it', 'its', 'please',
]);

// Per content word: the token grams of that word plus grams of its synonyms,
// so a doc answering 止损 with stop_loss still counts as hitting the word.
function _coverageWordTokens(run) {
  const tokens = _tokenize(run);
  const set = new Set(tokens);
  for (const t of tokens) {
    const syns = _SYNONYMS[t];
    if (syns) {
      for (const s of syns) {
        for (const st of _tokenize(s)) {
          set.add(st);
        }
      }
    }
  }
  return set;
}

// null ⇒ rule not applicable (gate off, or fewer than 2 content words — a
// single-word query has nothing to be "keyword-only" about).
function _coverageWords(query = '') {
  if (!_termCoverageEnabled()) {
    return null;
  }
  const runs = (String(query || '')
    .toLowerCase()
    .match(/[\u4e00-\u9fff]+|[a-z0-9_]+/g) || []).filter((run) => !_CONTENT_STOPWORDS.has(run));
  if (runs.length < 2) {
    return null;
  }
  return runs.map(_coverageWordTokens);
}

function _coverageHits(wordTokenSets, docTokens) {
  let hits = 0;
  for (const set of wordTokenSets) {
    for (const token of set) {
      if (docTokens.has(token)) {
        hits += 1;
        break;
      }
    }
  }
  return hits;
}

// coverage = matched content words / total content words. The hit test reuses
// the same token-gram semantics the lexical scorer rewards, so coverage asks
// whether that rewarded matching actually spans several query words rather
// than one. <0.5: the candidate misses over half the query's facets —
// keyword-only overlap, drop it. <1 (typically a 2-word query hitting one
// word): demote, don't drop — it may still be the only recall available, and
// ZCode's rule is "avoid", not "forbid".
function _coverageAdjust(covWords, docTokens, score) {
  const coverage = _coverageHits(covWords, docTokens) / covWords.length;
  if (coverage < TERM_COVERAGE_DROP) {
    return null;
  }
  return coverage < 1 ? score * TERM_COVERAGE_DEMOTE : score;
}

function _overlapScore(queryTokens = [], text = '', expandedTokens = null, docTokens = null) {
  if (!queryTokens.length) {
    return 0;
  }
  if (!docTokens) {
    docTokens = new Set(_tokenize(text));
  }
  if (!docTokens.size) {
    return 0;
  }

  // Direct token overlap
  let directHit = 0;
  for (const token of queryTokens) {
    if (docTokens.has(token)) {
      directHit += 1;
    }
  }
  const directScore = directHit / queryTokens.length;

  // Synonym expansion hits (lower weight)
  let synScore = 0;
  if (expandedTokens && expandedTokens.length > queryTokens.length) {
    let synHit = 0;
    for (const token of expandedTokens) {
      if (!queryTokens.includes(token) && docTokens.has(token)) {
        synHit++;
      }
    }
    const synTotal = expandedTokens.length - queryTokens.length;
    synScore = synTotal > 0 ? (synHit / synTotal) * 0.3 : 0;
  }

  // Partial/fuzzy match: check if any doc token starts with a query token or vice versa
  let partialHit = 0;
  if (directHit < queryTokens.length) {
    for (const qt of queryTokens) {
      if (qt.length < 2) {
        continue;
      }
      for (const dt of docTokens) {
        if (dt !== qt && (dt.startsWith(qt) || qt.startsWith(dt)) && dt.length >= 2) {
          partialHit += 0.5;
          break;
        }
      }
    }
  }
  const partialScore = queryTokens.length > 0 ? (partialHit / queryTokens.length) * 0.15 : 0;

  return Math.min(1, directScore + synScore + partialScore);
}

function _keywordScore(query = '', keywords = []) {
  const q = String(query || '').toLowerCase();
  if (!q || !Array.isArray(keywords) || keywords.length === 0) {
    return 0;
  }
  let hits = 0;
  let partialHits = 0;
  for (const kw of keywords) {
    const k = String(kw || '')
      .toLowerCase()
      .trim();
    if (!k) {
      continue;
    }
    if (q.includes(k) || k.includes(q)) {
      hits += 1;
    } else {
      // Partial keyword match: shared prefix >= 2 chars
      const minLen = Math.min(q.length, k.length);
      if (minLen >= 2) {
        let shared = 0;
        for (let i = 0; i < minLen; i++) {
          if (q[i] === k[i]) {
            shared++;
          } else {
            break;
          }
        }
        if (shared >= 2) {
          partialHits += shared / Math.max(q.length, k.length);
        }
      }
    }
  }
  const base = Math.min(4, keywords.length) || 1;
  return Math.min(1, (hits + partialHits * 0.4) / base);
}

function _knowledgeCandidates(query = '', limit = DEFAULT_KNOWLEDGE_TOPK) {
  const qTokens = _tokenize(query);
  const expandedTokens = _expandWithSynonyms(qTokens);
  const covWords = _coverageWords(query);
  let raw = [];

  try {
    const knowledge = _getKnowledgeTeachingService();
    if (typeof knowledge?.searchKnowledge === 'function') {
      raw = knowledge.searchKnowledge(query) || [];
    }
  } catch {
    raw = [];
  }

  const scored = raw.map((entry) => {
    const title = String(entry.title || '').trim();
    const content = String(entry.content || '').trim();
    const keywords = Array.isArray(entry.keywords) ? entry.keywords : [];
    const textForScore = `${title} ${content} ${keywords.join(' ')}`;
    // Low-level fix: compute doc tokens once and reuse for overlap + coverage,
    // instead of tokenizing the same text twice.
    const docTokenSet = new Set(_tokenize(textForScore));
    const overlap = _overlapScore(qTokens, textForScore, expandedTokens, docTokenSet);
    const kw = _keywordScore(query, keywords);
    const titleBoost = title && (title.includes(query) || query.includes(title)) ? 0.18 : 0;
    const sourceBoost = String(entry.source || '').toLowerCase() === 'learned' ? 0.04 : 0;
    // Query coverage: what fraction of query tokens are covered by this doc
    let covered = 0;
    for (const t of qTokens) {
      if (docTokenSet.has(t)) {
        covered++;
      }
    }
    const coverageBoost = qTokens.length > 0 ? (covered / qTokens.length) * 0.06 : 0;
    let score = overlap * 0.55 + kw * 0.2 + titleBoost + sourceBoost + coverageBoost;
    if (covWords) {
      const adjusted = _coverageAdjust(covWords, docTokenSet, score);
      if (adjusted === null) {
        return null;
      }
      score = adjusted;
    }
    return {
      kind: 'knowledge',
      source: String(entry.source || 'builtin'),
      category: String(entry.category || '').trim(),
      level: String(entry.level || '').trim(),
      title,
      content,
      keywords,
      // T-031: only learned entries carry a recording time; builtin stays null
      // and gets no point-in-time marker.
      learnedAt: entry.learnedAt || null,
      score,
    };
  });

  return scored
    .filter((item) => item && item.score > 0.06 && item.content)
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.max(1, limit));
}

function _sessionCandidates(query = '', limit = DEFAULT_SESSION_TOPK) {
  const qTokens = _tokenize(query);
  const expandedTokens = _expandWithSynonyms(qTokens);
  const covWords = _coverageWords(query);
  try {
    const index = _getSessionSearchIndex();
    if (typeof index?.init === 'function') {
      index.init();
    }
    if (typeof index?.isAvailable === 'function' && !index.isAvailable()) {
      return [];
    }
    if (typeof index?.searchMessages !== 'function') {
      return [];
    }

    const fetchLimit = Math.max(8, limit * 4);
    const rows = index.searchMessages(query, { limit: fetchLimit }) || [];
    return rows
      .map((row) => {
        const content = String(row.content || '').trim();
        // Low-level fix: compute doc tokens once and reuse for overlap + coverage.
        const docTokenSet = new Set(_tokenize(content));
        const overlap = _overlapScore(qTokens, content, expandedTokens, docTokenSet);
        const rank = Number(row.rank);
        const bm25 = Number.isFinite(rank) ? 1 / (1 + Math.abs(rank)) : 0;
        const ageMs = Math.max(0, Date.now() - Number(row.timestamp || Date.now()));
        const ageDays = ageMs / (24 * 60 * 60 * 1000);
        const recency = Math.max(0, 1 - ageDays / 45);
        let score = overlap * 0.52 + bm25 * 0.3 + recency * 0.18;
        if (covWords) {
          // Doc tokens built only when the rule fires — gate-off pays nothing.
          const adjusted = _coverageAdjust(covWords, docTokenSet, score);
          if (adjusted === null) {
            return null;
          }
          score = adjusted;
        }
        return {
          kind: 'session',
          source: 'session_index',
          sessionId: String(row.sessionId || '').trim(),
          title: String(row.title || '').trim(),
          role: String(row.role || '').trim(),
          content,
          timestamp: Number(row.timestamp || 0),
          score,
        };
      })
      .filter((item) => item && item.score > 0.07 && item.content)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.max(1, limit));
  } catch {
    return [];
  }
}

// ── Embedding hybrid rerank (P0-1) ──
// Recipe kept identical to learningRetrieval.buildContext Stage 2: lexical score is
// only a floor, the vector only reorders. Any failure returns null and the caller
// keeps the lexical order byte-for-byte.
function _candidateText(item, snippetChars) {
  const head =
    item.kind === 'knowledge'
      ? `${item.title} ${item.content} ${(item.keywords || []).join(' ')}`
      : `${item.title} ${item.content}`;
  return _normalizeSpace(head).slice(0, snippetChars);
}

/**
 * @param {string} query
 * @param {Array<object>} candidates already deduped and sorted by lexical score, never empty
 * @returns {Promise<Array<object>|null>} the same candidate objects, reordered; null on failure
 */
async function _rerankWithEmbeddings(query, candidates) {
  // Low-level fix: compute snippet chars once instead of per-candidate.
  const snippetChars = _embedSnippetChars();
  const texts = [query, ...candidates.map((c) => _candidateText(c, snippetChars))];
  let vecs = null;
  try {
    vecs = await embeddingClient.embedTexts(texts);
  } catch {
    return null;
  }
  const cap = embeddingClient.maxTexts();
  if (!vecs || vecs.length !== Math.min(texts.length, cap) || vecs.length < 2) {
    return null;
  }
  const queryVec = vecs[0];
  const maxLex = Math.max(...candidates.map((c) => c.score)) || 1;
  const blended = candidates.slice(0, vecs.length - 1).map((c, i) => ({
    item: c,
    score: 0.4 * (c.score / maxLex) + 0.6 * embeddingClient.cosine(queryVec, vecs[i + 1]),
  }));
  // Candidates beyond the embedding cap keep their lexical score, scaled below the
  // blended band — the candidate count is never narrowed, nothing silently disappears.
  for (const c of candidates.slice(vecs.length - 1)) {
    blended.push({ item: c, score: (c.score / maxLex) * 0.4 });
  }
  blended.sort((a, b) => b.score - a.score);
  return blended.map((x) => x.item);
}

function _dedupeCandidates(candidates = []) {
  const seen = new Set();
  const out = [];
  for (const item of candidates) {
    const key = `${item.kind}|${String(item.title || '').slice(0, 80)}|${String(item.content || '').slice(0, 140)}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(item);
  }
  return out;
}

// ── T-031: point-in-time markers ──
// Everything retrieved here is an observation from some past moment, not live
// state (ZCode labels recalled memories the same way). Mark entries only when
// their age is determinable: session messages carry a timestamp, learned
// knowledge carries learnedAt. Builtin knowledge has no time field at all and
// unparseable timestamps are ignored — never fabricate an age.
const _POINT_IN_TIME_TAG = ' [point-in-time|非实时状态]';
const _POINT_IN_TIME_TAIL = '带 point-in-time 标的条目是历史观察，可能与当前状态不符。';

function _entryAgeMs(item) {
  let ts = 0;
  if (item.kind === 'session') {
    ts = Number(item.timestamp || 0);
  } else if (item.kind === 'knowledge') {
    // lastAccessedAt is bumped on every search, so it cannot stand for when
    // the entry was recorded — learnedAt is the recording time.
    const learned = item.learnedAt ? new Date(item.learnedAt).getTime() : NaN;
    if (Number.isFinite(learned)) {
      ts = learned;
    }
  }
  if (!Number.isFinite(ts) || ts <= 0) {
    return null;
  }
  return Math.max(0, Date.now() - ts);
}

function _formatContext(candidates = [], maxChars = DEFAULT_MAX_CONTEXT_CHARS) {
  const staleness = _stalenessNoteEnabled();
  const lines = ['以下是检索增强上下文（RAG），仅在与当前问题相关时使用：'];
  let marked = 0;

  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    const index = i + 1;
    const tag = staleness && _entryAgeMs(item) !== null ? _POINT_IN_TIME_TAG : '';
    if (tag) {
      marked += 1;
    }
    if (item.kind === 'knowledge') {
      const sourceTag = item.source === 'learned' ? '学习知识' : '内置知识';
      const category = item.category || '通用';
      const level = item.level || 'unknown';
      lines.push(`${index}. [${sourceTag}|${category}|${level}]${tag} ${item.title || '无标题'}`);
      lines.push(`   ${_truncate(item.content, 220)}`);
    } else {
      const title = item.title || item.sessionId || 'untitled';
      lines.push(`${index}. [历史会话|${title}]${tag}`);
      lines.push(`   ${_truncate(item.content, 220)}`);
    }
  }

  lines.push('若上述上下文与当前问题冲突或信息不足，请明确说明不确定性并以当前问题为准。');
  if (marked > 0) {
    lines.push(_POINT_IN_TIME_TAIL);
  }

  let text = lines.join('\n');
  if (text.length > maxChars) {
    text = `${text.slice(0, Math.max(0, maxChars - 4))}\n...`;
  }
  return text;
}

function _cacheGet(key, ttlMs) {
  const hit = _cache.get(key);
  if (!hit) {
    return null;
  }
  if (Date.now() - hit.at > ttlMs) {
    _cache.delete(key);
    return null;
  }
  return hit.value;
}

function _cacheSet(key, value) {
  _cache.set(key, { at: Date.now(), value });
  if (_cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = _cache.keys().next().value;
    if (oldestKey) {
      _cache.delete(oldestKey);
    }
  }
}

// ── T-032: session-level injected-character budget ──
// Cumulative context chars actually injected, keyed by options.sessionId;
// callers without one share the process-wide bucket and meta says so. Refusal
// is all-or-nothing: once a bucket reaches the limit, later retrievals degrade
// to used:false — the injection that crossed the limit already went out whole,
// nothing is ever cut to half a context.
const _sessionBudgetUsed = new Map();

function _budgetBucket(options = {}) {
  const sid = String(options.sessionId || '').trim();
  return sid || PROCESS_BUDGET_KEY;
}

function _sessionBudgetState(options) {
  if (!_sessionBudgetEnabled()) {
    return null;
  }
  const bucket = _budgetBucket(options);
  return {
    bucket,
    limit: _sessionCharBudget(),
    used: _sessionBudgetUsed.get(bucket) || 0,
  };
}

// Cache hits count too — the cached context still lands in the prompt. Gate-off
// callers get no budget meta fields at all, so their results stay byte-shape
// identical to before.
function _countInjection(budget, context, meta) {
  if (!budget || !context) {
    return;
  }
  const used = (_sessionBudgetUsed.get(budget.bucket) || 0) + context.length;
  _sessionBudgetUsed.set(budget.bucket, used);
  meta.sessionBudgetBucket = budget.bucket;
  meta.sessionBudgetUsed = used;
}

// Test / session-boundary hook: with an id clears that bucket, without clears all.
function _resetSessionBudget(sessionId) {
  if (sessionId === undefined || sessionId === null) {
    _sessionBudgetUsed.clear();
    return;
  }
  _sessionBudgetUsed.delete(String(sessionId).trim() || PROCESS_BUDGET_KEY);
}

/**
 * Build retrieval context for one user query.
 *
 * @param {string} query
 * @param {object} [options]
 * @param {boolean} [options.isFollowUp=false]
 * @returns {Promise<{ used:boolean, context:string, meta:object }>}
 */
async function buildRetrievalContext(query = '', options = {}) {
  const cleanQuery = String(query || '').trim();
  if (!_shouldRetrieve(cleanQuery, options)) {
    return {
      used: false,
      context: '',
      meta: {
        reason: 'skipped',
        selectedCount: 0,
        knowledgeHits: 0,
        sessionHits: 0,
        cacheHit: false,
      },
    };
  }

  const knowledgeTopK = _envInt(process.env.KHY_RAG_KNOWLEDGE_TOPK, DEFAULT_KNOWLEDGE_TOPK, 1, 12);
  const sessionTopK = _envInt(process.env.KHY_RAG_SESSION_TOPK, DEFAULT_SESSION_TOPK, 1, 10);
  const totalTopK = _envInt(process.env.KHY_RAG_TOPK, DEFAULT_TOTAL_TOPK, 1, 16);
  const maxChars = _envInt(
    process.env.KHY_RAG_MAX_CONTEXT_CHARS,
    DEFAULT_MAX_CONTEXT_CHARS,
    400,
    12_000
  );
  const ttlMs = _envInt(process.env.KHY_RAG_CACHE_TTL_MS, DEFAULT_CACHE_TTL_MS, 2_000, 10 * 60_000);

  // T-032: refuse before touching cache or retrieval — an exhausted session
  // gets nothing injected, so a cached match must not bypass the budget.
  const budget = _sessionBudgetState(options);
  if (budget && budget.used >= budget.limit) {
    return {
      used: false,
      context: '',
      meta: {
        reason: 'session_budget_exhausted',
        selectedCount: 0,
        knowledgeHits: 0,
        sessionHits: 0,
        cacheHit: false,
        sessionBudgetBucket: budget.bucket,
        sessionBudgetUsed: budget.used,
        sessionBudgetLimit: budget.limit,
      },
    };
  }

  // Gates are read per call, so they join the cache key (same pattern as the
  // embed/lex suffix): toggling one mid-process must not serve a result that
  // was formatted under another gate state.
  const _embeddingOn = _embeddingEnabled();
  const cacheKey = `${cleanQuery}::${knowledgeTopK}:${sessionTopK}:${totalTopK}:${maxChars}:${_embeddingOn ? 'embed' : 'lex'}:g${_termCoverageEnabled() ? 1 : 0}${_stalenessNoteEnabled() ? 1 : 0}${_sessionBudgetEnabled() ? 1 : 0}`;

  const cached = _cacheGet(cacheKey, ttlMs);
  if (cached) {
    const meta = { ...(cached.meta || {}), cacheHit: true };
    if (budget) {
      _countInjection(budget, cached.context, meta);
    } else {
      // Cached under gate-on, hit under gate-off: strip the budget fields so
      // the gate-off shape stays byte-identical to the pre-change meta.
      delete meta.sessionBudgetBucket;
      delete meta.sessionBudgetUsed;
    }
    return {
      ...cached,
      meta,
    };
  }

  const knowledge = _knowledgeCandidates(cleanQuery, knowledgeTopK);
  const sessions = _sessionCandidates(cleanQuery, sessionTopK);
  const lexicalOrder = _dedupeCandidates([...knowledge, ...sessions]).sort((a, b) => b.score - a.score);

  // Gate off or endpoint unavailable ⇒ ordered IS lexicalOrder, so the output stays
  // byte-identical to before this change.
  let ordered = lexicalOrder;
  let vectorRerank = false;
  if (_embeddingOn && lexicalOrder.length >= 2) {
    const reranked = await _rerankWithEmbeddings(cleanQuery, lexicalOrder);
    if (reranked && reranked.length === lexicalOrder.length) {
      ordered = reranked;
      vectorRerank = true;
    }
  }

  const merged = ordered.slice(0, totalTopK);

  if (merged.length === 0) {
    const miss = {
      used: false,
      context: '',
      meta: {
        reason: 'no_match',
        selectedCount: 0,
        knowledgeHits: 0,
        sessionHits: 0,
        cacheHit: false,
      },
    };
    _cacheSet(cacheKey, miss);
    return miss;
  }

  const context = _formatContext(merged, maxChars);
  const result = {
    used: !!context,
    context,
    meta: {
      reason: 'matched',
      selectedCount: merged.length,
      knowledgeHits: knowledge.length,
      sessionHits: sessions.length,
      cacheHit: false,
      contextChars: context.length,
    },
  };
  // Only recorded when the rerank actually ran — otherwise meta stays byte-identical
  // to before this change (F4 degrade contract).
  if (vectorRerank) {
    result.meta.vectorRerank = true;
  }
  // T-032: count before caching so the stored copy already reflects this
  // injection; cache hits re-count on the way out (no-op when gate off).
  _countInjection(budget, result.context, result.meta);
  _cacheSet(cacheKey, result);
  return result;
}

function _resetCacheForTest() {
  _cache.clear();
}

module.exports = {
  isEnabled,
  buildRetrievalContext,
  _resetCacheForTest,
  _resetSessionBudget,
};
