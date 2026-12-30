'use strict';

/**
 * modelIdentity.js — 模型身份的单一真源（纯叶子：零 IO、确定性、绝不抛）。
 *
 * 为什么要一个叶子：同一个「选中的模型」在五处各说各话——选择器 chip、选择器
 * 选项、消息的「上下文信息」、系统提示词的 Runtime 段、网关响应头。别名（用户
 * 选的）与真实路由到的模型（网关实际送上游的）混着展示，用户发送前无法知道
 * 将会由谁作答（2026-12-16 会话 dc5b36d0：UI 显示 stealth/crux-alpha:free，
 * 助手自述 deepseek-v4.1-flash）。本叶子把 alias / displayName / resolvedModel /
 * provider / tier / contextWindow / updatedAt 收敛成一个 ModelIdentity，所有展示面
 * 与响应头只消费它，不再各自拼字符串。
 *
 * 模型标识解析只做**结构**判定（三段式 api:pool:model、两段式 pool:model），
 * 不写死任何具体模型名；tier 用家族词正则（flash / opus / …）归类，与
 * modelIdentityTruth 的「用家族词不用完整型号字面量」同一口径，避免踩模型名
 * 硬编码守卫。别名到真实模型的映射由调用方注入（显式映射表缺失时 resolvedModel
 * 退化为路由指向的模型 id，不臆造）。
 *
 * tier 词表（强/中/弱/flash）：strong > medium > flash > weak。
 * flash 与 weak 均属「轻量」，UI 据此打橙色「轻量模型」提示。
 *
 * 契约：零 IO、不读 env、不 mutate 入参、绝不抛。入参非对象返回 null/空值。
 *
 * @module services/gateway/modelIdentity
 */

const TIERS = Object.freeze(['weak', 'flash', 'medium', 'strong']);
const TIER_RANK = Object.freeze({ weak: 0, flash: 1, medium: 2, strong: 3 });
const LIGHT_TIERS = Object.freeze(['weak', 'flash']);

// 家族词（有界匹配：两侧是起止或分隔符，避免 "profile" 命中 "pro"）。
const _T = (words) => new RegExp(`(?:^|[-_/:.])(?:${words})(?:[-_/:.]|$)`, 'i');
const _STRONG_RE = _T('opus|pro|max|ultra|heavy|reasoner|r1');
const _WEAK_RE = _T('tiny|small|miniature|lite|nano|0\\.5b|1b|1\\.5b|3b|7b');
const _FLASH_RE = _T('flash|fast|haiku|mini|turbo|free');

function _clean(v) {
  return typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
}

/**
 * 从模型标识归类能力档。仅结构/家族词判定，不查表、不联网。
 * @param {string} modelId
 * @returns {'strong'|'medium'|'weak'|'flash'}
 */
function classifyTier(modelId) {
  const s = _clean(modelId).toLowerCase();
  if (!s) return 'medium';
  const bare = s.replace(/::(auto|direct|bridge)$/i, '');
  if (_STRONG_RE.test(bare)) return 'strong';
  if (_WEAK_RE.test(bare)) return 'weak';
  if (_FLASH_RE.test(bare)) return 'flash';
  return 'medium';
}

/** 是否轻量档（flash / weak）——UI 橙色提示与降级判定共用。 */
function isLightTier(tier) {
  return LIGHT_TIERS.includes(String(tier || '').toLowerCase());
}

/**
 * 把路由串拆成结构性字段。三种已知写法：
 *   - 三段式 `api:<poolKey>:<model>` → provider=`api:<poolKey>`, resolvedModel=`<model>`
 *   - 两段式 `<poolKey>:<model>`（api 适配器旧写法）
 *   - 裸模型 id（claude / codex / 池内 model 本身）→ 原样
 * 不认识的形态原样保留，绝不丢信息。
 *
 * @param {string} route
 * @param {string} [adapterType]
 * @returns {{route:string, adapter:string, poolKey:string, provider:string, resolvedModel:string}}
 */
