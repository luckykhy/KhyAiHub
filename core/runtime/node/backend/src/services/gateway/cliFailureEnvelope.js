'use strict';

/**
 * cliFailureEnvelope.js — 纯叶子:零 IO、确定性、绝不抛、可单测。
 *
 * 排障「CLI 失败墙看不懂」缺口:网关级联耗尽后,`aiChatCore.js` 把
 * `result.content`(一段已含真实诊断的散文)**截断 180 字符**当「失败信息」展示
 * (`.slice(0, 180)`),恰好把「⚠ 通道失败原因与下一步:」表头之后的机器码、通道名、
 * 钉选元原因全部切掉;再叠加 `_formatGatewayFailureDetails` +
 * `_buildRecoveryAttemptsNote` 两份近义散文,外加一张 12 行静态推广清单占据首屏。
 * 结果:用户知道「失败了」,但不知道**哪条通道、什么码、本轮路由是否被钉死**。
 *
 * 本叶子把同一份 `result` 翻译成**一个结构化信封**(见
 * `docs/03_DESIGN_设计/[DESIGN-ARCH-114] CLI 错误标准化规范.md` §2),供 CLI 直接渲染:
 *
 *   { ok:false, code, severity, title, cause, routing, hint[], attempts[], resumable?, traceId? }
 *
 * 三条硬约束(契约核心,不可放宽):
 *   ① `code` 单射互斥——自上而下首次命中即停,一次失败只落一个码;
 *   ② `PINNED_NO_FALLBACK` 是**元原因**,优先于 AUTH_FAILED / MODEL_NOT_FOUND 等表象
 *      (2026-09-13→15 连续三天把「strict 钉死」误诊为「密钥失效」,即因码序错);
 *   ③ `hint` 非空时,**静态推广清单不得进入首屏**——清单只在
 *      `code === 'CHANNEL_EXHAUSTED'` 且无更具体信号时出现。
 *
 * 诚实边界:只翻译**已发生**的信号(复用 gatewayErrorClassifier 的 errorType 与
 * buildChannelFailureAdvice 的既有判据),不做任何写入/网络/重试/猜测。
 *
 * [DESIGN-ARCH-181] D3-3(环境级标题分流,一期):当 `result.routeFact.environmental===true`
 * (D2 透传)且主码属于「无具体信号」白名单(NETWORK_ERROR / TIMEOUT / CHANNEL_EXHAUSTED /
 * NONE)时,标题换「网络/代理不通(不是通道问题)」、hint 首条置「检查网络与代理」。
 * 其余码(auth / rate_limit / model_not_found / 5xx / unavailable / 钉选类等)承载
 * 通道侧或请求侧的**具体事实**,照实报,不被环境级覆盖 —— 与码序(契约②)同一条纪律。
 * 不新增判码(保 114 单射互斥);`showPromoPanel` 亦不动(D5 三期事项,一期刻意不扩面)。
 *
 * [T-027] 额度耗尽的可用通道建议(2026-11-22):上游免费额度用尽(free usage limit /
 * quota exceeded / insufficient_quota 词族,transient:false,重试无用)时,hint 首位追加
 * 一条**数据驱动**的建议——列出当前已配 key 且 detect/status 可用的通道 + `/model`
 * 一步切换操作。数据只取调用方已有的状态,绝不发起新探测:
 *   - key 池级:apiKeyPool.hasAvailableKeys()(内存读;额度失败的 key 已被 markFailure
 *     打入冷却,天然出局);
 *   - 适配器级:gateway.health()(契约:只读缓存快照,detect 缓存 available +
 *     getStatus configured 双真才算可用)。
 * 两个模块只在**已在本进程 require.cache 里**时才读(防把网关大图拽进纯叶子);
 * 取不到 → 降级不追加。也可经 `input.channelSnapshot` 注入(单测/未来调用方)。
 * 门控 KHY_QUOTA_HINT_PAID_CHANNELS(默认开);关 → hint 逐字节回退。
 *
 * [T-049] 池级候选的判据已抽成单一真源 `enumerateUsableApiPools`(本文件导出),供
 * **路由级联**(aiGatewayGenerateMethod 的 api 池候选构造)与**本信封**共用——治
 * 「信封说可用、级联说没这门」的两面声明。门控仍各在调用方(路由侧
 * KHY_API_POOL_CASCADE),本函数只回答「哪些池健康」,不决定谁消费。
 *
 * 契约:纯叶子——零副作用、绝不抛(任何异常 → 返回 CHANNEL_EXHAUSTED 兜底信封)、
 * 只吃 { result, env }。门控 KHY_CLI_FAILURE_ENVELOPE(默认开);关门 →
 * `{ enabled:false }`,调用方逐字节回退今日的 `errorMsg` 拼接路径。
 */

const OFF_VALUES = ['0', 'false', 'off', 'no'];

function _enabled(env) {
  try {
    const raw = env && env.KHY_CLI_FAILURE_ENVELOPE;
    const v = String(raw == null ? '' : raw)
      .trim()
      .toLowerCase();
    return !OFF_VALUES.includes(v);
  } catch {
    return false;
  }
}

