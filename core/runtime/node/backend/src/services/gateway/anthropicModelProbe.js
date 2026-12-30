'use strict';

/**
 * anthropicModelProbe — Claude 通道「上游真实模型表」探测 + TTL 缓存叶子。
 *
 * 背景（T-029）：claudeAdapter 的 KNOWN_MODELS 是硬编码候选池，注释自称
 * "detected dynamically where possible" 但从无任何探测 —— 选择器因此长期展示
 * 用户订阅里不存在的「幽灵模型」（选中即 model_not_found），且缺最新一代。
 *
 * 本叶子只做一件事：GET /v1/models（anthropic-version 头由调用方随 auth 头
 * 一起传入），把上游亲口返回的 id 缓存进内存，供 claudeAdapter.listModels 在
 * 缓存命中时以 discoverySource:'probed'（已验证）呈现；探测失败 / 超时 /
 * 门控关 → 静默回退硬编码表（'builtin'，维持 [未证实·内置] 标注）。
 * 零假阳性：任何失败路径都不产出「已验证」条目，也不改写缓存。
 *
 * 时序约束（为什么探测必须 fire-and-forget）：选择器采集链对 listModels 的
 * 外层预算只有 ~4s（modelEntryCollection 的 probeTimeoutMs 默认 4000），小于
 * 探测超时 6s —— 内联 await 会把整个 claude 通道判死。所以调用方当次先回
 * 硬编码表、后台落缓存，下一次 listModels 调用才切 probed 表。
 *
 * 缓存语义：
 *   - 成功缓存 TTL 默认 10 分钟（KHY_ANTHROPIC_MODEL_PROBE_TTL_MS 可调）；
 *   - 失败负缓存 min(TTL, 60s)：探测失败不进成功缓存，但要在短窗口内记住，
 *     否则每次打开 /model 都白打一发 6s 请求；
 *   - in-flight 去重：并发触发共享同一发请求；
 *   - 有意不落盘：这是 best-effort 的 UX 增强，跨进程持久化会引入写竞争。
 */

const _FALSY = new Set(['0', 'false', 'off', 'no']);

const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MIN_TTL_MS = 10 * 1000;
const DEFAULT_TIMEOUT_MS = 6000;
const DEFAULT_MAX_PAGES = 5;
const NEGATIVE_TTL_CAP_MS = 60 * 1000;

let _successCache = null; // { at, models: [{ id, name }] }
let _failedAt = 0;
let _inflight = null; // Promise<result>
let _fetchOverride = null; // tests inject; null → nativeHttp.request

/** 门控 KHY_ANTHROPIC_MODEL_PROBE 是否启用（默认开，0/false/off/no 关）。绝不抛。 */
function isEnabled(env = process.env) {
  try {
    return require('../../utils/flagRegistry').isFlagEnabled(
      'KHY_ANTHROPIC_MODEL_PROBE',
      env || process.env
    );
  } catch {
    /* fall through to local */
  }
  try {
    const src = env || {};
    const raw = String(
      src.KHY_ANTHROPIC_MODEL_PROBE === undefined || src.KHY_ANTHROPIC_MODEL_PROBE === null
        ? 'true'
        : src.KHY_ANTHROPIC_MODEL_PROBE
    )
      .trim()
      .toLowerCase();
    return !_FALSY.has(raw);
  } catch {
    return true;
  }
}

/** 成功缓存 TTL（毫秒）。非法/缺省 → 10 分钟，下限 10s。绝不抛。 */
function ttlMs(env = process.env) {
  try {
    const parsed = parseInt(String((env || {}).KHY_ANTHROPIC_MODEL_PROBE_TTL_MS || ''), 10);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.max(MIN_TTL_MS, parsed);
    }
  } catch {
    /* fall through */
  }
  return DEFAULT_TTL_MS;
}

function _fetchFn() {
  if (_fetchOverride) {
    return _fetchOverride;
  }
  return require('../../utils/nativeHttp').request;
}

/**
 * 探测 /v1/models 并翻页拉全。IO 壳：只发请求 + 解析，不做缓存判定。
 * @param {object} opts
 * @param {string} opts.baseUrl    上游基址（调用方经 _resolveDirectBaseUrl 解析）
 * @param {object} opts.headers    完整请求头（auth + anthropic-version 由调用方组装）
 * @param {number} [opts.timeoutMs] 单页请求超时，默认 6000
 * @param {Function} [opts.fetchImpl] 注入的 fetch（测试用）
 * @param {number} [opts.maxPages] 翻页上限，默认 5
 * @returns {Promise<{ok:true, models:Array<{id:string,name:string}>}|{ok:false,error:string}>}
 */