function parseRoute(route, adapterType) {
  let raw = _clean(route);
  const adapter = _clean(adapterType);
  const empty = { route: raw, adapter, poolKey: '', provider: adapter, resolvedModel: raw };
  if (!raw) return empty;

  // 桌面选项 id 形如 `api/api:pool:model`：调用方已声明适配器时剥掉这一段前缀，
  // 剩下的才是网关可路由的三段式/两段式形态。
  if (adapter) {
    const lead = `${adapter}/`;
    if (raw.length > lead.length && raw.slice(0, lead.length).toLowerCase() === lead.toLowerCase()) {
      raw = raw.slice(lead.length);
    }
  }

  const three = /^([a-z0-9_-]+):([^:]+):(.+)$/i.exec(raw);
  if (three) {
    const head = three[1].toLowerCase();
    const poolKey = three[2];
    const model = three[3];
    // 仅当头部像适配器（api/relay_api/claude…）才按三段式解；否则当普通模型名保留
    // （例如 `stealth/crux-alpha:free` 只有两段，不会命中这里）。
    return {
      route: raw,
      adapter: adapter || head,
      poolKey,
      provider: `${head}:${poolKey}`,
      resolvedModel: model,
    };
  }

  const two = /^([a-z0-9_-]+):(.+)$/i.exec(raw);
  if (two && !/::(auto|direct|bridge)$/i.test(raw)) {
    const head = two[1].toLowerCase();
    // 形似适配器前缀（claude:model）或池前缀；仅 api 族模型需要拆。
    if (adapter === 'api' || head === 'api') {
      return {
        route: raw,
        adapter: adapter || 'api',
        poolKey: two[1],
        provider: `api:${two[1]}`,
        resolvedModel: two[2],
      };
    }
    if (head === 'relay_api' || head === 'relay' || head === 'claude' || head === 'codex') {
      return {
        route: raw,
        adapter: adapter || head,
        poolKey: '',
        provider: head,
        resolvedModel: two[2],
      };
    }
  }

  return empty;
}

function _now(now) {
  const n = Number(now);
  return Number.isFinite(n) && n > 0 ? n : Date.now();
}

/**
 * 构造规范 ModelIdentity。缺 resolvedModel 时用 alias 兜底（仍是真值——路由指向的
 * 就是它）；displayName 缺省用 resolvedModel；tier 缺省按 resolvedModel 归类。
 *
 * @param {object} input
 * @param {string} input.alias
 * @param {string} [input.displayName]
 * @param {string} [input.resolvedModel]
 * @param {string} [input.provider]
 * @param {string} [input.tier]
 * @param {number} [input.contextWindow]
 * @param {number} [input.updatedAt]
 * @returns {object|null}
 */
function buildIdentity(input) {
  if (!input || typeof input !== 'object') return null;
  const alias = _clean(input.alias);
  if (!alias) return null;
  const resolvedModel = _clean(input.resolvedModel) || alias;
  const displayName = _clean(input.displayName) || resolvedModel;
  const tierRaw = _clean(input.tier).toLowerCase();
  const tier = TIERS.includes(tierRaw) ? tierRaw : classifyTier(resolvedModel);
  const cw = Number(input.contextWindow);
  return {
    alias,
    displayName,
    resolvedModel,
    provider: _clean(input.provider),
    tier,
    contextWindow: Number.isFinite(cw) && cw > 0 ? Math.floor(cw) : 0,
    updatedAt: _now(input.updatedAt),
  };
}

/**
 * 从采集叶的模型行（适配器 + model id + 展示名）构造身份。适配器侧不关心
 * 「哪条展示位用哪个字段」——调用方只拿 identity 去填 UI / 响应头 / 消息记录。
 *
 * @param {{route:string, adapterType?:string, modelName?:string, contextWindow?:number, now?:number}} opts
 * @returns {object|null}
 */
function identityFromRoute(opts = {}) {
  const parsed = parseRoute(opts.route, opts.adapterType);
  if (!parsed.route) return null;
  // 展示名去掉池前缀（`Command Code (Free) / stealth/...` 这类拼接在入口处已拆开）。
  return buildIdentity({
    alias: parsed.route,
    displayName: _clean(opts.modelName) || parsed.resolvedModel,
    resolvedModel: parsed.resolvedModel,
    provider: parsed.provider,
    contextWindow: opts.contextWindow,
    updatedAt: opts.now,
  });
}

