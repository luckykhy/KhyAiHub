'use strict';

/**
 * Model / adapter-accessor / verification methods (extracted from services/gateway/aiGateway.js).
 *
 * A cohesive cluster of AIGateway instance methods covering: auto model selection, sub-model generation,
 * local-adapter helpers, status + adapter accessors (getStatus / getAdapter / getActiveAdapter /
 * getRelayAdapter / getFirstAvailableAdapter …), channel health snapshot + reset, failover-order
 * accessors, per-adapter generation / model listing, model + tool-calling verification (with background
 * probe), destroy, and testAdapter.
 *
 * Relocated verbatim (byte-identical bodies) into a same-directory sibling and mixed back onto
 * AIGateway.prototype via Object.assign in the host. Object-shorthand method syntax is identical to
 * class-method syntax, so the only transform was appending a comma after each method close; `this` binds
 * at call time on the prototype, keeping bodies byte-identical. Stable module singletons the methods
 * reference (path / child_process.spawn / MODELS / retry helpers / diagnostics / webRelayAdapter /
 * modelCuration) are re-required here by the same names (require returns the cached singleton, so the
 * bodies stay byte-identical); the host-internal helpers/consts (safeKillChildProc, the fast-fail / ms
 * parsers, khy-protocol risk, result-error extractor, preferred-model resolver, adapter-source labels,
 * codex probe prompt) are injected via setAiGatewayModelMethodsDeps to avoid a require cycle back into
 * aiGateway.js. The methods perform IO (adapter calls, spawning probes, network), so this is NOT a pure
 * zero-IO leaf.
 */

const { spawn } = require('child_process');
const path = require('path');
const { AsyncLocalStorage } = require('async_hooks');

const { PRIMARY: MODELS } = require('../../constants/models');
const { diagnostics } = require('../diagnosticEvents');
const {
  isFlagEnabled: _isFlagEnabled,
  resolveNumeric: _resolveNumeric,
} = require('../flagRegistry');
const { retryWithBackoff, isRetryableError, parseRetryAfter } = require('../retryWithBackoff');

const webRelayAdapter = require('./adapters/webRelayAdapter');
const modelCuration = require('./modelCuration');
const modelListTruth = require('./modelListTruth');

// Host-internal helpers/consts injected once at host load (see setter). The 6 functions are hoisted
// declarations on the host; the value deps (adapter-source labels, codex probe prompt) are set-once
// consts. All value deps use `!== undefined` guards.
let safeKillChildProc = null;
let _shouldUseFastFail = null;
let _parseMs = null;
let _getKhyProtocolPriorityRisk = null;
let _extractResultErrorMessage = null;
let resolvePreferredModelForAdapter = null;
let _ADAPTER_SOURCE_LABELS = null;
let CODEX_GENERATION_PROBE_PROMPT = null;

function setAiGatewayModelMethodsDeps(deps = {}) {
  if (typeof deps.safeKillChildProc === 'function') {
    safeKillChildProc = deps.safeKillChildProc;
  }
  if (typeof deps._shouldUseFastFail === 'function') {
    _shouldUseFastFail = deps._shouldUseFastFail;
  }
  if (typeof deps._parseMs === 'function') {
    _parseMs = deps._parseMs;
  }
  if (typeof deps._getKhyProtocolPriorityRisk === 'function') {
    _getKhyProtocolPriorityRisk = deps._getKhyProtocolPriorityRisk;
  }
  if (typeof deps._extractResultErrorMessage === 'function') {
    _extractResultErrorMessage = deps._extractResultErrorMessage;
  }
  if (typeof deps.resolvePreferredModelForAdapter === 'function') {
    resolvePreferredModelForAdapter = deps.resolvePreferredModelForAdapter;
  }
  if (deps._ADAPTER_SOURCE_LABELS !== undefined) {
    _ADAPTER_SOURCE_LABELS = deps._ADAPTER_SOURCE_LABELS;
  }
  if (deps.CODEX_GENERATION_PROBE_PROMPT !== undefined) {
    CODEX_GENERATION_PROBE_PROMPT = deps.CODEX_GENERATION_PROBE_PROMPT;
  }
}

/**
 * 取「文本里有没有显式调用语法」这一判据(单一真源:`tool/toolCallParser.hasExplicitToolCallSyntax`)。
 *
 * 惰性 require 而非静态:toolCallParser 自身要回引 `../gateway/safeJsonParse`,
 * 静态引入会把本模块接进 gateway ⇄ tool 的 require 链(R3 门禁止新增环成员)。
 * 取不到 → 返回 null,此时探测只能给出 'native'/'unknown',**永远不会误判成 'text'** ——
 * 这是刻意的 fail-safe 方向。
 * @returns {((text: string) => boolean) | null}
 */
function _resolveExplicitSyntaxPredicate() {
  try {
    const parser = require('../tool/toolCallParser');
    return typeof parser.hasExplicitToolCallSyntax === 'function'
      ? parser.hasExplicitToolCallSyntax
      : null;
  } catch {
    return null;
  }
}

// ── T-050 auto 任务感知路由：三门控 + 纯通知构造 ──────────────────────────────
// 治 T-050 三模块（用户 2026-11-23 诉求：「紧要工作选快的、做图片选有生图能力的、
// 什么时候切换需要提示」）：
//   模块一 KHY_AUTO_URGENCY_ROUTING  紧急延迟优先（/fast + 关键词 → EWMA 升序）
//   模块二 KHY_AUTO_CAPABILITY_ROUTING 能力路由（带图→vision、生图关键词→image_gen）
//   模块三 KHY_AUTO_SWITCH_NOTICE    切换播报分级（本轮选择播报 / 钉选显著 / 换 key 静默）
// 门控语义与 routeLatencyPenalty.js 同型：默认开；显式 0/false/off/no 关
// （flagRegistry 未登记名走 CANON 回退，绝不吞关闭词）。三门控逐一关闭时各自
// 逐字节回退今日行为（见各消费点注释）。
const _T050_FALSY = new Set(['0', 'false', 'off', 'no']);
function _t050GateOn(name, env = process.env) {
  try {
    if (typeof _isFlagEnabled === 'function') {
      return _isFlagEnabled(name, env || process.env);
    }
  } catch {
    /* 注册表不可用 → 本地 CANON 回退 */
  }
  const raw = env && env[name];
  return !(raw !== undefined && raw !== null && _T050_FALSY.has(String(raw).trim().toLowerCase()));
}
function isUrgencyRoutingEnabled(env) {
  return _t050GateOn('KHY_AUTO_URGENCY_ROUTING', env);
}
function isCapabilityRoutingEnabled(env) {
  return _t050GateOn('KHY_AUTO_CAPABILITY_ROUTING', env);
}
function isSwitchNoticeEnabled(env) {
  return _t050GateOn('KHY_AUTO_SWITCH_NOTICE', env);
}

// 半自动通道集合（剪贴板中继/cli 桥）——紧急候选的排除判据唯一真源，
// 与默认路由罚分器 DEFAULT_ROUTE_MANUAL_FALLBACK_KEYS 同一份数据，不新造防漂移。
let _T050_MANUAL_FALLBACK_KEYS = null;
function _t050ManualFallbackKeys() {
  if (_T050_MANUAL_FALLBACK_KEYS) {
    return _T050_MANUAL_FALLBACK_KEYS;
  }
  try {
    _T050_MANUAL_FALLBACK_KEYS = require('./gatewayConstants').DEFAULT_ROUTE_MANUAL_FALLBACK_KEYS;
  } catch {
    _T050_MANUAL_FALLBACK_KEYS = new Set(['relay', 'clipboard']);
  }
  return _T050_MANUAL_FALLBACK_KEYS;
}

/**
 * Request-local auto-routing signals. AsyncLocalStorage keeps concurrent chat turns
 * isolated without mutating the shared gateway singleton.
 */
const _autoRoutingContext = new AsyncLocalStorage();

function withAutoRoutingContext(context, fn) {
  const value = Object.freeze({
    urgency: context && context.urgency === true,
    onSelection: context && typeof context.onSelection === 'function' ? context.onSelection : null,
    state: { lastAutoSelection: null },
  });
  return _autoRoutingContext.run(value, fn);
}

function getAutoRoutingContext() {
  return _autoRoutingContext.getStore() || null;
}

/**
 * 紧急信号两源合一：per-request `options.urgency`（/fast 无参 + 关键词软推断，
 * 由 busyInputClassifiers 判定、replSession 置入）或请求局部 context
 * （aiChatCore 在每趟 generate 外包裹——aiMessageBuilder 的 gw.generate 是
 * 白名单装配，自定义键到不了 generate() 的 options，且该文件属他批禁改）。
 * 旧 gateway hint 仅作无 context 调用方的兼容回退。绝抛：任何异常按「无紧急信号」处理。
 */
function _t050UrgencySignal(options, self) {
  if (options && options.urgency === true) {
    return true;
  }
  try {
    const context = getAutoRoutingContext();
    if (context) {
      return context.urgency === true;
    }
    return !!(self && self._urgencyHint === true);
  } catch {
    return false;
  }
}

/**
 * 模块二的能力需求解析（声明式数据，表外不猜）：
 *   带图提问（options.images 非空）→ { vision:3, text:2 }（与 routeDemand.admit 的
 *   rejectWithoutVision 硬闸同口径：admission 继续当硬闸，这里管「选哪个」）；
 *   请求文本过 capabilityRegistry.inferRequirements 得 image_gen → { image_gen:3 }。
 * 门控关 / 无信号 / 注册表不可用 → null（回退今日的 taskType 查表行为）。
 * @param {object} options generate() 的 options（userMessage/prompt/images）
 * @param {object} [registry] capabilityRegistry 实例（缺省取模块单例）
 * @returns {{taskType:string, reqs:object, label:string, gapText:string}|null}
 */
function _t050CapabilityDemand(options, registry) {
  if (!isCapabilityRoutingEnabled()) {
    return null;
  }
  try {
    const hasImages = Array.isArray(options && options.images) && options.images.length > 0;
    if (hasImages) {
      return {
        taskType: 'vision',
        reqs: { vision: 3, text: 2 },
        label: '视觉',
        gapText: '当前通道均无视觉能力（/model 切换）',
      };
    }
    const text = String((options && (options.userMessage || options.prompt)) || '');
    if (!text.trim()) {
      return null;
    }
    // inferRequirements 是**实例方法**（不是模块导出），故必须经实例调；实例缺失时
    // 取无 gateway 的模块单例（inferRequirements 不依赖 gateway，只读词表）。
    let reg = registry;
    if (!reg || typeof reg.inferRequirements !== 'function') {
      reg = require('./capabilityRegistry').getCapabilityRegistry();
    }
    const inferred = reg.inferRequirements(text);
    if (inferred && Number(inferred.image_gen) >= 3) {
      return {
        taskType: 'image_gen',
        reqs: { image_gen: 3 },
        label: '生图',
        gapText: '当前通道均无生图能力（/model 切换）',
      };
    }
  } catch {
    /* 能力表不可用 → 无需求，逐字节回退 */
  }
  return null;
}

/**
 * 模块一的紧急候选排序：有效样本（样本≥3 且 30 分钟内，判据复用
 * routeLatencyPenalty.classifyLatency）按 EWMA 升序；样本不足/陈旧的按
 * basePriority 插在有效样本之后（冷启动不假装有数据）。
 * @returns {Array<{key:string, ewmaMs:number|null, base:number, verdict:string}>}
 */
