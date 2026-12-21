const http = require('http');
const https = require('https');

const { PRIMARY: MODELS } = require('../constants/models');
const { request: nativeRequest, requestStream: nativeRequestStream } = require('../utils/nativeHttp');

const { extractPrimaryApiKey } = require('./apiKeyFormat');
const { BUILTIN_ZEN } = require('./customProviderRegistrar');
const { normalizeCacheUsage } = require('./gateway/adapters/_cacheUsage');
const {
  extractReasoning,
  createReasoningStreamExtractor,
  emitReasoningChunk,
  reasoningTokensOf,
} = require('./gateway/adapters/_reasoningExtract');
const {
  toGoogleInlineData,
  toOpenAIVisionBlocks,
  toAnthropicImageBlocks,
} = require('./gateway/adapters/_imageCompat');
const { convertMessagesAnthropicToOpenAI } = require('./gateway/adapters/_toolSchemaConverter');
const { arbitrateTurn } = require('./reasoning/artifactArbiter');
const {
  requestSignal: _requestSignal,
  cancelledResult: _cancelledResult,
  throwIfAborted: _throwIfAborted,
  waitForCallerAbort: _waitForCallerAbort,
  isAbortLikeError,
} = require('./multiFreeAbort');

function createProxyAgent(proxyUrl) {
  const { HttpsProxyAgent } = require('https-proxy-agent');
  return new HttpsProxyAgent(proxyUrl);
}


/**
 * 读尽一个非 2xx 响应的体（上限 64 KB）并返回文本。非流式错误在 nativeRequest 里已经
 * 带回了 data，这里只为流式分支补齐 —— 流式成功路径不经过它。
 */
function readErrorBody(stream, limit = 64 * 1024) {
  return new Promise((resolve) => {
    let buf = '';
    const done = (value) => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onEnd);
      resolve(value);
    };
    const onData = (chunk) => {
      buf += chunk.toString();
      if (buf.length >= limit) {
        stream.resume();
        done(buf.slice(0, limit));
      }
    };
    const onEnd = () => done(buf);
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onEnd);
    stream.resume();
  });
}

async function nativeJsonRequest(method, url, data, config = {}) {
  const body = data === undefined || data === null ? undefined : JSON.stringify(data);
  const options = {
    method,
    headers: config.headers,
    body,
    timeoutMs: config.timeout || 30000,
    signal: config.signal,
    agent: new URL(url).protocol === 'https:' ? config.httpsAgent : config.httpAgent,
  };
  if (config.responseType === 'stream') {
    const streamed = await nativeRequestStream(url, options);
    if (streamed.status < 200 || streamed.status >= 300) {
      // 错误响应体仍要读出来：错误分类（尤其 Zen 废弃模型识别）只看状态码无法区分
      // 「模型已下线」与「配额耗尽」——两者状态码可能相同。体积极小且只在非 2xx 时读，
      // 读完即 resume 丢弃，不影响流式成功路径。
      let errBody = '';
      try {
        errBody = await readErrorBody(streamed.stream);
      } catch {
        /* 读不到体就只剩状态码，交给调用方按状态码降级判断 */
      }
      const err = new Error(`Request failed with status code ${streamed.status}`);
      err.response = { status: streamed.status, data: errBody, headers: streamed.headers };
      throw err;
    }
    return { status: streamed.status, data: streamed.stream, headers: streamed.headers };
  }
  const response = await nativeRequest(url, options);
  if (response.status < 200 || response.status >= 300) {
    const err = new Error(`Request failed with status code ${response.status}`);
    err.response = { status: response.status, data: response.data, headers: response.headers };
    throw err;
  }
  return { status: response.status, data: response.data, headers: response.headers };
}

const axios = {
  post: (url, data, config) => nativeJsonRequest('POST', url, data, config),
  get: (url, config) => nativeJsonRequest('GET', url, undefined, config),
};

/**
 * Zen 失败时把「上游明文宣告该模型已下线」记进废弃账本，供下次列表刷新剔除该 id
 * （见 zenRetiredModels 模块头）。绝不抛：记档失败不该盖掉用户真正要看的原始错误。
 * 分类严格依赖响应体，故流式分支的 body 由 nativeJsonRequest 负责取回。
 */
function _noteZenRetirement(err, model) {
  try {
    const zr = require('./zenRetiredModels');
    const hit = zr.recordFromUpstreamError(
      err?.response?.status ?? err?.status,
      err?.response?.data ?? err?.body,
      model
    );
    if (hit) {
      zr.markRetired(hit.id, hit);
      // 顺手清过期项：临时废弃到期后本就该消失，账本是唯一会长大的地方。
      zr.pruneExpired();
    }
  } catch {
    /* ignore */
  }
}

/**
 * 400 报文是否点名了某个请求字段（用于「该剥哪个参数」的判定）。
 *
 * 与 adaptiveParamStrip.detectUnsupportedParams 同口径：只有错误文本里出现参数名，
 * 才认为这个 400 是它引起的。
 *
 * @param {object|null} err  上游错误（err.response.data 为错误体）
 * @param {string} key       请求体字段名（如 'stream_options'）
 * @returns {boolean}        错误文本是否含该字段名
 */
function _errImplicatesParam(err, key) {
  try {
    const data = err && err.response ? err.response.data : undefined;
    let text = '';
    if (typeof data === 'string') {
      text = data;
    } else if (data && typeof data === 'object') {
      try {
        text = JSON.stringify(data);
      } catch {
        text = '';
      }
    }
    const msg = err && err.message ? String(err.message) : '';
    const lower = `${text} ${msg}`.toLowerCase();
    return lower.includes(String(key).toLowerCase());
  } catch {
    return false;
  }
}

/**
 * 上游 400 是否**没给出可读的错误体**（拿不到任何「为什么被拒」的信息）。
 *
 * err.message 恒为 "Request failed with status code 400"（nativeJsonRequest 构造），
 * 不含归因信息，所以判据只看 err.response.data：空串 / 非对象非串 / 缺失 → true。
 * 调用方据此走保守策略（剥参数保请求能过去），而不是赌一个说不清的 400。
 */
/**
 * 上游 400 是否在说「这个模型在这个端点上就不是这么调的」——形状不匹配，而非
 * payload 里某个字段被拒。commandcode.ai 的免费池混装两种形状:OpenAI
 * /chat/completions 模型与 Anthropic /messages 模型(claude-opus-4-8 实测 400:
 * `Model "claude-opus-4-8" must be called via /provider/v1/messages (Anthropic
 * Messages shape).` code=unsupported_model)。这类 400 剥 tools 重试注定再失败一次
 * (同形状还是同 400),还把真实原因掩盖成回落通道的错误(实测被误诊成
 * 「Claude API Key 失效」)——必须直接判 attempt 失败,交给池轮换。
 * 判据刻意保守:只认错误体明确点名 unsupported_model 或 "must be called via … messages"
 * 的报文,不猜。读不到报文时返回 false(照旧走剥 tools 重试,保请求能过去优先)。
 */
function _errMeansModelShapeUnsupported(err) {
  try {
    const data = err && err.response ? err.response.data : undefined;
    let text = '';
    if (typeof data === 'string') {
      text = data;
    } else if (data && typeof data === 'object') {
      try {
        text = JSON.stringify(data);
      } catch {
        text = '';
      }
    }
    const msg = err && err.message ? String(err.message) : '';
    const lower = `${text} ${msg}`.toLowerCase();
    if (!lower.trim()) {
      return false;
    }
    return (
      lower.includes('unsupported_model') ||
      (/must be called via/.test(lower) && /messages/.test(lower))
    );
  } catch {
    return false;
  }
}

function _hasNoUpstreamErrorBody(err) {
  try {
    const data = err && err.response ? err.response.data : undefined;
    if (data == null) {
      return true;
    }
    if (typeof data === 'string') {
      return data.trim().length === 0;
    }
    if (typeof data === 'object') {
      return Object.keys(data).length === 0;
    }
    return false;
  } catch {
    return true;
  }
}

// ── 思考回传（reasoning echo）────────────────────────────────────────
// 实测(2026-12-16):api.commandcode.ai 的 reflection/beam-contributor:free
// 要求历史里的每条 assistant 消息都带非空 reasoning（或 reasoning_content）；
// 缺字段时上游对整条请求回 400 `{"error":{"message":"The provider rejected
// this request.","type":"invalid_request_error"}}`。单轮无历史 → 200，多轮带
// 一条无 reasoning 的 assistant → 400，补任意非空 reasoning → 200（流式同）。
// 本机 CLI 历史只存正文不存思考原文，所以按「先回传思考原文，缺了用该轮正文
// 兜底」补齐——上游只校验字段非空，缺历史不该让整轮对话失败。
const _reasoningEchoRoutes = new Set();

function _assistantReasoningText(msg) {
  for (const key of ['reasoning', 'reasoning_content']) {
    const v = msg && msg[key];
    if (typeof v === 'string' && v.trim()) {
      return v;
    }
  }
  const thinking = msg && msg.thinking;
  if (typeof thinking === 'string' && thinking.trim()) {
    return thinking;
  }
  if (Array.isArray(thinking)) {
    const joined = thinking
      .map((b) => (typeof b === 'string' ? b : (b && (b.thinking || b.text)) || ''))
      .join('');
    if (joined.trim()) {
      return joined;
    }
  }
  if (Array.isArray(msg && msg.content)) {
    const thinkParts = [];
    const textParts = [];
    for (const b of msg.content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'thinking' || b.type === 'redacted_thinking' || b.type === 'reasoning') {
        thinkParts.push(b.thinking || b.text || '');
      } else if (b.type === 'text') {
        textParts.push(b.text || '');
      }
    }
    const joined = thinkParts.join('') || textParts.join('');
    if (joined.trim()) {
      return joined;
    }
  }
  if (typeof (msg && msg.content) === 'string' && msg.content.trim()) {
    return msg.content;
  }
  return '此轮思考内容未在本机保留。';
}

/**
 * 返回补齐了 assistant 历史 reasoning 的请求体副本；无需补时返回 null。
 * 不修改入参（调用方可能还要用原 body 做剥 tools 重试的基底）。
 */
function _withReasoningEcho(body) {
  if (!body || !Array.isArray(body.messages)) {
    return null;
  }
  let changed = false;
  const messages = body.messages.map((m) => {
    if (!m || m.role !== 'assistant') {
      return m;
    }
    const hasReasoning = Boolean(
      (typeof m.reasoning === 'string' && m.reasoning.trim()) ||
        (typeof m.reasoning_content === 'string' && m.reasoning_content.trim())
    );
    if (hasReasoning) {
      return m;
    }
    changed = true;
    return { ...m, reasoning: _assistantReasoningText(m) };
  });
  return changed ? { ...body, messages } : null;
}


// ── 同上游预跳过 + 免费模型稳定度记账 ────────────────────────────────
// 只对走 callOpenAI 的三个 key 认「上游端点」:它们共享同一条 resolved baseUrl
// (provider.baseUrl || OPENAI_BASE_URL || api.openai.com,见 callOpenAI 开头)。
// 其它类型(google/groq/…)各有独立 URL builder,跨类型比较不安全,一律不认。
const OPENAI_COMPATIBLE_PROVIDER_KEYS = new Set(['opencode-zen', 'openai', 'trae']);