/** 归一化 errType:小写去空白。绝不抛。 */
function _normType(v) {
  try {
    return String(v == null ? '' : v)
      .trim()
      .toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 脱敏一条上游错误详情（信封的 detail 字段）。
 *
 * ⚠ [DESIGN-ARCH-198] §7.9：上游错误串**可能含真 key/token**。本信封此前**无任何脱敏**
 * → REPL 路径一直把明文 key 透给用户（实测 `sk-proj-…` 原样出现在首屏）。
 * 复用既有脱敏单一真源 `honestFailureReason.sanitizeCause`（SECRET_PATTERNS + 现代密钥族），
 * 与老墙路径**同款**口径 ⇒ 两条路径脱敏结果一致，不会出现「信封脱敏、墙不脱敏」的裂缝。
 *
 * 注意：sanitizeCause 开了「保留换行」门时会保留换行（列表是结构化信息）；
 * 但 detail 是**单行**摘要（上游错误串），故这里显式压成单行 —— 信封首屏是逐行渲染的，
 * 多行 detail 会把首屏结构冲散。
 *
 * 绝不抛；任何异常 → 回落一个**绝不泄密**的占位串（而不是原文）。
 */
function _redactDetail(raw) {
  const fallback = 'unknown error';
  try {
    const text = raw == null ? '' : String(raw);
    if (!text.trim()) {
      return fallback;
    }
    let out = text;
    try {
      const honest = require('../honestFailureReason');
      if (honest && typeof honest.sanitizeCause === 'function') {
        out = honest.sanitizeCause(text, 300, process.env);
      }
    } catch {
      /* 脱敏叶子不可用 → 走下面的本地兜底（宁可少脱一点，也**不泄密**） */
    }
    // 兜底：叶子不可用时，至少把常见密钥形态抹掉（不依赖叶子）。
    if (out === text) {
      out = out
        .replace(/\b(sk|pk|ghp|gho|xox[baprs])[-_][A-Za-z0-9]{8,}/g, '***')
        .replace(/\bbearer\s+[A-Za-z0-9._\-]+/gi, '***')
        .replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*\S+/gi, '***');
    }
    const flat = out.replace(/\s+/g, ' ').trim().slice(0, 300);
    return flat || fallback;
  } catch {
    return fallback;
  }
}

/**
 * 从 attempts 抽出「主因」——按 failureReasonRanking 的 live-优先语义取首条非缓存记录。
 * 绝不抛;无 attempts → null。
 *
 * ⚠ [DESIGN-ARCH-198] §2.6（W6）：**先分层**再取主因。
 * 断桥(2026-11-01 实测):「本机没装 IDE」这类**恒定环境事实**
 * (kiro/cursor/trae 的 `unavailable`)与真实失败原因**平级**罗列 → 排序后
 * kiro 恰好排第一 → 被选成「主因」→ 首屏写「通道: kiro [unavailable] — Kiro IDE unavailable」，
 * 而真正可行动的真因(上游额度用尽)被埋到末位。
 * 分层:①**可行动**真因(有 HTTP 状态码 / 有上游真因标签)优先；
 *      ②「本机未安装/未启用」类**环境事实**次之；
 *      ③其余兜底。
 * 门控 KHY_FAILURE_ATTEMPT_TIERS(默认开;关 → 逐字节回退今日的平级取首条)。
 *
 * @param {Array} attempts
 * @param {object} [env]
 * @returns {object|null}
 */
function _pickPrimaryCause(attempts, env = process.env) {
  try {
    const list = Array.isArray(attempts) ? attempts.filter((a) => a && a.success === false) : [];
    if (!list.length) {
      return null;
    }
    // live 优先:virtualSkip / statusCode===0 且文本含 cached 的是陈旧缓存跳过,排后。
    let ranked = list;
    try {
      const { rankFailedAttempts } = require('./failureReasonRanking');
      const r = rankFailedAttempts(list, process.env);
      if (Array.isArray(r) && r.length) {
        ranked = r;
      }
    } catch {
      /* 排序不可用 → 原序 */
    }
    let picked = ranked.find((x) => !(x && x.virtualSkip === true)) || ranked[0];
    if (_attemptTiersEnabled(env)) {
      const tiered = _tierAttempts(ranked);
      if (tiered) {
        picked = tiered;
      }
    }
    const a = picked;
    const detailSource = a && (a.error || a.message);
    const human = _humanNarrative(detailSource, a, env);
    const vendor = _vendorView(detailSource);
    return {
      adapter: String((a && (a.adapterKey || a.provider)) || 'unknown').trim() || 'unknown',
      statusCode: Number.isFinite(Number(a && a.statusCode)) ? Number(a.statusCode) : 0,
      errorType: _normType(a && a.errorType) || 'unknown',
      // ⚠ [DESIGN-ARCH-198] §7.9（安全，W1 接线暴露出的**既有**漏洞）：detail 来自上游
      // 原始错误串，**可能含真 key/token**（实测：上游 401 体里带 `sk-proj-…` 明文）。
      // 本信封**此前完全没有脱敏** —— REPL 路径（aiChatCore 直接渲染首屏）就一直把它
      // 原样透给用户；W1 把信封首屏接到 TUI 失败路径后，**同一漏洞被扩到了 TUI**。
      // ⇒ 在**信封的源头**（这里）脱敏，而不是在每个消费点补 —— 一次修，两条路径都安全，
      // 未来新增消费点也默认安全（纵深防御：越靠近源头，越不可能漏）。
      // 复用 honestFailureReason.sanitizeCause（既有脱敏单一真源，含 SECRET_PATTERNS
      // + 现代密钥 sk-proj-/sk-svcacct-/sk-admin- 那一套），故与老墙路径**同款**脱敏口径。
      detail: _redactDetail(detailSource),
      // [T-056] 失败归因三件套（网关 attempt 记录透传，缺省为空串——老调用方不带这些
      // 字段时信封逐字节回退今日形态）。model_not_found 的诊断据此点名「哪个池/端点的
      // 哪个模型」，不再说指代不明的「该通道」。
      model: String((a && a.model) || '').trim(),
      poolProvider: String((a && a.poolProvider) || '').trim(),
      endpoint: String((a && a.endpoint) || '').trim(),
      // [DESIGN-ARCH-198] W8：人话叙事。用**未截断**的 attempt.error 算（300 字截断会把
      // JSON 体腰斩、破坏解析）；门 H 关 / 本笔不可转述 → null，首屏逐字节回落 detail。
      human,
      // 上游结构化视图（type/code/param，**不含 message**）——给机器消费者做精确分流，
      // 免得它们再去解析 detail 文本。
      vendor,
      virtualSkip: !!(a && a.virtualSkip === true),
    };
  } catch {
    return null;
  }
}

/** 门 H 开 → 人话叙事；否则 null（调用方逐字节保留今日文案）。绝不抛。 */
function _humanNarrative(detailSource, attempt, env) {
  try {
    const desc = require('../cliErrorDescriptor');
    if (typeof desc.humanTextEnabled === 'function' && !desc.humanTextEnabled(env)) {
      return null;
    }
    const n = desc.humanizeFailure({
      raw: detailSource,
      errorType: attempt && attempt.errorType,
      statusCode: attempt && attempt.statusCode,
      errno: attempt && attempt.errno,
      env,
    });
    return n || null;
  } catch {
    return null;
  }
}

/** 上游 body 的 { type, code, param } 结构化视图（刻意不含 message：它可能带明文密钥）。 */
function _vendorView(detailSource) {
  try {
    const text = detailSource == null ? '' : String(detailSource).trim();
    if (!text || text[0] !== '{') {
      return { type: '', code: '', param: '' };
    }
    const o = JSON.parse(text);
    if (!o || typeof o !== 'object') {
      return { type: '', code: '', param: '' };
    }
    const e = o.error && typeof o.error === 'object' ? o.error : o;
    return {
      type: String((e && e.type) || ''),
      code: e && e.code != null ? String(e.code) : '',
      param: e && e.param != null ? String(e.param) : '',
    };
  } catch {
    return { type: '', code: '', param: '' };
  }
}

/**
 * 「缺席 / 不可用」类的 errorType 词表。`_isEnvironmentNoise` 的 `type === 'unavailable'`
 * 早返已覆盖本表唯一在用的值；显式列出来是为了**将来别处若用了别的缺席类型**，不会被
 * 下面的闸②误判成「上游真因」——那会把一个没装的适配器推成首屏主因，正是本轮要修的病
 * 的反方向。当前 aiGatewayGenerateMethod 推 unavailable 的共 6 处（4604/4620/4633/4649/
 * 5017/5046），一律 statusCode 0。
 */
const _ABSENCE_ERR_TYPES = new Set([
  'unavailable',
  'not_installed',
  'not_configured',
  'not_enabled',
  'disabled',
  'channel_absent',
]);

/**
 * 「本机未安装 / 未启用」类**环境事实**的判据 —— 这类失败**不是本次请求的失败原因**，
 * 而是恒定的本机状态（装了 IDE 才可能相关）。故单列一档、排在可行动真因之后。
 *
 * 2026-11-25 修（门控 KHY_FAILURE_NOISE_STRICT，默认开）：下面的文本正则**未锚定**且含
 * `not found`，上游 404 自己的措辞("model not found" / "model_not_found")会命中它。
 * 叠加 `_tierAttempts` 的「可行动 && !环境噪声」判据，一个真实的「模型已下线」被整个踢出
 * 可行动档，首屏 headline 退化成 kiro/cursor/trae 这些从未服务本次请求的级联适配器。
 * 让诊断出错的是上游错误信息里的用词——最危险的那类 bug，因为它看起来像"通道没配"。
 *
 * 两条硬闸（任一条即判「不是环境事实」）：
 *   ① `Number(statusCode) > 0` —— 真的打过上游就不可能同时是本机安装事实。恒定缺席的
 *      适配器一律 statusCode 0（上面 6 处都推 0），所以这条不会误放宽。
 *   ② 有结构化上游 errorType、非 'unknown'、且不属缺席词表 —— 上游自己说明了原因，
 *      不该用它的措辞反推本机。
 *
 * ⚠ 诚实记账：承重的是 STEP 1（KHY_API_POOL_STATUS_PASSTHROUGH 给 api 池补 statusCode）。
 * 只有 STEP 1 落了，api  attempt 才带得上 statusCode，闸①才拦得住。单上本门对
 * 「既无 statusCode 又无 errorType」的降级 attempt 无效——实测过，别以为本门自己够。
 *
 * 门关 → 函数体与今日逐字节相同（只有 `type === 'unavailable'` 早返 + 原正则）。
 */
function _isEnvironmentNoise(a) {
  if (!a) {
    return false;
  }
  const type = _normType(a.errorType);
  const text = String(a.error || a.message || '').toLowerCase();
  if (type === 'unavailable') {
    return true;
  }
  if (_noiseStrictEnabled()) {
    try {
      if (Number(a.statusCode) > 0) {
        return false;
      }
    } catch {
      /* 坏状态码 → 继续走下面的判据，不因一个脏字段放过真因 */
    }
    if (type && type !== 'unknown' && !_ABSENCE_ERR_TYPES.has(type)) {
      return false;
    }
  }
  return /not installed|not found|未安装|未配置|未启用|no such file|enoent|is not available|unavailable/.test(
    text
  );
}

/** 门控 KHY_FAILURE_NOISE_STRICT（默认开）。flagRegistry 优先，不可用 → 本地 CANON。绝不抛。 */
function _noiseStrictEnabled(env = process.env) {
  const e = env || {};
  try {
    const reg = require('../flagRegistry');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(e) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled('KHY_FAILURE_NOISE_STRICT', e);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const raw = e.KHY_FAILURE_NOISE_STRICT;
  if (raw === undefined || raw === null) {
    return true;
  }
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

/**
 * 「可行动真因」的判据 —— 有真实 HTTP 状态码，或上游自己写明了原因。
 */
function _isActionableCause(a) {
  if (!a) {
    return false;
  }
  const status = Number(a.statusCode);
  if (Number.isFinite(status) && status > 0) {
    return true;
  }
  const text = String(a.error || a.message || '');
  try {
    const { describeUpstream } = require('./upstreamTruthLabel');
    if (describeUpstream(text, { errorType: _normType(a.errorType), env: process.env })) {
      return true;
    }
  } catch {
    /* 叶子不可用 → 走下面的文本判据 */
  }
  return /quota|usage limit|rate limit|429|401|403|404|500|502|503|504|missing api key|timed out|econnrefused/i.test(
    text
  );
}

/** 分层取主因：可行动 > 环境事实 > 其余。 */
function _tierAttempts(ranked) {
  try {
    const actionable = ranked.find((a) => _isActionableCause(a) && !_isEnvironmentNoise(a));
    if (actionable) {
      return actionable;
    }
    const envNoise = ranked.find((a) => _isEnvironmentNoise(a));
    if (envNoise) {
      return envNoise;
    }
    return ranked[0];
  } catch {
    return ranked[0];
  }
}

/** 分层门控（[DESIGN-ARCH-198] W6）。默认开；关 → 逐字节回退今日的平级取首条。 */
function _attemptTiersEnabled(env = process.env) {
  const e = env || {};
  try {
    const reg = require('../flagRegistry');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(e) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled('KHY_FAILURE_ATTEMPT_TIERS', e);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const raw = e.KHY_FAILURE_ATTEMPT_TIERS;
  const v = String(raw === undefined || raw === null ? 'true' : raw)
    .trim()
    .toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(v);
}

/**
 * 判定本轮路由是否为「钉选且回退被抑制」——元原因判据。
 * 与 aiGatewayGenerateMethod 的 pin 语义保持一致:显式布尔用其值,
 * 其余情况「未显式 false 即视为开启」。绝不抛。
 *
 * **零尝试 ≠ 回退被抑制**(2026-09-23 修正,见 [DESIGN-ARCH-136])。
 * 旧判据把 `keys.size === 0`(一条失败记录都没有)也算作「钉选抑制了回退」,
 * 依据是「无 attempts 元信息时保守取真」。但那把**未知**伪装成了**已知**:
 * 「一次都没试过」与「试了被拦住」是两个不同的事实 —— 前者根本没走到回退那一步,
 * 说它「本轮不回退」是**编造因果**。实测(generate 末端在 `allAttempts.length === 0`
 * 时把 errorType 硬赋 'unknown'):
 *   ⚠本次请求未能完成 / [NONE] / 路由: 钉选 strict(GATEWAY_PREFERRED_ADAPTER=api),本轮不回退
 * 用户据此去解钉,而真相是通道级联压根没被进入。
 * ⇒ 零记录单独成一个 mode('unresolved')与一个字段(attempted:false)。
 *
 * @param {object} result
 * @param {string} [pinSource] 'env' | 'caller' | ''(未知)——只进 routing.pinSource 供措辞分流,不参与判定
 * @returns {{mode: string, preferred: string, fallbackSuppressed: boolean,
 *            pinned: boolean, attempted: boolean, pinSource: string}}
 */
function _resolveRouting(result, pinSource) {
  const source = pinSource === 'env' || pinSource === 'caller' ? pinSource : '';
  const fallback = {
    mode: 'auto',
    preferred: '',
    fallbackSuppressed: false,
    pinned: false,
    attempted: true,
    pinSource: source,
  };
  try {
    // 「有没有失败记录」必须**早于** preferred 判定 —— 否则「无钉选 + 零尝试」
    // 会直接走 fallback(attempted 默认 true),把同一个事实在另一条分支上丢掉。
    const attempts = Array.isArray(result && result.attempts)
      ? result.attempts.filter((a) => a && a.success === false)
      : [];
    const keys = new Set(
      attempts.map((a) => String((a && (a.adapterKey || a.adapter)) || '').trim()).filter(Boolean)
    );
    const attempted = keys.size > 0;
    const preferred = String((result && result.preferredAdapter) || '').trim();
    if (!preferred || preferred.toLowerCase() === 'auto') {
      return { ...fallback, attempted };
    }
    // 零尝试:一条失败记录都没有 → 既不声称「钉选抑制」(pinned:false),
    // 也不声称「已回退过」(mode 不是 preferred-with-fallback)。事实就是事实。
      if (!attempted) {
        return {
          mode: 'unresolved',
          preferred,
          fallbackSuppressed: false,
          pinned: false,
          attempted: false,
          pinSource: source,
        };
      }
      // 本轮只试过被钉的那一个通道 → 回退确实被抑制(与 generate 末端判定同构)。
      const suppressed = keys.size === 1 && keys.has(preferred);
      if (!suppressed) {
        return { ...fallback, preferred, mode: 'preferred-with-fallback' };
      }
      return {
        mode: 'pinned-strict',
        preferred,
        fallbackSuppressed: true,
        pinned: true,
        attempted: true,
        pinSource: source,
      };
  } catch {
    return fallback;
  }
}

const PIN_HINT = (adapter) => [
  `解除钉选:把 GATEWAY_PREFERRED_ADAPTER 清空或设为 auto(当前钉在 "${adapter}")`,
  '并设 GATEWAY_PREFERRED_STRICT=false(services/backend/.env 或 ~/.khy/.env)',
  '改完运行 `khy gateway status` 复核实测通道',
];

// 钉选也可能来自调用方(桌面模型选择器 / API 调用方),这时「去改 GATEWAY_PREFERRED_ADAPTER」
// 是指错了路 —— 那个 env 根本没设(2026-12-05 实测:桌面端失败卡劝人去改 .env)。
const CALLER_UNPIN_HINT = '钉选来自模型选择器(不在 .env 里):在 /model 改回 Auto 或换一个通道';

/**
 * 钉选来自调用方时,把讲解「怎么解钉」的 hint 换成选择器的做法;查 key / 看状态的照旧。
 * 其余来源(env / 未知)→ 原样返回。绝不抛。
 */
function _callerPinHints(hint, pinSource) {
  try {
    if (pinSource !== 'caller' || !Array.isArray(hint)) {
      return hint;
    }
    const out = [];
    for (const line of hint) {
      const mapped = /GATEWAY_PREFERRED_(?:ADAPTER|STRICT)/.test(String(line)) ? CALLER_UNPIN_HINT : line;
      if (!out.includes(mapped)) {
        out.push(mapped);
      }
    }
    return out;
  } catch {
    return hint;
  }
}

/** 冷却跳过的 hint:等几秒、(钉选时)怎么换通道、去哪看是哪次失败。绝不抛。 */
function _cooldownHints(code, primaryCause, pinSource) {
  try {
    const secs = _cooldownSeconds(primaryCause);
    const wait = secs ? `冷却约剩 ${secs}s，结束后原样重发即可` : '等冷却结束后原样重发即可';
    const out = [wait];
    if (code === 'COOLDOWN_SKIPPED_PINNED') {
      out.push(
        pinSource === 'caller'
          ? CALLER_UNPIN_HINT
          : '把 GATEWAY_PREFERRED_ADAPTER 清空或设为 auto，并设 GATEWAY_PREFERRED_STRICT=false'
      );
    }
    out.push('运行 `khy gateway status` 查看是哪次失败留下了冷却');
    return out;
  } catch {
    return [];
  }
}

const HINTS = {
  AUTH_FAILED: ['运行 `ai config` 检查/更新该通道的 API key', '确认账号余额与权限后重试'],
  AUTH_FAILED_PINNED: [
    '运行 `ai config` 检查/更新该通道的 API key(401/403 是通道侧的真实拒绝)',
    '若该通道本就不该被钉:把 GATEWAY_PREFERRED_ADAPTER 清空或设为 auto 并设 GATEWAY_PREFERRED_STRICT=false',
  ],
  CHANNEL_ABSENT_PINNED: [
    '该通道在本机不存在或未启用,且 strict 抑制了回退',
    '把 GATEWAY_PREFERRED_ADAPTER 清空或设为 auto,并设 GATEWAY_PREFERRED_STRICT=false',
    '改完运行 `khy gateway status` 复核实测通道',
  ],
  RATE_LIMITED: ['降低并发、别连发', '稍等几分钟待限流窗口重置后重试'],
  UPSTREAM_ERROR: ['稍等片刻重试', '若持续:运行 `khy gateway status` 检查通道,或 `/proxy` 检查代理'],
  NETWORK_ERROR: ['运行 `/proxy` 配置代理,或检查网络连通性', '运行 `khy gateway status` 看实测状态'],
  TIMEOUT: ['稍后说「继续」自动重试', '检查网络/代理后重试'],
  MODEL_NOT_FOUND: ['运行 `/model` 查看可用模型并切换', '或在厂商控制台领取/开通该模型'],
  CONTEXT_TOO_LONG: ['运行 `/compact` 压缩上下文', '或新建会话后重试'],
  CHANNEL_UNAVAILABLE: ['运行 `khy gateway status` 查看各通道实测状态', '运行 `khy gateway model` 改选可用通道'],
  DELEGATION_DENIED: [
    '外部智能体委派未获批准：在审批询问中选「允许」即可放行（本会话内同一渠道不再询问），或设 KHY_DELEGATION_APPROVAL=allow 常开、=deny 一律拒绝',
    '若该渠道是被 GATEWAY_PREFERRED_ADAPTER 钉死的：设 GATEWAY_PREFERRED_STRICT=false 或清空 GATEWAY_PREFERRED_ADAPTER，拒绝后网关会继续尝试原生通道',
    '非严格钉选时网关已跳过该渠道并继续尝试原生通道，无需额外操作',
  ],
  CANCELLED: [],
  CHANNEL_EXHAUSTED: [
    '运行 `khy gateway status` 查看各通道实测状态',
    '运行 `ai config` 配置一个可用通道的密钥',
  ],
  NO_ATTEMPT: [
    '本轮未进入任何通道级联:通道注册表为空,或全部通道未启用/未就绪',
    '运行 `khy gateway status` 确认各通道是否已注册且可用',
    '若 `.env` 里有 GATEWAY_PREFERRED_ADAPTER 钉选,清空或设为 auto 后重试',
  ],
  NONE: ['运行 `khy doctor` 自检', '运行 `khy gateway status` 查看通道状态'],
};

const TITLES = {
  PINNED_NO_FALLBACK: '本次请求未能完成 —— 首选通道被钉选,回退已抑制',
  AUTH_FAILED_PINNED: '本次请求未能完成 —— 认证失败(通道被钉选,回退已抑制)',
  CHANNEL_ABSENT_PINNED: '本次请求未能完成 —— 被钉选的通道不存在或未启用',
  COOLDOWN_SKIPPED_PINNED: '本次请求未能完成 —— 目标通道在冷却期内，本轮未向上游发出请求',
  COOLDOWN_SKIPPED: '本次请求未能完成 —— 候选通道在冷却期内，本轮未向上游发出请求',
  CHANNEL_UNAVAILABLE: '本次请求未能完成 —— 目标通道不可用',
  AUTH_FAILED: '本次请求未能完成 —— 认证失败',
  RATE_LIMITED: '本次请求未能完成 —— 通道被限流',
  UPSTREAM_ERROR: '本次请求未能完成 —— 上游服务异常',
  NETWORK_ERROR: '本次请求未能完成 —— 网络不可达',
  TIMEOUT: '本次请求未能完成 —— 请求超时',
  MODEL_NOT_FOUND: '本次请求未能完成 —— 模型不存在',
  CONTEXT_TOO_LONG: '本次请求未能完成 —— 上下文超限',
  CANCELLED: '请求已取消',
  CHANNEL_EXHAUSTED: '本次请求未能完成 —— 所有 AI 通道均不可用',
  NO_ATTEMPT: '本次请求未能完成 —— 本轮未尝试任何通道',
  DELEGATION_DENIED: '本次请求未能完成 —— 外部智能体委派未获批准',
  NONE: '本次请求未能完成',
};

// ── [DESIGN-ARCH-181] D3-3 环境级标题分流 ──────────────────────────────────
// 白名单的取法:只收「连通层失败 / 未知」的通用码 —— 它们把故障归给「通道」是错的
// 或至少是无信息的。其余码承载具体事实(auth→查 key / rate_limit→等窗口 /
// model_not_found→查模型名 / 5xx→服务端 / unavailable→未启用 / 钉选类→解钉),
// 环境级判定不得覆盖它们(否则等于用「网络问题」掩盖「该修 key」)。
const ENV_TITLE = '本次请求未能完成 —— 网络/代理不通（不是通道问题）';
const ENV_HINT_FIRST = '检查网络与代理（`khy doctor`）；恢复后说「继续」';
const ENV_VARIANT_CODES = new Set(['NETWORK_ERROR', 'TIMEOUT', 'CHANNEL_EXHAUSTED', 'NONE']);

/** 环境级变体是否适用:D2 透传标志 + 主码白名单。纯函数、绝不抛。 */
function _envVariant(result, code) {
  try {
    const rf = result && typeof result === 'object' ? result.routeFact : null;
    return !!(rf && rf.environmental === true) && ENV_VARIANT_CODES.has(code);
  } catch {
    return false;
  }
}

/** 标题解析:环境级变体优先,其余落 TITLES 表。绝不抛。 */
function _resolveTitle(code, envVariant) {
  try {
    return envVariant ? ENV_TITLE : TITLES[code] || TITLES.NONE;
  } catch {
    return TITLES.NONE;
  }
}

/** hint 变体:环境级时把「检查网络与代理」置首(保留既有条目,不丢信息)。绝不抛。 */
function _applyEnvVariant(hint, envVariant) {
  try {
    if (!envVariant || !Array.isArray(hint)) return hint;
    return [ENV_HINT_FIRST, ...hint];
  } catch {
    return hint;
  }
}

/**
 * [DESIGN-ARCH-139] NO_ATTEMPT 的 registryFacts 实况注入(自 buildCliFailureEnvelope
 * 逐字抽出:只为把被改文件的最长块压回棘轮基线内,行为不变)。绝不抛。
 */
function _withRegistryFacts(hint, code, registryFacts) {
  try {
    if (code !== 'NO_ATTEMPT' || !registryFacts || typeof registryFacts !== 'object') return hint;
    const f = registryFacts;
    const factLine =
      `通道注册表实况:注册 ${Number(f.registered) || 0} 条 / enabled ${Number(f.enabled) || 0} 条` +
      (f.strictPinned ? ` / strict 钉选 "${String(f.preferred || '')}"` : '');
    return [factLine, ...hint.slice(1)];
  } catch {
    return hint;
  }
}

// ── [T-027] 额度耗尽 → 已配 key 且当前可用通道的建议 ──────────────────────────

/** 额度耗尽类上游错误词族(与 upstreamTruthLabel.js 的免费额度规则同一词族,transient:false)。 */
const QUOTA_EXHAUSTED_RE =
  /freeusage limite?rror|free usage limit|quota exceeded|insufficient_quota|usage limit reached/i;

/** 门 KHY_QUOTA_HINT_PAID_CHANNELS(默认开)。注册表优先(未登记名 → 显式值 CANON 解析),失败 → 本地 CANON。 */
function _quotaHintEnabled(env = process.env) {
  const e = env || {};
  try {
    const reg = require('../flagRegistry');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(e) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled('KHY_QUOTA_HINT_PAID_CHANNELS', e);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const raw = e.KHY_QUOTA_HINT_PAID_CHANNELS;
  const v = String(raw === undefined || raw === null ? 'true' : raw)
    .trim()
    .toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(v);
}

/**
 * 取模块 exports——**仅当它已被本进程加载**(require.cache 命中)。与
 * cli/handlers/state.js 的 _loadedModule 同款:绝不 fresh require,防纯叶子把
 * 网关/适配器大图拽进来。绝不抛。
 */
function _loadedModule(relPath) {
  try {
    const resolved = require.resolve(relPath);
    if (!require.cache[resolved]) {
      return null;
    }
    return require(resolved);
  } catch {
    return null;
  }
}

/**
 * 扫描失败记录里的「上游额度用尽」事实(transient:false 词族,重试无用)。
 * 主因 detail 优先,其余失败 attempts 兜底(各限 20 条,防超长级联拖慢首屏)。
 * 命中 → { adapter, text };未命中/异常 → null。
 */
function _quotaExhaustion(result, primaryCause) {
  try {
    const probes = [];
    if (primaryCause && primaryCause.detail) {
      probes.push({
        text: String(primaryCause.detail),
        adapter: String((primaryCause && primaryCause.adapter) || ''),
      });
    }
    const attempts = Array.isArray(result && result.attempts) ? result.attempts : [];
    for (const a of attempts.slice(0, 20)) {
      if (!a || a.success !== false) continue;
      probes.push({
        text: String(a.error || a.message || ''),
        adapter: String((a && (a.adapterKey || a.adapter || a.provider)) || ''),
      });
    }
    for (const p of probes) {
      if (p.text && QUOTA_EXHAUSTED_RE.test(p.text)) {
        return { adapter: p.adapter.trim().toLowerCase(), text: p.text };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** 适配器级候选:gateway.health() 只读快照(detect 缓存 available + configured 双真、未冷却)。 */
function _gatewayAdapterCandidates(quotaAdapter) {
  const out = [];
  try {
    const gw = _loadedModule('./aiGateway');
    if (!gw || typeof gw.health !== 'function') {
      return out;
    }
    const h = gw.health();
    const adapters = h && Array.isArray(h.adapters) ? h.adapters : [];
    for (const a of adapters) {
      if (!a || typeof a !== 'object') continue;
      const key = String(a.key || '').trim().toLowerCase();
      if (!key || key === quotaAdapter) continue;
      if (a.enabled === false) continue;
      if (a.configured !== true || a.available !== true) continue;
      if (a.cooldown && a.cooldown.active === true) continue;
      out.push({
        kind: 'adapter',
        key,
        name: String(a.name || key).trim() || key,
        proven: Number(a.lastSuccessAt) > 0,
      });
    }
  } catch {
    /* 快照不可用 → 降级不追加 */
  }
  return out;
}

/**
 * [T-049] 可用 key 池的**单一真源枚举**——路由级联（aiGatewayGenerateMethod 池候选）与
 * 失败信封（_paidChannelNames 的「你已配置且当前可用的通道」）共用同一判据，
 * 治「提示说可用、级联说没这门」的两面声明（T-049 根因 3）。
 *
 * 判据（与昔日 _poolProviderCandidates 逐字同源，本次抽出来供两方共用）：
 *   ① apiKeyPool.getProviders() 全量枚举——候选空间先于截断（治「级联到不了池级资源」）；
 *   ② hasAvailableKeys 为真（冷却/占槽/占位 key 天然出局）；
 *   ③ 池内**全部** key 的 lastError 落额度词族 → 整池剔除（额度死者，冷却过期也不推荐）；
 *   ④ proven（存在 totalRequests>totalFailures 的 key）排前，同 proven 保持原相对次序
 *      （稳定排序）——路由侧据此优先挑有成功史的池。
 *
 * 选项：
 *   - pool：调用方**已加载**的 apiKeyPool 模块（网关路由侧传活实例，保证同输入同输出）；
 *     不传则按纯叶子纪律只读 require.cache 里已加载的模块（信封自供路径，绝不 fresh
 *     require 把大图拽进纯叶子）。
 *
 * 门控**不在此处**：本函数只回答「哪些池健康」。是否拿它做级联由调用方自己的门控决定
 * （路由侧 KHY_API_POOL_CASCADE，默认开；信封侧 KHY_QUOTA_HINT_PAID_CHANNELS）——
 * 同一判据、两种消费，互不绑架（治 T-049 期望①：判据抽单一真源）。
 *
 * 绝不抛；任何异常 → 已积累部分（与昔日 _poolProviderCandidates 同构，调用方降级不追加）。
 *
 * @param {{pool?: object}} [options]
 * @returns {Array<{kind:'pool',key:string,name:string,proven:boolean}>}
 */
function enumerateUsableApiPools(options = {}) {
  const out = [];
  try {
    const pool = options && options.pool ? options.pool : _loadedModule('../apiKeyPool');
    if (
      !pool ||
      typeof pool.getProviders !== 'function' ||
      typeof pool.hasAvailableKeys !== 'function'
    ) {
      return out;
    }
    let providers = [];
    try {
      providers = pool.getProviders();
    } catch {
      providers = [];
    }
    if (!Array.isArray(providers) || !providers.length) {
      return out;
    }
    const nameMap = {};
    try {
      const cpr = _loadedModule('../customProviderRegistry');
      if (cpr && typeof cpr.listProviders === 'function') {
        for (const cp of cpr.listProviders()) {
          if (cp && cp.poolKey) {
            nameMap[String(cp.poolKey).toLowerCase()] = String(cp.name || '').trim();
          }
        }
      }
    } catch {
      /* 名称映射不可用 → 回落 poolKey */
    }
    for (const p of providers) {
      const key = String(p || '').trim();
      if (!key) continue;
      let hasKeys = false;
      try {
        hasKeys = pool.hasAvailableKeys(key) === true;
      } catch {
        hasKeys = false;
      }
      if (!hasKeys) continue;
      let proven = false;
      try {
        if (typeof pool.getPoolStatus === 'function') {
          const st = pool.getPoolStatus(key);
          // 全部 key 的 lastError 都落在额度词族 → 该池就是额度死者(冷却过期也不推荐)。
          if (
            Array.isArray(st) &&
            st.length &&
            st.every((e) =>
              /quota|usage limit|insufficient|free ?usage/i.test(String((e && e.lastError) || ''))
            )
          ) {
            continue;
          }
          proven =
            Array.isArray(st) &&
            st.some((e) => Number(e && e.totalRequests) > Number(e && e.totalFailures));
        }
      } catch {
        proven = false;
      }
      out.push({ kind: 'pool', key, name: nameMap[key.toLowerCase()] || key, proven });
    }
    // proven 排前（稳定排序：同 proven 保持 getProviders 原次序）。信封侧 _paidChannelNames
    // 之后还会按同一比较器排一次（幂等），故信封输出逐字节不变。
    out.sort((x, y) => (y.proven === true) - (x.proven === true));
  } catch {
    /* 池状态不可用 → 降级不追加（返回已积累部分，与昔日同构） */
  }
  return out;
}

/**
 * key 池级候选（信封自供路径）。判据单一真源在 enumerateUsableApiPools（T-049 共用）：
 * 本函数只剩「自供」二字——不传 pool，按纯叶子纪律读已加载模块。
 */
function _poolProviderCandidates() {
  return enumerateUsableApiPools();
}

/**
 * 汇总「已配 key 且当前可用」的通道名,已证实的(proven)排前,最多 3 个。
 * injected(调用方注入快照,单测/未来调用方)优先,否则 self-serve。
 * 本轮真失败过的适配器(非「未安装」类环境噪音)绝不再推荐 —— 零假阳性。
 * 绝不抛;无候选 → 空数组(调用方降级不追加)。
 */
function _paidChannelNames({ injected, quotaAdapter, quotaText, result } = {}) {
  try {
    let cands = [];
    if (injected && typeof injected === 'object') {
      const pools = Array.isArray(injected.poolProviders) ? injected.poolProviders : [];
      const adapters = Array.isArray(injected.adapters) ? injected.adapters : [];
      for (const p of pools) {
        if (!p || typeof p !== 'object') continue;
        const key = String(p.key || '').trim();
        if (!key || p.hasKeys !== true) continue;
        cands.push({
          kind: 'pool',
          key,
          name: String(p.name || '').trim() || key,
          proven: p.provenOk === true,
        });
      }
      for (const a of adapters) {
        if (!a || typeof a !== 'object') continue;
        const key = String(a.key || '').trim().toLowerCase();
        if (!key || a.available !== true || a.configured !== true) continue;
        if (a.enabled === false || a.cooldownActive === true) continue;
        cands.push({
          kind: 'adapter',
          key,
          name: String(a.name || '').trim() || key,
          proven: Number(a.lastSuccessAt) > 0,
        });
      }
    } else {
      cands = [..._poolProviderCandidates(), ..._gatewayAdapterCandidates(quotaAdapter)];
    }
    // 上游错误文本点名了这个 provider(它就是刚被额度打死的那个)→ 不推荐。
    const hay = String(quotaText || '').toLowerCase();
    // 本轮真失败过的适配器(非「未安装」类环境噪音)——逐条排除。
    const reallyFailed = new Set();
    const attempts = Array.isArray(result && result.attempts) ? result.attempts : [];
    for (const a of attempts) {
      if (!a || a.success !== false || _isEnvironmentNoise(a)) continue;
      const k = String((a && (a.adapterKey || a.adapter || a.provider)) || '')
        .trim()
        .toLowerCase();
      if (k) reallyFailed.add(k);
    }
    const seen = new Set();
    const names = [];
    cands
      .sort((x, y) => (y.proven === true) - (x.proven === true))
      .forEach((c) => {
        if (reallyFailed.has(String(c.key).toLowerCase())) return;
        if (c.kind === 'pool' && hay) {
          const label = String(c.name || c.key).toLowerCase();
          if (hay.includes(String(c.key).toLowerCase()) || (label && hay.includes(label))) return;
        }
        const shown = String(c.name || c.key).trim();
        const lk = shown.toLowerCase();
        if (!shown || seen.has(lk)) return;
        seen.add(lk);
        names.push(shown);
      });
    return names.slice(0, 3);
  } catch {
    return [];
  }
}

/**
 * 额度耗尽时把「已配 key 且当前可用」通道建议插到 hint 首位(环境级变体行之后)。
 * 门关 / 非额度类 / 无候选 → 原数组原样返回(逐字节回退)。绝不抛。
 */
function _withQuotaPaidChannelHint(hint, ctx) {
  try {
    if (!Array.isArray(hint)) return hint;
    const { result, primaryCause, env, envVariant, injected } = ctx || {};
    if (!_quotaHintEnabled(env)) return hint;
    const q = _quotaExhaustion(result, primaryCause);
    if (!q) return hint;
    const names = _paidChannelNames({
      injected,
      quotaAdapter: q.adapter,
      quotaText: q.text,
      result,
    });
    if (!names.length) return hint;
    const line = `你已配置且当前可用的通道: ${names.join('、')} — 运行 /model 切换到其中任一通道即可恢复`;
    const out = hint.slice();
    out.splice(envVariant ? 1 : 0, 0, line);
    return out;
  } catch {
    return hint;
  }
}

// ── [T-056] model_not_found 的点名诊断 + 可换模型 ──────────────────────────
// 病灶(2026-11-23 用户实测):信封/诊断只说「目标模型 X 在该通道不存在或未启用」——
// 「该通道」指代不明(是哪个池/端点?),而模型串往往是网关内部三段式路由 id,用户照着
// 去厂商控制台查一个根本不存在于那边的复合串,完全被引偏(裸名直探 200 OK)。
//
// 修法:主因 attempt 现在带归因三件套(model/poolProvider/endpoint,T-056 网关侧透传),
// model_not_found 时首条 hint 直接点名「哪个池/端点 + 哪个模型串」,并在**该池之外**
// 的可用池里列出「可换:api:<pool>:<默认模型>」。数据全部来自池登记(env 默认模型表 /
// custom_providers.json / apiKeyPool 可用性),零编造;取不到 → 不追加(逐字节回退)。

/**
 * 「可换」候选:enumerateUsableApiPools 里排除刚失败的池,逐个取其默认模型,
 * 组成可直接粘贴的三段式 `api:<pool>:<model>`。判据与路由级联同源
 * (T-049:_collectApiPoolCascadeCandidates 用同一个 enumerateUsableApiPools +
 * 同一个 defaultModelFor 解析器)——信封说的池,级联一定够得着(治两面声明)。
 *
 * @param {object}  [opts]
 * @param {string}  [opts.excludePool] 刚失败/要排除的池名
 * @param {(pool:string)=>string|null} [opts.defaultModelFor] 池默认模型解析器
 *   (缺省 → 自供:从已加载的 aiGateway.__test__ 取,拿不到则返回空数组)
 * @param {object}  [opts.pool] 已 init 的 apiKeyPool(活实例优先)
 * @param {number}  [opts.limit] 最多几条(默认 3,与 _paidChannelNames 同口径)
 * @returns {string[]} 三段式候选串;无 → 空数组
 */
/** 门控 KHY_POOL_SUGGEST_DEDUP（默认开）。flagRegistry 优先，不可用 → 本地 CANON。绝不抛。 */
function _poolSuggestDedupEnabled(env = process.env) {
  const e = env || {};
  try {
    const reg = require('../flagRegistry');
    if (
      reg &&
      typeof reg.isRegistryEnabled === 'function' &&
      reg.isRegistryEnabled(e) &&
      typeof reg.isFlagEnabled === 'function'
    ) {
      return reg.isFlagEnabled('KHY_POOL_SUGGEST_DEDUP', e);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON */
  }
  const raw = e.KHY_POOL_SUGGEST_DEDUP;
  if (raw === undefined || raw === null) {
    return true;
  }
  return !['0', 'false', 'off', 'no'].includes(String(raw).trim().toLowerCase());
}

/**
 * 「可换」候选：枚举可用 api 池，逐个取其默认模型，产 `api:<pool>:<model>` 复合串。
 *
 * 2026-11-25 修（门控 KHY_POOL_SUGGEST_DEDUP，默认开）：实测截图里的「可换」行是
 *   api:opencode-zen:mimo-v2.6-flash-free、api:stepfun-step-plan:step-5-preview、
 *   api:stepfun-step-plan:step-5-preview
 * —— **刚刚失败的那个模型被推荐了两次**。
 *
 * 成因与修法（**只修成因，不动既定产品规则**）：
 *   ① 按复合串去重（保序 Set）。多个池共享默认模型时可能产出完全相同的串。
 *   ② 真正的根因是 `excludePool` 在降级路径下为空串——attempt 不带 T-056 归因三件套时
 *      调用方传不进来。那由「归因三件套改从 primary cause 取」那一步修（见
 *      aiGatewayGenerateMethod 的 T-056 归因点），不在这里按裸名猜。
 *
 * ⚠ 认真考虑过并**否决**的做法：按裸模型名排除候选（`excludeModel`）。
 *   `tests/gateway/t056ModelStringLeak.test.js:648-649` 锁死了既定产品规则——
 *   「刚失败的**池**不得出现在可换里（零假阳性）」，同时 :647 **明确断言**
 *   `api:t056-main:main-model` 应该被推荐：另一个池、同一个模型名，跨池是合理候选
 *   （不同池 = 不同上游/不同 key，同一个模型名在别处完全可能跑得通）。
 *   按裸名排除会静默违背这条有测试的依据，且把「跨池试试同名模型」这条活路堵死。
 *   已实现并实测后回退——留下这段记录，免得下一个人再想一次。
 *
 * 门关 → 与今日逐字节相同（不去重）。
 *
 * ⚠ 本叶子被信封路径（_withModelNotFoundHint）与路由侧（failureExplainer）共用，
 * 改这里两边一起动——所以必须有门控。
 */
function poolModelSuggestions(options = {}) {
  const out = [];
  try {
    const o = options && typeof options === 'object' ? options : {};
    const limit = Number.isFinite(Number(o.limit)) && Number(o.limit) > 0 ? Number(o.limit) : 3;
    let defaultModelFor = o.defaultModelFor;
    if (typeof defaultModelFor !== 'function') {
      // 自供:只读已加载模块(纯叶子纪律)。路由侧的真实解析器在 aiGateway 里,
      // 经 __test__ 舱门暴露;模块未加载 → 无候选(降级不追加,绝不 fresh require)。
      const gw = _loadedModule('./aiGateway');
      const fn = gw && gw.__test__ && gw.__test__._defaultModelForApiPoolProvider;
      defaultModelFor = typeof fn === 'function' ? fn : null;
    }
    if (typeof defaultModelFor !== 'function') {
      return out;
    }
    const exclude = String(o.excludePool || '')
      .trim()
      .toLowerCase();
    const dedupOn = _poolSuggestDedupEnabled();
    const seen = new Set();
    for (const cand of enumerateUsableApiPools({ pool: o.pool })) {
      const key = String((cand && cand.key) || '').trim();
      if (!key || key.toLowerCase() === exclude) continue;
      const model = String(defaultModelFor(key) || '').trim();
      if (!model) continue; // 没有已知默认模型的池不推荐(级联也不会试它,治两面声明)
      const composite = `api:${key}:${model}`;
      if (dedupOn) {
        if (seen.has(composite)) continue;
        seen.add(composite);
      }
      out.push(composite);
      if (out.length >= limit) break;
    }
  } catch {
    /* 判据不可用 → 无候选(降级不追加) */
  }
  return out;
}

/**
 * model_not_found 时把「点名池/端点/模型 + 可换」插到 hint 首位(环境级变体行之后)。
 * 主因没带归因三件套(老调用方/非池路径) → 原数组原样返回(逐字节回退)。绝不抛。
 */
function _withModelNotFoundHint(hint, ctx) {
  try {
    if (!Array.isArray(hint)) return hint;
    const { primaryCause, envVariant, defaultModelFor, pool } = ctx || {};
    const cause = primaryCause && typeof primaryCause === 'object' ? primaryCause : null;
    const model = String((cause && cause.model) || '').trim();
    const poolName = String((cause && cause.poolProvider) || '').trim();
    const endpoint = String((cause && cause.endpoint) || '').trim();
    if (!model || !poolName) {
      return hint; // 缺池名/模型名 → 不点名(回退今日通用 hint),绝不猜
    }
    const where = endpoint ? `密钥池 ${poolName}（端点 ${endpoint}）` : `密钥池 ${poolName}`;
    let line = `模型 ${model} 在${where}不存在（上游返回 404 / model_not_found）`;
    const alts = poolModelSuggestions({ excludePool: poolName, defaultModelFor, pool });
    if (alts.length) {
      line += `；可换：${alts.join('、')}`;
    }
    const out = hint.slice();
    out.splice(envVariant ? 1 : 0, 0, line);
    return out;
  } catch {
    return hint;
  }
}

// 冷却跳过:这条「尝试」没向上游发请求,只是命中了该通道最近一次失败的冷却
// (inspectCachedFastFail 的 virtualSkip)。词族与 failureReasonRanking 的缓存跳过识别同源。
const _CACHED_SKIP_RE = /recent\s+\S+\s+failure\s+cached/i;
const _COOLDOWN_SUFFIX_RE = /\s*\(cooldown\s+(\d+)s\)\s*$/i;

/** 这条 cause 是否为冷却跳过。绝不抛。 */
function _isCachedSkip(cause) {
  try {
    return !!(cause && cause.virtualSkip === true && _CACHED_SKIP_RE.test(_normType(cause.detail)));
  } catch {
    return false;
  }
}

/** 冷却剩余秒数(detail 末尾的「(cooldown Ns)」);解析不出 → ''。绝不抛。 */
function _cooldownSeconds(cause) {
  try {
    const m = _COOLDOWN_SUFFIX_RE.exec(String((cause && cause.detail) || ''));
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/** 冷却背后那次真实失败的原文(剥掉缓存前缀与冷却后缀)。绝不抛。 */
function _cachedFailureText(cause) {
  try {
    return String((cause && cause.detail) || '')
      .replace(/^recent\s+\S+\s+failure\s+cached:\s*/i, '')
      .replace(_COOLDOWN_SUFFIX_RE, '')
      .trim();
  } catch {
    return '';
  }
}

/**
 * 判定一条 attempt 是否「通道根本不存在/未启用」——即钉选元原因的证据。
 * 判据:errorType==='unavailable' 且 statusCode 为 0/缺失(非 HTTP 拒绝,而是路由层直接判死),
 * 或消息文本命中 not registered / disabled by configuration / not installed。
 * 冷却跳过不算:它恰恰证明通道存在且启用过,只是最近失败过(2026-12-05 实测:别的密钥池
 * 的 404 被归成 unavailable,钉选的健康池被冷却跳过后报成「通道不存在」并劝人去改 .env)。
 * 绝不抛。
 * @param {object} cause
 * @returns {boolean}
 */
function _isChannelAbsent(cause) {
  try {
    if (!cause) {
      return false;
    }
    if (_isCachedSkip(cause)) {
      return false;
    }
    const t = _normType(cause.errorType);
    const sc = Number(cause.statusCode) || 0;
    const msg = _normType(cause.detail);
    if (/not registered|disabled by configuration|not installed|is not registered/.test(msg)) {
      return true;
    }
    return t === 'unavailable' && sc === 0;
  } catch {
    return false;
  }
}

/**
 * 由 errorType 判定 CLI 机器码。**自上而下首次命中即停**(单射互斥)。
 *
 * 钉选优先的**严格边界**(2026-09-17 修正):只有当「通道本身不存在/未启用」被证实时,
 * 钉选才是解释性元原因(如 `trae disabled by configuration` → 解钉才对)。
 * 若被钉的通道给出了**真实的 HTTP 拒绝**(401/403/404/429/5xx),那是通道侧的事实,
 * 必须照实报 AUTH_FAILED 等,**不得**用「是钉选问题」掩盖 —— 否则会犯下与
 * 2026-09-13→15 相反的同类错误(那次是把钉选误诊为密钥,这次会是把密钥误诊为钉选)。
 * 两种情形都保留「回退被抑制」的披露,只是码与首条 hint 不同。
 *
 * **零尝试的兜底位置(2026-09-23,[DESIGN-ARCH-136])**:`NO_ATTEMPT` 刻意挂在
 * **兜底位**(替代 'NONE'),而**不是**挂在最前面当最高优先级。原因是本文件自身
 * 已有一批**不依赖 primaryCause** 的分支(auth / rate_limit / server_error / network /
 * timeout / model_not_found / context_length / unavailable)——它们只看顶层 errorType。
 * 若把 NO_ATTEMPT 提到最前,会把「零记录但 errorType 明说是认证失败」也压成
 * 「未尝试任何通道」,等于**用新误报换掉旧误报**(与契约②的教训同型)。
 * 正解:零记录 + 有已知类型信号 → 照实报该类型;零记录 + 无任何信号 → 才报 NO_ATTEMPT。
 *
 * 绝不抛。
 * @param {object} ctx { errorType, routing, primaryCause }
 * @returns {string}
 */
function _resolveCode(ctx) {
  try {
    const { routing, errorType, primaryCause } = ctx;
    const t = _normType(errorType);
    const sc = Number(primaryCause && primaryCause.statusCode) || 0;
    const msg = _normType(primaryCause && primaryCause.detail);
    const pinned = !!(routing && routing.pinned && routing.fallbackSuppressed);

    // ⓪ 外部智能体委派未获批准（委派审批闸的 errorType）——审批事实优先于钉选
    //    元原因：即便 strict 钉死了外部渠道，「未获批准」才是用户可行动的真相。
    if (t === 'delegation_denied') {
      return 'DELEGATION_DENIED';
    }
    // ⓪' 冷却跳过 + unavailable:这条「尝试」没向上游发请求,只是命中了最近一次失败的冷却。
    //    它不是「通道不存在」,也不该按 unavailable 落进「未注册/未启用」的措辞 ——
    //    照实报冷却,并给出还剩几秒。其余类型(auth / rate_limit / network …)的冷却跳过
    //    仍按类型照实报,冷却秒数在 detail 末尾可见。
    if (_isCachedSkip(primaryCause) && (t === 'unavailable' || _normType(primaryCause.errorType) === 'unavailable')) {
      return pinned ? 'COOLDOWN_SKIPPED_PINNED' : 'COOLDOWN_SKIPPED';
    }
    // ① 钉选 + 通道确实不存在 → 元原因是钉选,报可解钉的专项码。
    if (pinned && _isChannelAbsent(primaryCause)) {
      return 'CHANNEL_ABSENT_PINNED';
    }
    // ② 钉选 + 通道存在但真的拒绝了 → 照实报通道侧事实,但在标题披露回退被抑制。
    if (pinned && (t === 'auth' || t === 'permission' || sc === 401 || sc === 403)) {
      return 'AUTH_FAILED_PINNED';
    }
    if (t === 'cancelled') {
      return 'CANCELLED';
    }
    if (t === 'auth' || t === 'permission' || sc === 401 || sc === 403) {
      return 'AUTH_FAILED';
    }
    if (t === 'rate_limit' || sc === 429) {
      return 'RATE_LIMITED';
    }
    if (t === 'server_error' || (sc >= 500 && sc <= 599)) {
      return 'UPSTREAM_ERROR';
    }
    if (t === 'network') {
      return 'NETWORK_ERROR';
    }
    if (t === 'timeout') {
      return 'TIMEOUT';
    }
    if (t === 'model_not_found' || sc === 404) {
      return 'MODEL_NOT_FOUND';
    }
    if (t === 'context_length' || sc === 413) {
      return 'CONTEXT_TOO_LONG';
    }
    if (t === 'unavailable' || /not registered|disabled by configuration|not installed/.test(msg)) {
      return 'CHANNEL_UNAVAILABLE';
    }
    // 兜底:没有任何已知类型的失败信号。
    // 此时若一条失败记录都没有,那是**可自证的事实**(通道级联未被进入)→ 报 NO_ATTEMPT;
    // 否则维持 NONE(有尝试、但类型未知)。判据取 routing.attempted 而非 primaryCause:
    // 前者精确表达「零记录」,后者为 null 还可能是记录形状不符(同样无从定位,一并报零尝试)。
    return routing && routing.attempted === false ? 'NO_ATTEMPT' : 'NONE';
  } catch {
    return 'NONE';
  }
}

/**
 * 构造 CLI 失败信封。绝不抛:任何异常 → 返回 CHANNEL_EXHAUSTED 兜底信封。
 *
 * @param {object} input
 * @param {object} [input.result]  gateway 失败结果({success:false, errorType, attempts, preferredAdapter, resumable, …})
 * @param {object} [input.env]     注入 env(可测;默认 process.env)
 * @param {string} [input.pinSource] 'env' | 'caller' — 钉选来自哪里(只影响解钉 hint 与路由行的措辞)
 * @returns {{enabled:boolean, ok:boolean, code:string, severity:string, title:string,
 *            cause:object|null, routing:object, hint:string[], attempts:Array,
 *            resumable:boolean, showPromoPanel:boolean}}
 */
function buildCliFailureEnvelope(input) {
  try {
    const { result, env } = input && typeof input === 'object' ? input : {};
    const e = env || (typeof process !== 'undefined' ? process.env : {});
    if (!_enabled(e)) {
      return { enabled: false };
    }
    const r = result && typeof result === 'object' ? result : {};
    const attempts = Array.isArray(r.attempts) ? r.attempts : [];
    const primaryCause = _pickPrimaryCause(attempts, e);
    const pinSource = input && typeof input.pinSource === 'string' ? input.pinSource : '';
    const routing = _resolveRouting(r, pinSource);
    const code = _resolveCode({
      errorType: r.errorType,
      routing,
      primaryCause,
    });

    // hint:钉选类码 → 解钉三连;否则 → 该码的标准 hint。
    let hint;
    if (code === 'PINNED_NO_FALLBACK') {
      hint = PIN_HINT(routing.preferred);
    } else if (code === 'COOLDOWN_SKIPPED' || code === 'COOLDOWN_SKIPPED_PINNED') {
      hint = _cooldownHints(code, primaryCause, routing.pinSource);
    } else if (code === 'CHANNEL_ABSENT_PINNED') {
      hint = HINTS.CHANNEL_ABSENT_PINNED.slice();
    } else if (code === 'AUTH_FAILED_PINNED') {
      hint = HINTS.AUTH_FAILED_PINNED.slice();
    } else {
      hint = (HINTS[code] || HINTS.NONE).slice();
    }
    if (!Array.isArray(hint)) {
      hint = [];
    }
    // [DESIGN-ARCH-139] 一期:NO_ATTEMPT 的首条 hint 从猜测改为实数(已抽至 _withRegistryFacts)。
    // [DESIGN-ARCH-181] D3-3:环境级命中且主码无具体信号 → 标题/hint 首条换环境级变体。
    const envVariant = _envVariant(r, code);
    hint = _applyEnvVariant(_withRegistryFacts(hint, code, r.registryFacts), envVariant);
    hint = _callerPinHints(hint, routing.pinSource);
    // [T-027] 额度耗尽 → 追加「已配 key 且当前可用」通道的一步切换建议(数据驱动、只读、降级不追加)。
    hint = _withQuotaPaidChannelHint(hint, {
      result: r,
      primaryCause,
      env: e,
      envVariant,
      injected: input && typeof input === 'object' ? input.channelSnapshot : null,
    });
    // [T-056] model_not_found → 首条 hint 点名「哪个池/端点 + 哪个模型串」+ 可换模型
    // (归因三件套来自 attempt 透传;缺池名/模型名 → 逐字节回退今日通用 hint)。
    if (code === 'MODEL_NOT_FOUND') {
      hint = _withModelNotFoundHint(hint, {
        primaryCause,
        envVariant,
        defaultModelFor:
          input && typeof input === 'object' ? input.defaultModelFor : undefined,
        pool: input && typeof input === 'object' ? input.pool : undefined,
      });
    }

    // 静态推广清单只在「确实没有任何可执行建议」时才允许占首屏(ARCH-114 §2.2 红线 R-GW-1)。
    const showPromoPanel = hint.length === 0 || code === 'CHANNEL_EXHAUSTED';

    return {
      enabled: true,
      ok: false,
      code,
      severity: code === 'CANCELLED' ? 'info' : 'error',
      title: _resolveTitle(code, envVariant),
      cause: primaryCause,
      routing,
      hint,
      attempts,
      resumable: r.resumable === true,
      showPromoPanel,
    };
  } catch {
    return {
      enabled: true,
      ok: false,
      code: 'CHANNEL_EXHAUSTED',
      severity: 'error',
      title: TITLES.CHANNEL_EXHAUSTED,
      cause: null,
      routing: { mode: 'auto', preferred: '', fallbackSuppressed: false, pinned: false },
      hint: HINTS.CHANNEL_EXHAUSTED.slice(),
      attempts: [],
      resumable: false,
      showPromoPanel: true,
    };
  }
}

/**
 * 信封首屏第 3 行的正文：有人话（门 H 开且本笔失败可转述）→ 人话；否则逐字节回落 detail。
 * bracketToken 传 cause.errorType：信封的 kind 槽恒显裸 errorType，从不是中文真因标签
 * ⇒ bracketIsTruthLabel 恒 false（墙侧才会传 true，那里 kind 槽可能已是 truth.label）。
 * 绝不抛；任何人话异常 → 回落 detail。
 */
function _renderCauseDetail(cause) {
  try {
    const detail = String((cause && cause.detail) || '');
    const narrative = cause && cause.human;
    if (!narrative) {
      return detail;
    }
    let out = '';
    try {
      const desc = require('../cliErrorDescriptor');
      out = desc.composeHuman(narrative, {
        bracketToken: cause.errorType,
        bracketIsTruthLabel: false,
      });
    } catch {
      /* 人话叶子不可用 → 回落 detail */
    }
    return out || detail;
  } catch {
    return String((cause && cause.detail) || '');
  }
}

/**
 * 渲染信封首屏(≤ 8 行,ARCH-114 §2.2)。绝不抛;空信封 → ''。
 *
 * @param {object} envelope buildCliFailureEnvelope 的产出
 * @returns {string}
 */
function renderCliFailureEnvelope(envelope) {
  try {
    const v = envelope && typeof envelope === 'object' ? envelope : {};
    if (!v.enabled || v.ok !== false) {
      return '';
    }
    const lines = [`⚠ ${v.title}`, `[${v.code}]`];
    const cooldownSkip = v.code === 'COOLDOWN_SKIPPED' || v.code === 'COOLDOWN_SKIPPED_PINNED';
    if (v.cause) {
      const sc = v.cause.statusCode ? ` (${v.cause.statusCode})` : '';
      if (cooldownSkip) {
        // 冷却跳过的 detail 是「recent X failure cached: … (cooldown Ns)」:把两头的缓存标签
        // 剥掉,说清楚「没发请求 / 还剩几秒 / 冷却来自哪次失败」。
        const secs = _cooldownSeconds(v.cause);
        lines.push(
          `通道: ${v.cause.adapter} [${v.cause.errorType}] — 冷却中${secs ? `（约剩 ${secs}s）` : ''}，本轮未向上游发出请求；最近一次失败: ${_cachedFailureText(v.cause)}`
        );
      } else {
        lines.push(`通道: ${v.cause.adapter}${sc} [${v.cause.errorType}] — ${_renderCauseDetail(v.cause)}`);
      }
    }
    if (v.routing && v.routing.mode === 'pinned-strict') {
      lines.push(
        v.routing.pinSource === 'caller'
          ? `路由: 模型选择器钉选 ${v.routing.preferred}（严格，本轮不回退）`
          : `路由: 钉选 strict(GATEWAY_PREFERRED_ADAPTER=${v.routing.preferred}),本轮不回退`
      );
    }
    for (const h of Array.isArray(v.hint) ? v.hint : []) {
      lines.push(`→ ${h}`);
    }
    return lines.join('\n');
  } catch {
    return '';
  }
}

/**
 * 诊断信息量的序 —— 供 [DESIGN-ARCH-136] 第 2 期的「诊断择优」使用。
 *
 * 唯一消费者是 `aiChatCore` 的**自动回退重试**分支:首次结果与重试结果都失败时,
 * 旧实现**无条件**用重试结果覆盖首次结果(其注释自述 *Always surface the retry
 * outcome*),于是「被钉通道未启用」这类可解钉、有明确下一步的诊断
 * (CHANNEL_ABSENT_PINNED,带 cause)会被「零尝试」或 NONE(零信息)覆盖 ——
 * 用户反而丢掉了唯一的线索。本函数只回答一个问题:**哪个信封能告诉用户更多**。
 *
 * 判据(强 → 弱):
 *   有 cause(能指名通道 / 状态码 / 错误类型 / 详情)= 100
 *   无 cause 且 code 是 NO_ATTEMPT(可自证的事实) = 2
 *   无 cause 的其余码(如 CANCELLED,语义确定但没有主因通道) = 1
 *   code 为 NONE(纯粹的未知) = 0
 * ⚠️ **只分档,不在码之间排序**:没有客观依据说「401 比 unavailable 更具体」,
 * 所以两个都带 cause 的信封视为同档。调用方按 `retry < first` 判定保留 ⇒
 * 同档时**不**触发保留,维持「照旧覆盖」的最小惊讶行为。
 * 不可比较(信封未启用 / 不是失败信封 / 任何异常)→ -1,调用方据此退回旧行为。
 *
 * 纯叶子:零 IO、确定性、绝不抛。
 * @param {object} envelope buildCliFailureEnvelope 的产出
 * @returns {number} -1 = 不可比较;否则越大信息量越高
 */
function _diagnosticRank(envelope) {
  try {
    const v = envelope && typeof envelope === 'object' ? envelope : {};
    if (!v.enabled || v.ok !== false) {
      return -1;
    }
    if (v.cause) {
      return 100;
    }
    if (v.code === 'NO_ATTEMPT') {
      return 2;
    }
    return v.code === 'NONE' ? 0 : 1;
  } catch {
    return -1;
  }
}

module.exports = {
  buildCliFailureEnvelope,
  renderCliFailureEnvelope,
  _diagnosticRank,
  _enabled,
  _resolveCode,
  _resolveRouting,
  _pickPrimaryCause,
  _isCachedSkip,
  _quotaHintEnabled,
  _quotaExhaustion,
  _paidChannelNames,
  _withQuotaPaidChannelHint,
  // [T-056] model_not_found 点名诊断(池/端点/模型串)与「可换」候选的判据。
  // 路由侧(failureExplainer 调用点)与信封共用同一函数,治两面声明。
  poolModelSuggestions,
  _withModelNotFoundHint,
  // [T-049] 池级候选单一真源（路由级联与信封共用；门控在调用方，不在此处）。
  enumerateUsableApiPools,
};