function _t050RankUrgencyCandidates(entries, self) {
  const valid = [];
  const stale = [];
  for (const entry of entries || []) {
    const key = String((entry && entry.key) || '').trim();
    if (!key) {
      continue;
    }
    let stats = { ewmaMs: null, samples: 0, ageMs: Infinity };
    try {
      stats = require('./routeLatencyStore').getStats(`adapter:${key.toLowerCase()}`);
    } catch {
      /* store 缺失 → 全部按冷启动处理 */
    }
    let verdict = 'insufficient_data';
    try {
      verdict = require('./routeLatencyPenalty').classifyLatency(stats, process.env);
    } catch {
      /* 判罚叶子缺失 → 冷启动 */
    }
    let base = 99;
    try {
      base = Number(self && self._getDefaultRouteBasePriority(key)) || 99;
    } catch {
      /* 基础优先级取不到 → 排最后 */
    }
    const ewmaMs = Number(stats && stats.ewmaMs);
    const rec = {
      key,
      ewmaMs: Number.isFinite(ewmaMs) && ewmaMs > 0 ? ewmaMs : null,
      base,
      verdict,
    };
    if (verdict !== 'insufficient_data' && rec.ewmaMs) {
      valid.push(rec);
    } else {
      stale.push(rec);
    }
  }
  valid.sort((a, b) => a.ewmaMs - b.ewmaMs || a.base - b.base || a.key.localeCompare(b.key));
  stale.sort((a, b) => a.base - b.base || a.key.localeCompare(b.key));
  return [...valid, ...stale];
}

/** 候选的「configured」判据：adapter 自报 available 显式为 false 才排除；取不到不设卡。 */
function _t050AdapterConfigured(entry) {
  try {
    const st =
      entry && entry.adapter && typeof entry.adapter.getStatus === 'function'
        ? entry.adapter.getStatus()
        : null;
    if (st && typeof st.available === 'boolean') {
      return st.available;
    }
  } catch {
    /* status best-effort */
  }
  return true;
}

// ── 模块三：纯通知构造（replSession 播报层与单测共用，绝 IO） ──────────────────
const _T050_REASON_LABELS = {
  user_preference: '用户偏好',
  learned_habit: '学习习惯',
  urgency_latency_first: '紧急延迟优先',
  capability_match_vision: '视觉能力匹配',
  capability_match_image_gen: '生图能力匹配',
  priority_order: '默认优先级',
  priority_order_no_protocol_match: '默认优先级',
  fallback: '兜底通道',
};

/**
 * 把一次 auto 选择转成播报载荷。降噪音判据在网关侧（_notifyAutoSelection），
 * 这里只负责文案形状：kind ∈ urgency | capability_gap | selection。
 * @param {{adapter:string, model:string|null, reason:string, urgencyLatencyMs?:number|null,
 *          capabilityGap?:{text:string}|null}} sel
 * @returns {{kind:string, title:string, target:string, detail:string}|null}
 */
function buildAutoSelectionNotice(sel) {
  try {
    if (!sel || typeof sel !== 'object') {
      return null;
    }
    const adapter = String(sel.adapter || '').trim();
    if (!adapter) {
      return null;
    }
    if (sel.capabilityGap && sel.capabilityGap.text) {
      return {
        kind: 'capability_gap',
        title: '能力缺口',
        target: adapter,
        detail: String(sel.capabilityGap.text),
      };
    }
    if (sel.reason === 'urgency_latency_first') {
      const ms = Number(sel.urgencyLatencyMs);
      const measured = Number.isFinite(ms) && ms > 0 ? `（实测 ${Math.round(ms)}ms）` : '';
      return {
        kind: 'urgency',
        title: '⚡ 紧急',
        target: adapter,
        detail: `延迟优先 → ${adapter}${measured}`,
      };
    }
    const model = sel.model ? ` (${String(sel.model)})` : '';
    const label = _T050_REASON_LABELS[String(sel.reason || '')] || String(sel.reason || '自动选择');
    return {
      kind: 'selection',
      title: '本轮选择',
      target: adapter,
      detail: `${adapter}${model}（${label}）`,
    };
  } catch {
    return null;
  }
}

/**
 * 模块三：换 key 的新载荷判据。retryWithBackoff 的 key 轮换调用点在门控开时改送
 * `{ type:'key_rotation', error, kind }` 对象（旧形态是 2 参 (err, kind)，TUI 解构不到
 * 对象 → 占位文案）；门控关时载荷逐字节回退旧形态，本判据恒 false。
 */
function isKeyRotationPayload(info) {
  return !!info && typeof info === 'object' && info.type === 'key_rotation';
}

/**
 * 模块三：钉选通道被迫切换的显著提示。钉选判定在这做（比对失败通道名与本请求的
 * pin），不经 generateMethod。失败通道名可能是 "API 聚合通道 [密钥池 x]" 形态，
 * 故用「包含该 pin 的展示名」命中，不用全等。
 * @returns {{title:string, target:string, detail:string}|null} 未钉选/未命中/门控关 → null
 */
function buildPinnedSwitchNotice({ failedAdapter, nextAdapter, pinKey, statuses } = {}) {
  try {
    if (!isSwitchNoticeEnabled()) {
      return null;
    }
    const pin = String(pinKey || '')
      .trim()
      .toLowerCase();
    if (!pin || pin === 'auto') {
      return null;
    }
    const failedName = String(failedAdapter || '').trim();
    if (!failedName) {
      return null;
    }
    const hit = (Array.isArray(statuses) ? statuses : []).some((s) => {
      const type = String((s && s.type) || '')
        .trim()
        .toLowerCase();
      const name = String((s && s.name) || '').trim();
      return type === pin && name && failedName.includes(name);
    });
    if (!hit) {
      return null;
    }
    const to = nextAdapter ? ` → ${String(nextAdapter)}` : '';
    return {
      title: '⚠ 钉选通道被切换',
      target: pin,
      detail: `你钉选了 ${pin}，本轮失败被切换：${failedName}${to}。要固定通道请检查其状态，或 /model 改选`,
    };
  } catch {
    return null;
  }
}

/**
 * 模块三：换模型升级统一 step line。既有文案是裸 emitStatus 文本（无 step line），
 * 这里认三种既有措辞并归一成「已切换模型」一步；不命中 → null（走原分类）。
 */