function _sameUpstreamSkipEnabled() {
  const v = String(process.env.KHY_SKIP_SAME_UPSTREAM_RETRY ?? '')
    .trim()
    .toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

/**
 * api 密钥池是否把 HTTP statusCode 透传给下游(门控 KHY_API_POOL_STATUS_PASSTHROUGH,
 * 默认开)。flagRegistry 优先(集中真源),不可用则退本地 CANON 四词判定——与仓内其它
 * 叶子同款 fail-soft 形状。绝不计抛。
 *
 * 为什么值得一个门:补上 statusCode 不只是多一个数字,它会改变 _resolveResultErrorType 的
 * 404 分类、pool.markFailure 的 401/403/429 冷却键、以及失败墙的分组 sig。可回退是硬要求。
 */
function _poolStatusPassthroughOn() {
  try {
    const fr = require('../utils/flagRegistry');
    if (fr && typeof fr.isRegistryEnabled === 'function' && fr.isRegistryEnabled(process.env)) {
      return fr.isFlagEnabled('KHY_API_POOL_STATUS_PASSTHROUGH', process.env);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const v = String(process.env.KHY_API_POOL_STATUS_PASSTHROUGH ?? '')
    .trim()
    .toLowerCase();
  return !(v === '0' || v === 'false' || v === 'off' || v === 'no');
}

/**
 * resolved 上游端点(仅 OpenAI 兼容族,与 callOpenAI 的 baseUrl 推导逐字同口径);
 * 其它族 → null(不参与同上游去重,也不参与稳定度记账)。
 */
function _openAIUpstreamKey(provider) {
  if (!provider || !OPENAI_COMPATIBLE_PROVIDER_KEYS.has(provider.key)) {
    return null;
  }
  const raw = String(
    provider.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com'
  ).trim();
  return raw.replace(/\/v1\/?$/, '').toLowerCase() || null;
}

/** 该 provider 的 resolved 上游是否就是 Zen 免费端点（与 zenGatekeeper.isZenEndpoint 同口径）。 */
function _isOpenAICompatibleZenUpstream(provider) {
  const up = _openAIUpstreamKey(provider);
  if (!up) {
    return false;
  }
  try {
    const ssot = String(require('./zenGatekeeper').ZEN_BASE_URL || '')
      .replace(/\/+$/, '')
      .replace(/\/v1$/, '')
      .toLowerCase();
    return !!ssot && up === ssot;
  } catch {
    return false;
  }
}

/**
 * 从上游错误里取「配额墙到几点解除」的 epoch ms；上游没给 / 已过期 / 解析不了 → 0。
 *
 * 复用 retryWithBackoff.parseRetryAfter（未钳制的原始时长，数字秒与 HTTP-date 都吃），
 * 不自己写第二份解析器，也不用 utils/parseRetryAfterCooldown——后者为 key 池冷却
 * 钳到 MAX_RETRY_AFTER_MS(默认 10min)，会把 17.3h 的墙少算 17 小时。
 * 绝不抛。
 */
function _quotaResetAtOf(error) {
  try {
    const ms = require('./retryWithBackoff').parseRetryAfter(error);
    const n = Number(ms);
    return Number.isFinite(n) && n > 0 ? Date.now() + n : 0;
  } catch {
    return 0;
  }
}

/**
 * Zen 免费模型稳定度记账:只在这次真的会打到 Zen 免费端点时记,key 用裸模型 id
 * (与 apiAdapter 列表打标同键)。绝不抛;门控 KHY_ZEN_MODEL_STABILITY。
 */
function _noteZenStability(provider, modelId, ok, meta = {}) {
  try {
    if (!_isOpenAICompatibleZenUpstream(provider)) {
      return;
    }
    require('./zenModelStability').recordOutcome(modelId, ok, meta);
  } catch {
    /* ignore */
  }
}

/**
 * 该 provider+model 是否正处于「免费配额墙」上——是则返回一行给用户看的原因,否则 ''。
 *
 * 只拦**免费层**哨兵 key('public'/空):用户自己往池里放了真 zen key 时,那条路有自己的
 * 账户与配额,不能被匿名墙误伤。门控随 zenModelStability 的 KHY_ZEN_QUOTA_WALL
 * (classify 内部判),这里只负责把「判成 exhausted」翻译成一行文案。绝不抛。
 */
function _zenQuotaWallBlocked(provider, modelId) {
  try {
    if (!provider || !modelId) {
      return '';
    }
    const key = String(provider.apiKey || '').trim();
    if (key && key !== 'public') {
      return ''; // 非免费层 key:不拦
    }
    if (!_isOpenAICompatibleZenUpstream(provider)) {
      return '';
    }
    const d = require('./zenModelStability').classify(modelId);
    if (!d || d.tier !== 'exhausted') {
      return '';
    }
    return `${modelId}：${d.label}——额度按出口 IP 计，重试无用；本次跳过，请 /model 换用付费或其它通道`;
  } catch {
    return '';
  }
}

/**
 * 选中不稳定 Zen 免费模型的提前告知:真正发请求前,把近期失败率与更稳的替代端到用户
 * 面前——走 onChunk notice,与 callOpenAI 的 tools 剥离提示同一条既有通道。
 * 只对真实 Zen 端点生效;门关 / 无样本 / 无 onChunk → 静默,绝不挡请求。
 *
 * 三档各有各的说法,别混:
 *   · exhausted —— 配额墙(按出口 IP 计)。说真因 + ETA + 「重试无用,请 /model 换通道」,
 *     **不写「仍继续尝试」**,也**不给免费替代**:墙按 IP 共享,同池的 *-free 一样打不通
 *     (2026-11-25 实测 mimo 与 deepseek-v4.1-flash-free 同时 429),推荐了就是骗人。
 *   · flappy —— 真抖动(同日 429/200 交替),等一会可能自愈 → 照旧告知并给替代。
 */
function _noteZenStabilityNotice(provider, modelId, options) {
  try {
    if (!options || typeof options.onChunk !== 'function') {
      return;
    }
    if (!_isOpenAICompatibleZenUpstream(provider)) {
      return;
    }
    const stab = require('./zenModelStability');
    const d = stab.classify(modelId);
    if (!d) {
      return;
    }
    if (d.tier === 'exhausted') {
      // ETA 已由 classify 现算并只在未到时才写进 label;这里不重复算一遍。
      options.onChunk({
        type: 'notice',
        text: `${modelId}：${d.label}——额度按出口 IP 计，重试无用；请 /model 换用付费或其它通道`,
      });
      return;
    }
    if (d.tier !== 'flappy') {
      return;
    }
    const alt = stab.suggestStableAlternative(modelId);
    const altText = alt ? `；更稳的免费模型：${alt}` : '';
    options.onChunk({
      type: 'notice',
      text: `${modelId}：${d.label}${altText}，仍继续尝试`,
    });
  } catch {
    /* notice 失败不该挡住真正的请求 */
  }
}


// ── Keep-alive 连接管理与死连接免疫 ─────────────────────────────────
// 长空闲后服务端会静默关闭 keep-alive TCP 连接;下次复用该死连接会报
// socket hang up / ECONNRESET,导致新消息被错误地记成 unknown 失败。对策:
//   1. keepAlive 复用连接,但**不设 agent 级 timeout**:实测(Node v24 原生
//      http.Agent + 本地服务器,块间隔 > timeout)该 timeout 是 socket 级,
//      活跃请求期间同样触发 socket/request 的 timeout 事件——对块间隔可能
//      超过阈值的 SSE 长流(OpenAI/Anthropic 流式)是不可靠行为(当前 axios
//      恰好不因此销毁流,但属未文档化实现细节,不可依赖)。Node 原生 Agent
//      也没有 agentkeepalive 的 freeSocketTimeout(仅作用空闲池)选项,故无法
//      只对 free socket 设超时 → 选择安全方案:不设 timeout;
//   2. 用较小的 maxFreeSockets 收紧空闲池,减少可能变成死连接的存量;
//   3. 若仍撞上死连接(尚未收到任何响应数据),postWithDeadConnRetry 自动用
//      全新连接重试一次(仅一次)——死连接防护完全由该重试兜底。
const KEEP_ALIVE_MAX_FREE_SOCKETS = 5;

/**
 * 判定给定模型是否应剥离 tools 声明(小模型不支持 function calling)。
 * 单一真源在 gateway/modelToolingCapability(与系统提示词教学门同源);
 * 门控关 → 字节回退到旧内联名字正则。
 *
 * 两个输入维度(2026-09-23 起判定改为「只认正面证据」,见 BUG-014):
 *   - measured(模型维):实测裁决。'text' 才剥、'native' 不剥、没有 → 发。
 *   - routeRejects(通道维):该端点被记为「带 tools 被拒、去掉 tools 成功」→ 剥。
 * **名字启发不再决定这里**(旧内联正则保留只是门控关闭时的字节回退)。
 * @param {string} model
 * @param {object} opts
 * @param {boolean} [opts._toolCapProbe] - 能力探测必须真发 tools,绝不剥离
 * @param {string} [opts.provider] - 通道身份的一部分(服务商模板名)
 * @param {string} [opts.endpoint] - 通道身份的一部分(端点,取主机)
 * @param {string} [opts.adapterKey] - 通道身份的一部分(适配器键,可得时优先于 provider)
 * @returns {boolean} true=应剥离 tools(消息中的工具块须内联为文本)
 */
function _decideStripTools(model, opts = {}) {
  try {
    if (opts._toolCapProbe) {
      return false;
    } // 探测必须保留 tools
    const _toolCap = require('./gateway/modelToolingCapability');
    if (_toolCap.isEnabled()) {
      let _measured = null;
      let _routeRejects = false;
      let _challenge = false;
      try {
        const _store = require('./gateway/toolCapabilityStore');
        // 按来源读(P4):text 是负面证据,只在测出它的那条适配器上生效;native 全局共享。
        // 不按来源读 = 一条通道的负面结论替所有通道做决定(BUG-014 的形态)。
        _measured = _store.getVerdictFor(model, { adapter: opts.adapterKey });
        const _routeParts = {
          adapter: opts.adapterKey,
          provider: opts.provider,
          endpoint: opts.endpoint,
          model,
        };
        _routeRejects = _store.routeRejectsToolsFor(_routeParts);
        // 隔离式挑战(P3):被剥离的模型每 N 次请求放行一次原生,好让模型有机会推翻判定。
        // 通道已被记为拒收时不挑战 —— 那是通道的定论,改由它自己的 TTL 到期重试。
        if (!_routeRejects) {
          const _routeId = require('./gateway/capabilityModelKey').routeKey(_routeParts);
          _challenge = require('./gateway/toolChallengeCadence').shouldChallenge(_routeId);
        }
      } catch {
        /* best effort */
      }
      return _toolCap.shouldStripUpstreamTools(model, {
        measured: _measured,
        routeRejects: _routeRejects,
        challenge: _challenge,
      });
    }
  } catch {
    /* capability store 不可用 → 名字启发 */
  }
  return (
    /(mini|lite|flash|haiku|small|7b|8b|3b|1\.5b|nano|tiny)/i.test(String(model || '')) &&
    !/deepseek-v[3-9]/i.test(String(model || '')) &&
    !/sensenova-\d/i.test(String(model || ''))
  );
}

// ── 代理支持 ──────────────────────────────────────────────
// 配置了 HTTPS_PROXY 时，优先走代理；代理不可达时自动回退直连。
// 不配置 HTTPS_PROXY 时完全不走代理（性能零损耗）。
const _configuredProxyUrl = (process.env.HTTPS_PROXY || process.env.https_proxy || '').trim();
const _proxyAgent = _configuredProxyUrl ? createProxyAgent(_configuredProxyUrl) : null;
const sharedHttpAgent = new http.Agent({
  keepAlive: true,
  maxFreeSockets: KEEP_ALIVE_MAX_FREE_SOCKETS,
});
const sharedHttpsAgent = new https.Agent({
  keepAlive: true,
  maxFreeSockets: KEEP_ALIVE_MAX_FREE_SOCKETS,
});
const _directHttpsAgent = new https.Agent({
  keepAlive: true,
  maxFreeSockets: KEEP_ALIVE_MAX_FREE_SOCKETS,
});

let _proxyFailedOnce = false;

// ── Per-provider 代理 ─────────────────────────────────────
// provider 配置(custom_providers.json / api_keys.json)带 proxy 字段时，该 provider
// 的请求单独经其代理发出；其余 provider 不受影响（沿用共享 keep-alive agent 直连）。
// agent 按代理 URL 缓存复用，保持 keep-alive 连接池语义。代理地址只来自配置，源码零硬编码。
const _providerProxyAgents = new Map();
// 已告警过「代理未监听」的代理 URL，避免每个请求刷屏。不做永久熔断：
// 用户随时可能把本地代理客户端拉起来，下次请求应能自动恢复走代理。
const _warnedDeadProxies = new Set();

// 格式化代理端点为 host:port，仅用于日志/错误文案。
// 只取 hostname 与 port，绝不带上 URL 里可能存在的账号密码。
function _proxyEndpointLabel(proxyUrl) {
  try {
    const u = new URL(String(proxyUrl || '').trim());
    return u.port ? `${u.hostname}:${u.port}` : u.hostname;
  } catch {
    return '(地址不可解析)';
  }
}

function _agentForProviderProxy(proxyUrl, label) {
  const raw = String(proxyUrl || '').trim();
  // 空串/null → 直连（返回共享 keep-alive https agent，行为等同不配置代理）。
  if (!raw) {
    return sharedHttpsAgent;
  }
  let agent = _providerProxyAgents.get(raw);
  if (!agent) {
    try {
      agent = createProxyAgent(raw);
    } catch (err) {
      // 非法代理 URL 会在此同步抛错；容错回退直连，避免请求前崩溃。
      // 只打 err.code（如 ERR_INVALID_URL），不打 URL/凭据。
      console.warn(
        `[proxy] ${label || 'provider'} 代理地址无效（${(err && err.code) || 'invalid'}），回退直连`
      );
      return sharedHttpsAgent;
    }
    _providerProxyAgents.set(raw, agent);
    // 此处只是构造 agent，没有任何 I/O：真实的 TCP 连接与 CONNECT 隧道协商
    // 要到首个请求发出时才发生。所以绝不能在这里声称「通道已建立」——
    // 代理未监听时那句话会把排障方向带偏到上游/apikey 上。
    console.log(
      `[proxy] 绑定 ${label || 'provider'} 的 per-provider 代理 ${_proxyEndpointLabel(raw)}（尚未建连，首个请求时才连接）`
    );
  }
  return agent;
}

function _currentHttpsAgent() {
  if (!_proxyAgent || _proxyFailedOnce) {
    return _directHttpsAgent;
  }
  return _proxyAgent;
}

function withKeepAliveAgents(config = {}) {
  // config 展开在后 → 调用方显式传入的 httpAgent/httpsAgent 优先于共享 agent。
  return { httpAgent: sharedHttpAgent, httpsAgent: _currentHttpsAgent(), ...config };
}

// 死连接错误判定:keep-alive 连接被服务端关闭后复用所致,换新连接即可恢复。
// err.response 存在 → 已收到上游响应,不属于死连接。注意排除 axios 超时
// (code 同为 ECONNABORTED 但 message 带 timeout)——超时重试只会双倍等待。
function isDeadConnectionError(err) {
  if (!err || err.response) {
    return false;
  }
  const msg = String(err.message || '').toLowerCase();
  const code = String(err.code || '').toUpperCase();
  if (code === 'ECONNABORTED' || msg.includes('econnaborted')) {
    return !/timeout|timed?\s*out/.test(msg);
  }
  return (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    msg.includes('socket hang up') ||
    msg.includes('econnreset') ||
    msg.includes('epipe') ||
    msg.includes('broken pipe')
  );
}

// 「正在重试」这一类一行话的出口。ink 拥有终端期间（TUI）必须走 noticeInbox：
// ink 的 patch-console 把 console.warn 路由到 stderr 通道（build/ink.js 的
// writeToStderr = log.clear() + 写行 + restoreLastOutput()），那一行会落在**活帧
// 上面**；而默认 KHY_INLINE_TRANSCRIPT 下转录本身就是活帧的一部分，于是「正在
// 重试」跑到用户刚提交的那句话头顶上（复现：
// works/data/khy/feedback/econnreset-notice-order-20261104）。收件箱无人认领
// （经典 REPL / 单命令进程 / 测试）时回落 console.warn，逐字节回到旧行为。
function _announceRetry(line) {
  try {
    if (require('../utils/terminal/noticeInbox').push(line) === true) {
      return;
    }
  } catch {
    /* 收件箱不可用 ⇒ 回落 */
  }
  console.warn(line);
}

// POST 封装:注入共享 keep-alive agent;遇死连接(未收到任何响应数据)时
// 用全新连接重试一次(不带 agent → 绕开池内可能残留的其他死 socket)。
// config._providerProxyUrl(内部字段,发请求前剥离)存在时走 per-provider 代理分支:
// 请求经该代理的缓存 agent 发出;死连接重试改用全新 HttpsProxyAgent(仍经代理,
// 同样绕开池内死 socket)。不带该字段的请求走原共享 agent 路径,行为逐字节不变。
async function postWithDeadConnRetry(url, data, config, label) {
  if (process.env.KHY_CC_DUMP_REQUEST && /commandcode\.ai/.test(String(url))) {
    try {
      require('fs').appendFileSync(
        process.env.KHY_CC_DUMP_REQUEST,
        JSON.stringify({ url: String(url), data }) + '\n'
      );
    } catch {}
  }
  const { _providerProxyUrl, ...restConfig } = config || {};
  _throwIfAborted(restConfig.signal);
  const providerProxyUrl = String(_providerProxyUrl || '').trim();
  if (providerProxyUrl) {
    const proxied = { ...restConfig, httpsAgent: _agentForProviderProxy(providerProxyUrl, label) };
    try {
      return await axios.post(url, data, withKeepAliveAgents(proxied));
    } catch (err) {
      _throwIfAborted(restConfig.signal);
      // 代理进程未监听/不可达 → 先明确这是本地代理的问题（不是上游、不是 apikey），
      // 再回退直连重试一次。此前该分支缺这一步，错误原样冒泡成一条裸的
      // connect ECONNREFUSED，与上面「已绑定代理」的日志连起来极具误导性。
      if (isProxyUnreachableError(err)) {
        const endpoint = _proxyEndpointLabel(providerProxyUrl);
        if (!_warnedDeadProxies.has(providerProxyUrl)) {
          _warnedDeadProxies.add(providerProxyUrl);
          _announceRetry(
            `[proxy] ${label || 'provider'} 的 per-provider 代理 ${endpoint} 未监听(${err.code || 'ECONNREFUSED'})，回退直连重试 (第1/1次)...`
          );
        }
        try {
          return await axios.post(url, data, {
            ...restConfig,
            httpsAgent: _directHttpsAgent,
            httpAgent: sharedHttpAgent,
          });
        } catch (directErr) {
          _throwIfAborted(restConfig.signal);
          // 直连也失败且同样没拿到响应 → 把「代理未监听」这个真实起因写进 message，
          // 否则用户在「真实失败原因」里只看到 connect ECONNREFUSED，无从判断是本地
          // 代理没起。已拿到响应（如 401/429）时不追加，避免把上游错误混淆成代理问题。
          if (directErr && !directErr.response) {
            directErr.message = `${directErr.message}（已回退直连仍失败；per-provider 代理 ${endpoint} 未监听，请启动本地代理，或清除该 provider 的 proxy 配置改为直连）`;
          }
          throw directErr;
        }
      }
      if (!isDeadConnectionError(err)) {
        throw err;
      }
      _announceRetry(
        `连接被服务端关闭(${err.code || err.message})，正在经代理用新连接重试 ${label} (第1/1次)...`
      );
      let retryAgent;
      try {
        retryAgent = createProxyAgent(providerProxyUrl);
      } catch (e) {
        // 代理地址此刻变得非法/不可构造 → 死连接重试改用直连，绝不因构造抛错中断。
        _announceRetry(
          `[proxy] ${label || 'provider'} 代理地址无效（${(e && e.code) || 'invalid'}），死连接重试改用直连`
        );
        return axios.post(url, data, {
          ...restConfig,
          httpsAgent: _directHttpsAgent,
          httpAgent: sharedHttpAgent,
        });
      }
      return axios.post(url, data, { ...restConfig, httpsAgent: retryAgent });
    }
  }
  try {
    return await axios.post(url, data, withKeepAliveAgents(restConfig));
  } catch (err) {
    _throwIfAborted(restConfig.signal);
    // 代理不可用(连接拒绝/超时) → 回退直连
    if (_proxyAgent && !_proxyFailedOnce && isProxyConnectError(err)) {
      _proxyFailedOnce = true;
      _announceRetry(`[proxy] 代理 ${_configuredProxyUrl} 不可达，回退直连`);
      return axios.post(url, data, {
        ...restConfig,
        httpsAgent: _directHttpsAgent,
        httpAgent: sharedHttpAgent,
      });
    }
    if (!isDeadConnectionError(err)) {
      throw err;
    }
    _announceRetry(
      `连接被服务端关闭(${err.code || err.message})，正在用新连接重试 ${label} (第1/1次)...`
    );
    return axios.post(url, data, { ...restConfig });
  }
}

// 「代理进程根本不在」的错误族，比 isProxyConnectError 窄一档：刻意排除
// ECONNRESET —— 那是已建连后被对端断开，属于 keep-alive 死连接语义，仍应交给
// isDeadConnectionError 的经代理重试，不能被误判成「代理没起」而回退直连。
function isProxyUnreachableError(err) {
  if (!err || err.response) {
    return false;
  }
  const code = String(err.code || '').toUpperCase();
  const msg = String(err.message || '').toLowerCase();
  return (
    code === 'ECONNREFUSED' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'EADDRNOTAVAIL' ||
    msg.includes('econnrefused') ||
    msg.includes('ehostunreach') ||
    msg.includes('enetunreach')
  );
}

function isProxyConnectError(err) {
  if (!err || err.response) {
    return false;
  }
  const msg = String(err.message || '').toLowerCase();
  const code = String(err.code || '').toUpperCase();
  return (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    msg.includes('econnrefused') ||
    msg.includes('proxy connect') ||
    msg.includes('tunnel') ||
    msg.includes('connect econnrefused')
  );
}

// Sliding idle watchdog for streaming responses. Some providers accept the
// request (headers arrive) but never emit a single data chunk, leaving the
// stream Promise pending forever and the TUI stuck on "thinking". The watchdog
// arms on creation, is reset on every data chunk, and on expiry destroys the
// stream and rejects with an honest, actionable Chinese message.
// Threshold: KHY_STREAM_IDLE_TIMEOUT_MS (default 45000ms).
//
// Timeout layering: by default the gateway idle watchdog
// (GATEWAY_WALL_CLOCK_TIMEOUT_MS) fires first; this stream-level guard
// (KHY_STREAM_IDLE_TIMEOUT_MS, 45s) and the TUI-level guard
// (KHY_CHAT_IDLE_TIMEOUT_MS, 180s) are last-resort backstops. When tuning,
// keep KHY_STREAM_IDLE_TIMEOUT_MS >= the gateway idle default.
function createStreamIdleWatchdog(stream, reject, label) {
  // Explicit parse with positivity check: a negative/zero/garbage env value
  // must fall back to the default instead of arming an instant timeout.
  const rawIdleMs = Number.parseInt(
    String(process.env.KHY_STREAM_IDLE_TIMEOUT_MS || '').trim(),
    10
  );
  const idleTimeoutMs = Number.isFinite(rawIdleMs) && rawIdleMs > 0 ? rawIdleMs : 45000;
  let timer = null;
  const onExpire = () => {
    timer = null;
    try {
      stream.destroy();
    } catch {
      /* best effort — stream may be gone */
    }
    reject(
      new Error(
        `流式响应空闲超时：${label} 已 ${Math.round(idleTimeoutMs / 1000)}s 未收到任何数据分块（可设 KHY_STREAM_IDLE_TIMEOUT_MS 调整）`
      )
    );
  };
  const touch = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(onExpire, idleTimeoutMs);
  };
  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  touch(); // arm immediately — covers the "headers arrived, zero chunks" hang
  return { touch, clear };
}

// 内置 Zen 池的可用模型清单必须在构造时就过台账：apiAdapter.listModels 的第一个
// 循环直接透传 availableModels（不走下方 custom pool 的 filterFreeZenModels），
// 台账里已判死的 id 否则会重新出现在选择器里。
function _offerableZenModels() {
  const ids = BUILTIN_ZEN.models.map((id) => ({ id, name: id, tier: 'free' }));
  try {
    const kept = new Set(require('./zenGatekeeper').filterFreeZenModels(BUILTIN_ZEN.models));
    return ids.filter((m) => kept.has(m.id));
  } catch {
    return ids;
  }
}

/**
 * 把 role:'system' 消息从 rawMessages 提到系统提示槽（而不是随 rawMessages 一起被丢掉）。
 *
 * 网关（proxyServer）总把 Anthropic 的 system 字段单独经 opts.system 传进来，
 * messages 里通常没有 system；但别的入站方可能把它放在 messages[0]。此时若直接
 * 过滤掉 system 消息又不顶上，整段系统提示就静默消失了。
 *
 * @param {Array} rawMessages
 * @param {string} system 调用方显式传入的系统提示（优先）
 * @returns {string} 合并后的系统提示（可能为空串）
 */
function _hoistSystemFromRaw(rawMessages, system) {
  const explicit = String(system || '');
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    return explicit;
  }
  const hoisted = rawMessages
    .filter((m) => m && m.role === 'system')
    .map((m) => {
      if (typeof m.content === 'string') return m.content;
      if (Array.isArray(m.content)) {
        return m.content
          .filter((b) => b && b.type === 'text')
          .map((b) => b.text || '')
          .join('\n');
      }
      return '';
    })
    .filter(Boolean)
    .join('\n\n');
  if (!hoisted) {
    return explicit;
  }
  return explicit ? `${explicit}\n\n${hoisted}` : hoisted;
}

/**
 * 把消息 content 里的 Anthropic 图片块（`{type:'image', source:{...}}`）就地转成
 * OpenAI vision 块（`{type:'image_url', image_url:{url}}`）。
 *
 * 只在**从 rawMessages 建消息**时用：那条路的 content 是客户端原始 Anthropic 块，
 * 原样上线会被严格 OpenAI 兼容端点 400。structuredMessages 路的图片由调用方经
 * opts.images 注入（见 callOpenAI 内的注入分支），不走这里。
 * 没有图片块 → 原样返回同一对象（零分配）。
 */
// [T-049] 门控 KHY_API_POOL_CASCADE(默认开;显式 0/false/off/no 关)。flagRegistry
// 优先(集中真源),不可用 → 本地 CANON。绝不抛。
function _apiPoolCascadeEnabled() {
  try {
    const reg = require('./flagRegistry');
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

function _anthropicImageBlocksToOpenAI(content) {
  if (!Array.isArray(content)) {
    return content;
  }
  let changed = false;
  const out = content.map((b) => {
    if (b && typeof b === 'object' && b.type === 'image') {
      const vision = toOpenAIVisionBlocks([b]);
      if (vision.length > 0) {
        changed = true;
        return vision[0];
      }
    }
    return b;
  });
  return changed ? out : content;
}

/**
 * 从 OpenAI 兼容响应里取「思考」文本。两条约定都认：
 *   - `reasoning_content`（DeepSeek / Qwen / GLM / 智谱系）
 *   - `thinking`（少数中转）
 * 流式 delta 与非流式 message 同形，故同一函数两用。
 * @returns {string}
 */
function _extractOpenAIThinking(source) {
  if (!source || typeof source !== 'object') {
    return '';
  }
  return extractReasoning(source, false).text;
}

/**
 * 剥掉 khy 网关内部三段式路由 id 的池段,取出裸模型名。
 *
 * [T-056] 硬标准的最后一道闸:`api:<pool>:<model>` 是网关**内部**路由 id(供 apiAdapter
 * 解析池/端点),上游 HTTP body 里的 model 字段只能是裸模型名 —— 用户实测把三段式
 * 原样发到 stepfun step_plan 端点,上游 404 model_invalid,而裸名直探 200 OK。
 * 正常路径上 apiAdapter.generate 已剥过(parseProviderModel 单一真源),这里是纵深防御:
 * 任何调用方把路由 id 漏进本层,都在这里剥成裸名,绝不上线。与 relay_api 的
 * KHY_RELAY_COMPOSITE_MODEL_STRIP 同款纪律(那个剥给 relay 端点,这个剥给 OpenAI 兼容族)。
 * 只剥三段式 `api:` 形态;两段式 `provider:model` 与裸名原样返回(前者可能是某些
 * 通道的合法模型写法,不归本函数管)。
 * @param {string} raw
 * @returns {string}
 */
function _stripInternalCompositeModel(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) {
    return s;
  }
  const m = s.match(/^api[:/][a-z0-9_-]+[:/](.+)$/i);
  return m ? m[1].trim() : s;
}

class MultiFreeService {
  constructor() {
    this.baiduToken = null;
    this.baiduTokenExpireAt = 0;
    const googleApiKey =
      extractPrimaryApiKey(process.env.GOOGLE_GEMINI_API_KEY) ||
      extractPrimaryApiKey(process.env.GEMINI_API_KEY);
    const groqApiKey = extractPrimaryApiKey(process.env.GROQ_API_KEY);
    const openRouterApiKey = extractPrimaryApiKey(process.env.OPENROUTER_API_KEY);
    const openAiApiKey = extractPrimaryApiKey(process.env.OPENAI_API_KEY);
    const anthropicApiKey = extractPrimaryApiKey(process.env.ANTHROPIC_API_KEY);
    const traeApiKey = extractPrimaryApiKey(process.env.TRAE_API_KEY);
    const zhipuApiKey = extractPrimaryApiKey(process.env.ZHIPU_API_KEY);
    const xunfeiApiKey = extractPrimaryApiKey(process.env.XUNFEI_API_KEY);
    const baiduApiKey = extractPrimaryApiKey(process.env.BAIDU_API_KEY);
    const baiduSecretKey =
      extractPrimaryApiKey(process.env.BAIDU_SECRET_KEY) ||
      extractPrimaryApiKey(process.env.BAIDU_API_SECRET) ||
      extractPrimaryApiKey(process.env.BAIDU_SECRET);
    const alibabaApiKey =
      extractPrimaryApiKey(process.env.ALIBABA_API_KEY) ||
      extractPrimaryApiKey(process.env.DASHSCOPE_API_KEY);
    const huggingFaceToken = extractPrimaryApiKey(process.env.HUGGINGFACE_TOKEN);

    // Free-tier Zen needs no account key: always-on so /api/llm/test and the
    // free cascade never depend on a dead local ANTHROPIC_BASE_URL proxy.
    // KHY_FREE_ZEN_PROVIDER=0|false|off|no disables it (unit tests / air-gap).
    const _zenOff = ['0', 'false', 'off', 'no'];
    const zenEnabled = !_zenOff.includes(
      String(process.env.KHY_FREE_ZEN_PROVIDER ?? '1').toLowerCase()
    );

    this.providers = {
      'opencode-zen': {
        name: BUILTIN_ZEN.displayName,
        apiKey: BUILTIN_ZEN.key,
        enabled: zenEnabled,
        model: BUILTIN_ZEN.defaultModel,
        priority: 0,
        supportsVision: false,
        baseUrl: BUILTIN_ZEN.endpoint,
        availableModels: _offerableZenModels(),
      },
      google: {
        name: 'Google Gemini',
        apiKey: googleApiKey,
        enabled: !!googleApiKey,
        model: MODELS.freeGoogle,
        priority: 1,
        supportsVision: true,
      },
      groq: {
        name: 'Groq',
        apiKey: groqApiKey,
        enabled: !!groqApiKey,
        model: MODELS.freeGroq,
        priority: 2,
        supportsVision: false,
      },
      openrouter: {
        name: 'OpenRouter',
        apiKey: openRouterApiKey,
        enabled: !!openRouterApiKey,
        model: 'meta-llama/llama-3.3-70b-instruct',
        priority: 3,
        supportsVision: false,
      },
      openai: {
        name: 'OpenAI',
        apiKey: openAiApiKey,
        enabled: !!openAiApiKey,
        model: 'gpt-4o-mini',
        priority: 4,
        supportsVision: true,
      },
      anthropic: {
        name: 'Anthropic',
        apiKey: anthropicApiKey,
        enabled: !!anthropicApiKey,
        model: process.env.ANTHROPIC_MODEL || MODELS.sonnet,
        priority: 4,
        supportsVision: true,
        availableModels: [
          { id: 'claude-opus-4-8', name: 'Claude Opus 4.8', tier: 'ultra' },
          { id: 'claude-opus-4-7', name: 'Claude Opus 4.7', tier: 'ultra' },
          { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', tier: 'ultra' },
          { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', tier: 'high' },
          { id: 'claude-haiku-4-5-latest', name: 'Claude Haiku 4.5', tier: 'medium' },
        ],
      },
      trae: {
        name: 'Trae API',
        apiKey: traeApiKey,
        enabled: !!traeApiKey,
        model: process.env.TRAE_MODEL || MODELS.ide,
        priority: 5,
        supportsVision: true,
        // Trae 的真实网关是加密原生协议（adaptive-api.trae.ai，CodeWhisperer 风格），
        // 不是 OpenAI 兼容接口；api.trae.ai/v1 对 /chat/completions 返回 404。
        // 因此不再默认回退到 api.trae.ai；如需自建 OpenAI 兼容代理请显式设置 TRAE_API_ENDPOINT。
        baseUrl: (process.env.TRAE_API_ENDPOINT || '').replace(/\/v1\/?$/, ''),
        availableModels: [
          { id: 'gpt-4o', name: 'GPT-4o', tier: 'high' },
          { id: 'claude-3.5-sonnet', name: 'Claude 3.5 Sonnet', tier: 'high' },
          { id: 'deepseek-v3', name: 'DeepSeek V3', tier: 'high' },
          { id: 'doubao-1.5-pro', name: 'Doubao 1.5 Pro', tier: 'high' },
        ],
      },
      zhipu: {
        name: '智谱AI',
        apiKey: zhipuApiKey,
        enabled: !!zhipuApiKey,
        model: process.env.ZHIPU_MODEL || 'glm-4-plus',
        priority: 5,
        supportsVision: true,
        availableModels: [
          { id: 'glm-4-plus', name: 'GLM-4-Plus', tier: 'ultra' },
          { id: 'glm-4-0520', name: 'GLM-4', tier: 'high' },
          { id: 'glm-4-air', name: 'GLM-4-Air', tier: 'medium' },
          { id: 'glm-4-airx', name: 'GLM-4-AirX', tier: 'high' },
          { id: 'glm-4-long', name: 'GLM-4-Long (1M tokens)', tier: 'high' },
          { id: 'glm-4-flash', name: 'GLM-4-Flash (Free)', tier: 'low' },
          { id: 'glm-4v-plus', name: 'GLM-4V-Plus (Vision)', tier: 'ultra' },
        ],
      },
      xunfei: {
        name: '讯飞星火',
        apiKey: xunfeiApiKey,
        enabled: !!xunfeiApiKey,
        model: 'lite',
        priority: 6,
        supportsVision: false,
      },
      baidu: {
        name: '百度文心',
        apiKey: baiduApiKey,
        secretKey: baiduSecretKey || '',
        enabled: !!baiduApiKey,
        model: 'ERNIE-Bot',
        priority: 7,
        supportsVision: false,
      },
      alibaba: {
        name: '通义千问',
        apiKey: alibabaApiKey,
        enabled: !!alibabaApiKey,
        model: process.env.QWEN_MODEL || 'qwen-max',
        priority: 8,
        supportsVision: true,
        availableModels: [
          { id: 'qwen-max', name: 'Qwen-Max', tier: 'ultra' },
          { id: 'qwen-plus', name: 'Qwen-Plus', tier: 'high' },
          { id: 'qwen-turbo', name: 'Qwen-Turbo', tier: 'medium' },
          { id: 'qwen-long', name: 'Qwen-Long (10M tokens)', tier: 'high' },
          { id: 'qwen-vl-max', name: 'Qwen-VL-Max (Vision)', tier: 'ultra' },
          { id: 'qwen-vl-plus', name: 'Qwen-VL-Plus (Vision)', tier: 'high' },
          { id: 'qwen-coder-plus', name: 'Qwen-Coder-Plus', tier: 'high' },
          { id: 'qwen2.5-72b-instruct', name: 'Qwen2.5-72B', tier: 'ultra' },
          { id: 'qwen2.5-32b-instruct', name: 'Qwen2.5-32B', tier: 'high' },
          { id: 'qwen2.5-14b-instruct', name: 'Qwen2.5-14B', tier: 'medium' },
          { id: 'qwen2.5-7b-instruct', name: 'Qwen2.5-7B', tier: 'low' },
        ],
      },
      huggingface: {
        name: 'HuggingFace',
        apiKey: huggingFaceToken,
        enabled: !!huggingFaceToken,
        model: 'mistralai/Mistral-7B-Instruct-v0.2',
        priority: 9,
        supportsVision: false,
      },
    };
  }

  getAvailableProviders() {
    return Object.entries(this.providers)
      .filter(([, provider]) => provider.enabled)
      .sort(([, a], [, b]) => a.priority - b.priority)
      .map(([key, provider]) => ({ key, ...provider }));
  }

  getAvailableProvider() {
    const providers = this.getAvailableProviders();
    return providers.length > 0 ? providers[0] : null;
  }

  getStatus() {
    const available = this.getAvailableProviders();
    return {
      available: available.length > 0,
      provider: available[0]?.name || 'local-fallback',
      configuredProviders: available.map((p) => p.name),
      message:
        available.length > 0
          ? `${available.length} provider(s) configured`
          : 'No cloud providers configured, using local fallback',
    };
  }

  async testConnection() {
    const availableProviders = this.getAvailableProviders().map((p) => p.name);
    if (availableProviders.length === 0) {
      return {
        success: false,
        message: 'No LLM providers configured',
        provider: 'local-fallback',
        response: null,
        availableProviders,
        results: [],
      };
    }

    const result = await this.generateResponse('Reply with one short sentence: connection ok.', {
      temperature: 0,
      maxTokens: 64,
    });

    return {
      success: result.success,
      message: result.success ? 'LLM connection test completed' : 'LLM connection test failed',
      provider: result.provider,
      response: result.content,
      availableProviders,
      results: result.attempts || [],
    };
  }

  async analyze(payload = {}) {
    const prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
    const stockCode = payload.stockCode || 'UNKNOWN';
    const result = await this.generateResponse(prompt, {
      temperature: payload.temperature ?? 0.4,
      maxTokens: payload.maxTokens ?? 1500,
    });

    if (result.success && result.content) {
      return result.content;
    }

    return this.localFallback(payload.agentId, stockCode);
  }

  async generateResponse(prompt, options = {}) {
    const signal = _requestSignal(options);
    if (signal?.aborted) {
      return _cancelledResult(signal);
    }
    const temperature = options.temperature ?? 0.4;
    const maxTokens = options.maxTokens ?? 1024;
    const requestedProvider = String(options.provider || '')
      .trim()
      .toLowerCase();
    // [T-056] 入口即剥内部路由 id(见 _stripInternalCompositeModel):本层及上游只认裸模型名。
    const requestedModel = _stripInternalCompositeModel(options.model);

    if (!prompt || !prompt.trim()) {
      return {
        success: false,
        content: 'Prompt is empty',
        provider: 'none',
        attempts: [],
      };
    }

    const allProviders = this.getAvailableProviders();
    let providers = allProviders;

    if (requestedProvider) {
      const primary = allProviders.filter((p) => p.key === requestedProvider);
      if (primary.length === 0) {
        return {
          success: false,
          content: `Provider not configured: ${requestedProvider}`,
          provider: 'none',
          attempts: [],
          availableProviders: allProviders.map((p) => p.key),
        };
      }
      // [T-049] 请求内跨 provider 兜底(门控 KHY_API_POOL_CASCADE 默认开):主
      // provider 失败后按 priority 落下一启用 provider,不再「只留一个、失败即
      // 整体失败」。门关 → 逐字节回退今日的只留主 provider(金帧对比见测试)。
      // 诚实边界:循环里每个 attempt 都如实记录实际应答/失败的 provider 名;主
      // provider 始终排第一(下方排序比较器钉死),不被模型匹配分挤到后面。
      providers = _apiPoolCascadeEnabled()
        ? [
            ...primary,
            ...allProviders
              .filter((p) => p.key !== requestedProvider)
              .sort((a, b) => a.priority - b.priority),
          ]
        : primary;
    }

    if (requestedModel && providers.length > 1) {
      const scoreByModel = (provider) => {
        if (provider.model === requestedModel) {
          return 3;
        }
        if (
          Array.isArray(provider.availableModels) &&
          provider.availableModels.some((m) => m.id === requestedModel)
        ) {
          return 2;
        }
        return 0;
      };
      providers = [...providers].sort((a, b) => {
        // 主 provider 钉死在首位:模型匹配分只用来排「备胎」之间的次序。
        if (requestedProvider) {
          if (a.key === requestedProvider) return -1;
          if (b.key === requestedProvider) return 1;
        }
        const diff = scoreByModel(b) - scoreByModel(a);
        if (diff !== 0) {
          return diff;
        }
        return a.priority - b.priority;
      });
    }

    const attempts = [];
    // 同上游预跳过的请求内账本:key=resolved 上游端点,value=首个撞它的失败记录。
    const failedUpstreams = new Map();

    for (const provider of providers) {
      if (signal?.aborted) {
        return _cancelledResult(signal);
      }
      // Skip non-vision providers when images are present
      if (options.images && options.images.length > 0 && !provider.supportsVision) {
        attempts.push({ provider: provider.name, success: false, error: 'No vision support' });
        continue;
      }

      // 同上游预跳过:同一请求内已失败且上游端点相同的 OpenAI 兼容 provider 不再重发——
      // 免费级联里 zen 池失败后,OPENAI_BASE_URL 指到同一端点的 openai 通道会把同一个
      // 429「Endpoint is unavailable」原样再等一轮。门控 KHY_SKIP_SAME_UPSTREAM_RETRY。
      const _upKey = _sameUpstreamSkipEnabled() ? _openAIUpstreamKey(provider) : null;
      if (_upKey && failedUpstreams.has(_upKey)) {
        const prev = failedUpstreams.get(_upKey);
        attempts.push({
          provider: provider.name,
          success: false,
          error: `与 ${prev.provider} 同上游端点，本次请求内跳过重复尝试`,
          errorType: prev.errorType,
          virtualSkip: true,
        });
        continue;
      }

      // ── 免费配额墙跨请求跳过 ────────────────────────────────────────────
      // 同一个免费模型上次撞的是「配额用尽」(retry-after 以小时计,按出口 IP 共享)时,
      // 本次不再真发请求:省掉 1-2s 与一句误导人的「仍继续尝试」,且立刻把真因送到用户
      // 面前。墙有 ETA,到点账本里的 lastQuotaResetAt 过期 → 自动恢复探测,无需人工干预。
      // 判据取**本次请求的那个模型**而非整个 provider:墙虽按 IP 共享,逐模型判更保守,
      // 不会因为一个模型墙了就把用户自己配了真 key 的路由也一并拦掉。
      const _wallHit = _zenQuotaWallBlocked(provider, requestedModel || provider.model);
      if (_wallHit) {
        if (options && typeof options.onChunk === 'function') {
          options.onChunk({ type: 'notice', text: _wallHit });
        }
        attempts.push({
          provider: provider.name,
          success: false,
          error: _wallHit,
          // rate_limit 是 request-scoped(fallbackEligibilityPolicy 按 HTTP 码硬判 429→request):
          // 不甩远端、不凑跨通道网络证据、不进熔断。
          errorType: 'rate_limit',
          virtualSkip: true,
        });
        continue;
      }

      // 选中不稳定模型的提前告知:发请求前把近期失败率/配额墙与更稳的替代端到用户面前。
      // 只对真实 Zen 端点生效,门关/无样本 → 静默。
      _noteZenStabilityNotice(provider, requestedModel || provider.model, options);

      try {
        const result = await this.callProvider(provider, prompt, {
          temperature,
          maxTokens,
          images: options.images,
          model: requestedModel || provider.model,
          tools: options.tools,
          // 原始工具定义（含服务端工具 type 字段如 web_search_20250305）：
          // 与 tools 同源但未被 normalizeAnthropicTools 收敛，api 路径按需择优。
          rawTools: options.rawTools,
          structuredMessages: options.structuredMessages,
          // 原始 Anthropic 消息（content 数组内仍带 tool_use/tool_result 块）：
          // structuredMessages 已被网关扁平成纯文本，工具回合历史只在 rawMessages 里。
          rawMessages: options.rawMessages,
          system: options.system,
          onChunk: options.onChunk,
          thinking: options.thinking,
          // 采样/控制参数透传：tool_choice 决定「必须/只能调某个工具」，
          // 少了它 Claude Code 的 forced tool_use 到不了 OpenAI 上游。
          toolChoice: options.toolChoice,
          signal,
        });
        if (signal?.aborted) {
          return _cancelledResult(signal);
        }
        // callProvider now returns { content, tokenUsage, thinking?, toolUseBlocks?, finishReason? } or a plain string (legacy)
        const content = typeof result === 'string' ? result : result?.content;
        const tokenUsage = typeof result === 'object' ? result?.tokenUsage : null;
        const thinking = typeof result === 'object' ? result?.thinking : null;
        const toolUseBlocks = typeof result === 'object' ? result?.toolUseBlocks : null;
        const finishReason = typeof result === 'object' ? result?.finishReason || null : null;

        // 判据见 services/reasoning/artifactArbiter.js：只产出思考过程的回合不是传输失败。
        const _turn = arbitrateTurn({ content, thinking, toolUseBlocks, finishReason });
        if (_turn.kind !== 'empty') {
          attempts.push({
            provider: provider.name,
            success: true,
            // [DESIGN-ARCH-228] 真正应答的模型串。没有它，上层只能拿
            // `requestedModel || provider.model`（= 请求的那一个）当「谁答的」——
            // 池级级联换过池时，请求的模型与应答的通道来自不同的池，拼出来的
            // (model, adapter) 是一个从未同时工作过的组合，下次启动照着它启动
            // 就是「成功全靠猜」。这里把事实留在线上。
            model: requestedModel || provider.model,
          });
          _noteZenStability(provider, requestedModel || provider.model, true);
          const _reasoningTokens =
            typeof result === 'object' && result ? Number(result.reasoningTokens) || 0 : 0;
          const _reasoningText = String(_turn.process || thinking || '');
          const _reasoningUnreturned = Boolean(
            (typeof result === 'object' && result && result.reasoningUnreturned === true) ||
              (_reasoningTokens > 0 && !_reasoningText.trim())
          );
          return {
            success: true,
            content: _turn.product,
            provider: provider.name,
            model: requestedModel || provider.model,
            tokenUsage: tokenUsage || null,
            // 过程通道：思考原文照常上行（reasoning-only 回合时它是本轮唯一产出）。
            thinking: _turn.process || undefined,
            reasoning: _turn.process || undefined,
            reasoningTokens: _reasoningTokens,
            reasoningUnreturned: _reasoningUnreturned,
            toolUseBlocks:
              Array.isArray(toolUseBlocks) && toolUseBlocks.length > 0 ? toolUseBlocks : undefined,
            finishReason: _turn.stopReason || undefined,
            attempts,
            availableProviders: providers.map((p) => p.name),
          };
        }

        // Tag empty replies explicitly with finish-reason diagnostics so the
        // user sees *why* the model produced no text instead of a generic
        // "Empty response". An empty HTTP-200 means the channel is healthy but
        // the model produced no text — NOT a degraded channel. aiGateway
        // excludes `empty` from the transient cooldown map; leaving errorType
        // unset would let it fall through to `unknown`, which carries a ~20s
        // cross-request cooldown and forced every re-ask within the window to
        // fast-fail. Mirrors relayApiAdapter.
        let emptyReason = 'Empty response';
        const _fr = finishReason || null;
        if (_fr === 'content_filter' || _fr === 'SAFETY') {
          emptyReason = '内容被模型安全策略过滤，请换个表述重试';
        } else if (_fr === 'length' || _fr === 'MAX_TOKENS') {
          emptyReason =
            '模型输出长度超限（max_tokens 过小或上下文已满），请增大 max_tokens 或缩短输入';
        } else if (_fr === 'tool_calls' || _fr === 'tool_use') {
          emptyReason = '模型仅返回了工具调用，未生成文本内容';
        } else if (typeof result === 'object' && result?.refusal) {
          emptyReason = `模型拒绝回答: ${result.refusal}`;
        } else if (_fr) {
          emptyReason = `模型未生成文本内容（finish_reason=${_fr}），请重试或切换模型`;
        }
        attempts.push({
          provider: provider.name,
          success: false,
          error: emptyReason,
          errorType: 'empty',
          meta: {
            finishReason: _fr,
            hasToolCalls: !!(typeof result === 'object' && result?.toolUseBlocks?.length),
          },
        });
      } catch (error) {
        if (signal?.aborted || isAbortLikeError(error)) {
          return _cancelledResult(signal);
        }
        // Extract detailed API error from response body (axios stores in error.response.data)
        let detailedMsg = error.message || '';
        // 上游错误体的 `type` 与 `message` 是**两个字段**,都要带下来:
        // 「免费额度用尽」的词族同时匹配 type(FreeUsageLimitError) 与 message
        // (Free usage limit reached…),而有些上游只给 type、message 是泛泛一句。
        // 只取 message 会让 zenModelStability 的配额判据**换个措辞就失效**。
        let apiErrType = '';
        try {
          const respData = error.response && error.response.data;
          if (respData) {
            const apiErr = typeof respData === 'object' && respData.error;
            const apiMsg =
              typeof respData === 'string'
                ? respData
                : (apiErr && apiErr.message) || respData.message || '';
            // Include error code (e.g. 'insufficient_quota') for accurate classification
            const apiCode = (apiErr && apiErr.code) || '';
            if (apiMsg && apiCode && !apiMsg.toLowerCase().includes(apiCode.toLowerCase())) {
              detailedMsg = `${apiMsg} (${apiCode})`;
            } else if (apiMsg) {
              detailedMsg = apiMsg;
            }
            if (apiErr && typeof apiErr === 'object' && apiErr.type) {
              apiErrType = String(apiErr.type);
            }
          }
        } catch {
          /* ignore */
        }
        let errorType;
        // HTTP 状态码在本文件里被算了三次(error.status / error.statusCode /
        // error.response.status), hoist 成一处,顺带喂给 attemptEntry 与顶层 return。
        // 缺它会让 cliFailureEnvelope 的 _isActionableCause 只能靠文本正则触发 ——
        // 而 _isEnvironmentNoise 的未锚定正则含 `not found`,上游 404 自己的措辞会命中,
        // 把「模型已下线」降级成「没装 IDE」。详见 flagRegistry 的
        // KHY_API_POOL_STATUS_PASSTHROUGH 注释。
        const _poolStatusCode = Number(
          error.status || error.statusCode || (error.response && error.response.status) || 0
        );
        try {
          const { classifyAdapterError } = require('./gateway/adapters/_errorClassifiers');
          errorType = classifyAdapterError(
            { message: detailedMsg || error.message },
            { statusCode: _poolStatusCode }
          );
        } catch {
          /* classification unavailable */
        }
        const attemptEntry = {
          provider: provider.name,
          success: false,
          error: detailedMsg || error.message,
          ...(errorType ? { errorType } : {}),
          // 门控关 → 不出现该字段,下游逐字节回到 sc 恒 0 的今日行为。
          ...(_poolStatusPassthroughOn() ? { statusCode: _poolStatusCode } : {}),
        };
        // Debug: log raw errors from providers so we can improve classification.
        // Remove or gate behind KHY_DEBUG_PROVIDER_ERRORS=1 once stable.
        if (process.env.KHY_DEBUG_PROVIDER_ERRORS) {
          console.error(
            '[multiFreeService] provider=' +
              provider.name +
              ' errorType=' +
              (errorType || '(unclassified)') +
              ' status=' +
              (error.status || error.response?.status || '?') +
              ' rawError=' +
              JSON.stringify(detailedMsg || error.message).substring(0, 200)
          );
        }
        attempts.push(attemptEntry);
        // 登记这条失败的上游端点(同上游预跳过用)+ 记一次稳定度失败样本。
        // 空响应不记:它是模型行为毛刺不是通道健康信号(与 aiGateway 的 empty 免冷却同策)。
        if (_upKey) {
          failedUpstreams.set(_upKey, {
            provider: provider.name,
            errorType: errorType || 'unknown',
          });
        }
        _noteZenStability(provider, requestedModel || provider.model, false, {
          errorType: errorType || 'unknown',
          statusCode:
            error.status || error.statusCode || (error.response && error.response.status) || 0,
          // 配额墙判据的原料:上游原文(type + message)与「墙到几点解除」。
          // retryWithBackoff.parseRetryAfter 是**未钳制**的原始时长(数字秒/HTTP-date),
          // 返回 undefined 表示上游没给或已过期——刻意不用 utils/parseRetryAfterCooldown,
          // 那个为 key 池冷却而钳到 10 分钟,会把 17.3h 的墙少算 17 小时。
          errorMsg: [apiErrType, detailedMsg].filter(Boolean).join(' '),
          ...(_quotaResetAtOf(error) > 0 ? { quotaResetAt: _quotaResetAtOf(error) } : {}),
        });
      }
    }

    if (signal?.aborted) {
      return _cancelledResult(signal);
    }

    // 一个 provider 都没被尝试过(attempts 为空)= **配置/可用性**问题,不是通道健康问题。
    // 典型成因:用户把 key 都放在 apiKeyPool 里、env 里没有裸 API key,而本次请求又没解析出
    // pool provider(空 model / 无 apiPoolProvider)→ apiAdapter 走 getService() 拿到的实例
    // 里每个 provider 都是 enabled:false → 下面的 for 循环一次都没进 → 旧代码返回
    // 「All providers failed」+ errorType 'unknown'。
    //
    // 为什么这条必须单独成一类:上游 recordFailureEarly 直接把顶层 errorType 记成该通道的
    // 失败,而 'unknown' 是**熔断合格**类型(_recordAdapterFailure 的 circuitEligible 只排除
    // network/timeout/rate_limit/overloaded/cancelled/empty)。于是连续 3 次「根本没试」被
    // 当成「通道连挂 3 次」→ circuitOpen → 冷却指数放大到 300s 上限,且熔断态下 fast-fail 的
    // 探测放行被关闭、api 通道的自愈深探针又要求 generation 成功(同样解析不出 provider)
    // → 谁都救不回来,就是用户报的「一次失败永久失败,无法恢复」。
    //
    // 'no_provider' 刻意**不在** _TRANSIENT_COOLDOWN_MS 里、也**不**进 circuitEligible
    // (与 `empty` 同策):它零冷却 —— 下一个请求立刻重新判定。这是对的,因为这类失败不花
    // 网络代价,而且它随时可能因为「用户刚配好 key」或「pool 解析成功」而消失。
    if (attempts.length === 0) {
      const noProviderMsg =
        providers.length === 0
          ? '没有可用的 API 通道:环境变量里没有 API key,本次请求也没解析出 key 池 provider。用 `khy key list` 看池、`khy model` 指定模型(形如 api:<池名>:<模型>)'
          : '没有 provider 被实际尝试(全部被前置条件跳过)';
      return {
        success: false,
        content: '',
        provider: 'none',
        error: noProviderMsg,
        errorType: 'no_provider',
        attempts,
        availableProviders: providers.map((p) => p.name),
      };
    }

    // If every provider returned empty (and none threw), surface the failure as
    // `empty` at the top level too: recordFailureEarly (aiGateway) reads the
    // top-level errorType to decide the cooldown, and `empty` is cooldown-free.
    const allEmpty =
      attempts.length > 0 && attempts.every((a) => a.success === false && a.errorType === 'empty');

    // Use the last failed attempt's error as the primary error. Never return
    // localFallback as `content` — that template is quant-analysis text, not a
    // chat response, and propagating it as content misleads users and the
    // circuit breaker (which reads `content` for error classification).
    const lastFailedAttempt = attempts.filter((a) => !a.success && a.error).pop();

    return {
      success: false,
      content: '', // no fake content — callers must check `success` first
      provider: 'local-fallback',
      error: lastFailedAttempt?.error || 'All providers failed',
      errorType: allEmpty ? 'empty' : lastFailedAttempt?.errorType || 'unknown',
      // 顶层也带上,供 apiAdapter:762 的 `Number(lastAttempt && lastAttempt.statusCode)`
      // 取用——它已经在那儿算了,只是上游从来没喂过。门控关 → 字段不出现,行为不变。
      ...(_poolStatusPassthroughOn()
        ? { statusCode: Number(lastFailedAttempt && lastFailedAttempt.statusCode) || 0 }
        : {}),
      attempts,
      availableProviders: providers.map((p) => p.name),
    };
  }

  async callProvider(provider, prompt, opts) {
    switch (provider.key) {
      case 'opencode-zen':
        return this.callOpenAI(provider, prompt, opts);
      case 'google':
        return this.callGoogle(provider, prompt, opts);
      case 'groq':
        return this.callGroq(provider, prompt, opts);
      case 'openrouter':
        return this.callOpenRouter(provider, prompt, opts);
      case 'openai':
        return this.callOpenAI(provider, prompt, opts);
      case 'anthropic':
        return this.callAnthropic(provider, prompt, opts);
      case 'trae':
        return this.callOpenAI(provider, prompt, opts);
      case 'zhipu':
        return this.callZhipu(provider, prompt, opts);
      case 'xunfei':
        return this.callXunfei(provider, prompt, opts);
      case 'baidu':
        return this.callBaidu(provider, prompt, opts);
      case 'alibaba':
        return this.callAlibaba(provider, prompt, opts);
      case 'huggingface':
        return this.callHuggingFace(provider, prompt, opts);
      default:
        throw new Error(`Unsupported provider: ${provider.key}`);
    }
  }

  async callGoogle(provider, prompt, opts) {
    const model = opts.model || provider.model || MODELS.freeGoogle;
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${provider.apiKey}`;

    // Build parts: images first (if any), then text
    const parts = [];
    if (opts.images && opts.images.length > 0) {
      for (const block of toGoogleInlineData(opts.images)) {
        parts.push(block);
      }
    }
    parts.push({ text: prompt });

    const response = await postWithDeadConnRetry(
      url,
      {
        contents: [{ parts }],
        generationConfig: {
          temperature: opts.temperature,
          maxOutputTokens: opts.maxTokens,
        },
      },
      {
        headers: { 'Content-Type': 'application/json' },
        timeout: 30000,
        signal: opts.signal,
      },
      provider.name
    );

    const content = response.data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const finishReason = response.data?.candidates?.[0]?.finishReason || null;
    const meta = response.data?.usageMetadata;
    const tokenUsage = meta
      ? {
          inputTokens: meta.promptTokenCount || 0,
          outputTokens: meta.candidatesTokenCount || 0,
          totalTokens: meta.totalTokenCount || 0,
        }
      : null;
    return { content, tokenUsage, finishReason };
  }

  async callGroq(provider, prompt, opts) {
    const model = opts.model || provider.model || MODELS.freeGroq;
    const response = await postWithDeadConnRetry(
      'https://api.groq.com/openai/v1/chat/completions',
      {
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
      },
      {
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 30000,
        signal: opts.signal,
      },
      provider.name
    );

    const content = response.data?.choices?.[0]?.message?.content || '';
    const finishReason = response.data?.choices?.[0]?.finish_reason || null;
    const usage = response.data?.usage;
    const tokenUsage = usage
      ? {
          inputTokens: usage.prompt_tokens || 0,
          outputTokens: usage.completion_tokens || 0,
          totalTokens: usage.total_tokens || 0,
          ...normalizeCacheUsage(usage),
        }
      : null;
    return { content, tokenUsage, finishReason };
  }

  async callOpenRouter(provider, prompt, opts) {
    const model = opts.model || provider.model;
    const response = await postWithDeadConnRetry(
      'https://openrouter.ai/api/v1/chat/completions',
      {
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
      },
      {
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': require('../constants/serviceDefaults').HTTP_REFERER,
          'X-Title': 'khy OS',
        },
        timeout: 30000,
        signal: opts.signal,
      },
      provider.name
    );

    const content = response.data?.choices?.[0]?.message?.content || '';
    const finishReason = response.data?.choices?.[0]?.finish_reason || null;
    const usage = response.data?.usage;
    const tokenUsage = usage
      ? {
          inputTokens: usage.prompt_tokens || 0,
          outputTokens: usage.completion_tokens || 0,
          totalTokens: usage.total_tokens || 0,
          ...normalizeCacheUsage(usage),
        }
      : null;
    return { content, tokenUsage, finishReason };
  }

  async callOpenAI(provider, prompt, opts) {
    // Support custom base URL (relay/proxy) via OPENAI_BASE_URL env
    // Strip trailing /v1 if present to prevent double /v1/v1 paths
    let baseUrl = provider.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com';
    baseUrl = baseUrl.replace(/\/v1\/?$/, '');
    // 本机桥接端点挂起预检（2026-12-10 报障「迟迟无响应」）：adb forward 类桥
    // 会出现 TCP 可连但手机侧永不回数据的挂起态 —— 正式请求要烧满 120s HTTP
    // 超时 × 重试预算才结算失败。回环端点应在毫秒级应答，先用短超时探测，
    // 挂起/拒连 → 立即抛出带指引的错误，不进正式请求。只对回环生效、门控
    // KHY_LOOPBACK_PREFLIGHT、实现异常 fail-open 放行（见 loopbackPreflight.js）。
    await require('./loopbackPreflight').preflightLoopbackEndpoint(baseUrl);
    const model = opts.model || provider.model;
    // per-provider 代理:provider 配置带 proxy 字段时,本次请求经其代理发出
    // (postWithDeadConnRetry 内剥离该内部字段并注入对应 agent);不带则直连不变。
    const _proxyCfg = String(provider.proxy || '').trim()
      ? { _providerProxyUrl: String(provider.proxy).trim() }
      : {};

    // Build message content: multimodal array if images present, plain string otherwise
    let messageContent;
    if (opts.images && opts.images.length > 0) {
      messageContent = [...toOpenAIVisionBlocks(opts.images), { type: 'text', text: prompt }];
    } else {
      messageContent = prompt;
    }

    // Use structured messages if available, otherwise single user message
    //
    // rawMessages（网关 /v1/messages 入站的原始 Anthropic messages，content 数组里
    // 仍带 tool_use/tool_result 块）是**最高保真**源，与 _messageBuilder.resolveMessages
    // 的择优顺序一致。只吃 structuredMessages 时：它已被 proxyServer 把 content 扁平
    // 成纯文本、toolCalls/toolResults 拆到顶层字段，而下方 hasAnthropicToolBlocks 判据
    // 看的是 content 里的块 → 恒 false → convertMessagesAnthropicToOpenAI 不跑 →
    // 整个工具回合历史不到达 OpenAI 上游（上游只看到空 content + 一堆它不认识的字段）。
    // 没有 rawMessages 的调用方（本地 CLI / 其它服务路径）逐字节走老路。
    const _rawMsgs = Array.isArray(opts.rawMessages) ? opts.rawMessages : [];
    const _effectiveSystem = _hoistSystemFromRaw(_rawMsgs, opts.system);
    let messages =
      _rawMsgs.length > 0
        ? _rawMsgs
            .filter((m) => m && m.role !== 'system')
            .map((m) => ({
              ...m,
              ...(Array.isArray(m.content) ? { content: _anthropicImageBlocksToOpenAI(m.content) } : {}),
            }))
        : opts.structuredMessages && opts.structuredMessages.length > 0
          ? opts.structuredMessages.map((m) => ({ ...m }))
          : [{ role: 'user', content: messageContent }];

    // 注入 system prompt（CC 通过 opts.system 传入，OpenAI 协议需要 role:'system' 消息）
    if (_effectiveSystem && messages[0]?.role !== 'system') {
      messages.unshift({ role: 'system', content: _effectiveSystem });
    }

    // 追加模型身份信息到 system 消息末尾，防止小模型幻觉编造身份
    if (model) {
      const sysIdx = messages.findIndex((m) => m.role === 'system');
      const identityHint = `\n\n[Model Identity] You are ${model}, served through KHY gateway. Do not fabricate a different identity or claim to be running in any specific IDE environment.`;
      if (sysIdx >= 0) {
        messages[sysIdx] = {
          ...messages[sysIdx],
          content: (messages[sysIdx].content || '') + identityHint,
        };
      } else {
        messages.unshift({ role: 'system', content: identityHint.trim() });
      }
    }

    // 当使用 structuredMessages 且有图片时，将图片注入到最后一条 user 消息
    // rawMessages 路不走这里：它的 content 里已内联图片块（上面刚转成 OpenAI vision
    // 块），再注入一次就是同一张图发两遍。
    if (
      _rawMsgs.length === 0 &&
      opts.structuredMessages &&
      opts.structuredMessages.length > 0 &&
      opts.images &&
      opts.images.length > 0
    ) {
      const imageBlocks = toOpenAIVisionBlocks(opts.images);
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'user') {
          const textContent =
            typeof messages[i].content === 'string'
              ? messages[i].content
              : Array.isArray(messages[i].content)
                ? messages[i].content.map((c) => c.text || '').join('')
                : String(messages[i].content || '');
          messages[i] = {
            ...messages[i],
            content: [...imageBlocks, { type: 'text', text: textContent }],
          };
          break;
        }
      }
    }

    // OpenCode Zen free gate: fingerprint headers + forced stream:true.
    // Session/request ids are generated locally (zenGatekeeper) — no shared key.
    const _zen = (() => {
      try {
        return require('./zenGatekeeper').isZenEndpoint(baseUrl);
      } catch {
        return false;
      }
    })();
    let _zenHeaders = null;
    if (_zen) {
      try {
        _zenHeaders = require('./zenGatekeeper').buildZenHeaders();
      } catch {
        _zenHeaders = null;
      }
    }
    const _chatHeaders = () => ({
      ...( _zenHeaders || {}),
      Authorization: `Bearer ${provider.apiKey}`,
      'Content-Type': 'application/json',
    });

    // 小模型判定(单一真源):决定 (a) 是否剥离 tools 声明 (b) 工具块消息如何降级。
    // 必须在消息转换之前判定——若剥离 tools 却仍用 hasTools=true 转换,消息里会残留
    // role:'tool'/'tool_calls' 而顶层无 tools 声明,严格 OpenAI 兼容端点(stepfun
    // step_plan 等)返回 HTTP 400 "Unrecognized chat message"。
    // 通道身份随 opts 传入:判定要看的是「这条端点收不收 tools」,不只「这个模型行不行」。
    const _isSmallModel = _decideStripTools(model, {
      ...opts,
      provider: String((provider && (provider.name || provider.id)) || ''),
      endpoint: String((provider && provider.baseUrl) || ''),
    });

    // Convert Anthropic tool_use/tool_result content blocks to OpenAI format
    // (structuredMessages from ai.js may contain tool_use/tool_result arrays).
    // 小模型 → hasTools=false:工具块内联为纯文本,绝不产生 role:'tool' 消息。
    const hasAnthropicToolBlocks = messages.some(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((b) => b.type === 'tool_use' || b.type === 'tool_result')
    );
    if (hasAnthropicToolBlocks) {
      messages = convertMessagesAnthropicToOpenAI(messages, !_isSmallModel);
    }

    // ── Agnes 网关 max_tokens 钳位(KHY_AGNES_MAX_TOKENS_CLAMP,默认开)────────────
    // Agnes 网关(国际站 apihub.agnes-ai.com / 中国站 api.agnes-ai.cn)对 max_tokens
    // 有 65536 硬上限;khyos 无 Agnes 输出上限元数据(maxTokensPolicy 放行),调用方
    // 显式携带的更高值(如经本地代理的 agent CLI 发 128000)会原样到达上游 → 400
    // 「max_tokens 不能超过 65536」。与 callZhipu 的 GLM 视觉钳位同款:命中 Agnes
    // 目标时收进 [1, 上限];其余原样透传;门关 / 叶子缺失 → 逐字节回退。
    let _maxTokens = opts.maxTokens;
    try {
      const { clampMaxTokensForAgnes } = require('./gateway/agnesMaxTokens');
      _maxTokens = clampMaxTokensForAgnes(model, opts.maxTokens, process.env, baseUrl);
    } catch {
      /* fail-soft: 叶子不可用 → 原样透传 */
    }

    let requestBody = {
      model,
      messages,
      temperature: opts.temperature,
      max_tokens: _maxTokens,
    };

    // Inject tool definitions for native function calling.
    // Small models (flash-lite, mini, 7b, etc.) typically don't support function calling;
    // sending tools causes 400 errors on providers like sensenova.
    // Exceptions: deepseek-v4-flash, sensenova-6.7-flash-lite are full-size models with tool calling.
    let _toolsSkippedReason = '';
    if (opts.tools && opts.tools.length > 0) {
      if (_isSmallModel) {
        _toolsSkippedReason = require('./gateway/modelToolingCapability').stripToolsNotice(model);
        if (opts.onChunk) {
          opts.onChunk({ type: 'notice', text: _toolsSkippedReason });
        }
      } else {
        requestBody.tools = opts.tools.map((t) => ({
          type: 'function',
          function: {
            name: t.name,
            description: t.description,
            parameters: t.input_schema || t.parameters || { type: 'object', properties: {} },
          },
        }));
      }
    }

    // tool_choice 透传。canonical.toolChoice 已经是 OpenAI 侧拼写
    // （'auto' / 'required' / {type:'function',function:{name}}，见 shared
    // protocolConverter/anthropic.js:81-85 的入站映射），原样上线即可。
    // 少了它，Claude Code 的 forced tool_use（tool_choice.type='tool'）到不了
    // OpenAI 上游，模型可自行决定不调工具 → 工具回合断掉。
    // 与 tools 同生共死：没有 tools 声明时带 tool_choice 会被严格端点 400，
    // 所以只在此处（tools 已定型、小模型剥离门已生效）才写。
    // 400 重试路径 _retryWithoutTools 删 tools 时连带删 tool_choice，口径一致。
    if (opts.toolChoice != null && requestBody.tools) {
      requestBody.tool_choice = opts.toolChoice;
    }

    // 同一进程里已经证实过「这条路由要求 assistant 历史带 reasoning」时，后续请求直接补齐，
    // 不再每轮先吃一次 400 再重试。首次发现仍走下面的 400 重试。
    const _routeEchoKey = `${baseUrl}|${model}`;
    if (_reasoningEchoRoutes.has(_routeEchoKey)) {
      const echoed = _withReasoningEcho(requestBody);
      if (echoed) {
        requestBody = echoed;
      }
    }

    // ── Helper: retry after a 400 by stripping the payload bits a strict provider may reject ──
    // Fires on 400 when the body carries tools and/or stream_options; strips whichever exist so
    // the request can succeed (API key is valid — only the payload was rejected). Stripping
    // stream_options degrades usage reporting to today's behavior (ctx may stay 0), not a regression.
    //
    // 通道拒收的记忆(P2):「带 tools 被拒 → 去掉 tools 重试 → 成功」是一次**有对照的证据**,
    // 证明这条端点收不了 tools —— 那是**端点属性**,不是模型属性,所以按通道键记(见
    // toolCapabilityStore.recordRouteRejectsFrom)。记下之后同一个通道下一轮会在剥离门直接
    // 剥掉,不再重复付这个 400 往返。
    //
    // 只在**重试真的成功**之后才记:`_toolsStrippedForRetry` 由 _retryWithoutTools 置起,
    // 成功路径消费它。仅凭「看到 400 且当时带着 tools」不足以下结论 —— 那个 400 可能因为
    // 别的字段,归因错误会把一条正常通道永久标成拒收。
    // Zen free body gate: stream:true + tools must include "bash" and "read"
    // (mitmproxy-captured FreeTierError contract). Apply after caller tools so
    // we only fill gaps; never strip a caller's real tool declarations.
    const _zenHadCallerTools = Array.isArray(requestBody.tools) && requestBody.tools.length > 0;
    if (_zen) {
      try {
        require('./zenGatekeeper').applyZenBodyGate(requestBody, {
          hadCallerTools: _zenHadCallerTools,
        });
      } catch {
        /* gate leaf unavailable → leave body as built */
      }
    }

    let _toolsStrippedForRetry = false;
    let _reasoningEchoApplied = false;
    const _routeIdentity = () => ({
      provider: String((provider && (provider.name || provider.id)) || ''),
      endpoint: String((provider && provider.baseUrl) || ''),
      model,
      // 写键必须带 adapter 段:剥离门(读侧)的 _routeParts 里 adapter=opts.adapterKey('api')
      // 优先于 provider,routeKey 取 `adapter || provider` 做通道段。这里漏了它,写出的键
      // 是 `commandcode-free::host::model` 而读的是 `api::host::model`,记忆永远命中不了,
      // 同一条通道每轮都重付 400 往返(2026-12-15 实测 dump 连续 5 轮 tools→400→剥→成功)。
      adapter: opts.adapterKey,
    });
    const _rememberRouteRejectsTools = () => {
      // 思考回传也参与过重试时，「剥 tools 后成功」不再是 tools 被拒的干净对照证据。
      if (!_toolsStrippedForRetry || _reasoningEchoApplied) {
        return;
      }
      _toolsStrippedForRetry = false; // 一次证据只记一次
      try {
        require('./gateway/toolCapabilityStore').recordRouteRejectsFrom({
          ..._routeIdentity(),
          source: 'http-400',
        });
      } catch {
        /* best effort —— 记忆失败绝不影响本次请求 */
      }
    };
    const _retryWithoutTools = async (err, baseBody) => {
      if (err.response?.status !== 400) {
        return null;
      }
      // 形状不匹配的 400(模型根本不走 chat/completions)剥 tools 也救不了:
      // 立刻放弃本次 attempt,让池轮换/通道回落拿到真实错误,而不是再付一次注定失败的
      // 往返(2026-12-15 实测:claude-opus-4-8 连吃两次 400 后被误诊成 Key 失效)。
      if (_errMeansModelShapeUnsupported(err)) {
        return null;
      }
      const srcBody = baseBody || requestBody;
      if (!srcBody.tools && !srcBody.stream_options) {
        return null;
      }
      const retryBody = { ...srcBody };
      if (retryBody.tools) {
        delete retryBody.tools;
        delete retryBody.tool_choice;
        _toolsStrippedForRetry = true;
        if (opts.onChunk) {
          opts.onChunk({
            type: 'notice',
            text: `模型 ${model} 拒绝了工具调用请求 (HTTP 400)，已自动去除工具定义重试`,
          });
        }
      }
      // stream_options 是标准 OpenAI 字段，但少数不守规矩的网关会拒收未知键。
      // **只在 400 报文真的点名它时才剥**——沿用 adaptiveParamStrip.detectUnsupportedParams
      // 的同一条判据（错误文本含参数名才认为是被它拒的）。历史上这里无条件剥，等于每次
      // 400 都自愿放弃 usage 回流：重试成功了，但这一回合底栏 ctx 必停在 0，正是
      // KHY_STREAM_USAGE 要修的病。报文读不到（空体）时保守回退无条件剥 —— 没有信息
      // 就不赌，保持「请求能过去」优先于「usage 能回来」。
      if (
        retryBody.stream_options &&
        (_errImplicatesParam(err, 'stream_options') || _hasNoUpstreamErrorBody(err))
      ) {
        delete retryBody.stream_options;
      }
      return retryBody;
    };

    const _postStreamBody = (body) =>
      postWithDeadConnRetry(
        `${baseUrl}/v1/chat/completions`,
        body,
        {
          headers: _chatHeaders(),
          timeout: opts.timeoutMs || 120000,
          responseType: 'stream',
          signal: opts.signal,
          ..._proxyCfg,
        },
        provider.name
      );
    const _postJsonBody = (body) =>
      postWithDeadConnRetry(
        `${baseUrl}/v1/chat/completions`,
        body,
        {
          headers: _chatHeaders(),
          timeout: 30000,
          signal: opts.signal,
          ..._proxyCfg,
        },
        provider.name
      );
    // 400 恢复顺序：先补齐 assistant 历史的思考回传（tools 保持原样），仍 400 再剥 tools。
    // 顺序反过来会把「思考缺失」的 400 误记成「通道拒收 tools」。
    const _sendWith400Recovery = async (postFn) => {
      try {
        return await postFn(requestBody);
      } catch (err) {
        if (_zen) {
          _noteZenRetirement(err, model);
        }
        if (err?.response?.status !== 400) {
          throw err;
        }
        let lastErr = err;
        let baseBody = requestBody;
        const echoed = _errMeansModelShapeUnsupported(err) ? null : _withReasoningEcho(baseBody);
        if (echoed) {
          _reasoningEchoApplied = true;
          if (typeof opts.onChunk === 'function') {
            opts.onChunk({
              type: 'notice',
              text: `模型 ${model} 要求历史消息携带思考内容 (HTTP 400)，已补回后重试`,
            });
          }
          try {
            const resp = await postFn(echoed);
            _reasoningEchoRoutes.add(_routeEchoKey);
            return resp;
          } catch (err2) {
            lastErr = err2;
            baseBody = echoed;
            if (err2?.response?.status !== 400) {
              throw err2;
            }
          }
        }
        const retryBody = await _retryWithoutTools(lastErr, baseBody);
        if (retryBody) {
          // Zen: stripped tools would fail the free-tier body gate on retry — re-inject.
          if (_zen) {
            try {
              require('./zenGatekeeper').applyZenBodyGate(retryBody, {
                hadCallerTools: false,
              });
            } catch {
              /* ignore */
            }
          }
          return await postFn(retryBody);
        }
        throw lastErr;
      }
    };

    // ── Streaming path: SSE for real-time output ────────────────────
    // Zen free gate requires stream:true even when the caller did not pass onChunk.
    // Provide a no-op so downstream chunk emissions stay safe when Zen forces the path.
    if (_zen && typeof opts.onChunk !== 'function') {
      opts = { ...opts, onChunk() {} };
    }
    if (typeof opts.onChunk === 'function' || _zen) {
      requestBody.stream = true;
      // Opt into usage reporting on the stream. OpenAI-compatible gateways (agnes, …) only emit a
      // trailing `usage` chunk when the request carries stream_options.include_usage — without it
      // tokenUsage stays null and the TUI shows `0% ctx (0/128k)`. Gated (KHY_STREAM_USAGE),
      // fail-soft, byte-revert when off. See services/streamUsageOptions.js.
      try {
        require('./streamUsageOptions').applyStreamUsage(requestBody, process.env);
      } catch {
        /* leaf unavailable → no opt-in */
      }

      const response = await _sendWith400Recovery(_postStreamBody);
      // 走到这里说明请求拿到了响应。若本次是「去掉 tools 之后重试成功」,那条对照证据成立
      // → 记住这条通道拒收 tools(下一轮剥离门直接剥,不再重复付 400 往返)。
      _rememberRouteRejectsTools();

      let content = '';
      let thinkingContent = ''; // reasoning_content 累积（流式思考，历史上整条路都丢）
      const reasoningExtractor = createReasoningStreamExtractor();
      const toolCallAccum = {}; // index → {name, arguments}
      let inputTokens = 0,
        outputTokens = 0;
      let cacheReadTokens = 0,
        cacheWriteTokens = 0;
      let finishReason = null; // OpenAI finish_reason (last chunk) — fed to the loop's stop_reason trust
      let reasoningTokens = 0;

      return new Promise((resolve, reject) => {
        let buffer = '';
        const stream = response.data;
        // Sliding idle timeout: reset on every chunk, reject when the remote
        // stalls (no chunks) longer than the threshold instead of hanging forever.
        const watchdog = createStreamIdleWatchdog(stream, reject, `${provider.name}/${model}`);

        stream.on('data', (chunk) => {
          watchdog.touch();
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop(); // keep incomplete line

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || !trimmed.startsWith('data: ')) {
              continue;
            }
            const payload = trimmed.slice(6);
            if (payload === '[DONE]') {
              continue;
            }

            try {
              const data = JSON.parse(payload);
              // finish_reason rides the terminal chunk (stop | length | tool_calls | content_filter)
              if (data.choices?.[0]?.finish_reason) {
                finishReason = data.choices[0].finish_reason;
              }

              // Usage rides the final chunk. With stream_options.include_usage the provider emits a
              // usage-only chunk whose `choices` is empty (delta undefined) → it MUST be read before
              // the `if (!delta) continue` guard below, otherwise the whole usage payload is dropped
              // and ctx stays 0 (the agnes `0% ctx` bug). Runs at most once per chunk, so hoisting it
              // above the guard is byte-equivalent for providers that piggyback usage on a delta chunk.
              if (data.usage) {
                inputTokens = data.usage.prompt_tokens || 0;
                outputTokens = data.usage.completion_tokens || 0;
                reasoningTokens = Math.max(reasoningTokens, reasoningTokensOf(data.usage));
                const _c = normalizeCacheUsage(data.usage);
                cacheReadTokens = _c.cacheReadInputTokens;
                cacheWriteTokens = _c.cacheWriteInputTokens;
                opts.onChunk({
                  type: 'cost',
                  cost: {
                    inputTokens,
                    outputTokens,
                    totalTokens: data.usage.total_tokens || inputTokens + outputTokens,
                  },
                });
                // 同时发 token_usage：网关的 Anthropic SSE 重组（proxyServer 的
                // onChunk）只认 `type:'token_usage'` 这一种形状，api 路径历来只发
                // `cost` → message_delta.usage 的 input_tokens 恒 0、output_tokens
                // 退化成 chunk 计数。两个 chunk 都发：cost 的老消费者
                // （aiManagementServer / replSession / queryEngine）不变，
                // token_usage 让代理侧拿到真实计数。字段名与 _cwStreamParser 发的那种
                // 逐字同形（inputTokens/outputTokens/cache*InputTokens）。
                opts.onChunk({
                  type: 'token_usage',
                  inputTokens,
                  outputTokens,
                  totalTokens: data.usage.total_tokens || inputTokens + outputTokens,
                  ...(cacheReadTokens || cacheWriteTokens
                    ? {
                        cacheReadInputTokens: cacheReadTokens,
                        cacheWriteInputTokens: cacheWriteTokens,
                      }
                    : {}),
                });
              }

              const delta = data.choices?.[0]?.delta;
              if (!delta) {
                continue;
              }

              // Unified reasoning extraction: native reasoning_content /
              // reasoning, inline <think> tags (cross-chunk safe) and
              // reasoning_tokens. Emits reasoning_delta + mirrored thinking.
              const rx = reasoningExtractor.push(data);
              if (rx.reasoning) {
                thinkingContent += rx.reasoning;
                emitReasoningChunk(opts.onChunk, rx.reasoning);
              }
              if (rx.content) {
                content += rx.content;
                opts.onChunk({ type: 'text', text: rx.content });
              }

              // Tool calls (streamed incrementally)
              if (delta.tool_calls) {
                for (const tc of delta.tool_calls) {
                  const idx = tc.index ?? 0;
                  if (!toolCallAccum[idx]) {
                    toolCallAccum[idx] = { id: '', name: '', arguments: '' };
                  }
                  if (tc.id) {
                    toolCallAccum[idx].id = tc.id;
                  }
                  if (tc.function?.name) {
                    toolCallAccum[idx].name = tc.function.name;
                  }
                  if (tc.function?.arguments) {
                    toolCallAccum[idx].arguments += tc.function.arguments;
                  }
                }
              }
            } catch {
              /* skip malformed SSE lines */
            }
          }
        });

        stream.on('end', () => {
          watchdog.clear();
          const tailRx = reasoningExtractor.flush();
          if (tailRx.content) {
            content += tailRx.content;
            opts.onChunk({ type: 'text', text: tailRx.content });
          }
          if (tailRx.reasoning) {
            thinkingContent += tailRx.reasoning;
            emitReasoningChunk(opts.onChunk, tailRx.reasoning);
          }
          const totalReasoningTokens = Math.max(reasoningTokens, reasoningExtractor.getReasoningTokens());
          // Finalize accumulated tool calls → 结构化 toolUseBlocks
          const toolCalls = Object.values(toolCallAccum).filter((tc) => tc.name);
          let toolUseBlocks = null;
          if (toolCalls.length > 0) {
            toolUseBlocks = toolCalls.map((tc) => {
              let params;
              try {
                params = JSON.parse(tc.arguments);
              } catch {
                params = {};
              }
              const id = tc.id || `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
              return { id, name: tc.name, params, input: params };
            });
            // NOTE: Do NOT emit tool_use events via onChunk here — the outer
            // native tool-use loop (toolUseLoopCore.js) owns tool lifecycle
            // events via its onToolCall callback (pushToolFromLoop in the TUI),
            // which also handles turn-ack, preface injection, progress display,
            // history flushing and LAN broadcast. Emitting here would duplicate
            // all of those side-effects because the loop re-emits onToolCall
            // for the same toolUseBlocks it receives from this resolved promise.
            // The non-streaming fallback below already follows this pattern
            // (no onChunk emission, only return toolUseBlocks).
          }

          const tokenUsage =
            inputTokens || outputTokens
              ? {
                  inputTokens,
                  outputTokens,
                  totalTokens: inputTokens + outputTokens,
                  ...(cacheReadTokens || cacheWriteTokens
                    ? {
                        cacheReadInputTokens: cacheReadTokens,
                        cacheWriteInputTokens: cacheWriteTokens,
                      }
                    : {}),
                }
              : null;
          resolve({
            content,
            tokenUsage,
            toolUseBlocks,
            finishReason,
            ...(thinkingContent ? { thinking: thinkingContent } : {}),
            ...(thinkingContent ? { reasoning: thinkingContent } : {}),
            reasoningTokens: totalReasoningTokens,
            reasoningUnreturned: totalReasoningTokens > 0 && !reasoningExtractor.hasReasoning(),
          });
        });

        stream.on('error', (err) => {
          watchdog.clear();
          reject(err);
        });
        // Non-standard teardown may emit only 'close' (no 'end'/'error') —
        // clear the watchdog there too so its timer never leaks.
        stream.on('close', () => watchdog.clear());
      });
    }

    // ── Non-streaming fallback ──────────────────────────────────────
    // Zen never reaches here: _zen forces the streaming branch above.
    const response = await _sendWith400Recovery(_postJsonBody);
    // 同流式路径:去掉 tools 后重试成功 = 这条通道拒收 tools 的对照证据。
    _rememberRouteRejectsTools();

    const msg = response.data?.choices?.[0]?.message;
    const rx = extractReasoning(response.data, false);
    const content = rx.content || '';
    // Reasoning / thinking：与流式分支同源同口径（extractReasoning）。
    // 非流式路历来整个丢掉思考内容； reasoning-only 回复时 content 为空 →
    // 用户看到空回复。这里原样带回，由调用方决定怎么呈现。
    const thinking = rx.hasReasoning ? rx.text : undefined;
    if (thinking && typeof opts.onChunk === 'function') {
      emitReasoningChunk(opts.onChunk, thinking);
    }

    // Convert native tool_calls → 结构化 toolUseBlocks
    let toolUseBlocks = null;
    if (msg?.tool_calls && msg.tool_calls.length > 0) {
      toolUseBlocks = msg.tool_calls.map((tc) => {
        const fn = tc.function;
        let params;
        try {
          params = JSON.parse(fn.arguments);
        } catch {
          params = {};
        }
        const id = tc.id || `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        return { id, name: fn.name, params, input: params };
      });
    }

    const usage = response.data?.usage;
    const tokenUsage = usage
      ? {
          inputTokens: usage.prompt_tokens || 0,
          outputTokens: usage.completion_tokens || 0,
          totalTokens: usage.total_tokens || 0,
          ...normalizeCacheUsage(usage),
        }
      : null;
    const finishReason = response.data?.choices?.[0]?.finish_reason || null;
    return {
      content,
      tokenUsage,
      toolUseBlocks,
      finishReason,
      thinking,
      ...(thinking ? { reasoning: thinking } : {}),
      reasoningTokens: rx.reasoningTokens,
      reasoningUnreturned: rx.unreturned,
    };
  }

  async callAnthropic(provider, prompt, opts) {
    // Support custom base URL (relay/proxy) via ANTHROPIC_BASE_URL env
    const baseUrl = (
      provider.baseUrl ||
      process.env.ANTHROPIC_BASE_URL ||
      'https://api.anthropic.com'
    ).replace(/\/+$/, '');
    const isRelay = !baseUrl.includes('api.anthropic.com');

    // Build message content: multimodal array if images present, plain string otherwise
    let messageContent;
    if (opts.images && opts.images.length > 0 && !isRelay) {
      messageContent = [...toAnthropicImageBlocks(opts.images), { type: 'text', text: prompt }];
    } else {
      messageContent = prompt;
    }

    // Build messages: use structured messages if available
    let apiMessages;
    let systemContent = '';
    if (opts.structuredMessages && opts.structuredMessages.length > 0) {
      // Anthropic uses separate system param, extract it from messages
      const sysMsg = opts.structuredMessages.find((m) => m.role === 'system');
      if (sysMsg) {
        systemContent = sysMsg.content;
      }
      apiMessages = opts.structuredMessages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role, content: m.content }));
      // Ensure first message is user role (Anthropic requirement)
      if (apiMessages.length > 0 && apiMessages[0].role !== 'user') {
        apiMessages.unshift({ role: 'user', content: '(context follows)' });
      }
      // 当有图片时，将图片注入到最后一条 user 消息
      if (opts.images && opts.images.length > 0 && !isRelay) {
        const imageBlocks = toAnthropicImageBlocks(opts.images);
        for (let i = apiMessages.length - 1; i >= 0; i--) {
          if (apiMessages[i].role === 'user') {
            const textContent =
              typeof apiMessages[i].content === 'string'
                ? apiMessages[i].content
                : Array.isArray(apiMessages[i].content)
                  ? apiMessages[i].content.map((c) => c.text || '').join('')
                  : String(apiMessages[i].content || '');
            apiMessages[i] = {
              ...apiMessages[i],
              content: [...imageBlocks, { type: 'text', text: textContent }],
            };
            break;
          }
        }
      }
    } else {
      apiMessages = [{ role: 'user', content: messageContent }];
    }
    if (opts.system && !systemContent) {
      systemContent = opts.system;
    }

    const body = {
      model: opts.model || provider.model,
      max_tokens: opts.maxTokens,
      temperature: opts.temperature,
      messages: apiMessages,
    };

    // Add system prompt with cache breakpoint for Anthropic prompt caching
    // This reduces repeated system prompt costs by ~90%
    if (systemContent) {
      const cacheBoundary = '<!-- CACHE_BOUNDARY -->';
      const boundaryIdx = systemContent.indexOf(cacheBoundary);
      if (boundaryIdx > 0 && !isRelay) {
        // Split at cache boundary: stable prefix (cached) + dynamic suffix
        const stablePrefix = systemContent.slice(0, boundaryIdx).trim();
        const dynamicSuffix = systemContent.slice(boundaryIdx + cacheBoundary.length).trim();
        body.system = [
          { type: 'text', text: stablePrefix, cache_control: { type: 'ephemeral' } },
          { type: 'text', text: dynamicSuffix },
        ];
      } else {
        body.system = systemContent;
      }
    }

    // Add tool definitions for native tool use
    if (opts.tools && opts.tools.length > 0 && !isRelay) {
      body.tools = opts.tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters || { type: 'object', properties: {} },
      }));
    }

    // Enable thinking/extended thinking for supported models on official API
    if (!isRelay && opts.thinking) {
      // Anthropic extended thinking: { type: "enabled", budget_tokens: N }
      body.thinking = { type: 'enabled', budget_tokens: opts.thinking.budgetTokens || 10000 };
      // Extended thinking requires higher max_tokens
      body.max_tokens = Math.max(body.max_tokens || 4096, 16000);
    }

    // Relay compatibility: don't include extended_thinking or thinking fields
    if (isRelay) {
      delete body.thinking;
      delete body.extended_thinking;
      // 剥离 tools 必须**告知**：静默剥离时模型手里没有任何工具，而系统提示词仍按
      // 全注册表广告 Agent/Skill/TodoWrite —— 模型于是用散文「描述」自己干了活，
      // 用户看到的就是「它说做完了但其实什么都没做」。notice 与 callOpenAI 同款。
      if (body.tools) {
        delete body.tools; // Relays may not support tools
        const _stripNotice = require('./gateway/modelToolingCapability').stripToolsNotice(model);
        if (opts.onChunk) {
          opts.onChunk({ type: 'notice', text: _stripNotice });
        }
      }
    }

    // ── Streaming path for Anthropic ────────────────────────────────
    if (typeof opts.onChunk === 'function' && !isRelay) {
      body.stream = true;
      const response = await postWithDeadConnRetry(
        `${baseUrl}/v1/messages`,
        body,
        {
          headers: {
            'x-api-key': provider.apiKey,
            'anthropic-version': '2024-10-22',
            'anthropic-beta': 'prompt-caching-2024-07-31',
            'Content-Type': 'application/json',
          },
          timeout: opts.timeoutMs || 120000,
          responseType: 'stream',
          signal: opts.signal,
        },
        provider.name
      );

      let content = '';
      let thinkingContent = '';
      let currentToolName = '';
      let currentToolInput = '';
      let inputTokens = 0,
        outputTokens = 0;
      let cacheReadTokens = 0,
        cacheWriteTokens = 0;
      let finishReason = null; // Anthropic stop_reason (message_delta) — fed to the loop's stop_reason trust
      const toolUseBlocks = [];

      return new Promise((resolve, reject) => {
        let buffer = '';
        const stream = response.data;
        // Sliding idle timeout — same rationale as the OpenAI-format branch above.
        const watchdog = createStreamIdleWatchdog(stream, reject, `${provider.name}/${body.model}`);

        stream.on('data', (chunk) => {
          watchdog.touch();
          buffer += chunk.toString();
          const lines = buffer.split('\n');
          buffer = lines.pop();

          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data: ')) {
              continue;
            }
            const payload = trimmed.slice(6);
            if (payload === '[DONE]') {
              continue;
            }

            try {
              const event = JSON.parse(payload);

              // Anthropic SSE event types
              switch (event.type) {
                case 'content_block_start': {
                  const block = event.content_block;
                  if (block?.type === 'tool_use') {
                    currentToolName = block.name || '';
                    currentToolInput = '';
                    // NOTE: Do NOT emit tool_use via onChunk here — the outer
                    // native tool-use loop owns tool lifecycle events via its
                    // onToolCall callback. Emitting here would duplicate the
                    // event because the loop re-emits onToolCall for the same
                    // toolUseBlocks it receives from this resolved promise.
                  } else if (block?.type === 'thinking') {
                    opts.onChunk({ type: 'thinking', text: '' });
                  }
                  break;
                }
                case 'content_block_delta': {
                  const delta = event.delta;
                  if (delta?.type === 'text_delta' && delta.text) {
                    content += delta.text;
                    opts.onChunk({ type: 'text', text: delta.text });
                  } else if (delta?.type === 'thinking_delta' && delta.thinking) {
                    thinkingContent += delta.thinking;
                    opts.onChunk({ type: 'thinking', text: delta.thinking });
                  } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
                    currentToolInput += delta.partial_json;
                  }
                  break;
                }
                case 'content_block_stop': {
                  if (currentToolName) {
                    let input = {};
                    try {
                      input = JSON.parse(currentToolInput);
                    } catch {
                      /* ignore */
                    }
                    toolUseBlocks.push({ name: currentToolName, input });
                    currentToolName = '';
                    currentToolInput = '';
                  }
                  break;
                }
                case 'message_delta': {
                  // stop_reason arrives on message_delta (end_turn | tool_use | max_tokens | stop_sequence)
                  if (event.delta?.stop_reason) {
                    finishReason = event.delta.stop_reason;
                  }
                  if (event.usage) {
                    outputTokens = event.usage.output_tokens || 0;
                    opts.onChunk({
                      type: 'cost',
                      cost: {
                        inputTokens,
                        outputTokens,
                        totalTokens: inputTokens + outputTokens,
                      },
                    });
                  }
                  break;
                }
                case 'message_start': {
                  if (event.message?.usage) {
                    inputTokens = event.message.usage.input_tokens || 0;
                    const _c = normalizeCacheUsage(event.message.usage);
                    cacheReadTokens = _c.cacheReadInputTokens;
                    cacheWriteTokens = _c.cacheWriteInputTokens;
                    opts.onChunk({
                      type: 'cost',
                      cost: {
                        inputTokens,
                        outputTokens: 0,
                        totalTokens: inputTokens,
                      },
                    });
                  }
                  break;
                }
              }
            } catch {
              /* skip malformed SSE lines */
            }
          }
        });

        stream.on('end', () => {
          watchdog.clear();
          const tokenUsage =
            inputTokens || outputTokens
              ? {
                  inputTokens,
                  outputTokens,
                  totalTokens: inputTokens + outputTokens,
                  ...(cacheReadTokens || cacheWriteTokens
                    ? {
                        cacheReadInputTokens: cacheReadTokens,
                        cacheWriteInputTokens: cacheWriteTokens,
                      }
                    : {}),
                }
              : null;
          resolve({
            content,
            tokenUsage,
            thinking: thinkingContent || undefined,
            toolUseBlocks: toolUseBlocks.length > 0 ? toolUseBlocks : undefined,
            finishReason,
          });
        });

        stream.on('error', (err) => {
          watchdog.clear();
          reject(err);
        });
        // Non-standard teardown may emit only 'close' (no 'end'/'error') —
        // clear the watchdog there too so its timer never leaks.
        stream.on('close', () => watchdog.clear());
      });
    }

    // ── Non-streaming fallback ──────────────────────────────────────
    let response;
    try {
      response = await postWithDeadConnRetry(
        `${baseUrl}/v1/messages`,
        body,
        {
          headers: {
            'x-api-key': provider.apiKey,
            'anthropic-version': '2024-10-22',
            'anthropic-beta': 'prompt-caching-2024-07-31',
            'Content-Type': 'application/json',
          },
          timeout: 30000,
        signal: opts.signal,
        },
        provider.name
      );
    } catch (err) {
      if (isRelay && err.response?.status === 400) {
        const minimalBody = {
          model: opts.model || provider.model,
          max_tokens: opts.maxTokens,
          temperature: opts.temperature,
          messages: [{ role: 'user', content: messageContent }],
        };
        response = await postWithDeadConnRetry(
          `${baseUrl}/v1/messages`,
          minimalBody,
          {
            headers: {
              'x-api-key': provider.apiKey,
              'anthropic-version': '2024-10-22',
              'Content-Type': 'application/json',
            },
            timeout: 30000,
            signal: opts.signal,
          },
          provider.name
        );
      } else {
        throw err;
      }
    }

    // Extract content: handle text, thinking, and tool_use blocks
    let content = '';
    let thinkingContent = '';
    const contentBlocks = response.data?.content || [];
    const toolUseBlocks = [];
    for (const block of contentBlocks) {
      if (block.type === 'text') {
        content += block.text;
      } else if (block.type === 'tool_use') {
        toolUseBlocks.push(block);
      } else if (block.type === 'thinking') {
        thinkingContent += block.thinking || '';
      }
    }
    if (!content && !toolUseBlocks.length) {
      content = response.data?.content?.[0]?.text || '';
    }

    const usage = response.data?.usage;
    const tokenUsage = usage
      ? {
          inputTokens: usage.input_tokens || 0,
          outputTokens: usage.output_tokens || 0,
          totalTokens: (usage.input_tokens || 0) + (usage.output_tokens || 0),
        }
      : null;
    const finishReason = response.data?.stop_reason || null;
    return {
      content,
      tokenUsage,
      thinking: thinkingContent || undefined,
      toolUseBlocks: toolUseBlocks.length > 0 ? toolUseBlocks : undefined,
      finishReason,
    };
  }

  generateZhipuJWT(apiKey) {
    // 本文件唯一 jwt 使用点,改为函数体内懒加载:顶层 require('jsonwebtoken')
    // 实测 280-301ms / 75 模块,而 `khy status` 这类未命中路径经 ai.js 的
    // getService→new MultiFreeService 把它整条拖进冷进程。行为不变。
    const jwt = require('jsonwebtoken');
    const [id, secret] = apiKey.split('.');
    if (!id || !secret) {
      throw new Error('Invalid Zhipu API key format, expected id.secret');
    }

    const payload = {
      api_key: id,
      exp: Math.round(Date.now() / 1000) + 3600,
      timestamp: Math.round(Date.now() / 1000),
    };

    return jwt.sign(payload, secret, {
      algorithm: 'HS256',
      header: { alg: 'HS256', sign_type: 'SIGN' },
    });
  }

  async callZhipu(provider, prompt, opts) {
    const model = opts.model || provider.model;
    const baseUrl = (provider.baseUrl || 'https://open.bigmodel.cn/api/paas/v4').replace(
      /\/+$/,
      ''
    );
    const endpoint = /\/chat\/completions$/i.test(baseUrl)
      ? baseUrl
      : `${baseUrl}/chat/completions`;
    // 鉴权:v4 端点采用标准 Bearer,直接以原始 key 作 token。门控 KHY_ZHIPU_RAW_BEARER 默认开——
    // 非 `id.secret` 形态(新版单段 key)走原始 Bearer(旧 JWT 路径本会抛错);`id.secret` 形态
    // 在**官方 v4 端点**上亦走原始 Bearer(子门 KHY_ZHIPU_V4_RAW_BEARER,默认开)——实测新版永久
    // 免费视觉模型 glm-4.6v-flash/glm-4v-flash 在 legacy JWT 鉴权上下文回 404 model_not_found,
    // 与 test-key(raw Bearer)对齐后可用;自定义/中转端点的 `id.secret` 仍走 JWT(严格超集)。
    // 门关/异常 → 逐字节回退「永远 generateZhipuJWT」。
    let token;
    try {
      const shape = require('./zhipuRequestShape');
      token =
        shape.resolveZhipuAuthMode(provider.apiKey, process.env, endpoint) === 'raw'
          ? provider.apiKey
          : this.generateZhipuJWT(provider.apiKey);
    } catch {
      token = this.generateZhipuJWT(provider.apiKey);
    }

    // Build multimodal content for vision models. 智谱视觉模型族命名含 glm-4Nv:
    // glm-4v-flash / glm-4v-plus(裸 4v)、glm-4.6v-flash / glm-4.1v-thinking-flash(带小版本号)。
    // 旧正则 /glm-4v/ 匹配不到 glm-4.6v(`4` 后跟 `.6` 非 `v`)→ 旗舰视觉模型静默丢图 → 只发文本、
    // 无法识图。放宽到 /glm-4(\.\d+)?v/i 覆盖全族,收图路径对齐。
    let messageContent = prompt;
    if (opts.images && opts.images.length > 0 && /glm-4(?:\.\d+)?v/i.test(model)) {
      // 合并预算修复:过大图片(实测 18287 token > 16384)必然 400 code 1210。收图前先等比
      // 降采样到预算内。门控 KHY_GLM_VISION_IMAGE_DOWNSCALE 默认开,关门/失败 → 原图透传。
      let _images = opts.images;
      try {
        const { downscaleGlmVisionImages } = require('./gateway/glmVisionImageDownscale');
        _images = downscaleGlmVisionImages(model, opts.images, process.env);
      } catch {
        /* fail-soft: 原图透传 */
      }
      messageContent = [...toOpenAIVisionBlocks(_images), { type: 'text', text: prompt }];
    }

    // max_tokens 钳位:GLM 视觉模型(glm-4v-flash/glm-4.6v-flash)上限 [1,1024],发高值 →
    // 智谱端 400 code 1210「max_tokens参数非法」。门控 KHY_GLM_VISION_MAX_TOKENS_CLAMP 默认开,
    // 关门/异常 → 原样透传(逐字节回退)。非视觉模型不受影响。
    let _maxTokens = opts.maxTokens;
    try {
      const { clampMaxTokensForGlmVision } = require('./gateway/glmVisionMaxTokens');
      _maxTokens = clampMaxTokensForGlmVision(model, opts.maxTokens, process.env);
    } catch {
      /* fail-soft: 原样透传 */
    }

    const requestBody = {
      model,
      messages: [{ role: 'user', content: messageContent }],
      temperature: opts.temperature,
      max_tokens: _maxTokens,
    };
    // 文本预算截断:无图的大文本(磁盘扫描等工具结果,实测约 25304 token)会撞 GLM 视觉端
    // 16384 合并预算 → 400 code 1210 → 级联落剪贴板兜底。发送前对 messages 做文本侧预算截断
    // (中段截断最大块,保头保尾)。门控 KHY_GLM_VISION_TEXT_BUDGET 默认开,关门/异常 → 原样
    // 透传(逐字节回退)。仅 GLM 视觉模型触发,非视觉模型不受影响。
    try {
      const { clampTextBudgetInMessages } = require('./gateway/glmVisionTextBudget');
      clampTextBudgetInMessages(
        model,
        requestBody.messages,
        { maxTokens: _maxTokens },
        process.env
      );
    } catch {
      /* fail-soft: 原样透传 */
    }
    // reasoning_effort:GLM-5.2 招牌请求参数。门控 KHY_ZHIPU_REASONING_EFFORT 默认开——从 opts 取
    // 合法枚举透传;门关/缺失/非法 → 不写该字段(逐字节回退旧行为,只发 temperature/max_tokens)。
    try {
      const shape = require('./zhipuRequestShape');
      const effort = shape.pickReasoningEffort(opts, process.env);
      if (effort) {
        requestBody.reasoning_effort = effort;
      }
    } catch {
      /* fail-soft: 不透传 */
    }

    let response;
    try {
      response = await postWithDeadConnRetry(
        endpoint,
        requestBody,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          timeout: 60000,
          signal: opts.signal,
        },
        provider.name
      );
    } catch (err) {
      // 关键诊断:智谱 v4 在 HTTP 错误(尤其 404)体里回**真实原因**(结构化 { error: { code, message } }
      // 或顶层 { code, message }):code `1002/1003/1004…`=鉴权/无效 key、`1211`=模型不存在/未开通、
      // `1113`=余额/权限。axios 默认只把 `err.message` 冒泡成泛化「Request failed with status code 404」,
      // GLM 的真实 code+message 藏在 `err.response.data` 里被丢弃——历史上「识图恒 404 model_not_found」
      // 一直无法定位正因这段原因体从未被读出(智谱对**无效 key 也回 404**,故泛化 404 具误导性)。
      // 此处把上游原因体拼进抛出的 error.message(纯诊断,不改控制流/不吞异常),让上层分类器与
      // 用户可见文案拿到「智谱究竟为何拒绝」。绝不抛新类型:仍旧 throw,保持既有 catch 语义逐字节兼容。
      try {
        const status = err && err.response ? err.response.status : undefined;
        const data = err && err.response ? err.response.data : undefined;
        const upstream = data && (data.error || data);
        const upstreamCode = upstream && (upstream.code !== null && upstream.code !== undefined ? String(upstream.code) : '');
        const upstreamMsg = upstream && (upstream.message || upstream.msg || '');
        if (status || upstreamCode || upstreamMsg) {
          const parts = [];
          if (status) {
            parts.push(`HTTP ${status}`);
          }
          if (upstreamCode) {
            parts.push(`code ${upstreamCode}`);
          }
          if (upstreamMsg) {
            parts.push(String(upstreamMsg));
          }
          const detail = parts.join(' · ');
          if (detail && err && typeof err.message === 'string' && !err.message.includes(detail)) {
            err.message = `智谱AI: ${detail} (${err.message})`;
          }
          // 暴露结构化字段供上层精确分类(区分无效 key vs 模型未开通),不依赖字符串匹配。
          if (err) {
            err.zhipuStatus = status;
            err.zhipuCode = upstreamCode || undefined;
            err.zhipuMessage = upstreamMsg || undefined;
          }
        }
      } catch {
        /* 诊断增强绝不掩盖原始错误:任何解析失败 → 原样抛出 */
      }
      throw err;
    }

    const content = response.data?.choices?.[0]?.message?.content || '';
    const usage = response.data?.usage;
    const tokenUsage = usage
      ? {
          inputTokens: usage.prompt_tokens || 0,
          outputTokens: usage.completion_tokens || 0,
          totalTokens: usage.total_tokens || 0,
          ...normalizeCacheUsage(usage),
        }
      : null;
    const finishReason = response.data?.choices?.[0]?.finish_reason || null;
    return { content, tokenUsage, finishReason };
  }

  async callXunfei(provider, prompt, opts) {
    const model = opts.model || provider.model || 'lite';
    const response = await postWithDeadConnRetry(
      'https://spark-api-open.xf-yun.com/v1/chat/completions',
      {
        model,
        messages: [{ role: 'user', content: prompt }],
        temperature: opts.temperature,
        max_tokens: opts.maxTokens,
      },
      {
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 30000,
        signal: opts.signal,
      },
      provider.name
    );

    const content = response.data?.choices?.[0]?.message?.content || response.data?.result || '';
    const finishReason = response.data?.choices?.[0]?.finish_reason || null;
    const usage = response.data?.usage;
    const tokenUsage = usage
      ? {
          inputTokens: usage.prompt_tokens || 0,
          outputTokens: usage.completion_tokens || 0,
          totalTokens: usage.total_tokens || 0,
          ...normalizeCacheUsage(usage),
        }
      : null;
    return { content, tokenUsage, finishReason };
  }

  async callAlibaba(provider, prompt, opts) {
    const model = opts.model || provider.model;
    const baseUrl = (provider.baseUrl || 'https://dashscope.aliyuncs.com').replace(/\/+$/, '');

    // Use OpenAI-compatible API for newer models (qwen-max, qwen-plus, etc.)
    const useCompatible =
      /^qwen[2-]/.test(model) ||
      [
        'qwen-max',
        'qwen-plus',
        'qwen-turbo',
        'qwen-long',
        'qwen-vl-max',
        'qwen-vl-plus',
        'qwen-coder-plus',
      ].includes(model);
    const compatibleUrl = /\/compatible-mode\/v1$/i.test(baseUrl)
      ? `${baseUrl}/chat/completions`
      : `${baseUrl}/compatible-mode/v1/chat/completions`;
    const legacyUrl = /\/api\/v1$/i.test(baseUrl)
      ? `${baseUrl}/services/aigc/text-generation/generation`
      : `${baseUrl}/api/v1/services/aigc/text-generation/generation`;

    if (useCompatible) {
      const response = await postWithDeadConnRetry(
        compatibleUrl,
        {
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: opts.temperature,
          max_tokens: opts.maxTokens,
        },
        {
          headers: {
            Authorization: `Bearer ${provider.apiKey}`,
            'Content-Type': 'application/json',
          },
          timeout: 60000,
          signal: opts.signal,
        },
        provider.name
      );

      const content = response.data?.choices?.[0]?.message?.content || '';
      const finishReason = response.data?.choices?.[0]?.finish_reason || null;
      const usage = response.data?.usage;
      const tokenUsage = usage
        ? {
            inputTokens: usage.prompt_tokens || 0,
            outputTokens: usage.completion_tokens || 0,
            totalTokens: usage.total_tokens || 0,
          }
        : null;
      return { content, tokenUsage, finishReason };
    }

    // Legacy DashScope API
    const response = await postWithDeadConnRetry(
      legacyUrl,
      {
        model,
        input: {
          messages: [{ role: 'user', content: prompt }],
        },
        parameters: {
          result_format: 'message',
          temperature: opts.temperature,
          max_tokens: opts.maxTokens,
        },
      },
      {
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 30000,
        signal: opts.signal,
      },
      provider.name
    );

    const content = response.data?.output?.choices?.[0]?.message?.content || '';
    const usage = response.data?.usage;
    const tokenUsage = usage
      ? {
          inputTokens: usage.input_tokens || 0,
          outputTokens: usage.output_tokens || 0,
          totalTokens: usage.total_tokens || (usage.input_tokens || 0) + (usage.output_tokens || 0),
        }
      : null;
    return { content, tokenUsage };
  }

  async getBaiduAccessToken(provider) {
    const now = Date.now();
    if (this.baiduToken && now < this.baiduTokenExpireAt) {
      return this.baiduToken;
    }

    // Mutex: if another call is already refreshing, wait for it
    if (this._baiduTokenPromise) {
      return this._baiduTokenPromise;
    }

    this._baiduTokenPromise = (async () => {
      try {
        if (!provider.secretKey) {
          throw new Error('Missing BAIDU_SECRET_KEY for OAuth flow');
        }

        const tokenUrl = `https://aip.baidubce.com/oauth/2.0/token?grant_type=client_credentials&client_id=${provider.apiKey}&client_secret=${provider.secretKey}`;
        let tokenResponse;
        try {
          tokenResponse = await axios.get(tokenUrl, withKeepAliveAgents({ timeout: 20000 }));
        } catch (err) {
          // 与 POST 路径语义一致：全局 HTTPS_PROXY 代理不可达时一次性回退直连重试，
          // 避免 Baidu OAuth GET 在代理挂掉时硬失败。
          if (_proxyAgent && !_proxyFailedOnce && isProxyConnectError(err)) {
            _proxyFailedOnce = true;
            _announceRetry(
              `[proxy] 代理 ${_configuredProxyUrl} 不可达，回退直连重试 Baidu OAuth 令牌获取 (第1/1次)...`
            );
            tokenResponse = await axios.get(tokenUrl, {
              httpsAgent: _directHttpsAgent,
              httpAgent: sharedHttpAgent,
              timeout: 20000,
            });
          } else {
            throw err;
          }
        }
        const accessToken = tokenResponse.data?.access_token;

        if (!accessToken) {
          throw new Error('Failed to obtain Baidu access token');
        }

        const expiresIn = Number(tokenResponse.data?.expires_in || 2592000);
        // Add jitter to prevent thundering herd on token expiry
        const jitter = 300 + Math.floor(Math.random() * 300);
        this.baiduToken = accessToken;
        this.baiduTokenExpireAt = now + Math.max(60, expiresIn - jitter) * 1000;
        return accessToken;
      } finally {
        this._baiduTokenPromise = null;
      }
    })();

    return this._baiduTokenPromise;
  }

  async callBaidu(provider, prompt, opts) {
    _throwIfAborted(opts.signal);
    // OAuth refresh is shared: cancel only this caller's wait, never the token promise.
    const accessToken = await _waitForCallerAbort(
      this.getBaiduAccessToken(provider),
      opts.signal
    );
    _throwIfAborted(opts.signal);
    const baseUrl = (
      provider.baseUrl || 'https://aip.baidubce.com/rpc/2.0/ai_custom/v1/wenxinworkshop'
    ).replace(/\/+$/, '');
    const endpoint = /\/chat\/completions$/i.test(baseUrl)
      ? baseUrl
      : `${baseUrl}/chat/completions`;
    const response = await postWithDeadConnRetry(
      endpoint,
      {
        messages: [{ role: 'user', content: prompt }],
        temperature: opts.temperature,
        top_p: 0.8,
      },
      {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        timeout: 30000,
        signal: opts.signal,
      },
      provider.name
    );

    const content = response.data?.result || '';
    const usage = response.data?.usage;
    const tokenUsage = usage
      ? {
          inputTokens: usage.prompt_tokens || 0,
          outputTokens: usage.completion_tokens || 0,
          totalTokens: usage.total_tokens || 0,
          ...normalizeCacheUsage(usage),
        }
      : null;
    return { content, tokenUsage };
  }

  async callHuggingFace(provider, prompt, opts) {
    const model = opts.model || provider.model;
    const response = await postWithDeadConnRetry(
      `https://api-inference.huggingface.co/models/${model}`,
      {
        inputs: prompt,
        parameters: {
          max_new_tokens: Math.min(opts.maxTokens, 512),
          temperature: opts.temperature,
        },
      },
      {
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
        },
        timeout: 45000,
        signal: opts.signal,
      },
      provider.name
    );

    let content = '';
    if (Array.isArray(response.data) && response.data[0]?.generated_text) {
      content = response.data[0].generated_text;
    } else if (typeof response.data?.generated_text === 'string') {
      content = response.data.generated_text;
    }

    // HuggingFace does not return token counts; estimate
    const { estimateTokens } = require('./tokenUsageService');
    const tokenUsage = {
      inputTokens: estimateTokens(prompt),
      outputTokens: estimateTokens(content),
      totalTokens: estimateTokens(prompt) + estimateTokens(content),
    };
    return { content, tokenUsage };
  }

  localFallback(agentId = 'general', stockCode = 'UNKNOWN') {
    const templates = {
      fundamentals: `【基本面分析】${stockCode} 估值与盈利能力处于可追踪区间，建议结合季报数据和行业对比后再做加仓决策。`,
      market: `【市场分析】${stockCode} 当前处于震荡整理结构，建议等待放量突破信号确认后再积极布局。`,
      social: `【情绪分析】${stockCode} 市场情绪分歧较大，建议避免情绪化操作，严格执行既定交易规则。`,
      news: `【新闻分析】${stockCode} 当前暂无明确单边催化剂，建议密切关注官方公告及政策变化动向。`,
      strategy: `【策略分析】${stockCode} 适合采用分批建仓策略，严格设置止损位并控制风险预算。`,
      risk: `【风险分析】${stockCode} 主要风险来自波动率扩张和流动性变化，建议保持保守仓位管理。`,
    };

    return (
      templates[agentId] ||
      `【综合分析】${stockCode} 在线大模型服务暂时不可用，已返回本地规则兜底分析结果。`
    );
  }
}