/**
 * 别名解析：在身份清单里找 alias 对应的条目。命中优先精确 id，其次去掉
 * 前端选项前缀（`api/<route>`）后再精确；找不到返回 null（**绝不**回退默认模型，
 * 「别名解析失败 → 置灰不可用」由调用方据此判定）。
 *
 * @param {string} alias
 * @param {Array<object>|Record<string, object>} catalog
 * @returns {object|null}
 */
function resolveIdentity(alias, catalog) {
  const key = _clean(alias);
  if (!key) return null;
  const list = Array.isArray(catalog)
    ? catalog
    : catalog && typeof catalog === 'object'
      ? Object.values(catalog)
      : [];
  if (list.length === 0) return null;
  const norm = (v) => _clean(v).toLowerCase();
  const candidates = [norm(key)];
  // 桌面选项 id 形如 `api/api:commandcode-free:stealth/crux-alpha:free`：剥掉
  // 第一段适配器前缀后再查一次（alias 真源存的是网关可路由的 route）。
  const slash = key.indexOf('/');
  if (slash > 0) candidates.push(norm(key.slice(slash + 1)));
  for (const cand of candidates) {
    const hit = list.find((it) => it && norm(it.alias) === cand);
    if (hit) return hit;
  }
  // 下游可能只传裸模型名（`stealth/crux-alpha:free`）：再按 resolvedModel 兜底匹配。
  for (const cand of candidates) {
    const hit = list.find((it) => it && norm(it.resolvedModel) === cand);
    if (hit) return hit;
  }
  return null;
}

/**
 * 降级判定：目标真实模型的能力档低于用户明确选择的档 → downgrade。
 * 还要检出面显映射漂移：`expectedResolvedModel`（/models 缓存里的映射）与本次
 * 解析结果不一致。返回结构化结果，调用方据此弹确认，绝不静默切换。
 *
 * @param {object} selected 用户选择时看到的身份
 * @param {object} resolved 本次请求实际解析到的身份
 * @param {{expectedResolvedModel?:string}} [opts]
 * @returns {{downgrade:boolean, tierDropped:boolean, mappingMismatch:boolean, from:string, to:string}}
 */
function detectDowngrade(selected, resolved, opts = {}) {
  const fromTier = _clean(selected && selected.tier).toLowerCase();
  const toTier = _clean(resolved && resolved.tier).toLowerCase();
  const fromRank = fromTier in TIER_RANK ? TIER_RANK[fromTier] : -1;
  const toRank = toTier in TIER_RANK ? TIER_RANK[toTier] : -1;
  const tierDropped = fromRank >= 0 && toRank >= 0 && toRank < fromRank;
  const expected = _clean(opts.expectedResolvedModel);
  const actual = _clean(resolved && resolved.resolvedModel);
  const mappingMismatch = !!expected && !!actual && expected.toLowerCase() !== actual.toLowerCase();
  return {
    downgrade: tierDropped || mappingMismatch,
    tierDropped,
    mappingMismatch,
    from: _clean(selected && selected.resolvedModel),
    to: actual,
  };
}

/** 统一展示文案：`displayName (resolvedModel)`；同名时不重复括号。 */
function describeIdentity(identity) {
  if (!identity || typeof identity !== 'object') return '';
  const name = _clean(identity.displayName) || _clean(identity.resolvedModel) || _clean(identity.alias);
  const resolved = _clean(identity.resolvedModel);
  if (!name) return resolved;
  if (!resolved || resolved.toLowerCase() === name.toLowerCase()) return name;
  return `${name} (${resolved})`;
}

/**
 * 一次响应（流式/非流式）的身份三元组：请求别名、实际路由目标、是否发生替换。
 * 响应头 x-khy-alias / x-khy-resolved-model / x-khy-failover-from 与消息记录
 * 共用这一份，避免各自解析出不同答案。
 *
 * @param {{requestedModel?:string, routeModel?:string, servedModel?:string, adapterType?:string, provider?:string}} opts
 * @returns {{alias:string, resolvedModel:string, provider:string, failoverFrom:string}|null}
 */