function matchModelSwitchStatus(status) {
  try {
    if (!isSwitchNoticeEnabled()) {
      return null;
    }
    const text = String((status && (status.message || status.text)) || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!text) {
      return null;
    }
    let m = /模型替换[\s—\-:：]*改选视觉模型\s+(\S+)/.exec(text);
    if (m) {
      return `已切换模型 → ${m[1]}`;
    }
    m = /已改选视觉模型\s+([^\s（(]+)/.exec(text);
    if (m) {
      return `已切换模型 → ${m[1]}`;
    }
    m = /切换模型[：:]\s*(\S+)\s*→\s*(\S+)/.exec(text);
    if (m) {
      return `已切换 ${m[1]} → ${m[2]}`;
    }
    return null;
  } catch {
    return null;
  }
}

const AIGatewayModelMethods = {
  /**
   * Auto-select the best available model.
   * Priority: user preference > habit > capability score > priority order.
   * @param {string} [taskType] - 'conversation', 'analysis', 'code', 'reasoning'
   * @returns {{ adapter: string, model: string|null, reason: string }}
   */
  autoSelectModel(taskType = 'conversation', options = {}) {
    // T-050：唯一出口壳。核心选择逻辑原样留在 _autoSelectModelCore（字节不变），
    // 本壳只做三件事：透出能力缺口（模块二「全不满足明示」，core 内同步执行故无竞态）、
    // 播报「本轮选择」（模块三，监听器来自请求局部 context 或兼容 setter）、维持返回形状。
    // 门控全关时监听器不会被注入（aiChatCore 只在门控开时包裹 context），行为与今日一致。
    const result = this._autoSelectModelCore(taskType, options);
    let gap = null;
    try {
      gap = this._lastCapabilityGap || null;
      this._lastCapabilityGap = null;
    } catch {
      gap = null;
    }
    const out = result && typeof result === 'object' ? { ...result } : result;
    if (out && gap && !out.capabilityGap) {
      out.capabilityGap = gap;
    }
    this._notifyAutoSelection(out, options);
    return out;
  },

  /**
   * T-050 模块三：auto 本轮首次选择播报（降噪音）。
   * 仅当「与上轮不同」或「urgency/能力路由生效」时才送监听器——否则每轮都播会成为
   * 骚扰。监听器优先取请求局部 context（aiChatCore 每趟 generate 包裹），旧
   * setSelectionListener 仅作无 context 调用方的兼容回退；播抛异常绝不影响选路返回。
   */
  _notifyAutoSelection(sel, _options) {
    try {
      const context = getAutoRoutingContext();
      const listener = context ? context.onSelection : this._autoSelectionListener;
      if (typeof listener !== 'function' || !sel || typeof sel !== 'object') {
        return;
      }
      const adapter = String(sel.adapter || '');
      const model = sel.model == null ? null : String(sel.model);
      const reason = String(sel.reason || '');
      const special =
        reason === 'urgency_latency_first' ||
        reason === 'capability_match_vision' ||
        reason === 'capability_match_image_gen' ||
        !!sel.capabilityGap;
      const last = context ? context.state.lastAutoSelection : this._lastAutoSelection || null;
      const changed = !last || last.adapter !== adapter || (last.model || null) !== model;
      if (context) {
        context.state.lastAutoSelection = { adapter, model };
      } else {
        this._lastAutoSelection = { adapter, model };
      }
      if (!special && !changed) {
        return;
      }
      listener({
        adapter,
        model,
        reason,
        changed,
        capabilityGap: sel.capabilityGap || null,
        urgencyLatencyMs:
          sel.urgencyLatencyMs == null ? null : Number(sel.urgencyLatencyMs) || null,
      });
    } catch {
      /* 播报失败绝不影响选路 */
    }
  },

  /**
   * T-050 模块一：旧 per-turn 紧急提示 setter，保留给无请求局部 context 的调用方。
   * aiChatCore 现已改用 withAutoRoutingContext，不再写入这个网关单例。
   */
  setUrgencyHint(value) {
    this._urgencyHint = value === true;
    return this._urgencyHint;
  },
  getUrgencyHint() {
    return this._urgencyHint === true;
  },

  /** T-050 模块三：auto 选择监听器（replSession 经 aiChatCore 透传安装）。 */
  setSelectionListener(fn) {
    this._autoSelectionListener = typeof fn === 'function' ? fn : null;
    return this._autoSelectionListener;
  },
  getSelectionListener() {
    return typeof this._autoSelectionListener === 'function' ? this._autoSelectionListener : null;
  },

  /**
   * T-050：autoSelectModel 核心（原方法体，字节不变；唯一出口壳见 autoSelectModel）。
   * @param {string} [taskType] - 'conversation', 'analysis', 'code', 'reasoning'
   * @returns {{ adapter: string, model: string|null, reason: string }}
   */
  _autoSelectModelCore(taskType = 'conversation', options = {}) {
    this._lastCapabilityGap = null;
    if (!this._initialized) {
      // Quick sync check
      for (const entry of this._adapters) {
        if (entry.enabled && entry.adapter.detect()) {
          entry.available = true;
        }
      }
    }

    // 0. 显式钉选的模型在 auto 档下也必须生效（2026-12-15 修复）。
    // 旧行为：GATEWAY_PREFERRED_ADAPTER=auto 时下面的步骤 1 直接跳过，于是
    // GATEWAY_PREFERRED_MODEL 被静默丢弃——请求落到 api 适配器的静态默认模型
    // （opencode zen 免费档），而用户在 .env 里钉的是另一个池/模型。实测：钉
    // `opencode-zen:longcat-2.5-preview-free`，实际发出的是 `mimo-v2.6-flash-free`；
    // 两者一个 400 Model unavailable、一个 429 免费额度耗尽，但「配置说 A、请求发 B」
    // 让所有诊断都指错方向。这里把钉选模型解析成「通道 + 模型」：
    //   · 已知适配器前缀（claude:/codex:…）→ 该适配器；
    //   · provider:model / api:pool:model（池路由）→ api 适配器，由 apiAdapter 解析池。
    // 解析失败/未注册 → 不介入，逐字节回退既有选路。
    const explicitPreferredModel = String(
      options.preferredModel || process.env.GATEWAY_PREFERRED_MODEL || ''
    ).trim();
    if (explicitPreferredModel) {
      try {
        const { parseAdapterScopedModel } = require('./modelRouter');
        const parsed = parseAdapterScopedModel(explicitPreferredModel);
        const registered = parsed.explicitAdapter
          ? this._adapters.find((a) => a.key === parsed.adapterKey && a.enabled)
          : null;
        if (registered && parsed.modelId) {
          return {
            adapter: registered.key,
            model: parsed.modelId,
            reason: 'preferred_model_adapter',
          };
        }
      } catch {
        /* router unavailable → fall through to pool routing below */
      }
      if (/^[^:\/]+[:/].+/.test(explicitPreferredModel)) {
        const apiEntry = this._adapters.find((a) => a.key === 'api' && a.enabled && a.available);
        if (apiEntry) {
          return {
            adapter: 'api',
            model: explicitPreferredModel,
            reason: 'preferred_model_pool',
          };
        }
      }
      // 0b. 裸模型名（无 adapter/pool 前缀）：此前直接落到下方 priority_order，
      // 用户钉选的模型被静默换成渠道默认模型。实测 2026-12-15：桌面/`.env` 钉
      // `muse-ember-1.1-free`，auto 返回 priority_order（model=null），实际请求
      // `commandcode:deepseek/deepseek-v4.1-flash`，界面上下文仍显示 muse。
      // 这里不再丢弃钉选：
      //   · 路由表命中（GATEWAY_MODEL_ROUTE_MAP / PROXY_MODEL_ROUTE_MAP）→ 用它的
      //     adapter/model（如 zen 免费模型 → api:opencode-zen:<model>）；
      //   · 否则交给 api 适配器原样携带模型名，由 apiKeyPool/multiFreeService 的
      //     模型匹配排序挑出真正登记它的池（不会替换模型名）。
      // 非裸名（上面已处理）不进入本分支，behavior 不变。
      if (!/[:/]/.test(explicitPreferredModel)) {
        // 只在本轮没有指定「具体适配器」时交给 api：显式钉了 ollama/claude/
        // codex 等具体通道时，裸模型名应由该通道自己解析（步骤 1 的
        // user_preference），不能被这里改道到 api。
        const _adapterPref = String(
          options.preferredAdapter !== undefined
            ? options.preferredAdapter
            : process.env.GATEWAY_PREFERRED_ADAPTER || ''
        )
          .trim()
          .toLowerCase();
        const _apiCanOwnBare = !_adapterPref || _adapterPref === 'auto' || _adapterPref === 'api';
        if (_apiCanOwnBare) {
          try {
            const { resolveModelRoute } = require('./modelRouter');
            const route = resolveModelRoute({ model: explicitPreferredModel });
            const meta = route && route.metadata;
            if (
              route &&
              route.adapterKey &&
              route.modelId &&
              meta &&
              meta.source === 'route-map'
            ) {
              const entry = this._adapters.find(
                (a) => a.key === route.adapterKey && a.enabled
              );
              if (entry) {
                return {
                  adapter: entry.key,
                  model: route.modelId,
                  reason: 'preferred_model_route',
                };
              }
            }
          } catch {
            /* router unavailable → fall through to api passthrough */
          }
          const apiEntry = this._adapters.find((a) => a.key === 'api' && a.enabled && a.available);
          if (apiEntry) {
            return {
              adapter: 'api',
              model: explicitPreferredModel,
              reason: 'preferred_model_bare',
            };
          }
        }
      }
    }

    const healthRankedAdapters = this._orderAdaptersByDefaultRoutePreference(this._adapters, {
      ...options,
      taskType,
      detectIfNeeded: !this._initialized,
    });
    const healthRankMap = new Map(
      healthRankedAdapters.map((entry, index) => [String(entry?.key || ''), index])
    );
    const sortByHealthRoute = (entries = []) =>
      [...entries].sort((a, b) => {
        const aPos = healthRankMap.has(String(a?.key || ''))
          ? healthRankMap.get(String(a?.key || ''))
          : Number.MAX_SAFE_INTEGER;
        const bPos = healthRankMap.has(String(b?.key || ''))
          ? healthRankMap.get(String(b?.key || ''))
          : Number.MAX_SAFE_INTEGER;
        if (aPos !== bPos) {
          return aPos - bPos;
        }
        return Number(a?.priority || 0) - Number(b?.priority || 0);
      });

    // 0. Protocol-aware pre-filter: if model name hints at a protocol,
    //    prefer adapters that support it
    let protocolFilteredAdapters = null;
    if (options.model) {
      try {
        const {
          inferProtocolFromModel,
          isProtocolSupported,
        } = require('./adapters/_protocolRegistry');
        const hintedProtocol = inferProtocolFromModel(options.model);
        if (hintedProtocol) {
          const filtered = healthRankedAdapters.filter(
            (a) => a.enabled && a.available && isProtocolSupported(a.key, hintedProtocol)
          );
          if (filtered.length > 0) {
            protocolFilteredAdapters = filtered;
          }
        }
      } catch {
        /* protocol registry unavailable */
      }
    }

    // 1. Check user preference
    const preferred = process.env.GATEWAY_PREFERRED_ADAPTER;
    if (preferred && preferred !== 'auto') {
      const entry = this._adapters.find((a) => a.key === preferred && a.enabled);
      if (entry && (entry.available || entry.adapter.detect())) {
        return {
          adapter: preferred,
          model: process.env.GATEWAY_PREFERRED_MODEL || null,
          reason: 'user_preference',
        };
      }
    }

    // 1b. T-050 模块一:紧急延迟优先。置于 learned_habit 之前——紧急是用户显式发出的
    // per-turn 信号,应盖过学习习惯;能力仍是硬约束(见下方 demand 过滤,模块二优先于
    // 模块一)。候选 = available && enabled && configured && 非 manual_fallback_only
    // (剪贴板中继/cli 桥这类半自动通道不进紧急候选——快但不是全自动)。按 EWMA 升序,
    // 样本不足按 basePriority 插在有效样本之后。**只改首次选择,不动 fallback 顺序**
    // (紧急通道失败了,后面照今天的级联走——不增加切换频率)。
    // 门控 KHY_AUTO_URGENCY_ROUTING 关或无紧急信号 → 本分支不存在,逐字节回退今日。
    if (isUrgencyRoutingEnabled() && _t050UrgencySignal(options, this)) {
      const manualKeys = _t050ManualFallbackKeys();
      let urgentPool = healthRankedAdapters.filter(
        (e) =>
          e &&
          e.enabled &&
          e.available &&
          !manualKeys.has(String(e.key || '').trim().toLowerCase()) &&
          _t050AdapterConfigured(e)
      );
      const demand = _t050CapabilityDemand(options, this._capabilityRegistry);
      if (demand) {
        // 能力硬约束优先于速度:紧急轮也只在「声明了该能力」的候选里挑最快的。
        // 一个都不满足 → 本分支弃权(不拿紧急换能力),落 capability_match 明示/常规选路。
        const capableKeys = new Set(
          (this._capabilityRegistry
            ? this._capabilityRegistry.bestAdaptersFor(demand.reqs, {
                onlyAvailable: false,
                limit: 50,
              })
            : []
          ).map((c) => c.key)
        );
        const capable = urgentPool.filter((e) => capableKeys.has(e.key));
        if (capable.length > 0) {
          urgentPool = capable;
        } else {
          urgentPool = [];
        }
      }
      if (urgentPool.length > 0) {
        const rankedUrgent = _t050RankUrgencyCandidates(urgentPool, this);
        if (rankedUrgent.length > 0) {
          const pick = rankedUrgent[0];
          const measured =
            pick.verdict !== 'insufficient_data' && pick.ewmaMs ? Math.round(pick.ewmaMs) : null;
          return {
            adapter: pick.key,
            model: null,
            reason: 'urgency_latency_first',
            urgencyLatencyMs: measured,
          };
        }
      }
    }

    // 2. Check habit-based preference
    try {
      const { getPreferredModel } = require('../usageHabitService');
      const habit = getPreferredModel(taskType);
      if (habit && habit.adapter) {
        const entry = this._adapters.find((a) => a.key === habit.adapter && a.enabled);
        const assessment = this._assessDefaultRouteCandidate(entry, {
          ...options,
          taskType,
          detectIfNeeded: !this._initialized,
        });
        if (entry && entry.available && assessment && assessment.healthyDefault) {
          return { adapter: habit.adapter, model: habit.model || null, reason: 'learned_habit' };
        }
      }
    } catch {
      /* best effort */
    }

    // 3. Capability-based matching via registry
    try {
      const { TASK_REQUIREMENTS } = require('./capabilityRegistry');
      // T-050 模块二:聊天热路径补 capability 需求 plumbing。带图提问 → vision 需求;
      // 请求文本过 inferRequirements 得 image_gen → 生图需求。门控关/无信号 → null,
      // reqs 逐字节回退今日的 TASK_REQUIREMENTS[taskType] 查表。
      const demand = _t050CapabilityDemand(options, this._capabilityRegistry);
      const reqs = demand ? demand.reqs : TASK_REQUIREMENTS[taskType];
      const effectiveTaskType = demand ? demand.taskType : taskType;
      if (reqs && this._capabilityRegistry) {
        const ranked = this._capabilityRegistry.bestAdaptersFor(reqs, {
          onlyAvailable: false,
          limit: 10,
        });
        let matchedKey = '';
        for (const candidate of ranked) {
          const entry = this._adapters.find(
            (a) => a.key === candidate.key && a.enabled && a.available
          );
          if (entry) {
            matchedKey = candidate.key;
            break;
          }
        }
        if (matchedKey) {
          return { adapter: matchedKey, model: null, reason: `capability_match_${effectiveTaskType}` };
        }
        // 模块二:全不满足 → 不静默失败。缺口挂到返回上(autoSelectModel 壳透出),
        // 由播报层明示「当前通道均无该能力(/model 切换)」。无 demand 时不挂(与今日一致)。
        if (demand) {
          this._lastCapabilityGap = { text: demand.gapText, taskType: demand.taskType };
        }
      }
    } catch {
      /* capability registry not available, use legacy fallback */
    }

    // 3b. Legacy fallback: static task preferences
    const TASK_PREFERENCES = {
      reasoning: ['api', 'claude', 'cursor', 'codex', 'ollama'],
      code: ['api', 'claude', 'cursor', 'kiro', 'codex'],
      analysis: ['api', 'claude', 'cursor', 'ollama', 'warp'],
      conversation: null,
    };
    const taskOrder = TASK_PREFERENCES[taskType];
    if (taskOrder) {
      const searchSet = protocolFilteredAdapters || healthRankedAdapters;
      for (const key of taskOrder) {
        const entry = searchSet.find((a) => a.key === key && a.enabled && a.available);
        if (entry) {
          return { adapter: key, model: null, reason: `best_for_${taskType}` };
        }
      }
    }

    // 4. Fallback: first available by priority (protocol-filtered if applicable)
    const fallbackSet = protocolFilteredAdapters || healthRankedAdapters;
    for (const entry of fallbackSet) {
      if (!entry.enabled || !entry.available) {
        continue;
      }
      if (entry.key === 'relay') {
        continue;
      } // relay is last resort
      return { adapter: entry.key, model: null, reason: 'priority_order' };
    }

    // 4b. If protocol filter was too strict, fall back to all adapters
    if (protocolFilteredAdapters) {
      for (const entry of sortByHealthRoute(this._adapters)) {
        if (!entry.enabled || !entry.available) {
          continue;
        }
        if (entry.key === 'relay') {
          continue;
        }
        return { adapter: entry.key, model: null, reason: 'priority_order_no_protocol_match' };
      }
    }

    // 5. Relay as absolute fallback
    return { adapter: 'relay', model: null, reason: 'fallback' };
  },

  /**
   * Generate with a specific sub-model (for delegation from main model).
   * @param {string} prompt
   * @param {string} adapterKey - specific adapter to use
   * @param {object} [options]
   * @returns {Promise<object>}
   */
  async generateWithSubModel(prompt, adapterKey, options = {}) {
    if (!this._initialized) {
      await this.init();
    }

    const entry = this._adapters.find((a) => a.key === adapterKey && a.enabled);
    if (!entry || (!entry.available && !options.forceAdapter)) {
      return {
        success: false,
        content: `Sub-model adapter "${adapterKey}" is not available.`,
        provider: 'none',
        adapter: adapterKey,
        attempts: [{ provider: adapterKey, success: false, error: 'not_available' }],
      };
    }

    try {
      const result = await retryWithBackoff(
        () => this._generateWithAdapterIsolation(entry, prompt, options),
        {
          attempts: 2,
          minDelayMs: 1000,
          maxDelayMs: 10000,
          label: `submodel:${adapterKey}`,
          shouldRetry: (err) => isRetryableError(err),
          retryAfterMs: (err) => parseRetryAfter(err),
        }
      );
      return result;
    } catch (err) {
      return {
        success: false,
        content: err.message,
        provider: entry.adapter.getStatus().name,
        adapter: adapterKey,
        attempts: [{ provider: adapterKey, success: false, error: err.message }],
      };
    }
  },

  /**
   * Get status of all adapters (for display).
   */
  /**
   * Whether an adapter key refers to a locally-running model runtime.
   * Single source of truth, backed by this._localAdapters.
   */
  isLocalAdapter(key) {
    return this._localAdapters.has(String(key || ''));
  },

  /**
   * First enabled + available locally-running model adapter, in priority order
   * (ollama before localLLM). Returns the adapter key, or null when no local
   * model is running. Used by forced local mode (/local) to prefer an actual
   * local LLM over the deterministic brain when one is loaded.
   * @returns {string|null}
   */
  getAvailableLocalAdapter() {
    if (!Array.isArray(this._adapters)) {
      return null;
    }
    const locals = this._adapters
      .filter((e) => e.enabled && e.available && this.isLocalAdapter(e.key))
      .sort((a, b) => (a.priority || 0) - (b.priority || 0));
    return locals.length ? locals[0].key : null;
  },

  /**
   * Classify an adapter as local vs cloud and return a human-readable source
   * label (e.g. "本地 · Ollama", "云端 · Anthropic Claude"). Consumed by the
   * model-listing endpoint so the UI can show provenance.
   * @param {string} key adapter key
   * @returns {{ kind: 'local'|'cloud', source: string }}
   */
  getAdapterOrigin(key) {
    const k = String(key || '');
    const kind = this.isLocalAdapter(k) ? 'local' : 'cloud';
    const source = _ADAPTER_SOURCE_LABELS[k] || (kind === 'local' ? '本地模型' : '云端模型');
    return { kind, source };
  },

  getStatus() {
    return this._adapters.map((entry) => {
      const status = entry.adapter.getStatus();
      const cached = this._adapterLastError[entry.key] || null;
      let recent = null;
      if (cached) {
        const fallbackCooldownMs = _parseMs(
          process.env.GATEWAY_FAST_FAIL_COOLDOWN_MS || '30000',
          30000,
          5000
        );
        const cooldownMs = _parseMs(cached.cooldownMs, fallbackCooldownMs, 5000);
        const elapsedMs = Date.now() - Number(cached.at || 0);
        if (
          elapsedMs <= cooldownMs &&
          (cached.circuitOpen || _shouldUseFastFail(cached.errorType))
        ) {
          recent = {
            ...cached,
            cooldownMs,
            remainingMs: Math.max(0, cooldownMs - elapsedMs),
          };
        }
      }
      const lastError = cached
        ? {
            at: cached.at,
            errorType: cached.errorType,
            error: cached.error,
            coolingDown: !!recent,
            cooldownMs: cached.cooldownMs || null,
            remainingMs: recent?.remainingMs || 0,
          }
        : null;
      const cooldownHint = recent
        ? ` · cooldown ${Math.max(1, Math.ceil((recent.remainingMs || 0) / 1000))}s`
        : '';
      const detailWithFailure = lastError
        ? `${status.detail || ''}${status.detail ? ' · ' : ''}last failure [${lastError.errorType}]: ${lastError.error}${cooldownHint}`
        : status.detail;
      return {
        ...status,
        detail: detailWithFailure,
        lastError,
        enabled: entry.enabled,
        priority: entry.priority,
      };
    });
  },

  getKhyProtocolPriorityRisk(adapterLike = null) {
    return _getKhyProtocolPriorityRisk(adapterLike);
  },

  /**
   * Get the key of the first available adapter (e.g. 'localLLM', 'ollama', 'api').
   * Used by ai.js to determine timeout strategy before generation starts.
   */
  getFirstAvailableAdapter() {
    const preferred = String(process.env.GATEWAY_PREFERRED_ADAPTER || '')
      .trim()
      .toLowerCase();
    if (preferred && preferred !== 'auto') {
      const entry = this._adapters.find((a) => a.key === preferred && a.enabled);
      if (entry && entry.adapter.detect()) {
        return entry.key;
      }
    }
    const recommended = this.getDefaultRouteRecommendation({ detectIfNeeded: true });
    if (recommended?.adapter) {
      return recommended.adapter;
    }
    for (const entry of this._orderAdaptersByDefaultRoutePreference(this._adapters, {
      detectIfNeeded: true,
    })) {
      if (!entry.enabled) {
        continue;
      }
      try {
        if (entry.adapter.detect()) {
          return entry.key;
        }
      } catch {
        /* skip */
      }
    }
    return null;
  },

  /**
   * Get the first available adapter (for banner display).
   * Returns status object with activeModel if a preferred model is set.
   * Startup selection priority: GATEWAY_PREFERRED_ADAPTER / GATEWAY_PREFERRED_MODEL
   * env (explicit user intent, highest) > last verified model (persisted, adapter
   * must still re-detect as available) > adapter-priority first-available default
   * (lowest). The chosen tier is exposed via statusObj.modelSource
   * ('env' | 'lastVerified' | 'adapterDefault') so the REPL startup header can
   * tell the user WHERE the model came from (no source line shown for 'env').
   */
  getActiveAdapter() {
    const preferredAdapter = process.env.GATEWAY_PREFERRED_ADAPTER;
    const preferredModel = process.env.GATEWAY_PREFERRED_MODEL;
    const attachModelForEntry = (entryKey, statusObj) => {
      statusObj.key = entryKey;
      const shouldAttachPreferred =
        !!preferredAdapter && preferredAdapter !== 'auto' && entryKey === preferredAdapter;
      const resolved = shouldAttachPreferred
        ? resolvePreferredModelForAdapter(entryKey, preferredModel)
        : null;
      // lastVerified store may have already set activeModel; env model overrides only when explicitly pinned.
      statusObj.activeModel = resolved || statusObj.activeModel || null;
      statusObj.modelSource = resolved ? 'env' : statusObj.modelSource || 'adapterDefault';
      return statusObj;
    };

    // ── 钉选通道被跳过时的显性标记（2026-09-17「页脚 agnes / 报错 windsurf」事故）──
    // 本函数在 Tier1 不可用时会**静默**落到 Tier2/3，返回一个「能用的」通道。
    // 这是对的（状态展示要给出可执行信息），但必须**留下痕迹**：否则页脚会显示
    // agnes-3.0-flash 而报错写着 windsurf unavailable，用户无从理解二者关系。
    // 标记由 routeFact 统一消费，页脚据此叠加「钉选通道 X 不可用」告警。
    // 注意：本函数只读进程内存与已有 detect 缓存，绝不额外触发网络/进程探测。
    const pinnedSkipped = { active: false, adapter: '' };
    // T-044:钉选模型维度裁决(通道不可用 vs 模型未路由 分开说)。懒执行一次:
    // 只有真正走到 annotate(即 Tier1 已落空)才花这一次路由表/目录查询,
    // 与同函数约束一致——只读进程内存与已有状态,绝不额外触发网络/进程探测。
    let _pinModelUnroutable = null;
    const _computePinModelUnroutable = () => {
      if (_pinModelUnroutable !== null) {
        return _pinModelUnroutable;
      }
      _pinModelUnroutable = false;
      try {
        const _validator = require('./envPinValidator');
        const _model = String(preferredModel || '').trim();
        if (
          _validator.isEnabled(process.env) &&
          _model &&
          preferredAdapter &&
          preferredAdapter !== 'auto'
        ) {
          const _verdict = _validator.validateEnvPin({
            adapter: preferredAdapter,
            model: _model,
            pinSource: 'env',
            // 与 generate() 准入同口径:未注册/未启用/registry available=false 即死。
            isAdapterAvailable: () => {
              const _entry = this._adapters.find((a) => a && a.key === preferredAdapter);
              if (!_entry || !_entry.enabled) {
                return false;
              }
              if (_entry.available === false) {
                return false;
              }
              return true;
            },
            resolveModel:
              this._envPinModelResolver ||
              (this._envPinModelResolver = _validator.buildDefaultModelResolver()),
          });
          _pinModelUnroutable = !_verdict.modelOk;
        }
      } catch {
        _pinModelUnroutable = false; // 诊断字段是 best-effort
      }
      return _pinModelUnroutable;
    };
    const annotatePinnedSkip = (skippedKey, statusObj) => {
      if (!statusObj || typeof statusObj !== 'object' || !skippedKey) {
        return statusObj;
      }
      statusObj.pinnedSkipped = {
        active: true,
        adapter: skippedKey,
        strict: String(process.env.GATEWAY_PREFERRED_STRICT || '').toLowerCase() !== 'false',
        // T-002:请求路径实判。页脚「已自动回退」此前只是展示层事实,不承诺请求路径
        // 同步 —— generate() 会把钉选通道无条件排 orderedAdapters 第一位,页脚按实情
        // 渲染(同步回退=黄 vs 仍先试死通道=红)。实判口径见 _pinnedRequestTriesFirst。
        requestTriesFirst: this._pinnedRequestTriesFirst(skippedKey),
      };
      // T-044:跳过原因细分 + 回退目标披露。走到本行即 Tier1 已落空(通道维度不满足),
      // 模型维度是否也无效(未在路由表/通道清单)单独裁决;statusObj 就是本次实际
      // 接管的通道(其 key/activeModel 即回退目标),页脚据此追加「回退到 X」。
      try {
        const _ps = statusObj.pinnedSkipped;
        _ps.adapterUnavailable = true;
        _ps.model = String(preferredModel || '').trim();
        _ps.modelUnroutable = !!_ps.model && _computePinModelUnroutable();
        _ps.fallbackAdapter = String(statusObj.key || '');
        _ps.fallbackModel = String(statusObj.activeModel || '');
      } catch {
        /* 诊断字段是 best-effort,绝不影响主返回 */
      }
      return statusObj;
    };
    const isPinnedName = (key) => !!preferredAdapter && preferredAdapter !== 'auto' && key === preferredAdapter;

    if (!this._initialized) {
      // Quick sync detection (no async needed for status display).
      // Tier 1: env preferred adapter (explicit user intent) > Tier 2: last
      // verified memory > Tier 3: first available by adapter priority.
      try {
        if (preferredAdapter && preferredAdapter !== 'auto') {
          const preferredEntry = this._adapters.find(
            (a) => a.key === preferredAdapter && a.enabled
          );
          if (preferredEntry && preferredEntry.adapter.detect()) {
            return attachModelForEntry(preferredEntry.key, preferredEntry.adapter.getStatus());
          }
          // Tier1 落空——记下被跳过的钉选通道，后续分支返回时挂上标记。
          pinnedSkipped.active = true;
          pinnedSkipped.adapter = preferredAdapter;
        }
        const lastVerified = this._getLastVerifiedActiveAdapter();
        if (lastVerified) {
          return annotatePinnedSkip(preferredAdapter, lastVerified);
        }
        for (const entry of this._adapters) {
          if (!entry.enabled) {
            continue;
          }
          if (entry.adapter.detect()) {
            const st = attachModelForEntry(entry.key, entry.adapter.getStatus());
            return pinnedSkipped.active && !isPinnedName(entry.key)
              ? annotatePinnedSkip(pinnedSkipped.adapter, st)
              : st;
          }
        }
      } catch {
        /* ignore */
      }
      return null;
    }

    // Tier 1: env preferred adapter (explicit user intent, highest priority).
    // Falls through to lastVerified memory when unset or currently unavailable.
    if (preferredAdapter && preferredAdapter !== 'auto') {
      const entry = this._adapters.find((a) => a.key === preferredAdapter && a.enabled);
      if (entry) {
        const status = entry.adapter.getStatus();
        if (status.available) {
          return attachModelForEntry(entry.key, status);
        }
      }
      // Tier1 落空（通道未注册 / 未启用 / getStatus 报不可用）——记下被跳过的钉选通道。
      pinnedSkipped.active = true;
      pinnedSkipped.adapter = preferredAdapter;
    }

    // Tier 2: persisted last-verified model. Only honored when that adapter is
    // enabled AND synchronously re-detects as available right now.
    const lastVerified = this._getLastVerifiedActiveAdapter();
    if (lastVerified) {
      return annotatePinnedSkip(pinnedSkipped.adapter, lastVerified);
    }

    const recommended = this.getDefaultRouteRecommendation();
    if (recommended?.adapter) {
      const entry = this._adapters.find((a) => a.key === recommended.adapter && a.enabled);
      if (entry) {
        const status = entry.adapter.getStatus();
        if (status.available) {
          return annotatePinnedSkip(
            pinnedSkipped.adapter,
            attachModelForEntry(entry.key, status)
          );
        }
      }
    }

    for (const entry of this._orderAdaptersByDefaultRoutePreference(this._adapters)) {
      if (!entry.enabled) {
        continue;
      }
      const status = entry.adapter.getStatus();
      if (status.available) {
        return annotatePinnedSkip(
          pinnedSkipped.adapter,
          attachModelForEntry(entry.key, status)
        );
      }
    }
    return null;
  },

  /**
   * T-002:钉选通道在请求路径是否仍会被先试(generate() 级联准入的实判投影)。
   * 纯判定在 gateway/pinnedRequestTriesFirst.js;与 getActiveAdapter 同约束:
   * 只读进程内存与已有状态,绝不触发网络/进程探测。
   */
  _pinnedRequestTriesFirst(adapterKey) {
    const { pinnedRequestTriesFirst } = require('./pinnedRequestTriesFirst');
    return pinnedRequestTriesFirst({
      adapters: this._adapters,
      adapterKey,
      recentFastFail: (key) =>
        typeof this._getRecentFastFail === 'function' ? this._getRecentFastFail(key) : null,
    });
  },

  /**
   * Startup fallback tier 2 resolver: the last (model, adapter) pair that
   * completed a successful generation (lastVerifiedModelStore). Only honored
   * when that adapter is enabled AND synchronously re-detects as available
   * right now; async/unconfirmable detection falls through (conservative).
   * Fail-soft: any error → null → caller uses the adapter-priority default.
   */
  _getLastVerifiedActiveAdapter() {
    try {
      const rec = require('./lastVerifiedModelStore').readLastVerifiedModel();
      if (!rec || !rec.adapter) {
        return null;
      }
      // 旧记忆若还钉在已被 HTTP 池覆盖的本地 CLI 行（commandcode/<model>），
      // 不能再送回外部智能体委派审批——同一模型直连 api 池（2026-12-17）。
      const coveredPool = require('./delegationGate').coveredHttpPoolForCli(rec.adapter);
      if (coveredPool) {
        return this._getCoveredCliPoolActiveAdapter(rec, coveredPool);
      }
      const entry = this._adapters.find((a) => a.key === rec.adapter && a.enabled);
      if (!entry) {
        return null;
      }
      const detected = entry.adapter.detect();
      if (!detected || typeof detected.then === 'function') {
        return null;
      }
      const status = entry.adapter.getStatus();
      if (!status || status.available === false) {
        return null;
      }
      status.key = entry.key;
      status.activeModel = rec.model || status.activeModel || null;
      status.modelSource = 'lastVerified';
      return status;
    } catch {
      return null;
    }
  },

  _getCoveredCliPoolActiveAdapter(rec, poolKey) {
    try {
      const pool = require('../apiKeyPool');
      pool.init();
      if (!pool.hasAvailableKeys(poolKey)) {
        return null;
      }
      const entry = this._adapters.find((a) => a.key === 'api' && a.enabled);
      if (!entry || !entry.adapter) {
        return null;
      }
      const detected = entry.adapter.detect();
      if (!detected || typeof detected.then === 'function') {
        return null;
      }
      const status = entry.adapter.getStatus();
      if (!status || status.available === false) {
        return null;
      }
      let model = String(rec.model || '').trim();
      if (!model || /^api:/.test(model)) {
        return null;
      }
      // 本地 CLI 的 /models?view=client 给免费档模型加 :free 后缀（如
      // meituan/LongCat-2.0:free），HTTP 池远端清单登记的是裸名。只有池的静态
      // 清单里不含该 :free 名时才剥后缀，避免改坏真实带 :free 的模型名。
      if (/:free$/i.test(model)) {
        const registry = require('../customProviderRegistry');
        const provider =
          registry && typeof registry.getProvider === 'function' ? registry.getProvider(poolKey) : null;
        const known = provider && Array.isArray(provider.models) ? provider.models : [];
        if (!known.includes(model)) {
          model = model.slice(0, -5);
        }
      }
      status.key = entry.key;
      status.activeModel = `api:${poolKey}:${model}`;
      status.modelSource = 'lastVerified';
      return status;
    } catch {
      return null;
    }
  },

  /**
   * Get the web relay adapter directly (for `gateway relay` command).
   */
  getRelayAdapter() {
    return webRelayAdapter;
  },

  /**
   * Get a specific adapter by key (for IDE commands).
   */
  getAdapter(key) {
    const entry = this._adapters.find((a) => a.key === key);
    return entry ? entry.adapter : null;
  },

  // ── 通道健康可视化 / 故障转移顺序管理（供 CLI `khy channels` 调用）──────────

  /**
   * 汇总每个适配器的熔断/冷却/错误率/用户顺序，供 CLI 健康面板渲染。
   * 合并健康存储（连续失败、cooldown、窗口错误率）与本地镜像（circuitReason、
   * half-open 观察态），并标注用户自定义故障转移顺序位次。
   * @returns {Promise<Array<object>>}
   */
  async getChannelHealthSnapshot() {
    const adapterKeys = this._adapters.map((a) => a.key);
    let states = {};
    try {
      states = await this._healthStore.getAllAdapterStates(adapterKeys);
    } catch {
      states = {};
    }

    const userOrder = (() => {
      try {
        const store = require('./failoverOrderStore');
        const { enabled, order, source } = store.getFailoverOrder();
        return { enabled, order: Array.isArray(order) ? order : [], source };
      } catch {
        return { enabled: false, order: [], source: 'default' };
      }
    })();
    const orderPos = new Map(userOrder.order.map((k, i) => [String(k), i + 1]));

    return this._adapters.map((entry) => {
      const key = entry.key;
      const st = states[key] || {};
      const mirror = this._adapterLastError[key] || null;
      // 电路态：open（熔断中）/ half_open（恢复观察）/ closed（正常）。
      let circuitState = 'closed';
      if (mirror && mirror.circuitOpen) {
        circuitState = 'open';
      } else if (mirror && mirror.halfOpen) {
        circuitState = 'half_open';
      } else if (st.inCooldown) {
        circuitState = 'open';
      }
      return {
        key,
        enabled: !!entry.enabled,
        priority: Number(entry.priority || 0),
        circuitState,
        circuitReason: (mirror && mirror.circuitReason) || null,
        inCooldown: !!st.inCooldown,
        cooldownRemainingMs: Number(st.cooldownRemainingMs || 0),
        failureCount: Number(st.failureCount || 0),
        consecutiveSuccesses: Number(st.consecutiveSuccesses || 0),
        windowTotal: Number(st.windowTotal || 0),
        windowFailed: Number(st.windowFailed || 0),
        errorRate: Number(st.errorRate || 0),
        lastError:
          st.lastError || (mirror ? { errorType: mirror.errorType, error: mirror.error } : null),
        failoverPosition: orderPos.has(String(key)) ? orderPos.get(String(key)) : null,
      };
    });
  },

  /**
   * 手动恢复一个通道（清除熔断/冷却/失败计数），对标 cc-switch MANUAL_RESET。
   * @param {string} key 适配器 key
   * @returns {Promise<boolean>} 通道存在并已重置时返回 true
   */
  async resetChannel(key) {
    const target = String(key || '')
      .trim()
      .toLowerCase();
    const entry = this._adapters.find((a) => a.key === target);
    if (!entry) {
      return false;
    }
    await this._clearAdapterFailure(target);
    return true;
  },

  /**
   * 读取当前生效的用户故障转移顺序（透传 failoverOrderStore，供 CLI 显示）。
   */
  getFailoverOrder() {
    try {
      return require('./failoverOrderStore').getFailoverOrder();
    } catch {
      return { enabled: false, order: [], source: 'default' };
    }
  },

  /**
   * 设置用户故障转移顺序并使路由缓存失效（下次路由立即生效）。
   * @param {string[]} list 通道 key 列表（按优先顺序）
   */
  setFailoverOrder(list) {
    const result = require('./failoverOrderStore').setFailoverOrder(list);
    this._invalidateFailoverOrderCache();
    return result;
  },

  /**
   * 清除用户故障转移顺序（回退全自动评分路由）并使缓存失效。
   */
  clearFailoverOrder() {
    const result = require('./failoverOrderStore').clearFailoverOrder();
    this._invalidateFailoverOrderCache();
    return result;
  },

  /**
   * Generate using a specific adapter + model (for IDE commands).
   */
  async generateWithAdapter(adapterKey, prompt, options = {}) {
    const entry = this._adapters.find((a) => a.key === adapterKey && a.enabled);
    if (!entry) {
      throw new Error(`Adapter "${adapterKey}" not found`);
    }
    // ── Preflight dynamic max_tokens resolution — symmetric with the main
    // generate() loop preflight (aiGatewayGenerateMethod.js). This direct
    // adapter path (IDE conversation mode etc.) bypasses generate(), so
    // without this block requests with no caller maxTokens fall through to
    // small adapter hardcoded fallbacks. No shrink-priority here: the
    // _maxTokensShrunkTo overflow-shrink state only exists inside the
    // generate() main loop, never on this single-shot path.
    if (!options.maxTokens && _isFlagEnabled('KHY_MAX_TOKENS_AUTO_RESOLVE', process.env)) {
      try {
        const _policy = require('./maxTokensPolicy');
        const { estimateTokens: _estTokens } = require('../tokenPricing');
        const _pfModel = String(options.model || '').trim();
        let _pfPromptTokens =
          _estTokens(String(prompt || '')) + _estTokens(String(options.system || ''));
        if (Array.isArray(options.messages)) {
          for (const _m of options.messages) {
            const _c = _m && _m.content;
            _pfPromptTokens += _estTokens(typeof _c === 'string' ? _c : JSON.stringify(_c || ''));
          }
        }
        const _pfDecision = _policy.resolveMaxTokens({
          explicitMaxTokens: options.maxTokens,
          promptTokenEstimate: _pfPromptTokens,
          contextWindow: _pfModel ? this.getModelContextWindow(_pfModel) : 0,
          maxOutputTokens:
            _pfModel && typeof this.getModelMaxOutputTokens === 'function'
              ? this.getModelMaxOutputTokens(_pfModel)
              : 0,
          safetyBuffer: _resolveNumeric('KHY_CONTEXT_SAFETY_BUFFER_TOKENS', process.env),
          minCompletion: _resolveNumeric('KHY_CONTEXT_MIN_COMPLETION_TOKENS', process.env),
          defaultFallback: _resolveNumeric('KHY_DEFAULT_MAX_TOKENS', process.env),
          reason: 'preflight',
        });
        if (_pfDecision && _pfDecision.maxTokens != null) {
          options = {
            ...options,
            maxTokens: _pfDecision.maxTokens,
            _maxTokensPolicy: {
              source: _pfDecision.source,
              preflightMax: _pfDecision.maxTokens,
              shrunk: false,
            },
          };
        }
      } catch {
        /* fail-soft: keep caller options / adapter fallback maxTokens */
      }
    }
    return this._generateWithAdapterIsolation(entry, prompt, options);
  },

  /**
   * List models from a specific IDE adapter.
   *
   * The per-adapter curation layer (hidden/added/renamed/default) is merged here
   * so every consumer — web 可用模型 card, TUI /model selector, startup picker,
   * arena — sees the same list the user configured. One external key often
   * unlocks several models for a provider; those user-added ids surface through
   * this single point. applyOverrides is pure/idempotent, so the management
   * server re-applying it for verify-status projection stays correct.
   *
   * 真值收敛([DESIGN-ARCH-100]):适配器返回的只是**候选池**——上游 remote 记录与静态目录、
   * 本机扫描、env 逗号串混在一个数组里。默认在此收敛成**真值表**:上游权威覆盖律 + 形态律 +
   * 实测律(见 modelListTruth)。这是全仓唯一咽喉点,所有消费方(web / TUI / 经典 CLI /
   * 启动选择器 / arena / 子 agent 选模型)一次收口,不必各自再判一次。
   *
   * 需要看到**全量**的管理面(模型增删改 / 逐条探活)显式传 `{ unfiltered: true }` ——
   * 用户得能看见才能隐藏/改名/删除,那是管理意图,不是「是否可调用」的结论。
   *
   * @param {string} adapterKey
   * @param {{unfiltered?: boolean}} [opts]
   */
  async listModels(adapterKey, opts = {}) {
    const adapter = this.getAdapter(adapterKey);
    const raw = adapter?.listModels ? await adapter.listModels() : [];
    const curated = modelCuration.applyOverrides(adapterKey, Array.isArray(raw) ? raw : []);
    if (opts && opts.unfiltered === true) {
      return curated;
    }
    // fail-soft:真值层故障 / 门控关 → 原样返回 curated,绝不因收敛层问题清空列表。
    try {
      const verdict = modelListTruth.filterByUpstreamAuthority(curated, {
        adapterKey: String(adapterKey || ''),
        verifyStatusOf: (key, modelId) => modelCuration.getVerifyStatus(key, modelId),
      });
      return Array.isArray(verdict && verdict.models) ? verdict.models : curated;
    } catch {
      return curated;
    }
  },

  /**
   * Verify a single model is actually usable by running a minimal real-generation
   * probe through the strict gateway path. Caches the result (TTL) in modelCuration
   * so the UI can show per-model verify status without re-probing on every list.
   *
   * Adapters that cannot meaningfully target a specific model id (no generate fn)
   * degrade to 'unknown' rather than reporting a misleading 'failed' — we never
   * paint a model green/red on a probe the adapter cannot honor.
   *
   * @param {string} adapterKey
   * @param {string} modelId
   * @returns {Promise<{status:'verified'|'failed'|'unknown', latencyMs:number|null, error?:string}>}
   */
  async verifyModel(adapterKey, modelId) {
    const key = String(adapterKey || '');
    const model = String(modelId || '');
    const entry = this._adapters.find((a) => a.key === key);
    if (!entry || !entry.adapter) {
      const out = { status: 'failed', latencyMs: null, error: 'adapter not found' };
      modelCuration.recordVerify(key, model, out.status, out.latencyMs, out.error);
      return out;
    }
    if (typeof entry.adapter.generate !== 'function') {
      const out = {
        status: 'unknown',
        latencyMs: null,
        error: 'adapter cannot probe a specific model',
      };
      modelCuration.recordVerify(key, model, out.status, out.latencyMs, out.error);
      return out;
    }

    const timeoutMs = Math.max(
      4000,
      parseInt(process.env.KHY_MODEL_VERIFY_PROBE_TIMEOUT_MS || '15000', 10) || 15000
    );
    const t0 = Date.now();
    try {
      const { withAuxiliaryOptions } = require('../auxiliaryModelOptions');
      const probe = await this.generate('Reply with exactly: OK', withAuxiliaryOptions({
        preferredAdapter: key,
        preferredModel: model,
        model,
        preferredStrict: true,
        maxTotalAttempts: 1,
        maxRetryDelayBudgetMs: 1000,
        maxTokens: 16,
        temperature: 0,
        top_p: 1,
        thinking: false,
        timeoutMs,
        firstResponseTimeoutMs: timeoutMs,
        disableProviderFallback: true,
        strictAutoRelaxOnProcess: false,
      }));
      const text = String(probe?.content || probe?.thinking || '').trim();
      if (probe?.success && text) {
        const out = { status: 'verified', latencyMs: Date.now() - t0 };
        modelCuration.recordVerify(key, model, out.status, out.latencyMs, null);
        return out;
      }
      const out = {
        status: 'failed',
        latencyMs: Date.now() - t0,
        error: _extractResultErrorMessage(probe) || 'empty generation',
      };
      modelCuration.recordVerify(key, model, out.status, out.latencyMs, out.error);
      return out;
    } catch (err) {
      const out = {
        status: 'failed',
        latencyMs: Date.now() - t0,
        error: err.message || String(err),
      };
      modelCuration.recordVerify(key, model, out.status, out.latencyMs, out.error);
      return out;
    }
  },

  /**
   * Live-probe whether a model can do NATIVE function calling, and persist the
   * verdict so the decision SSOT (modelToolingCapability) uses MEASURED capability
   * instead of name-based guessing ("不硬编码,实测为准").
   *
   * Mirrors verifyModel: a single strict, non-fallback generation — but it ships a
   * trivial tool and asks the model to call it, then interprets the result via
   * toolCallingProbe. `_toolCapProbe:true` makes the strip gates keep the tools on
   * the wire and prevents recursive background probing.
   *
   * 裁决门槛(2026-09-23 修订):负向裁决 'text' 只在**确证**时给出 —— 正文里出现显式
   * 调用语法(判据复用 toolCallParser)。「回了散文」「被截断」「空」「失败」一律
   * 'unknown' 不落库。旧实现把散文也算作 text,产出了 `gpt-4o → text` 这类假阴性,
   * 且因为剥离门会把 tools 删掉,该误判无法再被现实推翻(见 BUG-014)。
   *
   * 对照组:主组**失败**时补一次「同提示词、不带 tools」。两者对照可把「通道拒绝 tools」
   * (A 败 B 成 → 'route-rejects-tools',属通道属性,不按模型键落库)从「模型不支持」里分开。
   *
   * @param {string} adapterKey
   * @param {string} modelId
   * @param {{force?: boolean}} [opts] force:允许把已确证的 'native' 降级为 'text'。
   *   仅**用户主动**发起的重测(CLI gateway probe-tools)该传 true —— 后台自动探测不传,
   *   否则一次假阴性就能推翻「见过真实 tool_calls」这条正面证据(见
   *   toolCapabilityStore.recordVerdict 的不降级不变量)。
   * @returns {Promise<{verdict:'native'|'text'|'unknown', latencyMs:number|null, error?:string}>}
   */
  /**
   * Runtime-check whether one concrete route really accepts image input.
   * The probe is deliberately isolated from fallback and vision routing.
   */
  async verifyVisionCapability(route = {}, opts = {}) {
    const probe = require('./visionCapabilityProbe');
    const store = require('./visionCapabilityStore');
    const adapterKey = String(route.adapter || '');
    const model = String(route.model || '');
    const entry = this._adapters.find((a) => a.key === adapterKey);
    if (!model || !entry || !entry.adapter || typeof entry.adapter.generate !== 'function') {
      return { verdict: 'unknown', latencyMs: null, error: 'route cannot probe' };
    }
    const identity = { ...route, adapter: adapterKey, model };
    if (store.getVerdict(identity) !== null && !(opts && opts.force)) {
      return { verdict: store.getVerdict(identity), cached: true, latencyMs: null };
    }
    const timeoutMs = Math.max(
      4000,
      parseInt(process.env.KHY_VISION_CAP_PROBE_TIMEOUT_MS || '15000', 10) || 15000
    );
    const t0 = Date.now();
    try {
      const { withAuxiliaryOptions } = require('../auxiliaryModelOptions');
      const result = await this.generate(probe.PROBE_PROMPT, withAuxiliaryOptions({
        preferredAdapter: adapterKey,
        preferredModel: model,
        model,
        apiPoolProvider: route.pool || undefined,
        apiEndpoint: route.endpoint || undefined,
        apiFormat: route.apiFormat || undefined,
        apiKey: route.apiKey || undefined,
        images: [probe.PROBE_IMAGE_DATA_URL],
        maxTotalAttempts: 1,
        maxRetryDelayBudgetMs: 500,
        maxTokens: 32,
        temperature: 0,
        top_p: 1,
        thinking: false,
        timeoutMs,
        firstResponseTimeoutMs: timeoutMs,
        disableProviderFallback: true,
        strictAutoRelaxOnProcess: false,
        _visionCapProbe: true,
      }));
      const verdict = probe.interpretProbeResult(result);
      const latencyMs = Date.now() - t0;
      if (verdict.verdict !== 'unknown') {
        store.recordVerdict(identity, verdict.verdict, { latencyMs, reason: verdict.reason });
      }
      return { ...verdict, latencyMs };
    } catch (err) {
      return { verdict: 'unknown', reason: 'probe_error', latencyMs: Date.now() - t0, error: err.message || String(err) };
    }
  },

  async verifyToolCalling(adapterKey, modelId, opts = {}) {
    const probe = require('./toolCallingProbe');
    const store = require('./toolCapabilityStore');
    const key = String(adapterKey || '');
    const model = String(modelId || '');
    const entry = this._adapters.find((a) => a.key === key);
    if (!entry || !entry.adapter || typeof entry.adapter.generate !== 'function') {
      return {
        verdict: 'unknown',
        latencyMs: null,
        error: 'adapter cannot probe a specific model',
      };
    }
    const timeoutMs = Math.max(
      4000,
      parseInt(process.env.KHY_TOOL_CAP_PROBE_TIMEOUT_MS || '15000', 10) || 15000
    );
    const t0 = Date.now();
    try {
      const { withAuxiliaryOptions } = require('../auxiliaryModelOptions');
      const groupA = await this.generate(probe.PROBE_PROMPT, withAuxiliaryOptions({
        preferredAdapter: key,
        preferredModel: model,
        model,
        preferredStrict: true,
        maxTotalAttempts: 1,
        maxRetryDelayBudgetMs: 1000,
        // 64 太小:模型先输出一句客套话就吃光预算,tool_call 来不及生成,于是观测到
        // 「没有 tool_calls」——但那是输出预算造成的,不是能力造成的(假阴性的来源之一)。
        maxTokens: 256,
        temperature: 0,
        top_p: 1,
        thinking: false,
        timeoutMs,
        firstResponseTimeoutMs: timeoutMs,
        disableProviderFallback: true,
        strictAutoRelaxOnProcess: false,
        tools: [probe.TRIVIAL_TOOL],
        _toolCapProbe: true,
      }));

      // 判据必须用与运行时**同一个**解析器(toolCallParser)来认「显式调用语法」——
      // 另写一套正则就会与方言漂移:解析器认识的方言,判据不认 → 该模型被误判为不支持。
      const syntaxOpts = { hasExplicitToolCallSyntax: _resolveExplicitSyntaxPredicate() };

      // 对照组:仅在主组**失败**时补一次「同提示词、不带 tools」。它唯一的作用是把
      // 「通道拒绝 tools」从「模型不支持」里分出来;A 已有结论时不必多花一次请求。
      let groupB = null;
      if (probe.needsControlGroup(groupA, syntaxOpts)) {
        try {
          const { withAuxiliaryOptions } = require('../auxiliaryModelOptions');
          groupB = await this.generate(probe.PROBE_PROMPT, withAuxiliaryOptions({
            preferredAdapter: key,
            preferredModel: model,
            model,
            preferredStrict: true,
            maxTotalAttempts: 1,
            maxRetryDelayBudgetMs: 1000,
            maxTokens: 256,
            temperature: 0,
            top_p: 1,
            thinking: false,
            timeoutMs,
            firstResponseTimeoutMs: timeoutMs,
            disableProviderFallback: true,
            strictAutoRelaxOnProcess: false,
            _toolCapProbe: true,
          }));
        } catch {
          /* 对照组失败 → 与「未跑」同义,不下结论 */
          groupB = null;
        }
      }

      const outcome = probe.interpretProbePair({ a: groupA, b: groupB }, syntaxOpts);
      const { verdict, reason } = outcome;
      const latencyMs = Date.now() - t0;
      if (verdict === 'native' || verdict === 'text') {
        store.recordVerdict(model, verdict, {
          source: 'probe',
          latencyMs,
          force: !!(opts && opts.force),
          // 来源(P4):text 是负面证据,只在测出它的那条适配器上生效(getVerdictFor)。
          // 不记来源就等于把这条负面结论发给所有适配器 —— 那正是 BUG-014 的形态。
          adapter: key,
        });
      }
      // 'route-rejects-tools' 刻意**不落库**:它描述的是通道而不是模型。按模型键写下去会让
      // 一条严格端点的拒绝变成该模型的永久属性,在其他能承载 tools 的通道上也被剥离。
      // 只回报给调用方/CLI 供排障,落库要等键带上通道身份之后(P4)。
      return { verdict, reason, latencyMs };
    } catch (err) {
      return { verdict: 'unknown', latencyMs: Date.now() - t0, error: err.message || String(err) };
    }
  },

  /**
   * Fire-and-forget background tool-calling probe on first use of an un-measured
   * channel. De-duped per (adapter, model) via an in-flight set so concurrent
   * requests trigger at most one probe. Never blocks the current turn, never throws.
   */
  _maybeBackgroundProbeToolCalling(adapterKey, model) {
    try {
      const probe = require('./toolCallingProbe');
      if (!probe.isEnabled()) {
        return;
      }
      const m = probe.normalizeModel(model);
      if (!m || !adapterKey) {
        return;
      }
      const store = require('./toolCapabilityStore');
      if (store.getVerdict(m) !== null) {
        return;
      } // 已有新鲜实测,无需重测
      this._toolCapProbeInFlight = this._toolCapProbeInFlight || new Set();
      const key = `${adapterKey}::${m}`;
      if (this._toolCapProbeInFlight.has(key)) {
        return;
      }
      this._toolCapProbeInFlight.add(key);
      Promise.resolve()
        .then(() => this.verifyToolCalling(adapterKey, model))
        .catch(() => {
          /* best effort */
        })
        .finally(() => {
          try {
            this._toolCapProbeInFlight.delete(key);
          } catch {
            /* ignore */
          }
        });
    } catch {
      /* best effort */
    }
  },

  /**
   * Tear down all adapters.
   */
  async destroy() {
    if (this._cleanupInterval) {
      clearInterval(this._cleanupInterval);
      this._cleanupInterval = null;
    }
    this._stopCooldownSelfHealTicker();
    if (this._modelRefreshTimer) {
      clearInterval(this._modelRefreshTimer);
      this._modelRefreshTimer = null;
    }
    if (this._healthBroadcaster && typeof this._healthBroadcaster.stop === 'function') {
      try {
        this._healthBroadcaster.stop();
      } catch {
        /* best effort */
      }
    }
    if (this._dedup && typeof this._dedup.destroy === 'function') {
      try {
        this._dedup.destroy();
      } catch {
        /* best effort */
      }
    }
    if (this._healthStore && typeof this._healthStore.destroy === 'function') {
      try {
        await this._healthStore.destroy();
      } catch {
        /* best effort */
      }
    }
    const errors = [];
    for (const entry of this._adapters) {
      if (!entry?.adapter?.destroy) {
        continue;
      }
      try {
        await entry.adapter.destroy();
      } catch (err) {
        errors.push({ key: entry.key, error: err });
      }
    }
    this._initialized = false;
    this._initPromise = null;
    this._adapterFailures = {};
    this._adapterLastError = {};
    this._cooldownSelfHealMeta = {};
    this._cooldownSelfHealInFlight.clear();
    this._clearAllCooldownSelfHealMidpointTimers();
    this._requestLog = {};
    this._lastRefreshTime = 0;
    if (errors.length > 0) {
      const summary = errors
        .map((e) => `${e.key}: ${e.error?.message || String(e.error)}`)
        .join('; ');
      const err = new Error(`Gateway destroy completed with adapter cleanup errors: ${summary}`);
      err.cleanupErrors = errors;
      throw err;
    }
  },

  /**
   * Test adapter connectivity with a lightweight request.
   * Two-step test pattern (inspired by cc-haha ProviderTestResult):
   *   Step 1: detect() — is the adapter reachable?
   *   Step 2: listModels() or generate ping — can it actually serve requests?
   *   Step 3 (selected adapters): real generation smoke test.
   * @param {string} adapterKey
   * @returns {Promise<{connectivity: {success,latencyMs,error?}, models?: {success,latencyMs,error?,count?}, generation?: {success,latencyMs,error?}}>}
   */
  async testAdapter(adapterKey, options = {}) {
    const entry = this._adapters.find((a) => a.key === adapterKey);
    if (!entry || !entry.adapter) {
      return { connectivity: { success: false, latencyMs: 0, error: 'Adapter not found' } };
    }

    const quickMode = !!options.quick;
    const timeoutMs = Math.max(
      2000,
      parseInt(String(options.timeoutMs || process.env.GATEWAY_TEST_TIMEOUT_MS || 6000), 10) || 6000
    );
    const generationProbeTimeoutMs = Math.max(
      0,
      parseInt(
        String(
          options.probeGenerationTimeoutMs || process.env.GATEWAY_GENERATION_PROBE_TIMEOUT_MS || 0
        ),
        10
      ) || 0
    );
    const result = { connectivity: null, models: null };
    const collectRuntimeDiagnostics = (diagOptions = {}) => {
      if (!entry?.adapter || typeof entry.adapter.getRuntimeDiagnostics !== 'function') {
        return null;
      }
      try {
        const runtimeDiag = entry.adapter.getRuntimeDiagnostics({
          includePersisted: true,
          ...diagOptions,
        });
        return runtimeDiag && Number(runtimeDiag.at || 0) > 0 ? runtimeDiag : null;
      } catch {
        return null;
      }
    };

    // Step 1: Basic detection / connectivity
    const t1 = Date.now();
    let step1Timer = null;
    try {
      let ok;
      // Relay needs a real bind check; detect() is intentionally optimistic.
      if (adapterKey === 'relay' && typeof entry.adapter.start === 'function') {
        ok = await Promise.race([
          entry.adapter.start().then(() => true),
          new Promise((_, rej) => {
            step1Timer = setTimeout(
              () => rej(new Error(`timeout (${Math.round(timeoutMs / 1000)}s)`)),
              timeoutMs
            );
          }),
        ]);
      } else if (entry.adapter.detectAsync) {
        ok = await Promise.race([
          entry.adapter.detectAsync(true),
          new Promise((_, rej) => {
            step1Timer = setTimeout(
              () => rej(new Error(`timeout (${Math.round(timeoutMs / 1000)}s)`)),
              timeoutMs
            );
          }),
        ]);
      } else {
        ok = entry.adapter.detect(true);
      }
      result.connectivity = { success: !!ok, latencyMs: Date.now() - t1 };
      if (!ok) {
        result.connectivity.error = 'not detected';
      }
    } catch (err) {
      result.connectivity = { success: false, latencyMs: Date.now() - t1, error: err.message };
    } finally {
      if (step1Timer) {
        clearTimeout(step1Timer);
      }
    }

    if (!result.connectivity.success) {
      return result;
    }

    // Step 2: Model listing (if supported) — verifies API actually works
    if (entry.adapter.listModels) {
      const t2 = Date.now();
      let step2Timer = null;
      try {
        const models = await Promise.race([
          entry.adapter.listModels(),
          new Promise((_, rej) => {
            step2Timer = setTimeout(
              () => rej(new Error(`timeout (${Math.round(timeoutMs / 1000)}s)`)),
              timeoutMs
            );
          }),
        ]);
        result.models = {
          success: true,
          latencyMs: Date.now() - t2,
          count: Array.isArray(models) ? models.length : 0,
          list: Array.isArray(models) ? models.slice(0, 10) : [],
        };
      } catch (err) {
        result.models = { success: false, latencyMs: Date.now() - t2, error: err.message };
      } finally {
        if (step2Timer) {
          clearTimeout(step2Timer);
        }
      }
    }

    // Step 3: For adapters with frequent "detected but unusable" cases, run a tiny real-generation probe.
    // This avoids status false positives (e.g. codex command exists but request path is broken).
    if (!quickMode && adapterKey === 'codex' && typeof entry.adapter.generate === 'function') {
      const t3 = Date.now();
      try {
        // Probe through the real gateway strict path so status reflects the same
        // language injection, strict routing and meaningful-progress watchdog
        // used by interactive/sample requests.
        const timeoutMs =
          generationProbeTimeoutMs > 0
            ? Math.max(12000, generationProbeTimeoutMs)
            : Math.max(
                12000,
                parseInt(
                  process.env.GATEWAY_CODEX_STATUS_PROBE_TIMEOUT_MS ||
                    process.env.GATEWAY_CODEX_FIRST_RESPONSE_TIMEOUT_MS ||
                    process.env.KHY_GATEWAY_SAMPLE_FIRST_RESPONSE_TIMEOUT_MS ||
                    '20000',
                  10
                ) || 20000
              );
        const preferredProbeModel = process.env.GATEWAY_PREFERRED_MODEL || '';
        const isCodexModel = /^(gpt[-_]|o\d)/i.test(preferredProbeModel);
        const probeModel = isCodexModel
          ? preferredProbeModel
          : (Array.isArray(result.models?.list) &&
              result.models.list[0] &&
              (result.models.list[0].id || result.models.list[0].name)) ||
            MODELS.codexProbe;
        const { withAuxiliaryOptions } = require('../auxiliaryModelOptions');
        const probe = await this.generate(CODEX_GENERATION_PROBE_PROMPT, withAuxiliaryOptions({
          preferredAdapter: 'codex',
          preferredStrict: true,
          preferredModel: probeModel,
          model: probeModel,
          maxTotalAttempts: 1,
          maxRetryDelayBudgetMs: 1000,
          maxTokens: 64,
          temperature: 0,
          top_p: 1,
          thinking: false,
          timeoutMs,
          firstResponseTimeoutMs: timeoutMs,
          disableProviderFallback: true,
          strictAutoRelaxOnProcess: false,
        }));

        if (probe?.success && String(probe?.content || '').trim()) {
          result.generation = {
            success: true,
            latencyMs: Date.now() - t3,
            diagnostics: probe?.diagnostics || null,
          };
        } else {
          result.generation = {
            success: false,
            latencyMs: Date.now() - t3,
            error: _extractResultErrorMessage(probe),
            diagnostics: probe?.diagnostics || null,
          };
        }
      } catch (err) {
        result.generation = { success: false, latencyMs: Date.now() - t3, error: err.message };
      }
    }

    // Local LLM can appear "available" when model file exists, while runtime load
    // actually fails (e.g. GGUF mismatch, backend boot timeout). Probe a tiny
    // generation once so model-selection UI does not show false "available".
    if (!quickMode && adapterKey === 'localLLM' && typeof entry.adapter.generate === 'function') {
      const t3 = Date.now();
      try {
        const probeTimeout =
          generationProbeTimeoutMs > 0
            ? Math.max(4000, generationProbeTimeoutMs)
            : Math.max(
                4000,
                parseInt(process.env.GATEWAY_LOCAL_LLM_PROBE_TIMEOUT_MS || '30000', 10)
              );
        const probePromise = entry.adapter.generate('Reply with exactly: OK', {
          maxTokens: 32,
          temperature: 0,
          top_p: 1,
          think: false, // Disable thinking for probe (avoids slow startup)
        });
        let probeTimer = null;
        const timeoutPromise = new Promise((_, reject) => {
          probeTimer = setTimeout(
            () => reject(new Error(`localLLM timeout (${probeTimeout}ms)`)),
            probeTimeout
          );
          if (probeTimer.unref) {
            probeTimer.unref();
          }
        });
        const probe = await Promise.race([probePromise, timeoutPromise]);
        if (probeTimer) {
          clearTimeout(probeTimer);
        }
        const text = String(probe?.content || '').trim();
        if (probe?.success && text) {
          result.generation = { success: true, latencyMs: Date.now() - t3 };
        } else {
          result.generation = {
            success: false,
            latencyMs: Date.now() - t3,
            error: probe?.error || 'empty generation',
          };
        }
      } catch (err) {
        result.generation = {
          success: false,
          latencyMs: Date.now() - t3,
          error: err.message || String(err),
        };
      }
    }

    // Claude CLI can be detected but unusable when login/API auth is missing.
    // Run a short non-interactive probe to catch this and avoid false "available".
    if (!quickMode && adapterKey === 'claude') {
      const t3 = Date.now();
      try {
        const timeoutMs =
          generationProbeTimeoutMs > 0
            ? Math.max(6000, generationProbeTimeoutMs)
            : Math.max(6000, parseInt(process.env.GATEWAY_CLAUDE_PROBE_TIMEOUT_MS || '10000', 10));
        const rawProbeModel = (process.env.GATEWAY_PREFERRED_MODEL || '').trim();
        const probeModel = rawProbeModel.includes('::')
          ? rawProbeModel.split('::')[0].trim()
          : rawProbeModel;
        const args = [
          '-p',
          '--output-format',
          'stream-json',
          '--verbose',
          '--include-partial-messages',
          '--permission-mode',
          'bypassPermissions',
        ];
        if (probeModel && /^claude[-_]/i.test(probeModel)) {
          args.push('--model', probeModel);
        }
        const runClaudeProbe = (argv) =>
          new Promise((resolve) => {
            let stdout = '',
              stderr = '';
            // Windows: `claude` on PATH is a .cmd shim, which spawn() cannot
            // exec directly (ENOENT). Route through cmd.exe like claudeAdapter's
            // generation path does, otherwise the probe always fails and the
            // adapter gets hidden from /model despite being available.
            const isWin = process.platform === 'win32';
            const probeCmd = isWin ? process.env.COMSPEC || 'cmd.exe' : 'claude';
            const probeArgs = isWin ? ['/d', '/s', '/c', 'claude.cmd', ...argv] : argv;
            const child = spawn(probeCmd, probeArgs, {
              env: process.env,
              stdio: ['pipe', 'pipe', 'pipe'],
            });
            const timer = setTimeout(() => {
              safeKillChildProc(child);
              resolve({ stdout, stderr, status: null, timedOut: true });
            }, timeoutMs);
            child.stdout.on('data', (d) => {
              stdout += d;
              if (stdout.length > 2 * 1024 * 1024) {
                safeKillChildProc(child);
              }
            });
            child.stderr.on('data', (d) => {
              stderr += d;
            });
            child.stdin.write('Reply with exactly: OK');
            child.stdin.end();
            child.on('close', (code) => {
              clearTimeout(timer);
              resolve({ stdout, stderr, status: code, timedOut: false });
            });
            child.on('error', (err) => {
              clearTimeout(timer);
              resolve({ stdout, stderr: err.message, status: 1, timedOut: false });
            });
          });
        const evaluateProbe = (probe) => {
          const combined = `${probe.stdout}\n${probe.stderr}`.toLowerCase();
          // `apiKeySource:"none"` can still be valid when Claude Code uses local login/session.
          // Only treat explicit auth failures as "login unavailable".
          const authMissing =
            combined.includes('api_retry') ||
            combined.includes('unauthorized') ||
            combined.includes('not authenticated');
          const hasUsableContent =
            combined.includes('"type":"assistant"') ||
            combined.includes('"type":"text"') ||
            combined.includes('"type":"result"');
          const success = !probe.timedOut && probe.status === 0 && hasUsableContent && !authMissing;
          return { combined, authMissing, hasUsableContent, success };
        };
        let probe = await runClaudeProbe(args);
        let evaluated = evaluateProbe(probe);

        // If model-qualified probe fails (common with adapter suffix model ids), retry once without --model.
        if (
          !evaluated.success &&
          args.includes('--model') &&
          !evaluated.authMissing &&
          !probe.timedOut
        ) {
          const retryArgs = args.slice();
          const modelIdx = retryArgs.indexOf('--model');
          if (modelIdx >= 0) {
            retryArgs.splice(modelIdx, 2);
          }
          const retry = await runClaudeProbe(retryArgs);
          const retryEval = evaluateProbe(retry);
          if (retryEval.success) {
            probe = retry;
            evaluated = retryEval;
          }
        }

        if (evaluated.success) {
          result.generation = { success: true, latencyMs: Date.now() - t3 };
        } else {
          const reason = probe.timedOut
            ? `claude probe timeout after ${timeoutMs}ms`
            : evaluated.authMissing
              ? 'claude auth/login unavailable'
              : String(probe.stderr).trim() || `claude exited with code ${probe.status}`;
          result.generation = {
            success: false,
            latencyMs: Date.now() - t3,
            error: reason,
            diagnostics:
              collectRuntimeDiagnostics({ preferCategory: 'stall' }) || collectRuntimeDiagnostics(),
          };
        }
      } catch (err) {
        result.generation = {
          success: false,
          latencyMs: Date.now() - t3,
          error: err.message || String(err),
          diagnostics:
            collectRuntimeDiagnostics({ preferCategory: 'stall' }) || collectRuntimeDiagnostics(),
        };
      }
    }

    // Cursor/Trae can appear available from local token/cache only.
    // Run a tiny generation probe to ensure the remote channel actually works.
    if (
      !quickMode &&
      (adapterKey === 'cursor' || adapterKey === 'trae') &&
      typeof entry.adapter.generate === 'function'
    ) {
      const t3 = Date.now();
      try {
        const probeTimeout =
          generationProbeTimeoutMs > 0
            ? Math.max(6000, generationProbeTimeoutMs)
            : Math.max(
                6000,
                parseInt(
                  adapterKey === 'trae'
                    ? process.env.GATEWAY_TRAE_PROBE_TIMEOUT_MS ||
                        process.env.GATEWAY_IDE_PROBE_TIMEOUT_MS ||
                        '10000'
                    : process.env.GATEWAY_IDE_PROBE_TIMEOUT_MS || '10000',
                  10
                )
              );
        const probeModels = Array.isArray(result.models?.list) ? result.models.list : [];
        const preferredProbeModel =
          probeModels.find((model) => model && model.isDefault) || probeModels[0] || null;
        const probeModel = preferredProbeModel
          ? preferredProbeModel.id || preferredProbeModel.name || ''
          : '';
        const { withAuxiliaryOptions } = require('../auxiliaryModelOptions');
        const probePromise = entry.adapter.generate('Reply with exactly: OK', withAuxiliaryOptions({
          model: probeModel || undefined,
          maxTokens: 32,
          temperature: 0,
          top_p: 1,
          think: false,
        }));
        let probeTimer2 = null;
        const timeoutPromise = new Promise((_, reject) => {
          probeTimer2 = setTimeout(
            () => reject(new Error(`${adapterKey} probe timeout (${probeTimeout}ms)`)),
            probeTimeout
          );
          if (probeTimer2.unref) {
            probeTimer2.unref();
          }
        });
        const probe = await Promise.race([probePromise, timeoutPromise]);
        if (probeTimer2) {
          clearTimeout(probeTimer2);
        }
        const text = String(probe?.content || '').trim();
        if (probe?.success && text) {
          result.generation = { success: true, latencyMs: Date.now() - t3 };
        } else {
          result.generation = {
            success: false,
            latencyMs: Date.now() - t3,
            error: probe?.error || 'empty generation',
          };
        }
      } catch (err) {
        result.generation = {
          success: false,
          latencyMs: Date.now() - t3,
          error: err.message || String(err),
        };
      }
    }

    // Relay API can pass detect/listModels while configured default model is invalid.
    // Probe a tiny real generation to verify model-serving path.
    if (!quickMode && adapterKey === 'relay_api' && typeof entry.adapter.generate === 'function') {
      const t3 = Date.now();
      try {
        const probeTimeout =
          generationProbeTimeoutMs > 0
            ? Math.max(6000, generationProbeTimeoutMs)
            : Math.max(
                6000,
                parseInt(process.env.GATEWAY_RELAY_API_PROBE_TIMEOUT_MS || '10000', 10)
              );
        const modelList = Array.isArray(result.models?.list) ? result.models.list : [];
        const remotePreferred =
          modelList.find(
            (m) => String(m?.discoverySource || '').toLowerCase() === 'remote' && m?.isDefault
          ) ||
          modelList.find((m) => String(m?.discoverySource || '').toLowerCase() === 'remote') ||
          modelList.find((m) => m && m.isDefault) ||
          modelList[0] ||
          null;
        const probeModel = remotePreferred ? remotePreferred.id || remotePreferred.name || '' : '';
        const { withAuxiliaryOptions } = require('../auxiliaryModelOptions');
        const probePromise = entry.adapter.generate('Reply with exactly: OK', withAuxiliaryOptions({
          model: probeModel || undefined,
          maxTokens: 24,
          temperature: 0,
          top_p: 1,
          // Connectivity probe: the outcome is surfaced through the model
          // picker, so suppress the adapter's own 4xx console noise. A
          // misconfigured endpoint (e.g. RELAY_API_ENDPOINT pointed at a
          // non-OpenAI host) must not spam the console on every probe.
          _probe: true,
        }));
        let probeTimer3 = null;
        const timeoutPromise = new Promise((_, reject) => {
          probeTimer3 = setTimeout(
            () => reject(new Error(`relay_api probe timeout (${probeTimeout}ms)`)),
            probeTimeout
          );
          if (probeTimer3.unref) {
            probeTimer3.unref();
          }
        });
        const probe = await Promise.race([probePromise, timeoutPromise]);
        if (probeTimer3) {
          clearTimeout(probeTimer3);
        }
        const text = String(probe?.content || '').trim();
        if (probe?.success && text) {
          result.generation = { success: true, latencyMs: Date.now() - t3 };
        } else {
          result.generation = {
            success: false,
            latencyMs: Date.now() - t3,
            error: probe?.error || 'empty generation',
          };
        }
      } catch (err) {
        result.generation = {
          success: false,
          latencyMs: Date.now() - t3,
          error: err.message || String(err),
        };
      }
    }

    if (
      result.generation &&
      result.generation.success === false &&
      !result.generation.diagnostics
    ) {
      result.generation.diagnostics =
        collectRuntimeDiagnostics({ preferCategory: 'stall' }) || collectRuntimeDiagnostics();
    }
    return result;
  },
};

module.exports = {
  AIGatewayModelMethods,
  setAiGatewayModelMethodsDeps,
  // T-050 三门控 + 纯通知构造（replSession / aiChatCore / retryWithBackoff / 单测共用）。
  isUrgencyRoutingEnabled,
  isCapabilityRoutingEnabled,
  isSwitchNoticeEnabled,
  withAutoRoutingContext,
  getAutoRoutingContext,
  buildAutoSelectionNotice,
  isKeyRotationPayload,
  buildPinnedSwitchNotice,
  matchModelSwitchStatus,
};