module.exports = MultiFreeService;
module.exports.httpClient = axios;

/**
 * enumerateKnownModels — 扁平枚举所有内置 provider 的模型 id + 渠道 + 声明的 supportsVision,
 * 供「哪些模型支持视觉」这类回答层用(visionRoutingTruth)。只读 env 构造 provider 配置,
 * **不发网络**;绝不抛,任何异常 → []。返回全部已知模型(不筛 enabled),以便回答完整。
 *
 * @returns {Array<{id:string, provider:string, supportsVision:boolean}>}
 */
function enumerateKnownModels() {
  try {
    const svc = new MultiFreeService();
    const out = [];
    const seen = new Set();
    const push = (id, provider, supportsVision) => {
      const mid = String(id === null || id === undefined ? '' : id).trim();
      if (!mid) {
        return;
      }
      const key = mid.toLowerCase();
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      out.push({ id: mid, provider: String(provider || ''), supportsVision: !!supportsVision });
    };
    for (const [key, p] of Object.entries(svc.providers || {})) {
      if (!p) {
        continue;
      }
      const provider = p.name || key;
      if (Array.isArray(p.availableModels)) {
        for (const m of p.availableModels) {
          if (!m) {
            continue;
          }
          const id = typeof m === 'string' ? m : m.id || m.model || m.name;
          push(id, provider, p.supportsVision);
        }
      }
      if (p.model) {
        push(p.model, provider, p.supportsVision);
      }
    }
    return out;
  } catch {
    return [];
  }
}

module.exports.enumerateKnownModels = enumerateKnownModels;
// Exposed for unit-style verification of the sliding idle timeout behavior.
module.exports.createStreamIdleWatchdog = createStreamIdleWatchdog;
// 400 归因判据单测入口(形状不匹配 → 剥 tools 重试必须早退)。
module.exports._errMeansModelShapeUnsupported = _errMeansModelShapeUnsupported;
// 思考回传(assistant 历史补 reasoning)单测入口。
module.exports._withReasoningEcho = _withReasoningEcho;
module.exports._resetReasoningEchoRoutesForTests = () => _reasoningEchoRoutes.clear();