async function probeAnthropicModels(opts = {}) {
  const fetchImpl = opts.fetchImpl || _fetchFn();
  const base = String(opts.baseUrl || '').replace(/\/+$/, '') || 'https://api.anthropic.com';
  const budget = Math.max(1000, Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS);
  const maxPages = Math.max(1, Math.min(10, Number(opts.maxPages) || DEFAULT_MAX_PAGES));
  const models = [];
  const seen = new Set();
  let after = '';
  for (let page = 0; page < maxPages; page += 1) {
    const url = `${base}/v1/models?limit=100${after ? `&starting_after=${encodeURIComponent(after)}` : ''}`;
    let resp;
    try {
      resp = await fetchImpl(url, { method: 'GET', headers: opts.headers, timeoutMs: budget });
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'network error' };
    }
    if (!resp || resp.status < 200 || resp.status >= 300) {
      return { ok: false, error: `HTTP ${resp ? resp.status : 'no response'}` };
    }
    const body = resp.data && typeof resp.data === 'object' ? resp.data : null;
    const data = body && Array.isArray(body.data) ? body.data : null;
    if (!data) {
      return { ok: false, error: 'unexpected response shape' };
    }
    for (const entry of data) {
      const id = entry && typeof entry.id === 'string' ? entry.id.trim() : '';
      if (!id || seen.has(id)) {
        continue;
      }
      seen.add(id);
      const name =
        entry && typeof entry.display_name === 'string' && entry.display_name.trim()
          ? entry.display_name.trim()
          : id;
      models.push({ id, name });
    }
    if (body.has_more !== true || typeof body.last_id !== 'string' || !body.last_id) {
      break;
    }
    after = body.last_id;
  }
  // 空列表按失败处理：空表会清空选择器，宁可回硬编码候选池
  if (models.length === 0) {
    return { ok: false, error: 'empty model list' };
  }
  return { ok: true, models };
}

/** TTL 内的有效成功缓存 → 模型数组；过期 / 无缓存 → null。绝不抛。 */
function getCachedModels(env = process.env) {
  try {
    if (_successCache && Date.now() - _successCache.at <= ttlMs(env)) {
      return _successCache.models;
    }
  } catch {
    /* fall through */
  }
  return null;
}

/** 当前 in-flight 探测（测试用来等后台探测落地）；无 → null。 */
function currentProbe() {
  return _inflight;
}

/**
 * 门控 + 缓存判定 + in-flight 去重 + 落缓存的完整探测入口。
 * @param {object} spec  { baseUrl, headers, timeoutMs? } — 无凭据时传 null
 * @param {object} [env]
 * @returns {Promise<{ok:boolean, models?:Array, error?:string, cached?:boolean, skipped?:boolean}>}
 */
async function probeAndCache(spec, env = process.env) {
  try {
    if (!isEnabled(env)) {
      return { ok: false, skipped: true, error: 'gate off' };
    }
    if (!spec || !spec.baseUrl || !spec.headers) {
      return { ok: false, skipped: true, error: 'no credential spec' };
    }
    if (_inflight) {
      return _inflight;
    }
    if (_successCache && Date.now() - _successCache.at <= ttlMs(env)) {
      return { ok: true, models: _successCache.models, cached: true };
    }
    if (_failedAt && Date.now() - _failedAt <= Math.min(ttlMs(env), NEGATIVE_TTL_CAP_MS)) {
      return { ok: false, error: 'recently failed', cached: true };
    }
    const task = probeAnthropicModels(spec)
      .then((result) => {
        _inflight = null;
        if (result && result.ok) {
          _successCache = { at: Date.now(), models: result.models };
          _failedAt = 0;
        } else {
          _failedAt = Date.now();
        }
        return result;
      })
      .catch((err) => {
        _inflight = null;
        _failedAt = Date.now();
        return { ok: false, error: (err && err.message) || String(err) };
      });
    _inflight = task;
    return task;
  } catch (err) {
    return { ok: false, error: (err && err.message) || String(err) };
  }
}

function resetForTest() {
  _successCache = null;
  _failedAt = 0;
  _inflight = null;
  _fetchOverride = null;
}

/** 仅测试：把成功缓存回拨到 TTL 之外（仿 claudeAdapter.expireBetaOptOut 惯例）。 */
function expireCacheForTest() {
  if (_successCache) {
    _successCache.at -= ttlMs() + 1;
  }
}

/** 仅测试注入 fetch 实现（绕开真实网络）。 */
function setFetchImplForTest(fn) {
  _fetchOverride = typeof fn === 'function' ? fn : null;
}

module.exports = {
  isEnabled,
  ttlMs,
  probeAnthropicModels,
  getCachedModels,
  currentProbe,
  probeAndCache,
  resetForTest,
  expireCacheForTest,
  setFetchImplForTest,
};