function responseIdentity(opts = {}) {
  const req = _clean(opts.requestedModel);
  const routeModel = _clean(opts.routeModel);
  const served = _clean(opts.servedModel);
  const adapterType = _clean(opts.adapterType);
  const alias = req || routeModel;
  if (!alias) return null;
  const aliasParsed = parseRoute(alias, adapterType);
  const before = aliasParsed.resolvedModel || alias;
  const rawResolved = served || routeModel || before;
  const parsed = parseRoute(rawResolved, adapterType);
  const resolvedModel = parsed.resolvedModel || rawResolved;
  const failoverFrom = before.toLowerCase() !== resolvedModel.toLowerCase() ? alias : '';
  return {
    alias,
    resolvedModel,
    provider: parsed.provider || _clean(opts.provider) || adapterType,
    failoverFrom,
  };
}

/** 是否 Auto 选择（adapter 或 model 任一为 auto 哨兵）。绝不抛。 */
function isAutoSelection(selection) {
  if (selection == null) return false;
  if (typeof selection === 'string') {
    return _clean(selection).toLowerCase() === 'auto';
  }
  if (typeof selection !== 'object') return false;
  const adapter = _clean(selection.preferredAdapter || selection.adapter).toLowerCase();
  const model = _clean(selection.preferredModel || selection.model).toLowerCase();
  return adapter === 'auto' || model === 'auto';
}

/**
 * 本次请求是否「非 auto 且显式钉选了具体模型」。
 * 这类请求的自动兜底不得换模型——前端显示所选模型时，实际应答模型必须保持一致。
 * 仅 auto 选择（preferredAdapter/model 为 auto 哨兵）允许自动选型/切换。
 *
 * @param {object} options
 * @returns {boolean}
 */
function isPinnedModelRequest(options = {}) {
  if (!options || typeof options !== 'object') return false;
  const adapter = _clean(options.preferredAdapter || options.adapter);
  const preferredModel = _clean(options.preferredModel);
  const model = _clean(options.model);
  if (isAutoSelection({ preferredAdapter: adapter, preferredModel: preferredModel || model })) {
    return false;
  }
  const requested = preferredModel || model;
  if (!requested || requested.toLowerCase() === 'auto') return false;
  const explicitModelRoute = /^[a-z0-9_-]+[:/]/i.test(preferredModel);
  // 非 auto + 具体 preferredModel（含裸模型名）即视为钉选具体模型：
  // 仅 auto 允许自动切换（2026-12-22 用户裁决：界面显示必须与实际响应一致）。
  const concretePreferredModel =
    !!preferredModel &&
    preferredModel.toLowerCase() !== 'auto' &&
    !!adapter &&
    adapter.toLowerCase() !== 'auto';
  return !!(
    options.userPinnedAdapter === true ||
    options.strictPreferred === true ||
    explicitModelRoute ||
    concretePreferredModel
  );
}

/**
 * 故障转移提示：「已从 X 切换到 Y」。仅当请求所指模型与实际 serving 模型不同
 * 时返回文案，否则 null（绝不臆造切换）。
 *
 * @param {{requestedModel?:string, servedModel?:string, adapterType?:string}} opts
 * @returns {string|null}
 */
function buildFailoverNotice(opts = {}) {
  const before = _clean(opts.requestedModel);
  const after = _clean(opts.servedModel);
  if (!before || !after) return null;
  const adapterType = _clean(opts.adapterType);
  const beforeParsed = parseRoute(before, adapterType);
  const from = beforeParsed.resolvedModel || before;
  const afterParsed = parseRoute(after, adapterType);
  const to = afterParsed.resolvedModel || after;
  if (!from || !to || from.toLowerCase() === to.toLowerCase()) return null;
  return `已从 ${from} 切换到 ${to}`;
}

/** tier 的人话标签（族内展示口径）。 */
function tierLabel(tier) {
  switch (String(tier || '').toLowerCase()) {
    case 'strong':
      return '强';
    case 'medium':
      return '中';
    case 'flash':
      return 'flash';
    case 'weak':
      return '弱';
    default:
      return '';
  }
}

module.exports = {
  TIERS,
  TIER_RANK,
  LIGHT_TIERS,
  classifyTier,
  isLightTier,
  parseRoute,
  buildIdentity,
  identityFromRoute,
  resolveIdentity,
  detectDowngrade,
  responseIdentity,
  isAutoSelection,
  isPinnedModelRequest,
  buildFailoverNotice,
  describeIdentity,
  tierLabel,
};
