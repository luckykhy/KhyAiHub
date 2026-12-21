/**
 * API Adapter — thin wrapper around the existing MultiFreeService
 * to expose a unified interface for the gateway.
 */
const { buildTimeoutAbortSignal } = require('../../fetchTimeout');
const urlSafety = require('../../urlSafety');
const { createAdapterRuntimeDiagnosticsStore } = require('../runtimeDiagnosticsStore');
const { probeUpstreamModels, buildProxyDispatcher } = require('../upstreamModelProbe');
const { createRequestContext } = require('../../familyRequestContext');
const { allowsModel, allowsProvider } = require('../familyCandidatePolicy');

const DEFAULT_API_TIMEOUT_MS = 120_000; // 2 minutes default
// 池模型清单发现单次远端探针时限：upstreamModelProbe 默认 5s，api.commandcode.ai
// 在慢网/并发下会整份 /v1/models 超时 → 退回只有 3 条静态清单，用户选过的模型
// 消失。放宽到 10s（仍受 modelEntryCollection 的 API_MODEL_LIST_TIMEOUT_MS 兜底）。
const API_POOL_MODELS_PROBE_TIMEOUT_MS = Math.max(
  1000,
  parseInt(process.env.KHY_API_POOL_MODELS_PROBE_TIMEOUT_MS || '10000', 10) || 10000
);
let _service = null;
const _runtimeDiagnosticsStore = createAdapterRuntimeDiagnosticsStore('api');
let _runtimeDiagnostics = _runtimeDiagnosticsStore.createEmptyDiagnostic();
const SERVICE_PROVIDER_KEYS = new Set([
  'google',
  'groq',
  'openrouter',
  'openai',
  'anthropic',
  'trae',
  'zhipu',
  'xunfei',
  'baidu',
  'alibaba',
  'huggingface',
]);
const DEFAULT_POOL_PROVIDER_ALIASES = Object.freeze({
  openai: 'openai',
  gpt: 'openai',
  anthropic: 'anthropic',
  claude: 'anthropic',
  trae: 'trae',
  deepseek: 'deepseek',
  qwen: 'qwen',
  alibaba: 'qwen',
  dashscope: 'qwen',
  glm: 'glm',
  zhipu: 'glm',
  doubao: 'doubao',
  wenxin: 'wenxin',
  baidu: 'wenxin',
  relay: 'relay',
  sensenova: 'sensenova',
  stepfun: 'stepfun',
});
const DEFAULT_POOL_TO_SERVICE_PROVIDER = Object.freeze({
  openai: 'openai',
  anthropic: 'anthropic',
  trae: 'trae',
  deepseek: 'openai',
  qwen: 'alibaba',
  glm: 'zhipu',
  doubao: 'openai',
  wenxin: 'baidu',
  relay: 'openai',
  sensenova: 'openai',
  agnes: 'openai',
  stepfun: 'openai',
});
const DEFAULT_POOL_DEFAULT_MODEL_MAP = Object.freeze({
  deepseek: 'deepseek-chat',
  doubao: 'doubao-pro-32k',
  qwen: 'qwen-plus',
  glm: 'glm-4-plus',
  wenxin: 'ERNIE-Bot',
  anthropic: 'claude-sonnet-4-6',
  openai: 'gpt-4o-mini',
  trae: 'gpt-4o',
  relay: 'gpt-4o-mini',
  sensenova: 'deepseek-v4-flash',
  agnes: 'agnes-2.0-flash',
  stepfun: 'step-3.7-flash',
});

const parseJsonMap = require('../../../utils/parseJsonObjectMap');

function getPoolAliasMap() {
  const extra = parseJsonMap(process.env.GATEWAY_API_POOL_PROVIDER_ALIAS_MAP || '');
  const merged = { ...DEFAULT_POOL_PROVIDER_ALIASES };
  for (const [k, v] of Object.entries(extra)) {
    const key = String(k || '')
      .trim()
      .toLowerCase();
    const value = String(v || '')
      .trim()
      .toLowerCase();
    if (!key || !value) {
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

function getPoolServiceMap() {
  const extra = parseJsonMap(process.env.GATEWAY_API_POOL_SERVICE_MAP || '');
  const merged = { ...DEFAULT_POOL_TO_SERVICE_PROVIDER };
  for (const [k, v] of Object.entries(extra)) {
    const key = String(k || '')
      .trim()
      .toLowerCase();
    const value = String(v || '')
      .trim()
      .toLowerCase();
    if (!key || !value) {
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

function getPoolDefaultModelMap() {
  const extra = parseJsonMap(process.env.GATEWAY_API_POOL_DEFAULT_MODEL_MAP || '');
  const merged = { ...DEFAULT_POOL_DEFAULT_MODEL_MAP };
  // 零硬编码：已登记 provider（custom_providers.json）声明的 defaultModel 优先于静态表，
  // env GATEWAY_API_POOL_DEFAULT_MODEL_MAP 仍为最高优先级。fail-soft：registry 不可用 → 仅用静态表。
  try {
    const registry = require('../../customProviderRegistry');
    for (const p of registry.listProviders()) {
      const key = String(p?.poolKey || '')
        .trim()
        .toLowerCase();
      const model = String(p?.defaultModel || '').trim();
      if (key && model) {
        merged[key] = model;
      }
    }
  } catch {
    /* registry unavailable → static fallback */
  }
  for (const [k, v] of Object.entries(extra)) {
    const key = String(k || '')
      .trim()
      .toLowerCase();
    const value = String(v || '').trim();
    if (!key || !value) {
      continue;
    }
    merged[key] = value;
  }
  return merged;
}

function getService() {
  if (!_service) {
    const MultiFreeService = require('../../multiFreeService');
    _service = new MultiFreeService();
  }
  return _service;
}

function getRuntimeDiagnostics(options = {}) {
  return _runtimeDiagnosticsStore.get(_runtimeDiagnostics, options);
}

function getRequestId(options = {}) {
  return String(options.requestId || options.traceId || '').trim();
}

const mapRuntimeCategory = require('../../../utils/mapRuntimeErrorCategory');

function recordRuntimeFailure(options = {}, payload = {}) {
  _runtimeDiagnostics = _runtimeDiagnosticsStore.record(
    _runtimeDiagnostics,
    {
      requestId: getRequestId(options),
      ...payload,
    },
    {
      fallbackTrigger: 'request_failed',
    }
  );
}

function recordRuntimeRecovery(options = {}, summary = '', diagnosis = '') {
  if (Number(_runtimeDiagnostics.at || 0) <= 0 || _runtimeDiagnostics.healed) {
    return;
  }
  _runtimeDiagnostics = _runtimeDiagnosticsStore.record(
    _runtimeDiagnostics,
    {
      requestId: getRequestId(options),
      healed: true,
      trigger: 'request_recovered',
      category: 'recovery',
      phase: 'response',
      summary,
      diagnosis,
      lastError: '',
    },
    {
      fallbackTrigger: 'request_recovered',
    }
  );
}

function retryAfterHeaders(headers) {
  if (!headers) return null;
  let value = null;
  if (typeof headers.get === 'function') {
    value = headers.get('retry-after');
  } else {
    const key = Object.keys(headers).find((name) => name.toLowerCase() === 'retry-after');
    if (key) value = headers[key];
  }
  return value === null || value === undefined ? null : { 'retry-after': String(value) };
}

function retryAfterHeadersFromResult(result, lastAttempt) {
  return retryAfterHeaders(result.responseHeaders || lastAttempt?.responseHeaders || null);
}

/**
 * Check if any API provider is configured and available.
 * 检查 MultiFreeService 内置 provider + apiKeyPool 自定义 provider。
 */
function detect() {
  const svc = getService();
  const providers = svc.getAvailableProviders();
  if (providers.length > 0) {
    return true;
  }

  // MultiFreeService 没有可用 provider 时，检查 apiKeyPool 中的自定义 provider
  try {
    const pool = require('../../apiKeyPool');
    pool.init();
    for (const poolKey of pool.getProviders()) {
      if (pool.hasAvailableKeys(poolKey)) {
        return true;
      }
    }
  } catch {
    /* ignore */
  }

  return false;
}

/**
 * 异步探测：对 apiKeyPool 中每个 provider 的 endpoint 做 HTTP 连通测试。
 * gateway.testAdapter('api') 优先调用此方法。
 */
async function detectAsync() {
  if (!detect()) {
    return false;
  }

  try {
    const pool = require('../../apiKeyPool');
    pool.init();
    const providers = pool.getProviders();
    if (providers.length === 0) {
      return true;
    }

    const PROBE_TIMEOUT = 5000;
    const results = await Promise.allSettled(
      providers.map(async (prov) => {
        const keys = pool.listAvailableKeys(prov);
        const endpoint = keys.length > 0 ? keys[0].endpoint : null;
        if (!endpoint) {
          return { provider: prov, ok: false, ms: 0, error: 'no endpoint' };
        }
        const t0 = Date.now();
        const url = endpoint.replace(/\/+$/, '') + '/models';
        // per-provider 代理透传：健康探测同样按 keys[0].proxy 发请求（如 Agnes 走配置代理），
        // 容错回退直连（buildProxyDispatcher 内部对空/非法 URL 均降级为直连）。
        const dispatcher = buildProxyDispatcher(keys.length > 0 ? keys[0].proxy : '', url);
        try {
          // SSRF guard: refuse private/internal endpoints before opening a socket.
          try {
            urlSafety.assertPublicHttpUrl(url);
          } catch {
            return { provider: prov, ok: false, ms: 0, error: 'blocked: private endpoint' };
          }
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT);
          const resp = await fetch(url, {
            method: 'GET',
            headers: { Authorization: 'Bearer probe' },
            signal: controller.signal,
            ...(dispatcher ? { dispatcher } : {}),
          });
          clearTimeout(timer);
          // 任何 HTTP 响应（包括 401/403）都说明 endpoint 可达
          return { provider: prov, ok: true, ms: Date.now() - t0, status: resp.status };
        } catch (err) {
          const ms = Date.now() - t0;
          const msg = String(err && err.message ? err.message : err || '').slice(0, 60);
          // AbortError = timeout
          if (err && err.name === 'AbortError') {
            return { provider: prov, ok: false, ms, error: 'timeout' };
          }
          return { provider: prov, ok: false, ms, error: msg };
        }
      })
    );

    // 缓存探测结果，供 getStatus() 显示
    _lastProbeResults = {};
    for (const r of results) {
      if (r.status === 'fulfilled' && r.value) {
        _lastProbeResults[r.value.provider] = r.value;
      }
    }
    // 2026-12-15 修复：可用性判据回到「是否配置了 provider」，**不用**一次健康探测
    // 的成败当路由闸门。旧实现返回 `some(probe.ok)`：只要 /models 探测在 5s 内全部
    // 超时/被代理拦掉，整个 api 适配器就被 aiGateway._doInit 标成 available=false，
    // 级联循环直接 `continue` 跳过它——包括池里明明可用、真实请求能成功的 Command
    // Code。实测：同一进程里 `detect()` 为 true（OpenCode Zen + cc-switch 已配置），
    // detectAsync 却 false，于是「请求 api」的钉选被跳过、落到 Claude Direct 401。
    // 探测结果仍写进 _lastProbeResults，getStatus/网关状态页照旧显示每家 +/-(ms)；
    // 真正的连通性由 testAdapter 的两步探测负责，不该在请求路由上误杀。
    return detect();
  } catch {
    return detect();
  }
}

let _lastProbeResults = null;

function parseProviderModel(rawModel) {
  const input = String(rawModel || '').trim();
  if (!input) {
    return { provider: null, model: null };
  }

  // 三段式 api:poolKey:model — 自定义 pool provider 格式
  const m3 = input.match(/^api[:/]([a-z0-9_-]+)[:/](.+)$/i);
  if (m3) {
    return {
      provider: m3[1].toLowerCase(), // poolKey 作为 provider
      model: m3[2].trim(),
      poolProvider: m3[1].toLowerCase(),
    };
  }

  // 两段式 provider:model
  const m = input.match(/^([a-z0-9_-]+)[:/](.+)$/i);
  if (m) {
    return {
      provider: m[1].toLowerCase(),
      model: m[2].trim(),
    };
  }
  return { provider: null, model: input };
}

function normalizePoolProvider(raw) {
  const normalized = String(raw || '')
    .trim()
    .toLowerCase();
  if (!normalized) {
    return null;
  }
  const aliasMap = getPoolAliasMap();
  return aliasMap[normalized] || normalized;
}

function normalizeServiceProvider(raw) {
  const normalized = String(raw || '')
    .trim()
    .toLowerCase();
  if (!normalized) {
    return null;
  }
  if (SERVICE_PROVIDER_KEYS.has(normalized)) {
    return normalized;
  }
  const poolProvider = normalizePoolProvider(normalized);
  if (!poolProvider) {
    return null;
  }
  return getPoolServiceMap()[poolProvider] || null;
}

function defaultModelForPoolProvider(poolProvider) {
  const normalized = String(poolProvider || '').toLowerCase();
  const defaults = getPoolDefaultModelMap();
  if (normalized === 'deepseek') {
    return process.env.DEEPSEEK_MODEL || defaults.deepseek;
  }
  if (normalized === 'doubao') {
    return process.env.DOUBAO_MODEL || defaults.doubao;
  }
  if (normalized === 'qwen') {
    return process.env.QWEN_MODEL || defaults.qwen;
  }
  if (normalized === 'glm') {
    return process.env.GLM_MODEL || process.env.ZHIPU_MODEL || defaults.glm;
  }
  if (normalized === 'wenxin') {
    return process.env.WENXIN_MODEL || defaults.wenxin;
  }
  if (normalized === 'anthropic') {
    return process.env.ANTHROPIC_MODEL || defaults.anthropic;
  }
  if (normalized === 'openai') {
    return process.env.OPENAI_MODEL || defaults.openai;
  }
  if (normalized === 'trae') {
    return process.env.TRAE_MODEL || defaults.trae;
  }
  if (normalized === 'relay') {
    return process.env.RELAY_API_MODEL || process.env.OPENAI_MODEL || defaults.relay;
  }
  const mapped = getPoolDefaultModelMap()[normalized];
  if (mapped) {
    return mapped;
  }
  return null;
}

function resolveProviderScope(parsed, options = {}) {
  const hintedPoolProvider = normalizePoolProvider(options.apiPoolProvider);
  const scopedProvider = normalizeServiceProvider(parsed.provider || '');
  const explicitProvider = normalizeServiceProvider(options.provider || '');
  const serviceMap = getPoolServiceMap();
  const fromPoolHint = hintedPoolProvider ? serviceMap[hintedPoolProvider] || null : null;

  const serviceProvider = scopedProvider || explicitProvider || fromPoolHint || null;
  const poolProvider =
    hintedPoolProvider ||
    normalizePoolProvider(parsed.provider || '') ||
    normalizePoolProvider(options.provider || '') ||
    null;

  return {
    serviceProvider,
    poolProvider,
  };
}

function withBaseUrl(rawEndpoint = '') {
  const endpoint = String(rawEndpoint || '').trim();
  if (!endpoint) {
    return '';
  }
  return endpoint.replace(/\/+$/, '');
}

// [T-049] 门控 KHY_API_POOL_CASCADE(默认开;显式 0/false/off/no 关)。flagRegistry
// 优先(集中真源),不可用 → 本地 CANON。绝不抛。
function _apiPoolCascadeEnabled() {
  try {
    const reg = require('../../flagRegistry');
    if (reg && typeof reg.isFlagEnabled === 'function') {
      return reg.isFlagEnabled('KHY_API_POOL_CASCADE', process.env);
    }
  } catch {
    /* 本地 CANON */
  }
  const raw = process.env.KHY_API_POOL_CASCADE;
  if (raw === undefined || raw === null) {
    return true;
  }
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

// 门控 KHY_API_POOL_STATUS_PASSTHROUGH(默认开;显式 0/false/off/no 关)。与
// _apiPoolCascadeEnabled 同款形状。缺它时 api 池是唯一不传 statusCode 的适配器,
// 于是 cliFailureEnvelope 只能靠文本正则判「有真实 HTTP 拒绝」,而上游 404 的措辞
// ("model not found")会命中 _isEnvironmentNoise 的未锚定正则 → 误报成「没装 IDE」。
function _poolStatusPassthroughOn() {
  try {
    const reg = require('../../flagRegistry');
    if (reg && typeof reg.isFlagEnabled === 'function') {
      return reg.isFlagEnabled('KHY_API_POOL_STATUS_PASSTHROUGH', process.env);
    }
  } catch {
    /* 本地 CANON */
  }
  const raw = process.env.KHY_API_POOL_STATUS_PASSTHROUGH;
  if (raw === undefined || raw === null) {
    return true;
  }
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

function buildOverriddenService(providerKey, options = {}) {
  if (!providerKey) {
    return null;
  }
  const MultiFreeService = require('../../multiFreeService');
  const svc = new MultiFreeService();
  let current = svc.providers?.[providerKey];

  // 如果目标 service provider 模板不存在（如用户没配 OPENAI_API_KEY），
  // 创建一个最小模板，保证 pool 注入的 key/endpoint 能生效
  if (!current) {
    current = {
      name: providerKey,
      apiKey: '',
      enabled: false,
      model: '',
      priority: 4,
      supportsVision: false,
    };
    svc.providers = svc.providers || {};
    svc.providers[providerKey] = current;
  }
  if (!current) {
    return null;
  }

  const next = {
    ...current,
    enabled: true,
  };
  if (String(options.apiKey || '').trim()) {
    next.apiKey = String(options.apiKey).trim();
  }
  if (String(options.apiEndpoint || '').trim()) {
    next.baseUrl = withBaseUrl(options.apiEndpoint);
  }
  // per-provider 代理地址：挂到 provider 模板上，由 multiFreeService.callOpenAI
  // 读取并为该请求注入对应代理 agent；未配置则保持直连。
  if (String(options.apiProxy || '').trim()) {
    next.proxy = String(options.apiProxy).trim();
  }

  svc.providers[providerKey] = next;
  // [T-049] 池注入请求的单 provider 隔离此前是无条件的:其余 provider 一律
  // enabled:false,把 multiFreeService 自带的请求内跨 provider 兜底(:1031 循环)
  // 折叠成单池——池 key 失败即整体失败,用户自己配的其他 key 永远接不上。
  // 门控 KHY_API_POOL_CASCADE 默认开时不再无差别关停:保留其余 provider 的本来
  // 面貌,让它们按 priority 作请求内兜底(见 multiFreeService.generateResponse 的
  // 同门改动)。门关/异常 → 逐字节回退今日的无条件关停(金帧对比见测试)。
  // 诚实边界:池 key 只注入到 providerKey 上;其余 provider 用自己配置的 key/
  // endpoint,实际应答者由 multiFreeService 如实记进 attempts/result.provider。
  // An explicit user pin must never be relaxed by this inner cascade.
  // 2026-12-15: 「显式模型」也是钉选 —— 用户选了 `opencode-zen:longcat` /
  // `commandcode:deepseek/...` 这种带 provider 前缀的模型时，池级联不得
  // 悄悄换到别的 provider/模型（实测：longcat 失败后自动切到 commandcode
  // 并作为“成功”返回，掩盖了用户所选模型不可用）。strict=true 仍是最强信号；
  // 这里只补“带 provider 前缀的模型”这一种显式意图。
  const _parsedPinModel = parseProviderModel(options.model);
  const _explicitModelPin = !!(_parsedPinModel.provider && _parsedPinModel.model);
  const requestPinned =
    options.userPinnedAdapter === true ||
    (options.preferredAdapter &&
      options.preferredAdapter !== 'auto' &&
      (options.strictPreferred === true || _explicitModelPin));
  if (!_apiPoolCascadeEnabled() || requestPinned || options.__familyRequestScope === true) {
    for (const key of Object.keys(svc.providers || {})) {
      if (key === providerKey) {
        continue;
      }
      svc.providers[key] = {
        ...svc.providers[key],
        enabled: false,
      };
    }
  }
  return svc;
}

/**
 * 对 pool 中某 provider 的当前选中 key 记一次成功/失败。
 *
 * 背景:apiAdapter 走多 provider 池(api:agnes:...),此前只在远端模型列表探测时 markSuccess,
 * chat 生成失败从不 markFailure → 失败 key 永不进 cooldown、被网关无限重试(卡死根因)。
 * 本 helper 用 pool.pick() 拿到当前 keyId(失败后 key 即进 cooldown,round-robin 副作用可控),
 * 再调 markSuccess/markFailure。pool 不可用 / 无 key → 静默跳过(非关键,绝不抛)。
 *
 * @param {string} keyId - the exact key selected for this attempt (never re-pick)
 * @param {string|null} poolKey - apiKeyPool 的 provider 名(如 'agnes'),无则跳过
 * @param {'markSuccess'|'markFailure'} action
 * @param {number} [statusCode]
 * @param {string} [errorMsg]
 * @param {object} [options]
 * @returns {void}
 */
function _poolMark(keyId, poolKey, action, statusCode, errorMsg, options = {}, responseHeaders = null) {
  if (!poolKey || !keyId) {
    return;
  }
  try {
    const pool = require('../../apiKeyPool');
    if (action === 'markSuccess' && typeof pool.markSuccess === 'function') {
      pool.markSuccess(keyId, options);
    } else if (action === 'markFailure' && typeof pool.markFailure === 'function') {
      pool.markFailure(keyId, Number(statusCode) || 0, String(errorMsg || ''), responseHeaders, options);
    }
  } catch {
    /* pool 不可用 → 跳过(非关键) */
  }
}

/**
 * 决定一次 zen 请求走「本机直连」还是「服务端代理」。见 services/zenLocalRoute.js。
 * 任何异常都回退代理（绝不因为判据本身出错就让免费渠道不可用）。
 */
function _zenRouteDecision(poolKey, resolvedModel, options = {}, poolApiKey) {
  try {
    const route = require('../../zenLocalRoute');
    if (!route || typeof route.decide !== 'function') {
      return { mode: 'proxy', reason: 'leaf-missing', model: resolvedModel };
    }
    let available = false;
    try {
      const oc = require('./opencodeAdapter');
      available = typeof oc.detect === 'function' ? !!oc.detect() : false;
    } catch {
      available = false;
    }
    return route.decide({
      poolKey,
      model: resolvedModel,
      localAvailable: available,
      hasBoundKey: Boolean(poolApiKey && String(poolApiKey).trim() !== 'public'),
      env: options.env || process.env,
    });
  } catch {
    return { mode: 'proxy', reason: 'decision-error', model: resolvedModel };
  }
}

/**
 * 把请求交回本机 opencode CLI（用它的机器码与本机 IP 发出）。
 * 返回 null 表示委派不可用或失败 → 调用方回退代理路。
 */
async function _delegateToLocalOpencode(prompt, options, decision) {
  try {
    const oc = require('./opencodeAdapter');
    const route = require('../../zenLocalRoute');
    const modelArg = route.localModelArg(decision.model);
    const res = await oc.generate(prompt, { ...options, model: modelArg });
    if (!res || typeof res !== 'object') {
      return null;
    }
    // 只在**明确失败**时回退代理；空内容也算成功（模型可能合法地返回空）。
    const failed = res.success === false || !!res.errorType || !!res.error;
    if (failed) {
      return null;
    }
    return { ...res, adapter: 'opencode', zenRoute: 'local' };
  } catch {
    return null;
  }
}

/**
 * Generate a response through cloud API providers.
 */
async function generate(prompt, rawOptions = {}) {
  const requestContext = createRequestContext(rawOptions);
  const profile = rawOptions.profile && typeof rawOptions.profile === 'object' ? rawOptions.profile : null;
  const profileId = requestContext.profileId || '';
  const poolOptions = profileId ? { profileId, keyRefs: profile && profile.keyRefs } : {};
  const options = profileId
    ? { ...rawOptions, __familyRequestScope: true, profileId }
    : rawOptions;
  // 非 auto 钉选具体模型：实际模型必须与所选一致，不做模型重映射/替换。
  const _keepPinnedModel = require('../modelIdentity').isPinnedModelRequest({
    ...options,
    preferredAdapter: options.preferredAdapter || options.adapter,
    preferredModel: options.preferredModel || options.model,
  });
  if (process.env.KHY_DEBUG_TOOLS === '1') {
    console.error(
      `[DEBUG-ADAPTER] apiAdapter.generate tools=${Array.isArray(options.tools) ? options.tools.length : 0}`
    );
  }
  const parsedRaw = parseProviderModel(options.model);
  // 显式 apiPoolProvider 已定池：裸 `vendor/model`（如 deepseek/deepseek-v4.1-flash）
  // 不能再被两段式正则把 vendor 当 provider 剥掉，否则发给上游的模型名缺了 vendor 段。
  const rawModelStr = String(options.model || '').trim();
  const parsed =
    options.apiPoolProvider &&
    parsedRaw.provider &&
    !/^api[:/]/i.test(rawModelStr) &&
    /^[a-z0-9_-]+\//i.test(rawModelStr)
      ? { provider: null, model: rawModelStr, poolProvider: null }
      : parsedRaw;
  const scope = resolveProviderScope(parsed, options);
  const timeoutMs = options.timeoutMs || DEFAULT_API_TIMEOUT_MS;
  const upstreamSignal = options.abortSignal || options.signal || null;

  // Pool provider 路由：从 apiKeyPool 取 key + endpoint 注入
  const poolKey = scope.poolProvider || parsed.poolProvider || null;
  if (poolKey && !allowsProvider(poolKey, { ...options, profile })) {
    return { success: false, content: '', provider: '', adapter: 'api', model: options.model || null,
      error: 'Profile provider not allowed', errorType: 'profile_policy_denied', attempts: [] };
  }
  if (!allowsModel(options.model, { ...options, profile })) {
    return { success: false, content: '', provider: '', adapter: 'api', model: options.model || null,
      error: 'Profile model not allowed', errorType: 'profile_policy_denied', attempts: [] };
  }
  let selectedKeyId = rawOptions.__familyKeyId || null;
  let poolApiKey = String(options.apiKey || '').trim();
  let poolEndpoint = String(options.apiEndpoint || '').trim();
  // per-provider 代理：优先取 api_keys.json 条目的 proxy，其次 custom_providers.json 元数据。
  let poolProxy = String(options.apiProxy || '').trim();
  if (poolKey && (!poolApiKey || !poolEndpoint)) {
    try {
      const pool = require('../../apiKeyPool');
      pool.init();
      const keyEntry = pool.pick(poolKey, poolOptions);
      if (keyEntry) {
        selectedKeyId = keyEntry.keyId || null;
        if (!poolApiKey && keyEntry.key) {
          poolApiKey = keyEntry.key;
        }
        if (!poolEndpoint && keyEntry.endpoint) {
          poolEndpoint = keyEntry.endpoint;
        }
        if (!poolProxy && keyEntry.proxy) {
          poolProxy = String(keyEntry.proxy).trim();
        }
      }
    } catch {
      /* ignore */
    }
  }
  if (poolKey && !poolProxy) {
    try {
      const registry = require('../../customProviderRegistry');
      const cp = registry.getProvider(poolKey);
      if (cp && cp.proxy) {
        poolProxy = String(cp.proxy).trim();
      }
    } catch {
      /* ignore — 无元数据则直连 */
    }
  }

  const effectiveServiceProvider =
    scope.serviceProvider || (poolKey ? getPoolServiceMap()[poolKey] || 'openai' : null);
  const useRequestOverride = !!(effectiveServiceProvider && (poolApiKey || poolEndpoint));
  const overrideOpts = useRequestOverride
    ? { ...options, apiKey: poolApiKey, apiEndpoint: poolEndpoint, apiProxy: poolProxy }
    : options;
  const svc = useRequestOverride
    ? buildOverriddenService(effectiveServiceProvider, overrideOpts) || getService()
    : getService();
  let resolvedModel = parsed.model || defaultModelForPoolProvider(scope.poolProvider) || null;
  // 仅 glm 池:下线智谱模型名(如 glm-4.5)重映射到有效替代,避免直发端点撞 404
  // model_not_found(fail-soft,门控 KHY_ZHIPU_FREE_MODELS)。
  if (poolKey && resolvedModel && !_keepPinnedModel) {
    try {
      const zf = require('../zhipuFreeModels');
      if (zf.isGlmPoolKey(poolKey)) {
        resolvedModel =
          zf.remapRetiredZhipuModel(resolvedModel, options.env || process.env) || resolvedModel;
      }
    } catch {
      /* fail-soft: keep resolvedModel */
    }
  }
  const resolvedProvider = effectiveServiceProvider || null;

  // ── 发送前预校验：池 ↔ 模型归属（P0，2026-12-15）────────────────────────
  // 已知坏例：`cc_switch_c_222383dba8:tierflow` 被发给 Vectide（该池只有
  // glm-5.3 / mimo-v2.6-flash / deepseek-v4.1-flash-1017），上游回 400
  // `Model is unavailable`，随后还会级联到别的 Provider 掩盖配置错误。
  // 目录来自 custom_providers.json / cc_switch.json 卡片 / 数据家 endpoint 缓存；
  // 目录为空、动态免费池（opencode-zen）或叶子异常 → 放行（fail-open）。
  // 命中不兼容：直接返回，不发起任何上游请求，并带 noCascade 阻止换 Provider。
  if (poolKey && resolvedModel) {
    try {
      const check = require('../poolModelCatalog').validatePoolModel(poolKey, resolvedModel);
      if (check.checked && check.enforced && !check.ok) {
        return {
          success: false,
          content: check.message,
          provider: 'none',
          adapter: 'api',
          model: resolvedModel,
          error: check.message,
          errorType: check.errorType || 'model_not_found',
          statusCode: 0,
          poolModelIssue: check.issue,
          poolModelCatalog: { protocol: check.protocol, sources: check.sources },
          noCascade: true,
          attempts: [
            {
              provider: 'API 云端服务',
              adapter: 'api',
              model: resolvedModel,
              success: false,
              error: check.message,
              errorType: check.errorType || 'model_not_found',
            },
          ],
        };
      }
    } catch {
      /* 校验叶子不可用 → 放行（fail-open，绝不因校验器故障阻断请求） */
    }
  }

  // ── OpenCode Zen 免费模型：本机直连优先 ────────────────────────────────
  // 上游免费层的配额**按出口 IP 计**（2026-10-24 实测：本机 IP 直连 → 429
  // FreeUsageLimitError；共享代理 IP → 403 abusive traffic）。故服务端代发时，
  // 所有用户共用一份配额 —— 一个人吃完全员 429，再全员被封。
  // 本机有 opencode CLI 时，未绑定账号 Key 的匿名请求交回本机 opencode 发出：
  // 用它自己的机器码 + 本机 IP。已绑定用户 Key 时必须走 Khy 代理，才能使用
  // key 池里的账号额度；委派本机 CLI 会绕过 Khy key 池。
  // 判据见 services/zenLocalRoute.js（纯叶子，可单测）；显式 KHY_ZEN_ROUTE=proxy
  // 可随时改回代理，KHY_ZEN_LOCAL_ROUTE 关则整体回退现状。
  const zenRoute = _zenRouteDecision(poolKey, resolvedModel, options, poolApiKey);
  if (zenRoute.mode === 'local') {
    const local = await _delegateToLocalOpencode(prompt, options, zenRoute);
    if (local) {
      return { ...local, keyId: selectedKeyId, profileId: profileId || null,
        zenRouteReason: zenRoute.reason || null };
    }
    // 本机委派失败 → 落回代理路（保持现状行为，不让免费渠道整体不可用）
  }

  // 流式生成的超时必须按「空闲」而不是「总墙钟」计：reasoning 模型在首包（thinking）
  // 之后可能持续输出几十秒，总时长轻松超过 60s。旧写法 fetchWithTimeout 把 timeoutMs
  // 当成整段请求的硬墙钟且不随分块续期 —— 小任务（prompt ≤220 字符）落在 api 通道
  // 默认 60s 时，即使模型一直在正常吐分块也会在 60s 整被硬杀，并被误报成「请求已取消」。
  // 改用可续期信号：每个真实分块 refresh() 重置时限；只有连续 timeoutMs 没有任何
  // 分块才 abort（与网关适配器 idle 看门狗同口径），外部 abortSignal 仍即时联动。
  let timeoutGuard = null;
  try {
    timeoutGuard = buildTimeoutAbortSignal({
      timeoutMs,
      signal: upstreamSignal,
      operation: 'apiAdapter.generate',
    });
    const upstreamOnChunk = typeof options.onChunk === 'function' ? options.onChunk : null;
    const result = await require('../../traceAuditService').runWithContext(
      { keyId: selectedKeyId, profileId: profileId || null },
      () => svc.generateResponse(prompt, {
        ...options,
        // 真实分块到达 → 续期；超时信号自身已 abort 时 refresh() 是空操作。
        ...(upstreamOnChunk
          ? {
              onChunk: (chunk) => {
                try {
                  if (timeoutGuard) timeoutGuard.refresh();
                } catch {
                  /* best effort */
                }
                upstreamOnChunk(chunk);
              },
            }
          : {}),
        provider: resolvedProvider,
        model: resolvedModel,
        signal: timeoutGuard ? timeoutGuard.signal : upstreamSignal,
        // 适配器身份穿线(P4/BUG-014):multiFreeService 的剥离门要按来源过滤负面裁决
        // (toolCapabilityStore.getVerdictFor),而它自己拿不到「我是哪个适配器」。
        // 在这里补上,不让身份在这一跳丢掉 —— 身份丢失正是当初把负向结论扩散成
        // 「所有模型都不支持」的机制之一。
        adapterKey: 'api',
      })
    );

    const attempts = Array.isArray(result.attempts) ? result.attempts : [];
    const lastAttempt = attempts.length > 0 ? attempts[attempts.length - 1] : null;
    let resolvedError = String(result.error || lastAttempt?.error || '').trim();
    let resolvedErrorType = String(result.errorType || lastAttempt?.errorType || '').trim();

    // Re-classify when errorType is missing or still 'unknown': multiFreeService
    // may surface an attempt-level 'unknown' that the classifier can resolve from
    // the raw message (e.g. Agnes returning "Invalid API key" → 'auth').
    if (resolvedError && (!resolvedErrorType || resolvedErrorType === 'unknown')) {
      try {
        const { classifyAdapterError } = require('./_errorClassifiers');
        const classified = classifyAdapterError({ message: resolvedError }, { statusCode: 0 });
        if (classified && classified !== 'unknown') {
          resolvedErrorType = classified;
        }
      } catch {
        /* non-critical */
      }
    }

    // HTTP 状态码。提到 if 之前是因为两处都要用:下面的 _poolMark(失败分支)与
    // return 的透传字段。此前它只声明在 else 块里,return 处不可见 —— 也正是这个
    // 「算得出却传不出」的形状,让 api 池成了唯一不透传 statusCode 的适配器。
    const statusCode = Number(lastAttempt && lastAttempt.statusCode) || 0;
    const responseHeaders = retryAfterHeadersFromResult(result, lastAttempt);
    const attributedAttempts = attempts.map((attempt) => ({
      ...attempt,
      keyId: attempt.keyId || selectedKeyId || null,
      profileId: attempt.profileId || profileId || null,
      zenRouteReason: attempt.zenRouteReason || zenRoute.reason || null,
    }));
    if (result.success) {
      recordRuntimeRecovery(
        options,
        `API request succeeded (${resolvedProvider || 'auto'} / ${result.model || resolvedModel || 'default'})`,
        `api adapter request completed via ${result.provider || resolvedProvider || 'auto'}`
      );
      const answeredProvider = String(result.provider || '').trim().toLowerCase();
      const requestedProviderName = String(
        svc.providers?.[resolvedProvider]?.name || ''
      ).trim().toLowerCase();
      const sameProvider =
        answeredProvider === resolvedProvider ||
        (!!requestedProviderName && answeredProvider === requestedProviderName);
      // Only the selected upstream can restore the original pool's health.
      if (sameProvider) _poolMark(selectedKeyId, poolKey, 'markSuccess', 0, '', poolOptions);
    } else {
      recordRuntimeFailure(options, {
        trigger: resolvedErrorType === 'timeout' ? 'request_timeout' : 'request_failed',
        category: mapRuntimeCategory(resolvedErrorType, resolvedError),
        phase: 'response',
        summary: `API request failed (${resolvedProvider || 'auto'} / ${resolvedModel || 'default'})`,
        diagnosis: resolvedError
          ? `api adapter returned a failed result via ${resolvedProvider || 'auto'}: ${resolvedError}`
          : `api adapter returned a failed result via ${resolvedProvider || 'auto'}`,
        lastError: resolvedError,
      });
      // 'no_provider' = 一把 key 都没被用上(env 无裸 key 且没解析出 pool provider)。
      // 把它记到某把 key 的 totalFailures 上是错误归因:那把 key 这一轮根本没出手,
      // 之后 `khy key list` 会显示一堆莫名失败,排障时把人引向错误方向。
      if (resolvedErrorType !== 'no_provider') {
        const answeredProvider = String(result.provider || lastAttempt?.provider || '').trim().toLowerCase();
        const requestedProviderName = String(svc.providers?.[resolvedProvider]?.name || '').trim().toLowerCase();
        if (answeredProvider === resolvedProvider || answeredProvider === requestedProviderName) {
          _poolMark(selectedKeyId, poolKey, 'markFailure', statusCode, resolvedError, poolOptions, responseHeaders);
        }
      }
    }

    return {
      success: result.success,
      content: result.content || '',
      provider: result.provider || '',
      adapter: 'api',
      model: result.model || resolvedModel || null,
      attempts: attributedAttempts,
      keyId: result.keyId || lastAttempt?.keyId || selectedKeyId || null,
      profileId: result.profileId || profileId || null,
      zenRouteReason: result.zenRouteReason || zenRoute.reason || null,
      responseHeaders,
      tokenUsage: result.tokenUsage || null,
      thinking: result.thinking || null,
      reasoning: result.reasoning || result.thinking || null,
      reasoningTokens: result.reasoningTokens || 0,
      reasoningUnreturned: !!result.reasoningUnreturned,
      error: resolvedError || undefined,
      errorType: resolvedErrorType || undefined,
      // HTTP 状态码透传(门控 KHY_API_POOL_STATUS_PASSTHROUGH,默认开)。
      // 缺它会让 cliFailureEnvelope 的 _isActionableCause 只能靠文本正则触发,而上游 404
      // 的措辞("model not found")会命中 _isEnvironmentNoise 的未锚定正则 → 真实的
      // 「模型已下线」被误判成「本机没装 IDE」,首屏 headline 指向 kiro/cursor/trae。
      // 关 → 字段不出现,下游逐字节回到今日(sc 恒 0)行为。
      ...(_poolStatusPassthroughOn() ? { statusCode } : {}),
      toolUseBlocks:
        Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0
          ? result.toolUseBlocks
          : undefined,
      // Surface the model's native finish/stop reason so the loop's stop_reason
      // trust (KHY_TRUST_STOP_REASON) works on this direct path too, not only on
      // the SSE A-class adapters. gateway aiGateway.js also folds stopReason.
      stopReason: result.stopReason || result.finishReason || null,
    };
  } catch (err) {
    const errMsg = String(err && err.message ? err.message : err || '').trim();
    recordRuntimeFailure(options, {
      trigger: /timeout/i.test(errMsg) ? 'request_timeout' : 'request_exception',
      category: mapRuntimeCategory('', errMsg),
      phase: 'request',
      summary: `API request threw before completion (${resolvedProvider || 'auto'} / ${resolvedModel || 'default'})`,
      diagnosis: `api adapter request raised an exception via ${resolvedProvider || 'auto'}: ${errMsg || 'unknown error'}`,
      lastError: errMsg,
    });
    throw err;
  } finally {
    // 超时计时器与外部 abort 监听必须显式摘掉，否则长连接结束后仍有一个
    // 悬挂的定时器（unref 只是不挡进程退出，不是清理）。
    if (timeoutGuard) {
      try {
        timeoutGuard.cleanup();
      } catch {
        /* best effort */
      }
    }
  }
}

/**
 * cc-switch 卡片池 → 卡片（显示名 / 协议 / 静态清单）。
 * `cc_switch_<id>` 与旧名 `cc-switch:<id>` 两个键都登记：落盘文件里两代命名共存
 * （见 apiKeyPool 的 `_poolProviderAliases`）。卡片库读不到就返回空表，调用方
 * 退回「池名当显示名」——不影响模型清单。
 */
function _ccSwitchCardsByPool() {
  const out = new Map();
  try {
    const store = require('../../domain/config/ccSwitch/store');
    const { cardPoolProvider, legacyCardPoolProvider } = require('../../domain/config/ccSwitch/constants');
    for (const card of store.listCards() || []) {
      if (!card || !card.id) {
        continue;
      }
      const entry = {
        name: String(card.name || '').trim() || cardPoolProvider(card.id),
        protocol: String(card.protocol || 'openai').toLowerCase(),
        models: Array.isArray(card.models) ? card.models : [],
      };
      out.set(cardPoolProvider(card.id), entry);
      out.set(legacyCardPoolProvider(card.id), entry);
    }
  } catch {
    /* 卡片库不可用 → 空表 */
  }
  return out;
}

/**
 * 被 cc_slot_protocols.json 钉住协议覆盖的池。这些池的路由名是覆盖键的一部分，
 * 合并就不该碰它们。
 */
function _slotOverriddenPools() {
  try {
    return require('../slotProtocols').listOverriddenPools();
  } catch {
    return new Set();
  }
}

/**
 * 池端点的归一张量表——只用来给「同端点池」分组，不改任何请求 URL。
 * 不是合法 http(s) 地址返回 ''：cc-switch 导入的历史池里躺着 `u` / `v` 这种端点值，
 * 拿它发请求只会抛，分组时更不能把两坨脏值当成同一家。
 */
function _poolEndpointKey(raw) {
  const s = String(raw || '').trim();
  if (!s) {
    return '';
  }
  let u;
  try {
    u = new URL(s);
  } catch {
    return '';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return '';
  }
  const pathname = u.pathname.replace(/\/+$/, '');
  return `${u.protocol}//${u.hostname.toLowerCase()}${u.port ? `:${u.port}` : ''}${pathname}`;
}

/**
 * 是不是 OpenCode Zen 的端点。免费层过滤按端点认，不按池名：zen 的协议变体池
 * （-chat / -messages / cc-switch 卡片池）端点相同、池名不同。
 */
function _isZenEndpoint(endpoint) {
  return _poolEndpointKey(endpoint) === 'https://opencode.ai/zen/v1';
}

/**
 * Command Code 官方端点（`/provider` 或 `/provider/v1`）：它的 `/models` 默认视图
 * 会漏掉 24 个 hidden 模型（其中大量是免费档），只有 `?view=client` 吐全量 136
 * 条并带 badge/pricing 元数据（2026-12-17 实测）。
 */
function _isCommandCodeEndpoint(endpoint) {
  try {
    const u = new URL(String(endpoint || '').trim());
    if (u.hostname.toLowerCase() !== 'api.commandcode.ai') return false;
    return /^\/provider(?:\/v\d+)?$/i.test(u.pathname.replace(/\/+$/, ''));
  } catch {
    return false;
  }
}

/**
 * 同端点拆档：Command Code 的免费池 / 付费池端点相同，但展示语义相反——
 * 免费池只能收 badge=free 的模型，付费池收其余模型；不能合并成一组。
 */
function _commandCodePoolTier(pp) {
  const key = String((pp && pp.poolKey) || '').toLowerCase();
  const name = String((pp && pp.name) || '');
  if (/-free$/i.test(key) || /\(free\)/i.test(name) || /免费/.test(name)) {
    return 'free';
  }
  return 'paid';
}

/** 一条模型记录是否属于 Command Code 免费档（badge 优先；旧数据回退 pricing = 0 / :free 后缀）。 */
function _isCommandCodeFreeModel(entry) {
  if (typeof entry === 'string') {
    return /(:free|-free)$/i.test(entry.trim());
  }
  const m = entry || {};
  if (String(m.badge || '').trim().toLowerCase() === 'free') {
    return true;
  }
  const price = m.pricing;
  if (
    price &&
    typeof price === 'object' &&
    Number(price.inputCost) === 0 &&
    Number(price.outputCost) === 0
  ) {
    return true;
  }
  return /(:free|-free)$/i.test(String(m.id || ''));
}

/**
 * 同端点组里挑一个池当路由名：静态清单多的优先（远端抖动时它兜得住），
 * 其次已建卡的（有名字、有 contextWindow），最后名字短的。纯排序，无副作用。
 *
 * 例外（完整性）：commandcode 与 commandcode-free 同端点、远端清单相同，但
 * 用户的语义不同——一个是付费池、一个是免费池。合并成一个池会把整组免费模型
 * 挂到付费池名下，用户看不到免费入口。这里把 -free 后缀池优先于同端点的
 * 非 free 池，保证组的主池名能反映免费来源；静态模型数再多也不越过这条。
 */
function _pickPoolForGroup(members) {
  const staticCount = (m) => (m.pp.staticModels || []).length;
  const isFreePool = (m) => /-free$/i.test(String(m.pp.poolKey || ''));
  // cc-switch 卡片池名是 `<namespace>_<cardId>`，卡片一删一建 id 就变；普通池名是
  // 用户自己起的，更稳。同等条件下让普通池当路由名。
  const isCardPool = (m) => /^(cc_switch_|cc-switch:)/i.test(String(m.pp.poolKey || ''));
  return members.slice().sort((a, b) => {
    if (isFreePool(a) !== isFreePool(b)) {
      return isFreePool(a) ? -1 : 1;
    }
    if (Boolean(a.pp.isCustom) !== Boolean(b.pp.isCustom)) {
      return a.pp.isCustom ? -1 : 1;
    }
    if (isCardPool(a) !== isCardPool(b)) {
      return isCardPool(a) ? 1 : -1;
    }
    // 池名短的先：协议/协议变体池都是「基础池名 + 修饰后缀」（opencode-zen 与
    // opencode-zen-messages），基础池才是这家对外的规范名，也是内置通道腿
    // `${provider}:${model}` 对得上的那个键。
    if (a.pp.poolKey.length !== b.pp.poolKey.length) {
      return a.pp.poolKey.length - b.pp.poolKey.length;
    }
    if (staticCount(a) !== staticCount(b)) {
      return staticCount(b) - staticCount(a);
    }
    if (a.pp.name.length !== b.pp.name.length) {
      return a.pp.name.length - b.pp.name.length;
    }
    return String(a.pp.poolKey).localeCompare(String(b.pp.poolKey));
  })[0];
}

/**
 * List available API models in provider-scoped form:
 *   openai:gpt-4o-mini
 *   anthropic:claude-sonnet-4-6
 */
async function listModels() {
  const svc = getService();
  const providers = svc.getAvailableProviders();
  const seen = new Set();
  const rows = [];

  for (const p of providers) {
    const models =
      Array.isArray(p.availableModels) && p.availableModels.length > 0
        ? p.availableModels.map((m) => m.id).filter(Boolean)
        : p.model
          ? [p.model]
          : [];

    for (const mid of models) {
      const id = `${p.key}:${mid}`;
      if (seen.has(id)) {
        continue;
      }
      seen.add(id);
      rows.push({
        id,
        name: `${p.name} / ${mid}`,
        provider: 'api',
        description: `Cloud provider: ${p.name}`,
        isDefault: mid === p.model,
        // 供应商名此前只拼进 name，`/model` 列表无从按供应商分组（[DESIGN-ARCH-167] P1）。
        // 复用既有结构化字段 upstreamProvider（_formatUpstreamTag 已消费），不新增同义字段。
        upstreamProvider: p.name,
      });
    }
  }

  // 追加 apiKeyPool 中自定义 provider 的模型（优先远端 /v1/models，回退静态列表）
  try {
    const pool = require('../../apiKeyPool');
    pool.init();
    const customRegistry = require('../../customProviderRegistry');
    const defaultModelMap = getPoolDefaultModelMap();

    // 收集需要远端发现的 provider
    const poolProviders = [];
    for (const cp of customRegistry.listProviders()) {
      if (!pool.hasAvailableKeys(cp.poolKey)) {
        continue;
      }
      poolProviders.push({
        poolKey: cp.poolKey,
        name: cp.name,
        staticModels: cp.models || [],
        // 合并分组要认协议：同一 baseUrl 上 openai 线与 anthropic 线是两条路。
        protocol: String(cp.serviceType || 'openai').toLowerCase(),
        // Optional provider-level metadata defaults ({ contextWindow, maxOutputTokens })
        // from customProviderRegistry — absent for most providers (fail-soft).
        defaults: cp.defaults && typeof cp.defaults === 'object' ? cp.defaults : null,
        isCustom: true,
      });
    }
    for (const poolKey of pool.getProviders()) {
      if (!pool.hasAvailableKeys(poolKey)) {
        continue;
      }
      if (poolProviders.some((p) => p.poolKey === poolKey)) {
        continue;
      }
      // 智谱 key 配好后自动加入免费模型:裸 poolKey `glm` 的静态集并入免费聊天/视觉模型
      // (门控 KHY_ZHIPU_FREE_MODELS,门关/非 glm/异常 → 原样返回,逐字节回退)。远端 /v1/models
      // 发现成功时下方仍优先用远端结果;仅在占位/离线回退到此静态集时让免费模型可见。
      let staticModels = defaultModelMap[poolKey] ? [defaultModelMap[poolKey]] : [];
      try {
        staticModels = require('../zhipuFreeModels').augmentGlmPoolModels(poolKey, staticModels);
      } catch {
        /* fail-soft: keep base */
      }
      poolProviders.push({ poolKey, name: poolKey, staticModels, protocol: 'openai', isCustom: false });
    }

    // cc-switch 卡片池（`cc_switch_<cardId>`，旧名 `cc-switch:<cardId>`）在
    // customProviderRegistry 里没有条目，池名就这么一路当显示名进了选择器——用户看到的
    // 「提供商」是 `cc_switch_c_0663ed3010` 这种谁也认不出的串。名字、协议、静态清单都在
    // <dataHome>/cc_switch.json 的卡片里，从那儿取；取不到就保持池名（比抛错好）。
    const cardsByPool = _ccSwitchCardsByPool();
    for (const pp of poolProviders) {
      const card = cardsByPool.get(pp.poolKey);
      if (!card) {
        continue;
      }
      pp.protocol = card.protocol;
      // 同一端点的两家可能只差协议（如 tierflow 的 openai 池与 anthropic 卡片池），
      // 名字一样就分不出来，非 openai 的一侧把协议缀在名字上。
      pp.name =
        card.protocol && card.protocol !== 'openai' ? `${card.name}（${card.protocol}）` : card.name;
      if (pp.staticModels.length === 0 && card.models.length > 0) {
        pp.staticModels = card.models.slice();
      }
    }

    // 协议是被并进哪一组的前提：同一个 baseUrl 上 openai 线与 anthropic 线是两条路，
    // 合成一组等于把其中一条的请求打到另一条协议上。
    const overriddenPools = _slotOverriddenPools();

    // 每个池只 pick 一次：下面分组、探测、兜底都复用这条记录。pick 会推进轮询游标
    // 并计一次 totalRequests，调两遍等于让两个 key 都算「用过」，轮询从此错位。
    const probed = poolProviders.map((pp) => ({ pp, picked: pool.pick(pp.poolKey) }));

    // 同端点池合并。cc-switch 导入的池与手工卡片经常指同一个 baseUrl：`commandcode`
    // 与 `commandcode-free` 都是 api.commandcode.ai/provider/v1，远端 /v1/models 吐
    // 同一份 116 条，列表里就出现两组一模一样的模型，用户无从判断该选哪个。
    // 按「归一化端点 + 协议」分组，组内只出一组行（池和 key 都保留，只是列表层面去重）。
    const endpointGroups = new Map();
    const endpointless = [];
    for (const item of probed) {
      const key = _poolEndpointKey(item.picked && item.picked.endpoint);
      if (!key) {
        endpointless.push(item);
        continue;
      }
      // 被 cc_slot_protocols.json 钉住协议覆盖的池不合并：覆盖键是
      // `api:<pool>:<model>`，并进别的组等于换掉路由名，覆盖就跟不上了。
      const pinned = overriddenPools.has(item.pp.poolKey);
      // Command Code 的免费池/付费池端点相同，但展示语义相反（免费池只收 free、
      // 付费池收其余），必须按档拆成两组，不能合并把付费模型挂进 Free 组。
      const ccTier = _isCommandCodeEndpoint(item.picked && item.picked.endpoint)
        ? _commandCodePoolTier(item.pp)
        : '';
      const groupKey = pinned
        ? `pool:${item.pp.poolKey}`
        : `${key}|${item.pp.protocol || 'openai'}${ccTier ? `|cc:${ccTier}` : ''}`;
      if (!endpointGroups.has(groupKey)) {
        endpointGroups.set(groupKey, { members: [] });
      }
      endpointGroups.get(groupKey).members.push(item);
    }
    const groups = [...endpointGroups.values()].map((g) => {
      const primary = _pickPoolForGroup(g.members);
      const ccEndpoint = _isCommandCodeEndpoint(primary.picked && primary.picked.endpoint);
      return {
        members: g.members,
        primary,
        zen: _isZenEndpoint(primary.picked && primary.picked.endpoint),
        ccTier: ccEndpoint ? _commandCodePoolTier(primary.pp) : '',
      };
    });

    // 组内按成员顺序试 key：主池探测空（端点临时 5xx、key 被限流）时换成员再试一次。
    // 这是合并的另一半好处——同端点的两把 key 互为兜底。
    //
    // 并发探同组全部成员（2026-12-17）：串行时每个超时 5s 的成员会累加，
    // 同端点组 4-5 个成员可把 listModels 拖到 20s+，采集叶的外层超时把它砍成
    // 「api 池不可用」→ 选择器只剩 CommandCode 本地 CLI 行 → 选中要走委派审批。
    // 同端点并行后最坏 ~5s（单次 upstreamModelProbe 超时），且结果仍按成员序取
    // 第一个命中的──语义不变，只把等待摊平。
    // 同 endpoint+key+proxy 的探针全列表共享：Command Code 免费/付费两档拆成两组后
    // 仍共用同一份 client 目录，只请求一次。
    const probesBySig = new Map();
    const remoteResults = await Promise.allSettled(
      groups.map(async (g) => {
        let lastFailure = '';
        // 同组内同 endpoint+key 的成员（opencode-zen 的 chat/messages/responses 变体、
        // commandcode 与 commandcode-free 共用一把 key）只探一次：并行全发既浪费配额，
        // 也可能被端点按并发请求拒掉，结果反而退回静态清单。
        const attempts = await Promise.all(
          g.members.map(async (member) => {
            const picked = member.picked;
            if (!picked || !picked.endpoint) {
              return null;
            }
            const sig = `${picked.endpoint}\u0000${picked.key || ''}\u0000${picked.proxy || ''}`;
            let pending = probesBySig.get(sig);
            if (!pending) {
              // picked.proxy 已随 pool.pick() 返回（如 Agnes 走配置代理）；透传给远端探测，
              // 否则 Agnes 模型列表探测退回直连，会被 reset。
              pending = (async () => {
                const probe = await _probePoolModels(picked.endpoint, picked.key, picked.proxy);
                // pick 不算真正的请求，回退 counter
                pool.markSuccess(picked.keyId);
                if (probe.models && probe.models.length > 0) {
                  return { models: probe.models, failure: '' };
                }
                // 失败原因留给占位行：401 是 key 废了、404 是少了 /v1、连不上是端点写错，
                // 三种要改的地方完全不同，只说「没拿到清单」等于没说。
                return { models: null, failure: _describeProbeFailure(probe) };
              })();
              probesBySig.set(sig, pending);
            }
            return pending;
          })
        );
        const hit = attempts.find((a) => a && a.models);
        if (hit) {
          return { groupKey: g.primary.pp.poolKey, models: hit.models };
        }
        const failed = attempts.find((a) => a && a.failure);
        if (failed) {
          lastFailure = failed.failure;
        }
        return { groupKey: g.primary.pp.poolKey, models: null, failure: lastFailure };
      })
    );
    const remoteModelMap = {};
    const remoteFailureMap = {};
    for (const r of remoteResults) {
      if (r.status === 'fulfilled' && r.value) {
        if (r.value.models) {
          remoteModelMap[r.value.groupKey] = r.value.models;
        }
        if (r.value.failure) {
          remoteFailureMap[r.value.groupKey] = r.value.failure;
        }
      }
    }

    // 组内成员的模型清单取并集：合并前两个池各登记过不同的静态模型（免费层常多几个），
    // 远端不吐时只能靠静态清单，谁都不能丢。每条记住来源池，contextWindow 这类
    // provider 默认值才不会串台。
    const groupPlans = groups.map((g) => {
      const primary = g.primary.pp;
      const remoteModels = remoteModelMap[primary.poolKey];
      const seenMid = new Set();
      const models = [];
      for (const member of g.members) {
        const pp = member.pp;
        let list =
          remoteModels && remoteModels.length > 0
            ? remoteModels
            : pp.staticModels.length > 0
              ? pp.staticModels
              : defaultModelMap[pp.poolKey]
                ? [defaultModelMap[pp.poolKey]]
                : [];
        // 完整列表：同端点合并组里，任一成员登记的静态模型若不在远端清单里，
        // 仍要并进列表——否则付费池的 3 个静态模型会盖掉免费池的登记模型，
        // 远端不吐时它们就从列表里彻底消失（tinsel-alpha:free 就是此形态）。
        if (
          g.members.length > 1 &&
          Array.isArray(pp.staticModels) &&
          pp.staticModels.length > 0
        ) {
          const have = new Set(
            list.map((e) => (typeof e === 'string' ? e : e && e.id)).filter(Boolean)
          );
          for (const mid of pp.staticModels) {
            if (mid && !have.has(mid)) {
              list = [...list, mid];
              have.add(mid);
            }
          }
        }
        // 智谱 glm 池:远端 /v1/models 常不完整枚举免费模型(尤其 glm-4.6v-flash 视觉模型),
        // 上面「非空则优先远端」会把静态免费集整个覆盖掉 → 免费视觉模型在列表里消失。这里对最终
        // models 再做一次并集补齐(augmentGlmPoolModels:门控 KHY_ZHIPU_FREE_MODELS、去重、fail-soft;
        // 非 glm/门关/异常 → 原样返回,逐字节回退),保证配好 glm key 后免费视觉模型稳定可见。
        try {
          list = require('../zhipuFreeModels').augmentGlmPoolModels(pp.poolKey, list);
        } catch {
          /* keep */
        }
        // OpenCode Zen: 只展示 *-free。远端 /v1/models 目录混有需付费 key 的 401 模型名,
        // 静态注册表也可能残留 —— 列表出口统一过滤,免鉴权池不出现不可用付费模型。
        // 按端点判定而不是按池名: zen 的协议变体池(-chat / -messages / cc-switch 卡片池)
        // 端点相同、名字不同, 只认 `opencode-zen` 就会把 116 条付费模型整批漏进列表。
        if (g.zen) {
          try {
            list = require('../../zenGatekeeper').filterFreeZenModels(list);
          } catch {
            /* fail-soft: keep unfiltered */
          }
        }
        // Command Code 分档过滤：client 目录每个模型都带 badge/pricing；
        // 免费池只留 free 档（23 条含 hidden 免费模型），付费池剔除 free 档。
        if (g.ccTier) {
          const keepFree = g.ccTier === 'free';
          list = list.filter((entry) =>
            keepFree ? _isCommandCodeFreeModel(entry) : !_isCommandCodeFreeModel(entry)
          );
        }
        for (const entry of list) {
          const mid = typeof entry === 'string' ? entry : entry.id;
          if (!mid || seenMid.has(mid)) {
            continue;
          }
          seenMid.add(mid);
          models.push({ entry, defaults: pp.defaults || null });
        }
      }
      // 被并进来的池名写进描述：合并只发生在列表层，`khy keys` 里它们照旧各自一行，
      // 用户点开还看得见自己的 key 落在哪。
      const absorbed = g.members.map((m) => m.pp.name).filter((n) => n !== primary.name);
      return { pp: primary, models, absorbed, zen: g.zen };
    });

    // 端点是 `u` / `v` 这类脏值的池：请求层连 URL 都拼不出来，可它在池列表里有 key，
    // 用户会以为自己配好了。给一行标灰说明端点是坏的，别静默吞掉。
    for (const item of endpointless) {
      const rawEndpoint = String((item.picked && item.picked.endpoint) || '').trim();
      const keyRow = (pool.listAvailableKeys(item.pp.poolKey) || [])[0] || {};
      const label = String(keyRow.label || '').trim();
      rows.push({
        id: `pool:${item.pp.poolKey}:__invalid_endpoint__`,
        name: `${label || item.pp.name}（端点无效）`,
        provider: 'api',
        description: rawEndpoint
          ? `端点是 "${rawEndpoint}"，不是合法的 http(s) 地址，请求发不出去`
          : '池里没有可用端点，请求发不出去',
        disabled: true,
        upstreamProvider: label || item.pp.name,
      });
    }

    for (const { pp, models, absorbed, zen } of groupPlans) {
      for (const { entry, defaults } of models) {
        const mid = typeof entry === 'string' ? entry : entry.id;
        const ctxW =
          typeof entry === 'object'
            ? entry.contextWindow || (defaults && defaults.contextWindow) || 0
            : (defaults && defaults.contextWindow) || 0;
        // Model output limit: per-model value first, then provider default (fail-soft).
        const maxOut =
          typeof entry === 'object'
            ? entry.maxOutputTokens || (defaults && defaults.maxOutputTokens) || 0
            : (defaults && defaults.maxOutputTokens) || 0;
        const id = `api:${pp.poolKey}:${mid}`;
        if (seen.has(id)) {
          continue;
        }
        seen.add(id);
        // Zen 免费模型行:「免费层无 SLA」应当在选中前可见(1.3 剩余面);账本样本足时
        // 再追加近期稳定度打标(P3.1),让用户在选中之前就知道哪个免费模型抖。
        // 门关/异常 → 只剩 SLA 短标记,打标失败不影响列表。
        let _desc = `Pool provider: ${pp.name}`;
        if (zen) {
          _desc = `${_desc} · 免费层无 SLA`;
          try {
            const st = require('../../zenModelStability').classify(mid);
            if (st) {
              _desc = `${_desc} · ${st.label}`;
            }
          } catch {
            /* fail-soft: 无打标不影响列表 */
          }
        }
        // 同端点被并进来的池名列在这里：列表只出一组，但用户还看得见
        // 「(Free) 那池的模型也在这组里」。
        if (absorbed.length > 0) {
          _desc = `${_desc} · 同端点合并 ${absorbed.join(' / ')}`;
        }
        rows.push({
          id,
          name: `${pp.name} / ${mid}`,
          provider: 'api',
          description: _desc,
          isDefault: mid === (defaultModelMap[pp.poolKey] || ''),
          upstreamProvider: pp.name,
          ...(ctxW > 0 ? { contextWindow: ctxW } : {}),
          ...(maxOut > 0 ? { maxOutputTokens: maxOut } : {}),
        });
      }
      if (models.length === 0) {
        // 有 key 却一个模型都拿不到：端点不吐 /v1/models，又没登记卡片给静态清单。
        // 静默跳过会让这家在提供商列表里彻底消失（cc-switch 导入的池全中此招），
        // 用户只看到「我明明配了凭据却找不到」。留一行禁用占位，把缺失本身显示出来。
        // id 不用三段式 api:<pool>:<model>，免得被当成可路由模型发出去。
        const keyRow = (pool.listAvailableKeys(pp.poolKey) || [])[0] || {};
        const label = String(keyRow.label || '').trim();
        const failure = remoteFailureMap[pp.poolKey] || '';
        rows.push({
          id: `pool:${pp.poolKey}:__no_models__`,
          name: `${label || pp.name}（无模型清单）`,
          provider: 'api',
          description: `密钥池有 key，但 ${String(keyRow.endpoint || '该端点')} 没给出模型列表，也没有登记卡片提供静态清单${failure ? `（${failure}）` : ''}`,
          disabled: true,
          upstreamProvider: label || pp.name,
        });
      }
    }
  } catch {
    /* ignore */
  }

  // 同一 (provider, model) 在两条采集腿里各出一行：MultiFreeService 的内置 provider
  // 走两段 `${provider}:${model}`，apiKeyPool/customProviderRegistry 走三段
  // `api:${poolKey}:${model}`（如 opencode-zen 免费层永远两腿都在）。两者经
  // parseProviderModel 解析到同一条路由，列表里却出现两份，选中哪份都只是重复。
  // 保留三段行：它带 contextWindow / maxOutputTokens / 免费层稳定性标注；只删
  // 与之同尾的两段行，单腿存在的模型不受影响。
  const canonicalPoolModels = new Set();
  for (const row of rows) {
    const m = /^api:([a-z0-9_-]+):(.+)$/i.exec(String(row && row.id ? row.id : ''));
    if (m) {
      canonicalPoolModels.add(`${m[1].toLowerCase()}:${m[2]}`);
    }
  }
  if (canonicalPoolModels.size === 0) {
    return rows;
  }
  return rows.filter((row) => {
    const id = String(row && row.id ? row.id : '');
    if (/^api:/i.test(id)) {
      return true;
    }
    const sep = id.indexOf(':');
    if (sep <= 0) {
      return true;
    }
    return !canonicalPoolModels.has(`${id.slice(0, sep).toLowerCase()}:${id.slice(sep + 1)}`);
  });
}

/**
 * Get adapter status for display.
 */
function getStatus() {
  const svc = getService();
  const status = svc.getStatus();

  // 列出 apiKeyPool 中有可用 key 的 provider 名称及状态
  let poolDetail = '';
  try {
    const pool = require('../../apiKeyPool');
    pool.init();
    const customRegistry = require('../../customProviderRegistry');
    const customMap = {};
    for (const cp of customRegistry.listProviders()) {
      customMap[cp.poolKey] = cp.name;
    }
    const allProviders = pool.getProviders();
    if (allProviders.length > 0) {
      // 逐个显示状态：+ 可用 / - 不可用，有探测结果时附加延迟
      const parts = allProviders.map((p) => {
        const name = customMap[p] || p;
        const ok = pool.hasAvailableKeys(p);
        const probe = _lastProbeResults && _lastProbeResults[p];
        if (probe) {
          // 有探测结果：显示 ✓name(120ms) 或 ✗name(err)
          if (probe.ok) {
            return `+${name}(${probe.ms}ms)`;
          }
          return `-${name}`;
        }
        return ok ? `+${name}` : `-${name}`;
      });
      poolDetail = parts.join(', ');
    }
  } catch {
    /* ignore */
  }

  const hasPoolKeys = poolDetail.includes('+');
  const available = status.available || hasPoolKeys;
  // 优先显示各 provider 的可用状态
  let detail;
  if (poolDetail) {
    detail = poolDetail;
  } else if (status.available) {
    detail = status.provider || `${status.configuredProviders.length} 提供商`;
  } else {
    detail = '未配置';
  }
  return {
    name: 'API 云端服务',
    type: 'api',
    available,
    detail,
  };
}

/**
 * Reset the cached service instance (call after API keys change).
 */
function resetService() {
  _service = null;
}

function destroy() {
  _service = null;
  _runtimeDiagnostics = _runtimeDiagnosticsStore.createEmptyDiagnostic();
}

/**
 * 调用 OpenAI-compatible /v1/models 获取远端可用模型 ID 列表，**带诊断**。
 *
 * 与探测层的单一口子 probeUpstreamModels 同源（URL 构造 / 头 / 代理 / 超时都不另起一套）；
 * 区别只在失败时把 HTTP 状态码带回来：占位行要能说清是 key 废了（401）、少了 /v1（404）
 * 还是端点连不上，否则用户拿到「没有模型清单」也只能干瞪眼。
 *
 * @returns {Promise<{models:Array|null, status:number, error:string}>}
 */
async function _probePoolModels(endpoint, apiKey, proxyUrl) {
  try {
    const probe = await probeUpstreamModels({
      endpoint,
      apiKey,
      apiFormat: 'openai',
      proxyUrl,
      timeoutMs: API_POOL_MODELS_PROBE_TIMEOUT_MS,
      listQuery: _isCommandCodeEndpoint(endpoint) ? 'view=client' : undefined,
    });
    return {
      models: probe.ok ? probe.models : null,
      status: probe.status || 0,
      error: probe.error || '',
    };
  } catch (e) {
    return { models: null, status: 0, error: String((e && e.message) || 'probe_failed') };
  }
}

/** 占位行里那一句失败原因的人话版本。 */
function _describeProbeFailure(probe) {
  const status = (probe && probe.status) || 0;
  if (status === 401 || status === 403) {
    return `端点拒绝了这把 key（HTTP ${status}），去密钥页换一把`;
  }
  if (status === 404) {
    return '端点没有 /models 接口（HTTP 404），OpenAI 兼容地址通常要带 /v1';
  }
  if (status > 0) {
    return `端点返回 HTTP ${status}`;
  }
  const err = String((probe && probe.error) || '');
  if (err === 'invalid_endpoint') {
    return '端点地址拼不出模型清单 URL';
  }
  return err ? `端点连不上（${err}）` : '端点连不上';
}

module.exports = {
  detect,
  detectAsync,
  generate,
  listModels,
  getStatus,
  resetService,
  destroy,
  parseProviderModel,
  _pickPoolForGroup,
  getRuntimeDiagnostics,
  getPoolDefaultModelMap,
  // [DESIGN-ARCH-228] 静态默认模型表（**不含** env 合并结果，getPoolDefaultModelMap 那个是合并后的）。
  // 模型注册播种器要的是「代码自己声明的那些」，把 env 也种进去等于让 DB 冒充最高优先级层。
  DEFAULT_POOL_DEFAULT_MODEL_MAP,
};
