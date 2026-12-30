'use strict';

/**
 * The core AIGateway#generate method (extracted from services/gateway/aiGateway.js).
 *
 * generate() is the single largest gateway method — it cascades a request through the ordered adapters
 * with the full production control surface: linked abort / idle watchdogs, streaming chunk forwarding +
 * status/activity pulses, per-attempt retry-budget accounting (with network-jitter auto-boost), cached
 * fast-fail inspection, strict-preferred relaxation, khy-protocol language-consistency recovery, vision
 * OCR rescue, and final result/trace completion.
 *
 * Relocated verbatim (byte-identical body) into a same-directory sibling and mixed back onto
 * AIGateway.prototype via Object.assign in the host. Object-shorthand `async generate(...)` is identical
 * to the class method form, so the only transform was appending a comma after the method close; `this`
 * binds at call time on the prototype and all of generate's inner closures capture their own locals, so
 * the body stays byte-identical. Stable module singletons the body references (path / retry helpers /
 * diagnostics / usageTracker / keySelector / failureExplainer) are re-required here by the same names
 * (require returns the cached singleton); the 32 host-internal helper functions plus the three load-time
 * set-once module lets (_advDiag, _modelSwitch, _traceAudit — nullable) are injected via
 * setAiGatewayGenerateMethodDeps to avoid a require cycle back into aiGateway.js. generate performs heavy
 * IO (adapter network calls, timers, spawns), so this is NOT a pure zero-IO leaf.
 */

const { diagnostics, generateTraceId: genDiagTraceId } = require('../diagnosticEvents');
const {
  isFlagEnabled: _isFlagEnabled,
  resolveNumeric: _resolveNumeric,
} = require('../flagRegistry');
const { isRetryableError, parseRetryAfter } = require('../retryWithBackoff');
const { usageTracker } = require('../usageTracker');

const failureExplainer = require('./failureExplainer');
const keySelector = require('./keySelector');
// 请求级 routeMode 归一 + auto 现场定档 + 模式轴状态行 + requestId 键控侧载（备选设计 B，理由见各模块头）。
const { routeModeOf } = require('./routeModeOf');
const autoTierRouter = require('./autoTierRouter');
const modeAxisStatus = require('./modeAxisStatus');
const routeModeChannel = require('./routeModeChannel');
// 外部智能体委派：key 集合与剔除/静默判定的单一真源（RUNTIME-010 A2-5）。
const delegationGate = require('./delegationGate');
// magpie 借鉴接线：路由组 + 意图路由（KHY_GATEWAY_ROUTING 门控，默认关，关时逐字节回退）。
const _routingGroupsMod = require('./routingGroups');
const _intentRoutingMod = require('./intentRouting');
const _insightsMod = require('./gatewayInsights');
const { shouldSkipManualRelayInAutoCascade } = require('./manualRelayAutoFallbackPolicy');
// T-003:env 钉选租约的纯计数/到期判定(IO 留在 _maybeRelaxEnvPinnedUnavailable 内)。
const { recordEnvPinUnavailable: _recordEnvPinUnavailable } = require('./envPinLease');
// 防幻觉两叶收尾合并已下沉到同级叶子（P0-B 拆巨石，R-A3 只搬不移逻辑）。
const { _mergeAntiHallucinationNote } = require("./factCheckNote");
// [DESIGN-ARCH-181] 二期:兜底资格纯叶子(判据单一真源 + 环境级跳过规划/判定/重置)。
// 回滚面:options.fallbackOwnership=false 时各消费点逐字节回退(见各调用点注释)。
const {
  strictRelaxQualifies: _strictRelaxQualifies,
  planEnvOutageSkipStep: _planEnvOutageSkipStep,
  isEnvOutageActive: _isEnvOutageActive,
  resetEnvOutagePass: _resetEnvOutagePass,
  ENV_OUTAGE_REPORT_NOTE: _ENV_OUTAGE_REPORT_NOTE,
} = require('./fallbackEligibilityPolicy');

// Declarative KHY_* env registry (defaults + off-word dialects) — used by the
// gateway retry/recovery enhancements (context-overflow adjust / bg fast-fail /
// auto credential refresh). All new switches default on per registry entries.

// Host-internal helpers injected once at host load (see setter). All 32 are hoisted function declarations
// on the host. The three module lets (_advDiag, _modelSwitch, _traceAudit) are set once at host load in
// top-level try/catch blocks and can legitimately be null, so they use `!== undefined` guards.
let _advDiag = null;
let _modelSwitch = null;
let _traceAudit = null;
let _familyCredentialResolver = null;
let _appendVisionKeyOffer = null;
let _buildLanguageMismatchFailureMessage = null;
let _createCodexChineseChunkGate = null;
let _createKhyLanguageConsistencyTracker = null;
let _defaultModelForApiPoolProvider = null;
let _extractResultErrorMessage = null;
let _injectKhyChineseRecoveryPrompt = null;
let _injectKhyChineseRecoverySystem = null;
let _normalizeLanguageAdapterKey = null;
let _isDeadEndpointErrorType = null;
let _isHttpRelayAdapter = null;
let _isProcessSensitiveAdapter = null;
let _isRetryableResultErrorType = null;
let _isTransientGatewayTransportMessage = null;
let _mapApiPoolProviderToServiceProvider = null;
let _normalizeApiPoolProvider = null;
let _parseMs = null;
let _parsePositiveInt = null;
let _prependFailureReason = null;
let _resolveApiPoolProviderForRequest = null;
let _resolveCodexChineseRecoveryRetryBudget = null;
let _resolveResultErrorType = null;
let _shouldAutoRecoverCodexChineseMismatch = null;
let buildPreferredAdapterRecoveryHint = null;
let classifyError = null;
let collectProviderSiblingModels = null;
let createLinkedAbortController = null;
let extractImageOcrDetails = null;
let extractImageOcrDetailsAsync = null;
let normalizeAbortReason = null;
let normalizeModelForAdapter = null;
let resolvePreferredModelForAdapter = null;
let throwIfAborted = null;
let tryRateLimitOcrRescue = null;

// ── 注入依赖语义分组(setter 契约的单一真源)─────────────────────────────────────────────
// 五组按职责划分:validation=入参解析/错误分类/适配器谓词;failover=级联恢复/中止/模型与池路由;
// languageRecovery=khy 中文一致性恢复;ocrRescue=视觉 OCR 兜底;diagnostics=三个 set-once 模块
// let(可合法为 null,方法体内全程 `if (x)` 守卫)。setter 同时接受分组形态(生产注入点
// aiGateway.js)与旧扁平形态(测试桩逐项增量覆盖)——两种形态到达模块 let 的绑定值逐项一致。
const DEP_GROUPS = {
  validation: [
    '_extractResultErrorMessage',
    '_isDeadEndpointErrorType',
    '_isHttpRelayAdapter',
    '_isProcessSensitiveAdapter',
    '_isRetryableResultErrorType',
    '_isTransientGatewayTransportMessage',
    '_parseMs',
    '_parsePositiveInt',
    '_resolveResultErrorType',
    'classifyError',
  ],
  failover: [
    '_defaultModelForApiPoolProvider',
    '_mapApiPoolProviderToServiceProvider',
    '_normalizeApiPoolProvider',
    '_prependFailureReason',
    '_resolveApiPoolProviderForRequest',
    'buildPreferredAdapterRecoveryHint',
    'collectProviderSiblingModels',
    'createLinkedAbortController',
    'normalizeAbortReason',
    'normalizeModelForAdapter',
    'resolvePreferredModelForAdapter',
    'throwIfAborted',
  ],
  languageRecovery: [
    '_buildLanguageMismatchFailureMessage',
    '_createCodexChineseChunkGate',
    '_createKhyLanguageConsistencyTracker',
    '_injectKhyChineseRecoveryPrompt',
    '_injectKhyChineseRecoverySystem',
    '_normalizeLanguageAdapterKey',
    '_resolveCodexChineseRecoveryRetryBudget',
    '_shouldAutoRecoverCodexChineseMismatch',
  ],
  ocrRescue: ['_appendVisionKeyOffer', 'extractImageOcrDetails', 'extractImageOcrDetailsAsync', 'tryRateLimitOcrRescue'],
  diagnostics: ['_advDiag', '_modelSwitch', '_traceAudit', '_familyCredentialResolver'],
};

// 可选项:diagnostics 三个 let 方法体内全程 `if (x)` 守卫、可合法为 null。其余 32 项在方法体内
// 均为裸调用(无 null 兜底)——缺失时改前会在对应路径静默崩坏,现由合并后校验在注入期立即
// 点名抛错。(遗留注入项 extractImageOcrTexts 已于 Batch 5 移除:方法体内零调用;源函数仍在
// aiGateway.js 供 rate-limit OCR 兜底内部使用。setter 对未知键静默忽略,旧测试桩传入不破。)
const OPTIONAL_DEP_NAMES = new Set(['_advDiag', '_modelSwitch', '_traceAudit', '_familyCredentialResolver']);

function setAiGatewayGenerateMethodDeps(deps = {}) {
  // 展平:分组键(值为普通对象)摊平一层;其余键按旧扁平形态直收(测试增量桩兼容)。
  const flat = {};
  for (const k of Object.keys(deps)) {
    const v = deps[k];
    if (DEP_GROUPS[k] && v && typeof v === 'object') {
      Object.assign(flat, v);
    } else {
      flat[k] = v;
    }
  }
  const bind = {
    _appendVisionKeyOffer: (v) => {
      _appendVisionKeyOffer = v;
    },
    _buildLanguageMismatchFailureMessage: (v) => {
      _buildLanguageMismatchFailureMessage = v;
    },
    _createCodexChineseChunkGate: (v) => {
      _createCodexChineseChunkGate = v;
    },
    _createKhyLanguageConsistencyTracker: (v) => {
      _createKhyLanguageConsistencyTracker = v;
    },
    _defaultModelForApiPoolProvider: (v) => {
      _defaultModelForApiPoolProvider = v;
    },
    _extractResultErrorMessage: (v) => {
      _extractResultErrorMessage = v;
    },
    _injectKhyChineseRecoveryPrompt: (v) => {
      _injectKhyChineseRecoveryPrompt = v;
    },
    _injectKhyChineseRecoverySystem: (v) => {
      _injectKhyChineseRecoverySystem = v;
    },
    _isDeadEndpointErrorType: (v) => {
      _isDeadEndpointErrorType = v;
    },
    _isHttpRelayAdapter: (v) => {
      _isHttpRelayAdapter = v;
    },
    _isProcessSensitiveAdapter: (v) => {
      _isProcessSensitiveAdapter = v;
    },
    _isRetryableResultErrorType: (v) => {
      _isRetryableResultErrorType = v;
    },
    _isTransientGatewayTransportMessage: (v) => {
      _isTransientGatewayTransportMessage = v;
    },
    _mapApiPoolProviderToServiceProvider: (v) => {
      _mapApiPoolProviderToServiceProvider = v;
    },
    _normalizeApiPoolProvider: (v) => {
      _normalizeApiPoolProvider = v;
    },
    _normalizeLanguageAdapterKey: (v) => {
      _normalizeLanguageAdapterKey = v;
    },
    _parseMs: (v) => {
      _parseMs = v;
    },
    _parsePositiveInt: (v) => {
      _parsePositiveInt = v;
    },
    _prependFailureReason: (v) => {
      _prependFailureReason = v;
    },
    _resolveApiPoolProviderForRequest: (v) => {
      _resolveApiPoolProviderForRequest = v;
    },
    _resolveCodexChineseRecoveryRetryBudget: (v) => {
      _resolveCodexChineseRecoveryRetryBudget = v;
    },
    _resolveResultErrorType: (v) => {
      _resolveResultErrorType = v;
    },
    _shouldAutoRecoverCodexChineseMismatch: (v) => {
      _shouldAutoRecoverCodexChineseMismatch = v;
    },
    buildPreferredAdapterRecoveryHint: (v) => {
      buildPreferredAdapterRecoveryHint = v;
    },
    classifyError: (v) => {
      classifyError = v;
    },
    collectProviderSiblingModels: (v) => {
      collectProviderSiblingModels = v;
    },
    createLinkedAbortController: (v) => {
      createLinkedAbortController = v;
    },
    extractImageOcrDetails: (v) => {
      extractImageOcrDetails = v;
    },
    extractImageOcrDetailsAsync: (v) => {
      extractImageOcrDetailsAsync = v;
    },
    normalizeAbortReason: (v) => {
      normalizeAbortReason = v;
    },
    normalizeModelForAdapter: (v) => {
      normalizeModelForAdapter = v;
    },
    resolvePreferredModelForAdapter: (v) => {
      resolvePreferredModelForAdapter = v;
    },
    throwIfAborted: (v) => {
      throwIfAborted = v;
    },
    tryRateLimitOcrRescue: (v) => {
      tryRateLimitOcrRescue = v;
    },
  };
  for (const n of Object.keys(bind)) {
    if (typeof flat[n] === 'function') {
      bind[n](flat[n]);
    }
  }
  if (flat._advDiag !== undefined) {
    _advDiag = flat._advDiag;
  }
  if (flat._modelSwitch !== undefined) {
    _modelSwitch = flat._modelSwitch;
  }
  if (flat._traceAudit !== undefined) {
    _traceAudit = flat._traceAudit;
  }
  if (flat._familyCredentialResolver !== undefined) {
    _familyCredentialResolver = flat._familyCredentialResolver;
  }

  // fail-fast:对**合并后**模块状态做一次性校验(增量注入语义下单次入参可只带子集,但合并结果
  // 必须覆盖全部必选项)。改前缺失必选项 → 对应路径 TypeError 被外层 try/catch 吞掉或直接炸级联,
  // 全部属「静默坏掉」;此处把失败提前到注入期并显式点名,不改变任何注入齐备时的行为。
  const merged = {
    _appendVisionKeyOffer,
    _buildLanguageMismatchFailureMessage,
    _createCodexChineseChunkGate,
    _createKhyLanguageConsistencyTracker,
    _defaultModelForApiPoolProvider,
    _extractResultErrorMessage,
    _injectKhyChineseRecoveryPrompt,
    _injectKhyChineseRecoverySystem,
    _isDeadEndpointErrorType,
    _isHttpRelayAdapter,
    _isProcessSensitiveAdapter,
    _isRetryableResultErrorType,
    _isTransientGatewayTransportMessage,
    _mapApiPoolProviderToServiceProvider,
    _normalizeApiPoolProvider,
    _normalizeLanguageAdapterKey,
    _parseMs,
    _parsePositiveInt,
    _prependFailureReason,
    _resolveApiPoolProviderForRequest,
    _resolveCodexChineseRecoveryRetryBudget,
    _resolveResultErrorType,
    _shouldAutoRecoverCodexChineseMismatch,
    buildPreferredAdapterRecoveryHint,
    classifyError,
    collectProviderSiblingModels,
    createLinkedAbortController,
    extractImageOcrDetails,
    extractImageOcrDetailsAsync,
    normalizeAbortReason,
    normalizeModelForAdapter,
    resolvePreferredModelForAdapter,
    throwIfAborted,
    tryRateLimitOcrRescue,
  };
  const missing = [];
  let requiredTotal = 0;
  for (const g of Object.keys(DEP_GROUPS)) {
    for (const n of DEP_GROUPS[g]) {
      if (OPTIONAL_DEP_NAMES.has(n)) {
        continue;
      }
      requiredTotal += 1;
      if (typeof merged[n] !== 'function') {
        missing.push(`${g}.${n}`);
      }
    }
  }
  if (missing.length > 0) {
    throw new Error(
      `注入 aiGatewayGenerateMethod 依赖失败:必选 ${requiredTotal} 项中已注入 ${requiredTotal - missing.length} 项、` +
        `缺失 ${missing.length} 项(${missing.join(', ')})——这些项在 generate() 方法体内为裸调用,缺失会在对应路径` +
        '静默崩坏;请在 setAiGatewayGenerateMethodDeps 调用处补全注入'
    );
  }
}

// OCR 兜底「诚实轴」prompt 追加器家族（7 条正交轴）已下沉到同级叶子
// （P0-B 拆巨石，R-A3 只搬不移逻辑）。按同名 import 回来，既有调用点不变。
const {
  _appendOcrLowConfidenceCaveat,
  _appendOcrCoverageNotice,
  _appendOcrTruncationNotice,
  _appendOcrLanguageNotice,
  _appendOcrOrientationNotice,
  _appendOcrResolutionNotice,
  _appendOcrUsageDisclosure,
} = require('./ocrPromptNotices');

// ── 首包看门狗 + 「已输出不重试」（对标 mcode 双时限）────────────────────────
// 两个正交策略住在叶子 _gatewayFirstByteTimeout 里（纯决策，网络执行留在本文件），
// 与 visionCapabilityProbe / toolCallingProbe 同一分工。门控：
//   KHY_GATEWAY_FIRST_BYTE_TIMEOUT      默认 on  —— 首包超时（只在今天会一直挂住的路径上生效）
//   KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT   默认 off —— 已吐可见内容则本轮失败不重试
// 两个门关时叶子分别返 null / {skipRetry:false}，本文件行为与今日逐字节一致。
const {
  createFirstByteTimeout,
  isFirstByteProgressChunk,
  isFirstByteTimeoutError,
  shouldFailWithoutRetry: _shouldFailWithoutRetry,
} = require('./_gatewayFirstByteTimeout');

// ── Race abort 臂门控(root cause C 修复)──────────────────────────────────────
// 门 KHY_GATEWAY_ABORT_RACE_ARM 默认 on。开 → 给两处 `Promise.race([adapter, idleTimeout])`
// 补第三条「attemptAbort.signal abort 时立即 reject」的臂,让 UI 的 Esc/Ctrl-C 能真正打断卡在
// 不响应 abort 的适配器上的请求。关 → 上游不挂臂,逐字节回退今日两臂行为。父门 KHY_GATEWAY_HARD_TIMEOUT
// 关时本子门也关(取消基础设施成对关闭,语义对齐)。绝不抛。
function _isAbortRaceArmEnabled() {
  try {
    const flagRegistry = require('../flagRegistry');
    if (!flagRegistry.isFlagEnabled('KHY_GATEWAY_HARD_TIMEOUT', process.env)) {
      return false;
    }
    return flagRegistry.isFlagEnabled('KHY_GATEWAY_ABORT_RACE_ARM', process.env);
  } catch {
    const raw = process.env && process.env.KHY_GATEWAY_ABORT_RACE_ARM;
    if (raw === undefined || raw === null) {
      return true;
    }
    const v = String(raw).trim().toLowerCase();
    return !(v === 'off' || v === 'false' || v === '0' || v === 'no');
  }
}

// 按门控构造 race 臂集合:门开 → [adapterPromise, timeoutPromise, abortArm.promise] + cleanup;
// 门关 → [adapterPromise, timeoutPromise] + no-op cleanup(逐字节等价今日行为)。绝不抛。
//
// 第四个可选参数 firstBytePromise（2026-11-26 首包看门狗）：传了才挂，且挂在
// abortArm **之后**——首包超时与 idle 超时是两个正交机制（前者不被活动重置、后者被
// 重置），谁先到谁 reject，不改彼此的优先级。传 null / 不传 → 不挂这条臂，
// 今日三臂/两臂行为逐字节不变。
function _buildAdapterRaceArms(adapterPromise, timeoutPromise, attemptSignal, firstBytePromise) {
  const base = firstBytePromise
    ? [adapterPromise, timeoutPromise, firstBytePromise]
    : [adapterPromise, timeoutPromise];
  if (!_isAbortRaceArmEnabled()) {
    return { arms: base, cleanup: () => {} };
  }
  let abortArm = null;
  try {
    const { createAbortRejectionArm } = require('./abortRaceArm');
    abortArm = createAbortRejectionArm(attemptSignal, 'gateway request aborted');
  } catch {
    return { arms: base, cleanup: () => {} };
  }
  return {
    arms: [...base, abortArm.promise],
    cleanup: () => {
      try {
        abortArm.cleanup();
      } catch {
        /* ignore */
      }
    },
  };
}

// ── Idle 看门狗「仅真实推进重置」门控(root cause D 修复)──────────────────────
// 门 KHY_GATEWAY_IDLE_PROGRESS_ONLY 默认 on。区分「真实推进」(适配器模型 token / 真正
// assistant 内容)与「网关自造心跳」(状态行 / 脉冲计时 / idle 预警)。开 → 仅真实推进
// 重置 idle,网关自言自语不再续命,卡死能在 gatewayIdleMs 内被兜底 abort。关 → 任何心跳
// 都重置(逐字节回退修复前行为:看门狗仍被自身输出续命)。判定委托纯叶子,绝不抛。
function _shouldResetIdleForProgress(isRealProgress) {
  try {
    const { shouldResetIdle } = require('./gatewayIdleProgressPolicy');
    return shouldResetIdle(isRealProgress, process.env);
  } catch {
    // 保守:异常 → 回退今日行为(重置 idle),绝不因本修复引入新的卡死。
    return true;
  }
}

// ── [T-049] 池级级联候选(治「auto 级联断在池一级」)────────────────────────────
// 病灶:api 条目的池候选此前只有「单主池 + 手工 env GATEWAY_API_POOL_FALLBACK」,而
// cc-switch / OpenCode-Zen 等通道本身就是 api 适配器**内部的 key 池**(apiKeyPool 命名
// 空间)——适配器级 19 项候选表物理上永远到不了它们;免费池额度(按出口 IP)耗尽后请求
// 直接失败,错误信封却列着「你已配置且当前可用的通道」,提示与路由两张嘴(T-049 根因1/3)。
//
// 本函数把池候选从「单主池 + 手工 fallback」扩为「按池健康枚举的可用池有序清单」:
// 判据**单一真源**是 cliFailureEnvelope.enumerateUsableApiPools(getProviders +
// hasAvailableKeys + 全 key lastError 落额度词族整池剔除 + proven 排前),路由与信封
// 共用同一函数、同一输入同一输出——信封说可用的池,级联一定够得着。
//
// 门控 KHY_API_POOL_CASCADE **默认开**(undefined → 开;显式 0/false/off/no → 关)。
// 关 → 返回空数组 → 候选清单逐字节回退今日「单主池 + env fallback」行为(金帧对比见
// 测试)。strict/userPinned 请求由调用方根本不进本函数(T-005 fail-fast 不让步)。
// 只换「哪个池 + 该池默认模型」,不改写用户显式指定的模型;fail-soft:任何异常 → 空
// 数组(今日单池行为),绝不抛。
//
// @param {object}  opts
// @param {object}  opts.pool            已 init 的 apiKeyPool 模块(活实例)
// @param {string[]} opts.exclude        已在候选清单里的池名(主池 + env fallback),去重
// @param {(poolKey:string)=>string|null} opts.defaultModelFor 池默认模型解析器
// @param {boolean}  [opts.allowCascade] false → 直接返回空(strict/userPinned 不让步)
// @param {object}   [opts.env]          默认 process.env
// @returns {string[]} 追加的池名有序清单(proven 排前;无默认模型的池跳过——
//   没有默认模型就构造不出合法的 api:<pool>:<model> 串,硬塞只会 404)
function _collectApiPoolCascadeCandidates({
  pool,
  exclude,
  defaultModelFor,
  allowCascade,
  env,
}) {
  if (allowCascade === false || !pool) {
    return [];
  }
  try {
    if (!_isFlagEnabled('KHY_API_POOL_CASCADE', env || process.env)) {
      return [];
    }
    const envelope = require('./cliFailureEnvelope');
    if (!envelope || typeof envelope.enumerateUsableApiPools !== 'function') {
      return [];
    }
    const seen = new Set(
      (Array.isArray(exclude) ? exclude : [])
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean)
    );
    const out = [];
    for (const cand of envelope.enumerateUsableApiPools({ pool })) {
      const key = String((cand && cand.key) || '').trim();
      if (!key) continue;
      const lk = key.toLowerCase();
      if (seen.has(lk)) continue;
      if (typeof defaultModelFor !== 'function' || !defaultModelFor(key)) continue;
      seen.add(lk);
      out.push(key);
    }
    return out;
  } catch {
    /* 判据叶不可用 → 今日单池行为 */
    return [];
  }
}

// ── [T-056] 换池时的模型重切(治「模型串漏上游」)─────────────────────────────
// 病灶(2026-11-23 用户实测 + 直探定论):.env 钉 api:stepfun-step-plan:step-5-preview,
// 主池失败后级联/换池时,若新池取不到默认模型(cc-switch 等池 gateway status 显示「—」),
// 旧代码**不重切模型串** —— 旧 composite 原样复用到新池端点,其模型段属于上一个池,
// 发过去就是「把不是这个池的模型发给这个池」→ 上游 404 model_not_found,而诊断却拿
// 旧 composite 说「该通道不存在」,把用户引向错误的方向(模型完全可用,裸名直探 200)。
//
// 修法(硬标准):任何池只收**它自己拥有的**模型。重切判据全部来自池登记数据,零编造:
//   ① 池默认模型(env GATEWAY_API_POOL_DEFAULT_MODEL_MAP > 登记 defaultModel > 静态表);
//   ② 当前裸模型已登记在该池 models 清单里 → 沿用(用户选的模型这个池也有,最理想);
//   ③ 池登记 models 清单首个(登记顺序即用户声明顺序,确定性);
//   ④ 都没有 → null:调用方**跳过该池**(没有已知模型的池不配承接任意模型)并如实播报,
//      绝不静默复用旧模型(静默复用正是本案病因)。
function _bareModelFromRoutingId(modelStr) {
  // 与 adapters/apiAdapter.parseProviderModel / aiGateway._resolveApiPoolProviderForRequest
  // / capabilityModelKey 同源约定:三段式 `api:<pool>:<model>` 取第三段;非复合串原样返回。
  // 仅用于换池重切判定,绝不用于上线(上线裸名由 apiAdapter 解析,单一真源)。
  const s = String(modelStr == null ? '' : modelStr).trim();
  if (!s) {
    return '';
  }
  const m = s.match(/^api[:/][a-z0-9_-]+[:/](.+)$/i);
  return m ? m[1].trim() : s;
}

function _pickModelForCascadePool(poolProvider, currentBareModel) {
  const pool = String(poolProvider || '').trim();
  if (!pool) {
    return null;
  }
  let registered = [];
  try {
    const registry = require('../customProviderRegistry');
    const entry =
      registry && typeof registry.getProvider === 'function' ? registry.getProvider(pool) : null;
    const models = Array.isArray(entry && entry.models) ? entry.models : [];
    registered = models
      .map((mm) => String((mm && typeof mm === 'object' ? mm.id : mm) || '').trim())
      .filter(Boolean);
  } catch {
    // 登记不可用 → 不猜(调用方跳过该池),绝不用别池的模型顶替。
    return null;
  }
  const bare = String(currentBareModel || '').trim();
  if (bare && registered.some((mm) => mm.toLowerCase() === bare.toLowerCase())) {
    return bare;
  }
  return registered[0] || null;
}

// ── [T-058] 池「无可用 key」跳过的留痕与播报（只增可观测，跳过决策零变化）────────
// 病灶（2026-11-23 批34 破案附带发现）：池级循环里 `!pool.hasAvailableKeys(poolProvider)
// → continue` 是**零尝试零留痕零播报**的静默跳过——relay_api 等池无 key 时，信封与
// attempts 里该池「从来没出现过」，故障诊断呈现「通道从来没被试过」的谜网（今日
// 「钉选 0 尝试」11 例假红的放大器）。本函数只做两件事：往 allAttempts 记一条
// virtualSkip 留痕（adapterKey/poolProvider/errorType 'no_available_key'），以及该池
// 被跳过时播一条状态行（"跳过密钥池 X: 无可用 key"，与 T-056 换池播报同口径）。
// **跳过决策本身不许变**：调用方的 continue/break 原地保留，行为零变化，只增可观测。
// virtualSkip 是全仓公认的「非真实尝试」标记：健康计数 incrFailure 与熔断判定均
// .filter(!virtualSkip)（failureReasonRanking），_pickPrimaryCause 把 virtualSkip
// 排在实失败之后，不毒化诊断与熔断。
// 门控 KHY_POOL_SKIP_TRACE 默认开；显式 0/false/off/no 关 → 逐字节回退今日静默。
// 去重：同一 (adapterKey, poolProvider) 一轮只记一条（键循环里可能二次触达无 key）。
// fail-soft：任何异常 → 静默返回，绝不影响跳过决策。
//
// @param {string} poolProvider 被跳过的密钥池名
// @param {object} [ctx]
// @param {string} [ctx.adapterKey]        适配器 key（attempts 归因用）
// @param {string} [ctx.adapterDisplayName] 适配器展示名（attempts.provider 用）
// @param {Array}  [ctx.allAttempts]       本轮 attempts 数组（留痕落点）
// @param {Function} [ctx.emitStatus]      状态行播报回调
function _tracePoolNoKeySkip(poolProvider, ctx = {}) {
  try {
    if (!_isFlagEnabled('KHY_POOL_SKIP_TRACE', process.env)) {
      return;
    }
    const pool = String(poolProvider || '').trim();
    if (!pool) {
      return;
    }
    const adapterKey = String(ctx.adapterKey || '').trim();
    const allAttempts = Array.isArray(ctx.allAttempts) ? ctx.allAttempts : null;
    let why = '无可用 key';
    try {
      const poolMod = require('../apiKeyPool');
      const statuses =
        typeof poolMod.getPoolStatus === 'function' ? poolMod.getPoolStatus(pool) : [];
      if (Array.isArray(statuses) && statuses.length > 0) {
        const cooling = statuses.filter((s) => s && s.status === 'cooldown');
        if (cooling.length === statuses.length) {
          const secs = Math.max(
            ...cooling.map((s) => Math.ceil(Number(s.cooldownRemaining) || 0))
          );
          const last = String((cooling[0] && cooling[0].lastError) || '').trim();
          const eta = secs > 0 ? `约 ${secs} 秒后恢复` : '即将恢复';
          why = `无可用 key（全部 ${statuses.length} 个 key 冷却中，${eta}${last ? `；上次错误：${last.slice(0, 160)}` : ''}）`;
        }
      }
    } catch {
      /* 状态不可读 → 沿用旧文案 */
    }
    if (allAttempts) {
      const already = allAttempts.some(
        (a) =>
          a &&
          a.adapterKey === adapterKey &&
          a.poolProvider === pool &&
          a.errorType === 'no_available_key'
      );
      if (!already) {
        allAttempts.push({
          provider: ctx.adapterDisplayName || adapterKey,
          adapterKey,
          poolProvider: pool,
          success: false,
          error: `密钥池 ${pool} ${why}，本轮跳过（未发起任何请求）`,
          statusCode: 0,
          errorType: 'no_available_key',
          virtualSkip: true,
        });
      }
    }
    if (typeof ctx.emitStatus === 'function') {
      ctx.emitStatus(`跳过密钥池 ${pool}: ${why}`);
    }
  } catch {
    /* 留痕 best-effort：异常绝不影响跳过决策 */
  }
}

/**
 * 调用 MCP 视觉工具（如 deepseek-eyes）识别图片，返回文字描述。
 * 将内存中的图片写入临时文件后传给支持文件路径的 MCP 工具。
 *
 * @param {string} mcpServerName - MCP 服务器名（.khy/mcp.json 中配置）
 * @param {Array<{base64: string, mimeType: string}>} images - 图片数组
 * @returns {Promise<string>} 拼接后的视觉描述文本
 */
async function _callMcpVisionTool(mcpServerName, images) {
  if (!mcpServerName || !Array.isArray(images) || images.length === 0) {
    return { text: '', errors: [] };
  }
  const fs = require('fs');
  const path = require('path');
  const os = require('os');
  const tmpDir = os.tmpdir();
  const tempFiles = [];
  const descriptions = [];
  const _errors = [];
  const _UPSTREAM_ERROR_RE =
    /(?:authentication\s+fail|invalid\s+(?:api\s+)?(?:key|token)|401|403|forbidden|unauthorized|not\s+set|get\s+free\s+key|modelscope.*token|noneType.*subscriptable)/i;

  // ModelScope API 只认 JPEG，不认 PNG/WEBP/GIF。
  // 复用已有 _imageTranscode 的 ffmpeg 转码：任意格式 → JPEG。
  // 无 ffmpeg 时退化为直接写原格式（可能有兼容风险）。
  let _xcode;
  try {
    _xcode = require('./adapters/_imageTranscode');
  } catch {
    /* no ffmpeg */
  }
  const _ffmpeg =
    _xcode && typeof _xcode._resolveFfmpeg === 'function' ? _xcode._resolveFfmpeg() : null;

  try {
    // The CLI handler exports only handleMcp; callTool lives in the domain module.
    const mcp = require('../domain/messaging/mcp');
    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      if (!img || !img.base64) {
        continue;
      }

      // 转 JPEG（对已经是 JPEG 的格式 _transcodeOne 会直接透传）
      let jpegBase64 = null;
      if (_ffmpeg && _xcode && typeof _xcode._transcodeOne === 'function') {
        try {
          const converted = await _xcode._transcodeOne(img, _ffmpeg);
          if (converted && converted.base64) {
            jpegBase64 = converted.base64;
          }
        } catch {
          /* transcode failed, fall through to raw write */
        }
      }

      // 写临时文件（统一 .jpg 扩展名，确保 deepseek-eyes 检测为 JPEG）
      const tmpPath = path.join(tmpDir, `khy-mcp-vision-${Date.now()}-${i}.jpg`);
      fs.writeFileSync(tmpPath, Buffer.from(jpegBase64 || img.base64, 'base64'));
      tempFiles.push(tmpPath);

      // 仅用 analyze_image（按当前图片磁盘路径识别）。
      // 不再回退 analyze_clipboard：剪贴板内容与本次请求的图片无关，
      // 旧截图会导致返回与当前图片无关的固定结果且不报错。
      let result = '';
      let _analyzeImageErr = null;
      try {
        result = await mcp.callTool(mcpServerName, 'analyze_image', { image_path: tmpPath });
      } catch (imgErr) {
        _analyzeImageErr = imgErr;
        const _reason = imgErr && imgErr.message ? imgErr.message : String(imgErr);
        _errors.push(
          `图片${i + 1}: deepseek-eyes analyze_image 识图失败（当前图片路径）- ${_reason}`
        );
      }
      if (result) {
        const raw =
          typeof result === 'string'
            ? result
            : result.content && result.content[0] && result.content[0].text;
        const text = (raw || '').trim();
        if (text) {
          // 检测文本是否实际是上游服务的错误（如认证失败、key 过期）→ 不视为识别结果
          if (_UPSTREAM_ERROR_RE.test(text)) {
            _errors.push(`图片${i + 1}: ${text}`);
          } else {
            descriptions.push(`【图片${i + 1} 视觉识别】\n${text}`);
          }
        }
      } else if (_analyzeImageErr) {
        _errors.push(
          `图片${i + 1}: analyze_image 无结果 (${_analyzeImageErr && _analyzeImageErr.message ? _analyzeImageErr.message : String(_analyzeImageErr)})`
        );
      }
    }
  } catch (outerErr) {
    _errors.push(
      `MCP 视觉整体异常: ${outerErr && outerErr.message ? outerErr.message : String(outerErr)}`
    );
  } finally {
    // 清理临时文件
    for (const f of tempFiles) {
      try {
        fs.unlinkSync(f);
      } catch {
        /* ignore */
      }
    }
  }

  // 如果全部失败，返回错误摘要供外层日志
  if (!descriptions.length && _errors.length) {
    const _verbose =
      String(process.env.KHY_STATUS_VERBOSITY || 'auto')
        .trim()
        .toLowerCase() === 'detailed';
    if (_verbose) {
      console.warn(`[MCP-Vision] ${mcpServerName} 全部图片识别失败: ${_errors.join('; ')}`);
    }
  }

  return { text: descriptions.join('\n\n'), errors: _errors };
}

const AIGatewayGenerateMethod = {
  /**
   * T-044:env 死钉选的一次性通知 + 租约计数(env 继承钉选降级时的落点)。
   * 每进程每死钉选(adapter|model)只播报一次(this._envPinInvalidNotified 去重);
   * 通道维度不可用才计租约(与级联内 _maybeRelaxEnvPinnedUnavailable 同一状态袋
   * this._envPinLeaseState,到期写回 .env adapter=auto —— 机器默认值本就可被自动解钉)。
   * 模型维度无效不动租约:通道活着,只是它不认识这个模型名。fail-soft:任何异常静默。
   */
  _noteEnvPinInvalid({ emitStatus, adapter, model, verdict, fallbackTarget }) {
    try {
      const key = `${String(adapter || '')}|${String(model || '')}`;
      if (!this._envPinInvalidNotified) {
        this._envPinInvalidNotified = new Set();
      }
      const _firstNotice = !this._envPinInvalidNotified.has(key);
      if (_firstNotice) {
        this._envPinInvalidNotified.add(key);
        // 原因文案单一真源 = 叶子的 reason(通道/模型两维度分开说)。
        const _why = (verdict && verdict.reason) || '钉选无效';
        const _where = fallbackTarget
          ? `本次已回退到上次可用的 ${fallbackTarget}`
          : '本次已回退到默认级联';
        if (typeof emitStatus === 'function') {
          emitStatus(`env 钉选无效：${_why}；${_where}（/model 可改写钉选）`);
        }
      }
      // 租约:通道维度才计;验证时已确证通道死,计数是「连续 N 次不可用」语义的合法来源。
      if (verdict && verdict.adapterOk === false) {
        const _leaseEnabled = !['0', 'false', 'off', 'no'].includes(
          String(process.env.KHY_ENV_PIN_LEASE || 'true').trim().toLowerCase()
        );
        if (_leaseEnabled) {
          const _lease =
            this._envPinLeaseState || (this._envPinLeaseState = { key: '', count: 0, at: 0 });
          const _leaseResult = _recordEnvPinUnavailable({
            state: _lease,
            adapter,
            limit: process.env.KHY_ENV_PIN_LEASE_LIMIT || '2',
          });
          if (_leaseResult.expired) {
            const { writeEnvPatch } = require('../gatewayEnvFile');
            writeEnvPatch({ GATEWAY_PREFERRED_ADAPTER: 'auto', GATEWAY_PREFERRED_STRICT: 'false' });
            if (typeof emitStatus === 'function') {
              emitStatus(
                `钉选租约到期:env 钉选 ${adapter} 已连续 ${_leaseResult.limit} 次不可用,` +
                  `已自动解钉写回 .env(adapter=auto, strict=false)。要固定通道请用 khy provider use <key>`
              );
            }
          }
        }
      }
    } catch {
      /* 通知/租约失败不影响本次降级 */
    }
  },

  /**
   * Generate a response by cascading through adapters.
   * Returns the same shape as MultiFreeService.generateResponse().
   */
  async generate(prompt, options = {}) {
    const contextModule = require('../familyRequestContext');
    const explicitContext = contextModule.createRequestContext(options);
    // Background probes inherit the parent ALS chain but are not profile
    // requests. They must retain legacy semantics instead of writing a parent
    // profile's breaker state (or poisoning the legacy namespace).
    let requestContext = Object.keys(explicitContext).length > 0
      ? explicitContext
      : (options.profileId ? contextModule.getRequestContext() : {});
    let scopedOptions = requestContext.profileId
      ? { ...options, ...requestContext, __familyRequestScope: true }
      : options;
    if (requestContext.profileId) {
      try {
        const vaultModule = require('../familyVaultRuntime');
        const resolver = options._familyCredentialResolver || _familyCredentialResolver ||
          (typeof vaultModule.getDefaultRuntime === 'function' ? vaultModule.getDefaultRuntime() : vaultModule);
        const resolved = typeof resolver === 'function'
          ? await resolver(requestContext.profileId, requestContext)
          : resolver && typeof resolver.resolveCredentials === 'function'
            ? await resolver.resolveCredentials(requestContext.profileId)
            : null;
        const credentials = resolved && resolved.then ? await resolved : resolved;
        if (!requestContext.familyId && resolver && resolver.familyId) {
          requestContext = { ...requestContext, familyId: String(resolver.familyId) };
        }
        const profile = credentials && credentials.profile;
        const key = credentials && credentials.key;
        if (!profile || !key || !key.secret) {
          throw new Error('family profile has no usable key');
        }
        const provider = String(key.provider || profile.provider || '').trim();
        const endpoint = String(key.apiEndpoint || key.endpoint || profile.endpoint || '').trim();
        if (!provider || !endpoint) throw new Error('family profile provider or endpoint is unavailable');
        const keyId = String(key.keyId || credentials.binding?.keyId || '').trim();
        if (Array.isArray(options.profile?.keyRefs) && (!keyId || !options.profile.keyRefs.includes(keyId))) {
          throw new Error('resolved family key is outside the profile keyRefs allow-list');
        }
        const keyRefs = Array.from(new Set([
          ...(Array.isArray(profile.keyBindings)
            ? profile.keyBindings.filter((binding) => binding.enabled !== false).map((binding) => binding.keyId)
            : []),
          ...(keyId ? [keyId] : []),
        ].filter(Boolean)));
        scopedOptions = {
          ...scopedOptions,
          profile: {
            ...(options.profile || {}),
            ...profile,
            provider,
            endpoint,
            adapters: Array.isArray(options.profile?.adapters) && options.profile.adapters.length > 0
              ? options.profile.adapters
              : options.profile
                ? ['api']
                : options.preferredAdapter && options.preferredAdapter !== 'auto'
                  ? [options.preferredAdapter]
                  : ['api'],
            providers: Array.isArray(options.profile?.providers) && options.profile.providers.length > 0
              ? options.profile.providers
              : [provider],
            models: Array.isArray(options.profile?.models) && options.profile.models.length > 0
              ? options.profile.models
              : profile.defaultModel ? [profile.defaultModel] : [],
            keyRefs: Array.isArray(options.profile?.keyRefs)
              ? options.profile.keyRefs.filter((ref) => keyRefs.includes(ref))
              : keyRefs,
          },
          apiKey: key.secret,
          apiEndpoint: endpoint,
          apiPoolProvider: provider,
          __familyKeyId: keyId || null,
          preferredAdapter: options.preferredAdapter || 'api',
          model: options.model || (profile.defaultModel ? `api:${provider}:${profile.defaultModel}` : options.model),
        };

        // Family budgets are a pre-dispatch hard gate. assessBudget() remains
        // the single source of truth for daily (and any future monthly)
        // aggregation; the legacy policy's notify_allow action is intentionally
        // not used here because no upstream request may be sent once a limit
        // is exhausted.
        let assessment;
        try {
          const budgetRuntime = resolver && typeof resolver.assessBudget === 'function'
            ? resolver
            : (typeof vaultModule.getDefaultRuntime === 'function'
              ? vaultModule.getDefaultRuntime()
              : vaultModule);
          if (!budgetRuntime || typeof budgetRuntime.assessBudget !== 'function') {
            throw new Error('family budget assessor is unavailable');
          }
          assessment = await budgetRuntime.assessBudget(requestContext.profileId);
          if (!assessment || typeof assessment !== 'object') {
            throw new Error('family budget assessment is unavailable');
          }
        } catch {
          return {
            success: false,
            content: '',
            provider: 'none',
            adapter: 'none',
            profileId: requestContext.profileId,
            familyId: requestContext.familyId || null,
            error: 'Family profile budget is unavailable',
            errorType: 'family_budget_unavailable',
            status: 503,
            httpStatus: 503,
            attempts: [],
          };
        }
        const dimensionStates = assessment && assessment.dimensions
          ? Object.values(assessment.dimensions).map((item) => item && item.state)
          : [];
        const exhausted = Boolean(
          assessment &&
          (assessment.state === 'exceeded' ||
            assessment.exceeded === true ||
            assessment.allowed === false ||
            assessment.action === 'block' ||
            assessment.action === 'deny' ||
            (assessment.monthly && assessment.monthly.state === 'exceeded') ||
            dimensionStates.includes('exceeded'))
        );
        if (exhausted) {
          return {
            success: false,
            content: '',
            provider: 'none',
            adapter: 'none',
            profileId: requestContext.profileId,
            familyId: requestContext.familyId || null,
            error: 'Family profile budget exceeded',
            errorType: 'family_budget_exceeded',
            status: 429,
            httpStatus: 429,
            budget: assessment,
            attempts: [],
          };
        }
      } catch (error) {
        const message = String(error && error.message ? error.message : error);
        const locked = /locked|unlock|master key/i.test(message);
        return {
          success: false,
          content: '',
          provider: 'none',
          adapter: 'none',
          profileId: requestContext.profileId,
          familyId: requestContext.familyId || null,
          error: locked ? 'Family vault is locked' : 'Family profile credentials are unavailable',
          errorType: locked ? 'family_vault_locked' : 'family_profile_unavailable',
          attempts: [],
        };
      }
    }
    const result = await require('../familyRequestContext').withRequestContext(requestContext, () =>
      this._generateWithRequestContext(prompt, scopedOptions)
    );
    if (requestContext.profileId && requestContext.familyId) {
      try {
        const usageContext = {
          ...requestContext,
          operationId: requestContext.requestId || requestContext.traceId || requestContext.profileId,
        };
        const event = require('../familyUsageEvent').buildFamilyUsageEvent({
          context: usageContext,
          attemptOrdinal: 1,
          model: result.model || result.provider || scopedOptions.model,
          provider: result.provider,
          adapter: result.adapter,
          keyId: result.keyId || scopedOptions.__familyKeyId,
          usage: result.tokenUsage || result.usage,
          outcome: result.success ? 'success' : 'error',
          httpStatus: result.status || result.httpStatus,
          failureKind: result.errorType || result.error,
          sent: Array.isArray(result.attempts) ? result.attempts.length > 0 : Boolean(result.success),
        });
        const recorder = options._familyUsageRecorder || ((entry) =>
          require('../familyVaultRuntime').getDefaultRuntime().recordUsage(entry)
        );
        recorder(event);
      } catch {
        /* usage accounting must never break the model response */
      }
    }
    return result;
  },

  async _generateWithRequestContext(prompt, options = {}) {
    const requestContext = require('../familyRequestContext').getRequestContext();
    const { scopeKey } = require('./familyCooldownScope');
    const scopedAdapterKey = (key) => scopeKey(key, requestContext);
    const profile = options.profile && typeof options.profile === 'object' ? options.profile : null;
    const familyPolicyOptions = { ...options, profile };
    // Optional cross-machine model routing. A forwarded request carries _meshHop,
    // which keeps the receiving node on its local gateway and prevents loops.
    //
    // The MESH module is required INSIDE the try but its failure is re-thrown
    // (see the `wiring` branch below): a broken require chain is a code defect,
    // not a "peer is down" condition. Reporting it as a transient network status
    // is what let `require('../../routes/modelMesh').getModelMesh is not a
    // function` masquerade as "远端模型节点暂不可用" for an entire release.
    if (!Number(options._meshHop || 0)) {
      try {
        // Resolve the mesh SERVICE (not the routes/ Express router, which only
        // mounts the HTTP surface). `getModelMesh()` is exported by
        // src/services/modelMesh.js. Kept as an explicit require so the module
        // stays lazily loaded on the hot path.
        const meshModule = require('../../services/modelMesh');
        if (typeof meshModule.getModelMesh !== 'function') {
          const err = new Error(
            "model mesh wiring broken: require('../../services/modelMesh').getModelMesh is not a function"
          );
          err.code = 'KHY_MESH_WIRING';
          throw err;
        }
        const remote = await meshModule.getModelMesh().forward(prompt, options);
        if (remote) {
          return remote;
        }
      } catch (error) {
        const isWiring = error && error.code === 'KHY_MESH_WIRING';
        if (isWiring) {
          // A wiring defect must be loud and must NOT be silently swallowed.
          // Emit a distinct, self-describing status so operators can tell it
          // apart from a genuine unreachable peer, then continue locally.
          console.error(`[model-mesh] ${String(error.message || error)}`);
        }
        try {
          options.onChunk?.({
            type: 'status',
            text: isWiring
              ? `模型 mesh 接线异常（非节点故障），已跳过跨机路由并回落本机：${String(error?.message || 'unknown').slice(0, 120)}`
              : `远端模型节点暂不可用，继续本机路由：${String(error?.message || 'unknown').slice(0, 120)}`,
          });
        } catch {
          /* status callback is best effort */
        }
      }
    }
    if (!this._initialized) {
      await this.init();
    }

    // magpie 借鉴接线（门控 KHY_GATEWAY_ROUTING 默认关）：
    // 意图路由先选 target，再路由组选成员，命中时覆盖 preferredAdapter/model。
    // 关时 options 原样，行为与接线前逐字节一致。
    if (process.env.KHY_GATEWAY_ROUTING === '1' && !options._meshHop) {
      try {
        const intentOpts = (options.intentRouting && typeof options.intentRouting === 'object') ? options.intentRouting : null;
        const groupsSpec = (options.routingGroup && typeof options.routingGroup === 'object') ? options.routingGroup : null;
        let target = null;
        if (intentOpts) {
          const router = _intentRoutingMod.createIntentRouter(intentOpts);
          target = router.route(String(prompt || '')).target;
        }
        if (groupsSpec) {
          const group = _routingGroupsMod.createRoutingGroup(groupsSpec);
          const affinity = (this._routingAffinity instanceof Map) ? this._routingAffinity : (this._routingAffinity = new Map());
          const picked = _routingGroupsMod.pickMember(group, { conversationId: options.sessionId || options.conversationId, turn: 0 }, affinity);
          if (picked && picked.member) {
            const member = picked.member;
            if (member.provider) options = { ...options, preferredAdapter: options.preferredAdapter === 'auto' ? member.provider : options.preferredAdapter, apiPoolProvider: member.provider };
            if (member.model) options = { ...options, model: member.model };
            try {
              const insights = _insightsMod.insights || (this._insights || (this._insights = _insightsMod.createInsightsStore()));
              insights.recordDecision({
                conversationId: options.sessionId || options.conversationId,
                chosen: member.id || member.provider,
                affinity: picked.affinity,
                mode: group.mode,
                candidates: (group.members || []).map(m => m.id || m.provider),
              });
            } catch { /* insights never breaks routing */ }
          }
        } else if (target) {
          options = { ...options, model: target };
        }
      } catch {
        /* routing wiring must never break generation; fall through */
      }
    }

    // ── Request deduplication ─────────────────────────────────────────────
    // Image and streaming requests skip dedup entirely. A cached generation is
    // a final non-streaming result; replaying it through the SSE state machines
    // produced an empty response because no onChunk events were emitted.
    const _hasImagesForDedup = Array.isArray(options.images) && options.images.length > 0;
    const _isStreamingForDedup =
      options.stream === true ||
      typeof options.onChunk === 'function' ||
      typeof options.onRawChunk === 'function';
    let dedupFp = null;
    let isNewRequest = true;
    if (!_hasImagesForDedup && !_isStreamingForDedup) {
      dedupFp = this._dedup.fingerprint({
        userId: options.userId || options.sessionId || 'anon',
        model: options.model || 'auto',
        prompt,
        sessionId: options.sessionId,
        ...requestContext,
        // Fallback safety net: if any other path feeds images through here,
        // the digest keeps distinct images on distinct fingerprints.
        images: options.images,
      });
      isNewRequest = await this._dedup.tryAcquire(dedupFp);
      if (!isNewRequest) {
        const cached = await this._dedup.getCached(dedupFp);
        if (
          cached &&
          cached.success === true &&
          typeof cached.content === 'string' &&
          cached.content.trim()
        ) {
          return { ...cached, deduplicated: true };
        }
        // Lock exists but no cached response yet — first request still in flight.
        // Fall through and let this request proceed (the lock holder will store the result).
      }
    }

    const startTime = Date.now();
    const promptSize = String(prompt || '').length;
    const explicitTaskScale = String(options.taskScale || '')
      .trim()
      .toLowerCase();
    const isLargeTask =
      explicitTaskScale === 'large' || (explicitTaskScale !== 'small' && promptSize >= 1200);
    const isSmallTask =
      explicitTaskScale === 'small' ||
      (explicitTaskScale !== 'large' && promptSize > 0 && promptSize <= 220);

    // ── Gateway retry/recovery enhancements (A/B/C) — per-request state ────
    // B: explicit request source classification. Only 'background' | 'internal'
    // are honored; anything else (including unset) falls back to 'foreground'.
    const _rawRequestSource = String(options.requestSource || '')
      .trim()
      .toLowerCase();
    const requestSource =
      _rawRequestSource === 'background' || _rawRequestSource === 'internal'
        ? _rawRequestSource
        : 'foreground';
    // KHY_BG_FAST_FAIL (default on): background-tagged requests fast-fail on
    // overloaded/rate_limit instead of retrying the same adapter / rotating keys.
    const bgFastFailEnabled =
      requestSource === 'background' && _isFlagEnabled('KHY_BG_FAST_FAIL', process.env);
    // A: KHY_CONTEXT_OVERFLOW_AUTO_ADJUST (default on; '0'/'false' disables) —
    // reactive maxTokens shrink when a context_length/413 failure carries
    // parseable token counts. At most one adjustment per request.
    const contextOverflowAutoAdjust = _isFlagEnabled(
      'KHY_CONTEXT_OVERFLOW_AUTO_ADJUST',
      process.env
    );
    let contextOverflowAdjusted = false;
    // 工具线材加固（toolWireFit hard 档）：400/422 且本次带工具时用一次。
    // 存对象而非改写 options.tools —— adapterOptions 每个适配器都从 options 重建，
    // 在构建之后覆盖才是唯一对「这一次重试」生效的位置。
    let toolWireHardened = null;
    // Shrink-priority floor: once a context-overflow shrink lands, no later
    // preflight resolution in the SAME request may raise maxTokens above it
    // (shrink wins over the KHY_MAX_TOKENS_AUTO_RESOLVE preflight). 0 = no shrink yet.
    let _maxTokensShrunkTo = 0;
    // 实际探测：从 context_length 错误中提取真实上下文窗口并缓存。
    // 当 API 返回 "maximum context length is 128000 tokens" 时，128000 就是真实窗口。
    // 缓存后 getModelContextWindow() 立即返回正确值，不再回退 128K 默认。
    const _cacheProbedContextWindow = (modelId, limitTokens) => {
      if (!modelId || !limitTokens || limitTokens <= 0) return;
      try {
        // 错误提取是最可信来源（API 直接返回的真实限制），TTL 24 小时
        if (typeof this._setContextWindowCache === 'function') {
          this._setContextWindowCache(modelId, limitTokens, 24 * 60 * 60 * 1000, 'error-extract');
        } else {
          this._contextWindowCache.set(modelId, limitTokens);
        }
      } catch {
        /* fail-soft */
      }
    };

    // A: try an in-place maxTokens shrink for a context-overflow failure.
    // Returns { adjusted, tokenInfo }; tokenInfo is non-null whenever the error
    // message was parseable (callers attach it to diagnostics on no-space).
    const tryContextOverflowAdjust = (adapterOpts, message, attemptIndex, totalAttempts) => {
      if (!contextOverflowAutoAdjust || contextOverflowAdjusted) {
        return { adjusted: false, tokenInfo: null };
      }
      let tokenInfo = null;
      try {
        tokenInfo = require('../errorClassifier').parseContextOverflowTokens(message);
      } catch {
        tokenInfo = null;
      }
      if (!tokenInfo) {
        return { adjusted: false, tokenInfo: null };
      }
      // promptTokens === 0 是「只解析出上限」的中文报错哨兵（如「模型最大上下文长度为
      // 128000」）。此时 available ≈ 整个窗口，据此收缩会把 max_tokens 砍到接近窗口
      // 上限 —— 那是错的。仍然把 tokenInfo 往外传：调用方只用它 limitTokens 缓存
      // 真实窗口（_cacheProbedContextWindow），那正是这条链路的价值所在。
      if (tokenInfo.promptTokens <= 0) {
        return { adjusted: false, tokenInfo };
      }
      // Safety buffer (default 512 tokens) and minimum completion floor (default 256).
      const buffer = _resolveNumeric('KHY_CONTEXT_SAFETY_BUFFER_TOKENS', process.env);
      const minCompletion = _resolveNumeric('KHY_CONTEXT_MIN_COMPLETION_TOKENS', process.env);
      const available = tokenInfo.limitTokens - tokenInfo.promptTokens - buffer;
      if (available < minCompletion) {
        return { adjusted: false, tokenInfo };
      }
      const prevMax = Number(adapterOpts.maxTokens) || 0;
      const newMax = prevMax > 0 ? Math.min(prevMax, available) : available;
      if (prevMax > 0 && newMax >= prevMax) {
        return { adjusted: false, tokenInfo };
      } // shrink only
      adapterOpts.maxTokens = newMax;
      contextOverflowAdjusted = true; // at most 1 adjustment per request
      _maxTokensShrunkTo = newMax; // shrink-priority: preflight may never re-raise past this
      if (adapterOpts._maxTokensPolicy) {
        adapterOpts._maxTokensPolicy.shrunk = true;
      }
      emitStatus(
        `上下文超长: 已将 max_tokens 从 ${prevMax > 0 ? prevMax : '未设置'} 调整为 ${newMax}，正在重试 ${Math.min(attemptIndex + 2, totalAttempts)}/${totalAttempts}`
      );
      return { adjusted: true, tokenInfo };
    };
    // B: 工具表线材兜底。400/422 的错误体常被上游包成不可读的 provider_error，
    // 无从按关键字归因，只能按「带工具 + 非上下文超限」这一形状加固一次。
    // hard 档：名字上限收到 48、工具数收到 64、schema 描述压到 1024、去掉 default/examples。
    const tryToolWireHeal = (tools) => {
      if (!_isFlagEnabled('KHY_TOOL_WIRE_HEAL', process.env)) return null;
      try {
        const { fitToolDefs } = require('../tool/toolWireFit');
        const fitted = fitToolDefs(tools, { hard: true });
        if (!fitted || !fitted.stats || !fitted.stats.fitted) return null;
        toolWireHardened = fitted;
        return fitted;
      } catch {
        return null;
      }
    };

    // C: KHY_AUTO_CREDENTIAL_REFRESH (default on) — single-flight refresh via
    // the adapter's optional refreshCredential(); at most 1 refresh per adapter
    // per request; failure always falls back to existing pool rotation.
    const autoCredentialRefresh = _isFlagEnabled('KHY_AUTO_CREDENTIAL_REFRESH', process.env);
    const credentialRefreshAttempted = new Set();
    const tryCredentialRefresh = async (adapterEntry, adapterName) => {
      if (!autoCredentialRefresh) {
        return false;
      }
      if (credentialRefreshAttempted.has(adapterEntry.key)) {
        return false;
      }
      if (!adapterEntry.adapter || typeof adapterEntry.adapter.refreshCredential !== 'function') {
        return false;
      }
      credentialRefreshAttempted.add(adapterEntry.key);
      emitStatus(`凭证已失效: 正在自动刷新 ${adapterName} 凭证并重试`);
      try {
        const coordinator = require('./credentialRefreshCoordinator');
        const refreshed = await coordinator.refreshCredential(adapterEntry.key, () =>
          adapterEntry.adapter.refreshCredential()
        );
        if (refreshed && refreshed.ok) {
          // BUG-1 fix: the auth failure recorded just before this call already
          // populated the adapter fast-fail cooldown cache; without clearing it,
          // inspectCachedFastFail() at the loop top would intercept the very
          // retry this refresh enables. Confined to the refresh-success path —
          // failure/off/no-refreshCredential paths remain byte-identical.
          try {
            await this._clearAdapterFailure(scopedAdapterKey(adapterEntry.key));
          } catch {
            /* fail-soft: retry may still hit cooldown */
          }
          emitStatus(`凭证刷新成功: ${adapterName} 正在原通道重试`);
          return true;
        }
        try {
          require('../../utils/logger').warn(
            `[gateway] credential refresh failed for ${adapterEntry.key}: ${(refreshed && refreshed.error) || 'refresh returned falsy'}`
          );
        } catch {
          /* best effort */
        }
      } catch (refreshErr) {
        try {
          require('../../utils/logger').warn(
            `[gateway] credential refresh error for ${adapterEntry.key}: ${refreshErr.message || refreshErr}`
          );
        } catch {
          /* best effort */
        }
      }
      emitStatus(`凭证刷新失败: ${adapterName} 回落账号池轮转`);
      return false;
    };

    // NOTE: exact-value match ('khy'), not a boolean flag — utils/envFlagEnabled does not apply (different semantics).
    const isKhyInteractiveRuntime =
      String(process.env.KHY_RUNTIME_MODE || '')
        .trim()
        .toLowerCase() === 'khy';
    const fastInteractiveRateLimit =
      isKhyInteractiveRuntime &&
      isSmallTask &&
      String(process.env.KHY_GATEWAY_FAST_RATE_LIMIT || 'true').toLowerCase() !== 'false';
    // Normalize images once at the gateway entry — all downstream adapters
    // receive a guaranteed { base64, mimeType, dataUrl, url? }[] shape.
    let hasImageInput = Array.isArray(options.images) && options.images.length > 0;
    // 本回合的媒体封顶事实（供下游 OCR 覆盖率告诫用）。声明在 attempt 循环外、
    // 每次带图时重算 —— 下游 `ocrCoverageNotice` 要的是「用户实际给了几张、
    // 我们留下几张、上限是几」，少一个数它就只能报「第 4 张起被静默丢弃」这种
    // 与实际封顶阈值无关的话。
    let mediaCap = null;
    if (hasImageInput) {
      const { normalizeImages } = require('./adapters/_imageCompat');
      options.images = normalizeImages(options.images);
      // Transcode model-unfriendly formats (HEIC/HEIF/TIFF/BMP/SVG) and
      // oversized images to JPEG via ffmpeg when available — a single chokepoint
      // so every downstream adapter (native + CLI bridge) gets model-safe bytes.
      // Transparent no-op when ffmpeg is absent or a conversion fails.
      try {
        const { transcodeImagesIfNeeded } = require('./adapters/_imageTranscode');
        options.images = await transcodeImagesIfNeeded(options.images);
      } catch {
        /* fail-safe: keep normalized images unchanged */
      }
      // 单请求图片数量上限（mediaBudget 三元组的「数量」维）。超限**不是失败**：
      // 保留前 N 张、丢弃数记进 mediaCap，由既有的 OCR 覆盖率告诫路径告知模型。
      // 门关 / 叶子不可用 → 不封顶，与今日逐字节一致。
      try {
        const mb = require('./mediaBudget');
        const budget = mb.resolve({ env: process.env });
        if (budget.enabled) {
          const capped = mb.capImages(options.images, budget);
          if (capped.capped) {
            mediaCap = { total: capped.total, kept: capped.kept, maxImages: budget.maxImages };
            options.images = capped.images;
            emitStatus(
              `附件图片 ${capped.total} 张超过单次上限 ${budget.maxImages}，已保留前 ${capped.kept} 张` +
                '（超出部分未发送，已在覆盖率告诫中说明）'
            );
          }
        }
      } catch {
        /* media budget unavailable → 不封顶（今日行为） */
      }
      hasImageInput = options.images.length > 0;
    }
    // [DESIGN-ARCH-163] D5 校准话术 S1 观测(先于说明书卡,看的是用户原文):命中修正句式且
    // 本轮不带图 → 只往本地样本台账记一行 JSONL,绝不改写 prompt、绝不阻断链路。
    // 升 S3 前不存在注入路径(KHY_IMAGE_CALIBRATE_HINT=on 也被收敛为只记录)。
    try {
      require('../correctionPhraseService').observeCorrectionPhrase(prompt, options, process.env);
    } catch {
      /* observer never blocks */
    }
    // [DESIGN-ARCH-163] D1/D1.1/D6 附件说明书(图文/多格式双轨):送模型前把附件的信息用文字钉死——
    // 来源/尺寸/场景判定/OCR 转录/正文摘录/待确认项,追加在用户原文之后(用户主诉优先)。
    // 无图但原文含 pdf/docx/md/… 路径时同样出文件卡(D6)。门控 KHY_IMAGE_CONTEXT_CARD / KHY_FILE_CARDS
    // =0 → 逐字节回退。fail-soft:失败保原 prompt,绝不阻断。
    try {
      const cardSvc = require('../imageContextCardService');
      prompt = await cardSvc.attachContextCard(prompt, options, process.env);
    } catch {
      /* keep original prompt */
    }
    const externalAbortSignal = options.abortSignal || null;
    const getAbortReason = () =>
      normalizeAbortReason(externalAbortSignal ? externalAbortSignal.reason : 'aborted');
    const throwIfCancelled = () => throwIfAborted(externalAbortSignal);
    const buildEarlyCancelledResult = (reasonText = getAbortReason()) => ({
      success: false,
      content: `请求已取消: ${reasonText}`,
      provider: 'none',
      adapter: 'none',
      attempts: [],
      errorType: 'cancelled',
      cancelled: true,
    });

    // ── Gateway-level idle watchdog ────────────────────────────────────────
    // Keep env compatibility with GATEWAY_WALL_CLOCK_TIMEOUT_MS, but treat it
    // as an idle timeout budget for the whole delivery chain rather than a hard
    // wall-clock kill. Active requests that keep making progress should survive.
    const gatewayIdleDefaults = { large: 300000, small: 60000, normal: 120000 };
    const gatewayIdleDefault = isLargeTask
      ? gatewayIdleDefaults.large
      : isSmallTask
        ? gatewayIdleDefaults.small
        : gatewayIdleDefaults.normal;
    const gatewayIdleOverride = parseInt(process.env.GATEWAY_WALL_CLOCK_TIMEOUT_MS);
    const gatewayIdleMs =
      Number.isFinite(gatewayIdleOverride) && gatewayIdleOverride > 0
        ? gatewayIdleOverride
        : gatewayIdleDefault;
    const gatewayAbort = createLinkedAbortController(externalAbortSignal);
    // ── Gateway hard wall-clock deadline (_gatewayHardDeadline) ─────────────
    // 与上面的 idle 看门狗正交:idle 计时被重试级联自己的状态输出永久重置 → 永不触发。这道硬死线
    // 基于一次性捕获的 startedAt(与 touch 无关),到点即 abort gatewayAbort,兜住「卡死 9 分钟」。
    // 门控关 → 返 null,逐字节回退今日无硬死线行为。级联总次数封顶同源,兜住 strict 放宽从头重走。
    let _gatewayHardDeadline = null;
    try {
      const { createGatewayDeadline } = require('./_gatewayHardDeadline');
      _gatewayHardDeadline = createGatewayDeadline({
        optionsTimeoutMs: Number(options.hardTimeoutMs || options.timeoutMs) || undefined,
        taskScale: { isLargeTask, isSmallTask },
        env: process.env,
      });
    } catch {
      _gatewayHardDeadline = null;
    }
    let _totalAdapterAttempts = 0;
    let _relaxRestartCount = 0;
    let _gatewayLastActivityAt = Date.now();
    let _gatewayIdleTimer = null;
    let _gatewayIdleWarningEmitted = false;
    const _touchGatewayActivity = () => {
      _gatewayLastActivityAt = Date.now();
      _gatewayIdleWarningEmitted = false;
    };
    const _stopGatewayIdleWatchdog = () => {
      if (_gatewayIdleTimer) {
        clearInterval(_gatewayIdleTimer);
        _gatewayIdleTimer = null;
      }
      gatewayAbort.cleanup();
    };
    const _startGatewayIdleWatchdog = () => {
      const warningMs = Math.max(15000, Math.floor(gatewayIdleMs * 0.5));
      _gatewayIdleTimer = setInterval(() => {
        if (gatewayAbort.signal.aborted) {
          return;
        }
        // 硬死线优先:基于一次性 startedAt,不受 touch 活动重置 → 免疫「状态输出刷新计时」的病根。
        if (_gatewayHardDeadline && _gatewayHardDeadline.exceeded(Date.now())) {
          const hardSec = Math.floor((_gatewayHardDeadline.deadlineMs || 0) / 1000);
          emitActivity(`✗ 网关已达硬超时上限 ${hardSec}s，强制终止本次请求`, true);
          _logGenerateDiagEvent('llm.hard_deadline', {
            deadlineMs: _gatewayHardDeadline.deadlineMs || 0,
            waitedMs: Date.now() - startTime,
          });
          gatewayAbort.abort(`gateway hard timeout (${_gatewayHardDeadline.deadlineMs}ms)`);
          return;
        }
        const idleMs = Date.now() - _gatewayLastActivityAt;
        if (!_gatewayIdleWarningEmitted && idleMs >= warningMs && idleMs < gatewayIdleMs) {
          _gatewayIdleWarningEmitted = true;
          const idleSec = Math.floor(idleMs / 1000);
          emitActivity(`⚠ 网关链路已 ${idleSec}s 无推进，正在等待下一个结果`, true);
        }
        if (idleMs >= gatewayIdleMs) {
          const idleSec = Math.floor(idleMs / 1000);
          emitActivity(`✗ 网关链路已 ${idleSec}s 无推进，终止本次请求`, true);
          _logGenerateDiagEvent('llm.idle_timeout', {
            idleMs,
            thresholdMs: gatewayIdleMs,
            firstChunkSeen: _firstChunkLogged,
            waitedMs: Date.now() - startTime,
          });
          gatewayAbort.abort(`gateway idle timeout (${gatewayIdleMs}ms)`);
        }
      }, 5000);
      _gatewayIdleTimer.unref?.();
    };
    const _statusDedupMs = (() => {
      const defaultMs = isKhyInteractiveRuntime ? 700 : 1500;
      const raw =
        process.env.GATEWAY_STATUS_DEDUP_MS ||
        process.env.KHY_AI_STATUS_DEDUP_MS ||
        String(defaultMs);
      const parsed = Number.parseInt(String(raw).trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 200) {
        return defaultMs;
      }
      return parsed;
    })();
    const _activityPulseMs = (() => {
      const defaultMs = isKhyInteractiveRuntime ? 4000 : 10000;
      const raw =
        process.env.GATEWAY_ACTIVITY_PULSE_MS ||
        process.env.KHY_AI_ACTIVITY_PULSE_MS ||
        String(defaultMs);
      const parsed = Number.parseInt(String(raw).trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 2000) {
        return defaultMs;
      }
      return parsed;
    })();
    let _lastStatusText = '';
    let _lastStatusAt = 0;
    let _lastActivityText = '';
    let _lastActivityAt = 0;
    const originalOnChunk = typeof options.onChunk === 'function' ? options.onChunk : null;
    let languageTracker = null;
    let languageChunkGate = null;
    // P2 diagnostics: log the first real-progress chunk once per request so a
    // "headers arrived but zero chunks" hang is measurable (requestId + latency).
    let _firstChunkLogged = false;
    // Total visible text length already forwarded to the caller's onChunk since
    // the last stream reset. Used to decide whether a language-recovery retry
    // must first retract the already-streamed draft via a {type:'reset'} frame
    // (responseDebounce protocol) — otherwise append-only consumers render the
    // retry as a second full answer (duplicate-output bug).
    let _forwardedVisibleTextLen = 0;
    // Closure-level flag: once languageChunkGate detects mismatch and aborts,
    // block ALL subsequent chunks from reaching originalOnChunk even if they
    // arrive before the abort signal fully propagates through the SSE pipeline.
    let _attemptAborted = false;
    const _logGenerateDiagEvent = (event, data = {}) => {
      if (!_traceAudit) {
        return;
      }
      try {
        _traceAudit.logEvent(
          event,
          { requestId: options.requestId, ...data },
          {
            sessionId: options.sessionId || null,
            traceId: options._diagTraceId || null,
            requestId: options.requestId || null,
            source: 'ai-gateway',
            visibility: 'internal',
          }
        );
      } catch {
        /* non-critical */
      }
    };
    const forwardGatewayChunk = (chunk, isRealProgress = true) => {
      if (gatewayAbort.signal.aborted) {
        return;
      }
      if (_attemptAborted) {
        return;
      }
      if (!chunk) {
        return;
      }
      if (!_firstChunkLogged && isRealProgress) {
        _firstChunkLogged = true;
        _logGenerateDiagEvent('llm.first_chunk', {
          chunkType: String(chunk.type || 'unknown'),
          elapsedMs: Date.now() - startTime,
        });
      }
      // 单一 idle 重置 choke-point:仅「真实推进」(适配器 token / assistant 内容)重置 idle;
      // 网关自造心跳(status/activity 脉冲/预警)以 isRealProgress=false 传入,门开时不再续命。
      // 默认 true → options.onChunk 收到的真实适配器 chunk 逐字节保持「重置 idle」行为。
      if (_shouldResetIdleForProgress(isRealProgress)) {
        _touchGatewayActivity();
        // 真实模型 chunk(thinking/text)顺延硬死线:硬死线原本是一次性 startedAt 墙钟,
        // 会把「仍在正常输出 thinking 的健康长流」在 180s(small)/300s(normal) 处掐死
        // (会话 c919b164 实测:thinking chunk 正常到达,180s 处报 gateway hard timeout)。
        // 状态/心跳脉冲(isRealProgress=false)不顺延——「重试级联自己吐状态续命」的病根
        // 兜底不变;extend 内部受 startedAt+HARD_TIMEOUT_MAX 绝对封顶,总墙钟永远有上限。
        try {
          if (_gatewayHardDeadline) _gatewayHardDeadline.extend(Date.now());
        } catch {
          /* fail-soft: 顺延失败不影响交付 */
        }
      }
      if (languageTracker) {
        try {
          languageTracker.captureChunk(chunk);
        } catch {
          /* best effort */
        }
      }
      if (languageChunkGate) {
        try {
          const decision = languageChunkGate.handleChunk(chunk);
          if (decision && decision.forward === false) {
            // Keep the gate object alive until the attempt's finally block reads
            // mismatchInfo. _attemptAborted already suppresses all later chunks.
            _attemptAborted = true;
            return;
          }
        } catch {
          /* best effort */
        }
      }
      if (!originalOnChunk) {
        return;
      }
      if (chunk.type === 'text' && chunk.text) {
        _forwardedVisibleTextLen += String(chunk.text).length;
      }
      try {
        originalOnChunk(chunk);
      } catch {
        /* best effort */
      }
    };
    // Retract the already-streamed draft BEFORE a cross-adapter cascade switch
    // (pool exhausted / language-mismatch fall-through). When an adapter streamed
    // visible text and the gateway then cascades to the next adapter, append-only
    // consumers would render the next adapter's answer as a second block
    // (duplicate-output bug). Mirrors beginLanguageRecoveryRetry's reset emission
    // and reuses the same responseDebounce reset-chunk protocol. Fail-soft: reset
    // emission must never block the fallback switch. Idempotent via the
    // _forwardedVisibleTextLen>0 guard — a reset already sent by language recovery
    // zeroes the counter, so no second frame is emitted for the same draft.
    const emitAdapterFallbackReset = () => {
      if (_forwardedVisibleTextLen > 0) {
        try {
          forwardGatewayChunk(
            require('../domain/query/query/responseDebounce').buildResetChunk('adapter-fallback-retry'),
            false
          );
        } catch {
          /* best effort */
        }
        _forwardedVisibleTextLen = 0;
      }
    };
    const emitStatus = (text, phase) => {
      if (gatewayAbort.signal.aborted) {
        return;
      }
      try {
        if (originalOnChunk && text) {
          const normalized = String(text).replace(/\s+/g, ' ').trim();
          if (!normalized) {
            return;
          }
          const now = Date.now();
          if (normalized === _lastStatusText && now - _lastStatusAt < _statusDedupMs) {
            return;
          }
          _lastStatusText = normalized;
          _lastStatusAt = now;
          // status = 网关自造心跳,非真实推进 → 门开时不重置 idle(交由 funnel 按门控判定)。
          // phase（v2，可选）：视觉代理等结构化阶段标记，TUI 回合阶段链消费；
          // 不传时逐字节保持旧 chunk 形状。
          forwardGatewayChunk(
            phase ? { type: 'status', text: normalized, phase } : { type: 'status', text: normalized },
            false
          );
        }
      } catch {
        /* best effort */
      }
    };
    const emitActivity = (text, force = false) => {
      if (gatewayAbort.signal.aborted) {
        return;
      }
      try {
        if (!originalOnChunk || !text) {
          return;
        }
        const normalized = String(text).replace(/\s+/g, ' ').trim();
        if (!normalized) {
          return;
        }
        const now = Date.now();
        if (
          !force &&
          normalized === _lastActivityText &&
          now - _lastActivityAt < _activityPulseMs
        ) {
          return;
        }
        _lastActivityText = normalized;
        _lastActivityAt = now;
        // activity(脉冲计时「已耗时 Xs」/ idle 预警)= 网关自造心跳,非真实推进 →
        // 门开时不重置 idle,否则看门狗会被自身脉冲永久续命(root cause D 病根)。
        forwardGatewayChunk({ type: 'status', text: normalized }, false);
      } catch {
        /* best effort */
      }
    };
    const emitAssistantMessage = (content) => {
      if (gatewayAbort.signal.aborted) {
        return;
      }
      try {
        if (!originalOnChunk || !content) {
          return;
        }
        const normalized = String(content).trim();
        if (!normalized) {
          return;
        }
        // assistant_message = 真正的模型内容 → 真实推进,重置 idle(isRealProgress 默认 true)。
        forwardGatewayChunk({ type: 'assistant_message', content: normalized });
      } catch {
        /* best effort */
      }
    };
    const startAdapterPulse = (adapterName, onPulse = null) => {
      const startedAt = Date.now();
      let pulseTimer = null;
      const tick = () => {
        const elapsedSec = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
        if (typeof onPulse === 'function') {
          try {
            onPulse();
          } catch {
            /* best effort */
          }
        }
        emitActivity(`${adapterName} 正在生成响应（已耗时 ${elapsedSec}s）`);
      };
      pulseTimer = setInterval(tick, _activityPulseMs);
      pulseTimer.unref?.();
      return () => {
        if (pulseTimer) {
          clearInterval(pulseTimer);
          pulseTimer = null;
        }
      };
    };
    const createAdapterIdleTimeout = (adapterKey, timeoutMs, attemptAbort) => {
      const resolvedTimeoutMs = Math.max(1000, _parseMs(timeoutMs, 60000, 1000));
      // Stale 分级检测（借鉴 Hermes Agent stale-call 检测器）
      // warning 阈值 = 超时的 50%，critical 阈值 = 超时的 100%
      const staleWarningMs = Math.max(15000, Math.floor(resolvedTimeoutMs * 0.5));
      const staleCriticalMs = resolvedTimeoutMs;
      let lastActivityAt = Date.now();
      let stopped = false;
      let timer = null;
      let staleWarningEmitted = false;
      const reason = `adapter ${adapterKey} idle timeout (${resolvedTimeoutMs}ms)`;
      const timeoutPromise = new Promise((_, reject) => {
        timer = setInterval(() => {
          if (stopped) {
            return;
          }
          const idleMs = Date.now() - lastActivityAt;

          // Stale warning: 闲置超过 50% 阈值但未到 critical
          if (!staleWarningEmitted && idleMs >= staleWarningMs && idleMs < staleCriticalMs) {
            staleWarningEmitted = true;
            const idleSec = Math.floor(idleMs / 1000);
            emitActivity(`⚠ ${adapterKey} 已 ${idleSec}s 无响应，可能 stale`, true);
          }

          // Critical: 闲置超过完整阈值 → abort + failover
          if (idleMs >= staleCriticalMs) {
            stopped = true;
            if (timer) {
              clearInterval(timer);
              timer = null;
            }
            const idleSec = Math.floor(idleMs / 1000);
            emitActivity(`✗ ${adapterKey} stale ${idleSec}s — 中断并尝试故障转移`, true);
            try {
              attemptAbort.abort(reason);
            } catch {
              /* best effort */
            }
            reject(new Error(reason));
          }
        }, 5000); // 5s 检查间隔（比 1s 更高效，stale 检测不需要秒级精度）
        timer.unref?.();
      });
      return {
        timeoutPromise,
        touch: () => {
          if (!stopped) {
            lastActivityAt = Date.now();
            staleWarningEmitted = false; // 收到活动后重置 warning 状态
          }
        },
        stop: () => {
          stopped = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
        },
      };
    };
    _startGatewayIdleWatchdog();
    if (externalAbortSignal && externalAbortSignal.aborted) {
      if (_modelSwitch) {
        _modelSwitch.generationCompleted();
      }
      _stopGatewayIdleWatchdog();
      return buildEarlyCancelledResult(getAbortReason());
    }

    // Live model switching: apply the active model only when the caller did not
    // pin one. Web/desktop send the selected {preferredAdapter, preferredModel}
    // on every request; the CLI passes the persisted pair. The live override is
    // process-wide, so an auto-escalation or an earlier /model pick would
    // otherwise replace the newly selected model with one that belongs to
    // another channel (model_not_found) — the "selection jumps to an
    // unavailable model" report.
    const _pinnedModel = String(options.preferredModel || '').trim();
    const _pinnedAdapter = String(options.preferredAdapter || '')
      .trim()
      .toLowerCase();
    // Auto 是「让我来选」而不是「沿用上次的模型」：偏好是 auto 时，上一次 /model 或自动升档
    // 留下的 live-switch 模型必须忽略——否则它会盖过本次 auto 选出的渠道默认模型，
    // 表现为把别的渠道的模型名发到当前渠道（实测 api/step-5-preview 反复 model 不可用）。
    // env 的 auto 哨兵也纳入判定：CLI 某路径只透传 preferredAdapter 缺省值。
    // 读 options.env 优先(调用方可逐请求注入)，否则同一请求会读到两套配置。
    const _envPreferredAdapter = String(
      ((options && options.env) || process.env).GATEWAY_PREFERRED_ADAPTER || ''
    )
      .trim()
      .toLowerCase();
    const _autoIntent =
      _pinnedAdapter === 'auto' ||
      _pinnedModel.toLowerCase() === 'auto' ||
      (!_pinnedAdapter && _envPreferredAdapter === 'auto');
    const _hasPinnedSelection =
      (!!_pinnedModel && _pinnedModel.toLowerCase() !== 'auto') ||
      (!!_pinnedAdapter && _pinnedAdapter !== 'auto');
    if (_modelSwitch && !options.model && !_hasPinnedSelection && !_autoIntent) {
      const activeModel = _modelSwitch.getActiveModel();
      if (activeModel && activeModel !== 'auto') {
        options.model = activeModel;
      }
    }
    if (_modelSwitch) {
      _modelSwitch.generationStarted();
    }

    // Diagnostic trace context
    options._diagTraceId = options._diagTraceId || genDiagTraceId();
    options.requestId =
      String(options.requestId || options._diagTraceId || '').trim() || options._diagTraceId;
    options.onChunk = forwardGatewayChunk;
    if (_traceAudit) {
      try {
        if (options.sessionId) {
          _traceAudit.attachTrace(options._diagTraceId, options.sessionId);
        }
        _traceAudit.logEvent(
          'llm.request',
          {
            requestId: options.requestId,
            requestedModel: options.model || 'auto',
            preferredAdapter: options.preferredAdapter || options.adapter || 'auto',
            promptPreview: String(prompt || '').slice(0, 200),
            hasTools: Array.isArray(options.tools) && options.tools.length > 0,
            messagesCount: Array.isArray(options.messages) ? options.messages.length : 0,
            strictPreferred: options.strictPreferred !== false,
          },
          {
            sessionId: options.sessionId || null,
            traceId: options._diagTraceId,
            requestId: options.requestId,
            source: 'ai-gateway',
            visibility: 'internal',
          }
        );
      } catch {
        /* non-critical */
      }
    }
    diagnostics.emitModelRequest(
      options.model || 'auto',
      options.adapter || 'auto',
      null, // token estimate not available here
      { traceId: options._diagTraceId, requestId: options.requestId }
    );

    // AI Monitor: start trace
    const monitor = require('../aiMonitor');
    const traceId = monitor.startTrace({
      prompt,
      model: options.model,
      adapter: options.adapter,
      options,
    });
    let traceClosed = false;
    let generationCompleted = false;
    const endTraceOnce = (response, meta = {}) => {
      if (traceClosed) {
        return;
      }
      traceClosed = true;
      monitor.endTrace(traceId, response || null, meta || {});
    };
    const completeGenerationOnce = () => {
      if (generationCompleted) {
        return;
      }
      generationCompleted = true;
      if (_modelSwitch) {
        _modelSwitch.generationCompleted();
      }
    };
    // ── Refusal auto-recovery seam ────────────────────────────────────────
    // Shared by every model-success return point (pooled + non-pooled). When a
    // model wrongly refuses a legitimate request with a canned refusal, rescue
    // it by decomposing + re-executing via recursive this.generate(). Mutates
    // `result` in place with ADDITIVE fields only. Fail-soft: any error (or the
    // KHY_REFUSAL_RECOVERY gate being off) leaves `result` byte-for-byte
    // unchanged. Only the pure-chat path (no tools, no toolUseBlocks) qualifies;
    // the injected `_refusalDecomposeDepth:1` on sub-calls guards recursion.
    const maybeRecoverFromRefusal = async (result) => {
      if (
        !result ||
        result.success !== true ||
        options._refusalDecomposeDepth ||
        (options.tools && options.tools.length > 0) ||
        result.toolUseBlocks
      ) {
        return result;
      }
      try {
        const rr = require('./refusalRecovery');
        if (!rr.isEnabled(process.env)) {
          return result;
        }
        // FIX 2 — 每请求链恢复次数上限:消费 KHY_REFUSAL_RECOVERY_MAX_RETRIES。
        // count>=maxRetries 即短路(原样返回 result);子调用携带 count+1。
        // 与 _refusalDecomposeDepth 递归护栏相互独立,互不影响。
        const maxRetries = rr._resolveMaxRetries(process.env);
        const recoveryCount = Number(options._refusalRecoveryCount) || 0;
        if (recoveryCount >= maxRetries) {
          return result;
        }
        const _mit = require('../modelIdentityTruth');
        const userText = _mit.pickUserText(prompt, options);
        if (!rr.detectFalseRefusal(result.content, userText, process.env).detected) {
          return result;
        }
        const streamActive = typeof originalOnChunk === 'function';
        const recovered = await rr.recover({
          originalPrompt: prompt,
          options,
          emitStatus,
          generate: (p, o) =>
            this.generate(p, {
              ...o,
              _refusalDecomposeDepth: 1,
              _refusalRecoveryCount: recoveryCount + 1,
            }),
          // Part 4 — streaming: forward each sub-step chunk live (step prefix is
          // carried by the emitStatus '第 i/N 步' lines) and retract the already
          // streamed refusal draft with a reset frame before re-streaming.
          forwardChunk: streamActive
            ? (chunk) => {
                try {
                  forwardGatewayChunk(chunk, true);
                } catch {
                  /* best effort */
                }
              }
            : null,
          emitReset: streamActive
            ? () => {
                try {
                  forwardGatewayChunk(
                    require('../domain/query/query/responseDebounce').buildResetChunk('refusal-recovery'),
                    false
                  );
                } catch {
                  /* best effort */
                }
              }
            : null,
        });
        if (recovered && recovered.content) {
          result.content = recovered.content;
          result.refusalRecovered = true; // 附加元数据,老消费方忽略
          result.refusalRecoverySteps = recovered.stepCount;
          result.tokenUsage = rr.mergeTokenUsage(result.tokenUsage, recovered.tokenUsage);
        }
      } catch (e) {
        try {
          emitStatus(`误拒恢复跳过 (fail-soft): ${e && e.message}`);
        } catch {
          /* best effort */
        }
        // fail-soft: 任何异常都保留原始响应逐字节不变
      }
      return result;
    };
    let _ucbPick = null;
    const finishResult = (result, { response = null, error = null } = {}) => {
      _stopGatewayIdleWatchdog();
      languageChunkGate = null;
      // 路由事实快照(单一真源,2026-09-17「页脚 agnes / 报错 windsurf」事故的根治)。
      // 全部出口(成功+20 余处失败 return)都汇聚于 finishResult,故此处是唯一不需要
      // 逐点埋线的挂载点。只在成功/失败对象上**追加** routeFact 字段,既有
      // attempts / actualAdapter / errorType 语义逐字节不变(大量测试依赖它们)。
      // fail-soft:构造异常绝不改变 result 本身。
      if (result && typeof result === 'object') {
        try {
          const _routeFact = require('./routeFact');
          // strict 硬钉导致首选通道不可用时,结果里会带 errorType:'unavailable'
          // 且首选通道从未被真正尝试成功——据此标注 pinnedUnavailable,让页脚能把
          // 「意图 ≠ 实际」这件事显性化,而不是静默显示成两个不相干的通道名。
          const _pinnedUnavailable =
            _routeFact.isPinnedAdapter(process.env.GATEWAY_PREFERRED_ADAPTER) &&
            !result.success &&
            String(result.errorType || '').toLowerCase() === 'unavailable';
          result.routeFact = _routeFact.buildRouteFact(result, {
            env: process.env,
            pinnedUnavailable: _pinnedUnavailable,
            bandit: _ucbPick,
          });
        } catch {
          /* 诊断字段是best-effort,绝不影响请求成败 */
        }
        if (result.success === false) {
          try {
            if (!result.backendAvailability) {
              const { summarizeBackendAvailability } = require('./gatewayBackendAvailability');
              result.backendAvailability = summarizeBackendAvailability({
                adapters: this._adapters || [],
                getRecentFastFail: (k) =>
                  typeof this._getRecentFastFail === 'function' ? this._getRecentFastFail(k) : null,
                attempts: result.attempts,
              });
            }
            if (!result.taskErrorClass) {
              if (
                result.cancelled === true &&
                String(result.errorType || '').toLowerCase() === 'cancelled'
              ) {
                const _reason = String(result.abortReason || error || '');
                const _t = /timeout|timed?\s*out|idle[\s_-]*timeout/i.test(_reason);
                result.taskErrorClass = _t ? 'client_timeout' : 'user_cancelled';
                result.taskErrorRetryable = _t;
                result.taskErrorMessage = _t ? '请求超时' : '已取消（用户中断）';
              } else {
                const { classifyFailureResult } = require('./taskErrorClassifier');
                const _tc = classifyFailureResult(result, {
                  abortReason: result.abortReason || error || '',
                });
                result.taskErrorClass = _tc.code;
                result.taskErrorRetryable = _tc.retryable;
                result.taskErrorMessage = _tc.message;
              }
            }
          } catch {
            /* 分类字段是增益,绝不改变失败结果 */
          }
        }
      }
      const durationMs = Date.now() - startTime;
      const languageConsistency = languageTracker ? languageTracker.finalize(result) : null;
      if (_traceAudit) {
        try {
          _traceAudit.logEvent(
            'llm.response',
            {
              requestId: options.requestId,
              success: !!result?.success,
              model: result?.model || response?.model || options.model || 'unknown',
              provider: result?.provider || response?.provider || 'unknown',
              adapter:
                result?.adapter || result?.actualAdapter || options?.preferredAdapter || null,
              errorType: result?.errorType || null,
              error: result?.error || error || null,
              contentPreview: result?.content || response?.content || null,
              attempts: Array.isArray(result?.attempts) ? result.attempts : [],
              tokenUsage: result?.tokenUsage || response?.tokens || null,
              durationMs,
              languageConsistency,
            },
            {
              sessionId: options.sessionId || null,
              traceId: options._diagTraceId || null,
              requestId: options.requestId || null,
              source: 'ai-gateway',
              visibility: 'internal',
            }
          );
        } catch {
          /* non-critical */
        }
      }
      if (response) {
        endTraceOnce(response, { tokens: response.tokens || response.tokenUsage || null });
      } else if (error) {
        endTraceOnce(null, { error });
      } else {
        endTraceOnce(null, { error: 'Gateway finished without response' });
      }
      completeGenerationOnce();
      // Cache model context window on successful response
      if (result && result.success) {
        const usedModel = result.model || response?.model || options.model;
        if (usedModel && !this._contextWindowCache.has(usedModel)) {
          this._resolveContextWindowAsync(usedModel);
        }
        // 被动学习(仅正向晋升):真实回复带 native tool_calls 即确证该模型支持原生工具,
        // 写入实测缓存(toolCapabilityStore),供决策层 measured 入参覆盖按名字的启发。
        // 零额外成本、绝不抛;只晋升不降级(纯文本回复不代表不支持,降级只靠主动探测)。
        try {
          const _tub = result.toolUseBlocks;
          if (usedModel && Array.isArray(_tub) && _tub.length > 0) {
            require('./toolCapabilityStore').recordVerdict(usedModel, 'native', {
              source: 'passive',
              // 来源(P4):native 是正面证据、全局共享,这个字段**不参与**判定 —— 记它只为
              // 可观测(probe-tools list 能看出这条确证是从哪条适配器观察到的)。
              adapter: result.actualAdapter || result.adapter || null,
            });
          }
        } catch {
          /* passive learning is best-effort */
        }
        // Persist the last VERIFIED (model, adapter) pair so the next startup
        // prefers a channel proven to complete a generation over the blind
        // first-available default (see lastVerifiedModelStore). Fail-soft.
        //
        // [DESIGN-ARCH-228] 记**真正应答的那个模型**，不是 `result.model`。
        // `result.model` 是 `requestedModel || provider.model`（multiFreeService:1266），
        // 即「请求的那一个」；而 `result.actualAdapter` 是「应答的通道」。池级级联换过池时
        // 这两半来自不同的池——实测存下来的是 {step-5-preview, api}，而 step-5-preview
        // 在那个池上 400。下次启动 `_getLastVerifiedActiveAdapter()` 只校验 adapter 可用、
        // 不校验 model，就照这个从未工作过的组合启动 ⇒ 「成功全靠猜」。
        // 成功 attempt 上带的 model 才是事实（multiFreeService 在成功分支已留）。
        try {
          const _answered = (Array.isArray(result.attempts) ? result.attempts : []).find(
            (a) => a && a.success === true && a.model
          );
          require('./lastVerifiedModelStore').recordLastVerifiedModel({
            model: (_answered && _answered.model) || usedModel || null,
            adapter: result.actualAdapter || result.adapter || null,
          });
        } catch {
          /* best-effort persistence — never affects the result */
        }
      }
      // Cache only complete text answers. Empty successes and tool-only results
      // cannot be replayed safely through every inbound protocol.
      const _cacheableText =
        result &&
        result.success === true &&
        typeof result.content === 'string' &&
        result.content.trim().length > 0 &&
        !(Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0);
      if (_cacheableText && isNewRequest && dedupFp) {
        this._dedup
          .storeResponse(dedupFp, {
            success: result.success,
            content: result.content,
            thinking: result.thinking || null,
            ...require('./adapters/_reasoningExtract').reasoningResultFields(result),
            provider: result.provider,
            adapter: result.adapter,
          })
          .catch(() => {});
      }
      // 确定性失败解释器:对有唯一确定答案的失败(模型能力错配/模型不存在/404)
      // 前置一段「诊断(确定性)」,直接给出确定原因与纠正动作,而非让模型「猜」。
      // 无法确定→不改动;门控 KHY_FAILURE_EXPLAINER(默认开)。fail-soft:绝不让
      // 解释器自身异常打断失败返回路径。
      if (result && result.success === false) {
        try {
          // [T-056] 取「最后一条真实失败」的归因三件套(模型串/池/端点)——诊断要点名
          // 具体是哪个池/端点的哪个模型撞了 404,而不是拿请求侧的模型串说「该通道」
          // (用户实测:请求串是三段式路由 id,照着它查完全被引偏,裸名直探 200)。
          // attempts 老形态不带这些字段 → 全部回落 undefined,诊断文案逐字节回退今日。
          const _failedAttempts = Array.isArray(result.attempts)
            ? result.attempts.filter((a) => a && a.success === false && !a.virtualSkip)
            : [];
          const _lastFailed = _failedAttempts[_failedAttempts.length - 1] || null;
          const _diagModel =
            (_lastFailed && String(_lastFailed.model || '').trim()) ||
            result.model ||
            options.model ||
            '';
          const _diagPool = _lastFailed ? String(_lastFailed.poolProvider || '').trim() : '';
          const _diagEndpoint = _lastFailed ? String(_lastFailed.endpoint || '').trim() : '';
          // 「可换」候选判据单一真源:信封与路由共用 cliFailureEnvelope.poolModelSuggestions
          // (enumerateUsableApiPools + 同一个 _defaultModelForApiPoolProvider 解析器)。
          let _diagAlternatives = [];
          try {
            const _env = require('./cliFailureEnvelope');
            if (typeof _env.poolModelSuggestions === 'function') {
              _diagAlternatives = _env.poolModelSuggestions({
                excludePool: _diagPool,
                defaultModelFor: _defaultModelForApiPoolProvider,
              });
            }
          } catch {
            /* 信封叶不可用 → 无可换行(降级不编造) */
          }
          const explanation = failureExplainer.buildFailureExplanation({
            model: _diagModel,
            attempts: Array.isArray(result.attempts) ? result.attempts : [],
            hasImage: hasImageInput,
            env: process.env,
            pool: _diagPool,
            endpoint: _diagEndpoint,
            alternatives: _diagAlternatives,
          });
          if (explanation && !/诊断（确定性）/.test(String(result.content || ''))) {
            const body = String(result.content || '').trim();
            result.content = body ? `${explanation}\n\n${body}` : explanation;
          }
        } catch {
          /* fail-soft */
        }
      }
      // 大方承认未知/不支持格式的附件:本次带附件、失败属「载荷级」(上游读不了该附件
      // 内容)、且未被图像 OCR 救回(_ocrFallbackApplied 为假)时,前置一段诚实的「我读
      // 不了这种格式 + 确定性解决方案」。绝不静默 400、绝不伪造文件内容。判据与文案同源
      // 于纯叶子 attachmentFailurePolicy(门控 KHY_ATTACHMENT_FAILURE_POLICY 关→null→不
      // 改动)。与上面的失败解释器并列、各自去重(UNREADABLE_MARKER)。fail-soft。
      if (result && result.success === false && !options._ocrFallbackApplied) {
        try {
          const afp = require('./attachmentFailurePolicy');
          const hasDocs = Array.isArray(options.documents) && options.documents.length > 0;
          if (
            (hasImageInput || hasDocs) &&
            afp.isPayloadScopedFailure({
              hasAttachment: true,
              errorType: result.errorType,
              error: result.error,
              statusCode: result.statusCode,
            })
          ) {
            const kinds = [];
            if (hasImageInput) {
              kinds.push('image');
            }
            if (hasDocs) {
              kinds.push('document');
            }
            const exts = [];
            const _collectExts = (arr) => {
              for (const it of Array.isArray(arr) ? arr : []) {
                const nm =
                  it && (it.filename || it.name || it.path || it.mimeType || it.mime || it.type);
                const m = String(nm || '').match(/\.([a-z0-9]{1,8})(?:$|[?#])/i);
                if (m) {
                  exts.push(m[1]);
                }
              }
            };
            _collectExts(options.documents);
            _collectExts(options.images);
            const notice = afp.buildUnreadableAttachmentMessage({ kinds, exts });
            if (notice && !String(result.content || '').includes(afp.UNREADABLE_MARKER)) {
              const body = String(result.content || '').trim();
              result.content = body ? `${notice}\n\n${body}` : notice;
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 网络中断不吞掉已识别的图片文字:prep 期非视觉模型已用本地 OCR 把图片文字提取到
      // _ocrFallbackText、塞进 prompt,但随后调远端模型作答时若遇网络/超时失败,原先只回
      // 「网络连接出现问题」——离线明明已识别的文字白丢了。这里在网络/超时失败时把已识别
      // 文字作为诚实降级内容前置,做到「有无视觉模型、甚至断网都能给出图片文字」。判据与
      // 文案同源于纯叶子 imageOcrFallbackPolicy(门控 KHY_OCR_TEXT_ON_NETFAIL 关→null→不
      // 改动)。OCR_NETFAIL_MARKER 去重。fail-soft。
      if (
        result &&
        result.success === false &&
        options._ocrFallbackApplied &&
        options._ocrFallbackText
      ) {
        try {
          const _iofp = require('./imageOcrFallbackPolicy');
          if (
            _iofp.shouldApplyOcrTextOnNetFail({
              ocrApplied: true,
              errorType: result.errorType,
              hasText: !!options._ocrFallbackText,
              env: process.env,
            })
          ) {
            const note = _iofp.buildOcrTextOnNetFailNote({
              text: options._ocrFallbackText,
              env: process.env,
            });
            if (note && !String(result.content || '').includes(_iofp.OCR_NETFAIL_MARKER)) {
              const body = String(result.content || '').trim();
              result.content = body ? `${note}\n\n${body}` : note;
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 不轻信模型自报(KHY_ANSWER_VERIFIER 默认开):纯聊天答复无工具上下文,只做算式
      // 真值复核(actions:false,此处无 toolCallLog)。防幻觉两叶(T-016~019/022)的
      // findings 由 _mergeAntiHallucinationNote 并入同一条 VERIFY_MARKER 注记(单锚,
      // 不双开同头注记段)。APPEND + VERIFY_MARKER 去重;各门控关→对应段为空,全关→
      // result.content 逐字节不变。fail-soft。(agentic 答复的复核在 toolUseLoop 收尾处。)
      // T-021 复核拦截化:硬确定性失败(数学散文代入不成立 / groundTruth 算式与
      // deterministicFacts 单位换算矛盾 / factualClaimChecker DEFINITE 档)时,警告块
      // 由 answerVerifier.buildInterceptWarning 产出并**前置到正文最前**(用户第一眼
      // 即见警告),末尾注记原样保留作审计痕迹(只前置、不改写正文)。门控
      // KHY_VERIFY_INTERCEPT 默认开;关 → _warn 为 null → 本块逐字节回退上方今日
      // APPEND 行为。软信号(confidenceSpotCheck)不升级,仍只进末尾注记。
      if (result && result.success === true) {
        try {
          const _av = require('../answerVerifier');
          if (!String(result.content || '').includes(_av.VERIFY_MARKER)) {
            const _vd = _av.isEnabled(process.env)
              ? _av.verifyAnswer({ answer: result.content, actions: false, env: process.env })
              : null;
            const _merged = _mergeAntiHallucinationNote(
              _av,
              _vd && _vd.note,
              result.content,
              null,
              process.env
            );
            const _note = _merged && _merged.note;
            const _warn = _av.buildInterceptWarning({
              answer: result.content,
              arithmetic: _vd && _vd.arithmetic,
              math: _vd && _vd.math,
              factualDefinite: _merged && _merged.definite,
              env: process.env,
            });
            if (_warn) {
              result.content = `${_warn}\n\n${String(result.content || '')}${_note || ''}`;
            } else if (_note) {
              result.content = `${String(result.content || '')}${_note}`;
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 模型身份不可伪装(B 层, goal 2026-07-04):用户这句在问身份(你是什么模型/谁做的/供应
      // 商是谁),且模型答复伪装(自称冲突厂商)或隐瞒(避谈真实来源)时,用网关**实际路由**的
      // adapter/model 追加一段确定性真值脚注。真值(渠道+模型)全缺 → 降级不追加(零编造)。
      // IDENTITY_MARKER 去重。门控 KHY_MODEL_IDENTITY_TRUTH 关 → buildTruthFooter 返 null →
      // result.content 逐字节不变。fail-soft:绝不因此打断返回路径。
      if (result && result.success === true) {
        try {
          const _mit = require('../modelIdentityTruth');
          if (
            _mit.isEnabled(process.env) &&
            !String(result.content || '').includes(_mit.IDENTITY_MARKER)
          ) {
            const _userText = _mit.pickUserText(prompt, options);
            if (_mit.isIdentityQuestion(_userText)) {
              const _truth = _mit.resolveTruth({
                adapter: result.adapter || result.actualAdapter || options.preferredAdapter,
                provider: result.provider,
                model: result.model,
                requestedModel: options.model,
              });
              const _verdict = _mit.detectDisguise(result.content, _truth);
              if (_verdict && _verdict.disguised) {
                const _footer = _mit.buildTruthFooter(_truth, {
                  locale: _mit.pickLocale(_userText),
                  env: process.env,
                });
                if (_footer) {
                  result.content = `${String(result.content || '')}${_footer}`;
                }
              }
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 缓存命中率如实上报(B 层, goal 2026-07-04, 截图):用户这句在问缓存命中率(你的命中率
      // 是多少 / ai 模型的命中率),且模型答复搪塞(不确定 / 没有监控工具 / 取决于…)或通篇没给
      // 真实数字时,用网关**实际遥测**追加确定性真值脚注——本轮 usage 的即时命中率 + cacheEconomyStore
      // 各渠道累计命中率。无任何遥测 → 降级不追加(零编造)。METRICS_MARKER 去重。门控
      // KHY_CACHE_METRICS_TRUTH 关 → buildMetricsFooter 返 null → result.content 逐字节不变。fail-soft。
      if (result && result.success === true) {
        try {
          const _cmt = require('../cacheMetricsTruth');
          if (
            _cmt.isEnabled(process.env) &&
            !String(result.content || '').includes(_cmt.METRICS_MARKER)
          ) {
            const _userText = _cmt.pickUserText(prompt, options);
            if (_cmt.isCacheMetricsQuestion(_userText)) {
              let _report = null;
              try {
                _report = require('./cacheEconomyStore').getReport();
              } catch {
                /* 探针不可用 → 只用本轮 usage */
              }
              const _metrics = _cmt.resolveMetrics({
                turnUsage: result.tokenUsage,
                report: _report,
                activeAdapter: result.adapter || result.actualAdapter || options.preferredAdapter,
              });
              const _verdict = _cmt.detectDeflection(result.content, _metrics);
              if (_verdict && _verdict.deflected) {
                const _footer = _cmt.buildMetricsFooter(_metrics, {
                  locale: _cmt.pickLocale(_userText),
                  env: process.env,
                });
                if (_footer) {
                  result.content = `${String(result.content || '')}${_footer}`;
                }
              }
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // OCR「使用 OCR」确定性脚注(ocrUsageFootnote;OPS-MAN-126,承 OPS-124):本轮确有 OCR 文本被
      // 读出并注入(_ocrImageTextRead,仅 OCR-文本三站点置真,视觉描述/无文本剥图路径均不置)、模型
      // 也成功作答时,OPS-124 只在 prompt 里给了模型一条**披露 OCR**的指令——模型可能忽略 → 正文对
      // OCR 只字不提 → 「明显告知用户」失守。这里做确定性兜底:正文若**尚未**提到 OCR
      // (answerAlreadyDisclosesOcr 未命中 = 模型忽略了指令),在末尾确定性追加一句用户可见脚注;
      // 正文已提 OCR(模型合规)→ 不追加,保持无感、绝不重复披露。与 answerVerifier/modelIdentityTruth
      // 等成功侧确定性脚注同族。FOOTNOTE_MARKER 去重。门控 KHY_OCR_USAGE_FOOTNOTE 关 →
      // buildOcrUsageFootnote 返 null → result.content 逐字节不变。fail-soft。
      if (result && result.success === true && options._ocrImageTextRead) {
        try {
          // OPS-MAN-140(承 OPS-138):OCR 成功读出文本、模型正文**却仍否认收到图**这一格,普通「用了 OCR」
          // 脚注措辞「以上关于这张图片的内容」不成立且不纠正否认。此时改用 visionDenialCorrection 的 OCR-成功
          // 变体,做一句**否认感知**的确定性纠正取代普通脚注(不叠加、避免心灵噪音)。门
          // KHY_VISION_DENIAL_CORRECTION_OCR_READ 关 → _appended 恒 false → 落回下方普通 ocrUsageFootnote,
          // 逐字节回退历史行为;模型未否认(detectImageDenial 未命中)→ 同样落回普通脚注。fail-soft。
          let _appended = false;
          const _vdc = require('./visionDenialCorrection');
          if (
            _vdc.isOcrReadDenialEnabled(process.env) &&
            !String(result.content || '').includes(_vdc.DENIAL_CORRECTION_OCR_READ_MARKER) &&
            _vdc.detectImageDenial(result.content)
          ) {
            const _imgN = Array.isArray(options.images)
              ? options.images.length
              : options._ocrImageTextCount;
            const _footer = _vdc.buildDenialCorrectionNote({
              count: _imgN,
              env: process.env,
              ocrTextRead: true,
            });
            if (_footer) {
              result.content = `${String(result.content || '')}${_footer}`;
              _appended = true;
            }
          }
          if (!_appended) {
            const _ouf = require('./ocrUsageFootnote');
            if (
              _ouf.isFootnoteEnabled(process.env) &&
              !String(result.content || '').includes(_ouf.OCR_USAGE_FOOTNOTE_MARKER) &&
              !_ouf.answerAlreadyDisclosesOcr(result.content)
            ) {
              const _footer = _ouf.buildOcrUsageFootnote({
                count: options._ocrImageTextCount,
                env: process.env,
              });
              if (_footer) {
                result.content = `${String(result.content || '')}${_footer}`;
              }
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 空 OCR 剥图路径「模型仍谎称没收到图」的确定性纠正(visionDenialCorrection;OPS-MAN-138,承 OPS-118/
      // 120/122「剥图必留痕」+ OPS-126 确定性脚注哲学):本轮确实带图并被剥离(_ocrFallbackApplied)、但**未**
      // 走 OCR-文本注入(!_ocrImageTextRead,即空 OCR / 读不出路径)、模型却在正文里**否认收到图**
      // (detectImageDenial 命中「消息里没有附带图片 / 当前对话中没有任何图片附件」等)时,prep/救援网三处注入
      // 的诚实底线只是 prompt 指令、被模型无视了 → 这里做**答复侧最后一道确定性纠正**:在末尾追加一句用户可见
      // 脚注,把「你确实上传了图、只是当前通道读不了」这一真相无条件送达。模型正文已诚实承认「收到图但读不出」
      // (detectImageDenial 未命中)→ 不追加,保持无感。与 ocrUsageFootnote 正交(那条判据 _ocrImageTextRead=true)。
      // DENIAL_CORRECTION_MARKER 去重。门控 KHY_VISION_DENIAL_CORRECTION 关 → buildDenialCorrectionNote 返 null
      // → result.content 逐字节不变。fail-soft。
      if (
        result &&
        result.success === true &&
        options._ocrFallbackApplied &&
        !options._ocrImageTextRead
      ) {
        try {
          const _vdc = require('./visionDenialCorrection');
          if (
            _vdc.isEnabled(process.env) &&
            !String(result.content || '').includes(_vdc.DENIAL_CORRECTION_MARKER) &&
            _vdc.detectImageDenial(result.content)
          ) {
            const _imgN = Array.isArray(options.images)
              ? options.images.length
              : options._ocrImageTextCount;
            const _footer = _vdc.buildDenialCorrectionNote({ count: _imgN, env: process.env });
            if (_footer) {
              result.content = `${String(result.content || '')}${_footer}`;
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 视觉能力路由透明(B 层, 自审 #6):用户这句在问视觉能力(哪些模型支持图像识别/你能看图吗/
      // 你是多模态吗)时,用 visionCapability SSOT 过滤真实注册表,确定性列出具备视觉能力的真实模型,
      // 并回显本轮**实际路由**的模型能否收图。注册表空 + 实际模型未知 → 降级不追加(零编造)。
      // VISION_MARKER 去重。门控 KHY_VISION_ROUTING_TRUTH 关 → buildVisionFooter 返 null →
      // result.content 逐字节不变。fail-soft。
      if (result && result.success === true) {
        try {
          const _vrt = require('../visionRoutingTruth');
          if (
            _vrt.isEnabled(process.env) &&
            !String(result.content || '').includes(_vrt.VISION_MARKER)
          ) {
            const _userText = _vrt.pickUserText(prompt, options);
            if (_vrt.isVisionQuestion(_userText)) {
              let _candidates = [];
              try {
                const _mfs = require('../multiFreeService');
                if (typeof _mfs.enumerateKnownModels === 'function') {
                  _candidates = _mfs
                    .enumerateKnownModels()
                    .map((m) => ({ id: m.id, provider: m.provider }));
                }
              } catch {
                /* 注册表不可用 → 只回显实际模型 */
              }
              const _activeModel = result.model || result.servedModel || options.model || '';
              let _activeVision = false;
              try {
                const _vc = require('./visionCapability');
                _activeVision = !!(
                  _activeModel && _vc.isVisionCapableModel(_activeModel, { env: process.env })
                );
              } catch {
                _activeVision = false;
              }
              const _footer = _vrt.buildVisionFooter(
                {
                  candidates: _candidates,
                  activeModel: _activeModel,
                  activeSupportsVision: _activeVision,
                },
                { locale: _vrt.pickLocale(_userText), env: process.env }
              );
              if (_footer) {
                result.content = `${String(result.content || '')}${_footer}`;
              }
            }
          }
        } catch {
          /* fail-soft */
        }
      }
      // 缓存前缀击穿归因(承 constants/promptPrefixShape 叶子——此前零消费者):对本轮
      // 实际发往 wire 的 system+tools 拍「影响 provider 前缀缓存复用的部分」快照,挂到
      // result.prefixShape 上,供 REPL 在命中率跌破阈值时把「为什么没命中」从一个数字变成
      // 可定位(系统提示/工具集/工具顺序变了)。纯确定性哈希、零 IO、绝不抛;门控
      // KHY_CACHE_PREFIX_SHAPE 关 → captureShape 返 null → 不挂字段(逐字节回退)。
      // display-only:只是给返回对象加一个诊断字段,绝不影响生成/重试/内容。
      if (result && result.success === true && result.prefixShape == null) {
        try {
          const _pps = require('../../constants/promptPrefixShape');
          const _shape = _pps.captureShape(
            {
              system: options.system || '',
              tools: Array.isArray(options.tools) ? options.tools : [],
            },
            process.env
          );
          if (_shape) {
            result.prefixShape = _shape;
          }
        } catch {
          /* fail-soft:归因是装饰性,绝不打断返回 */
        }
      }
      return languageConsistency ? { ...result, languageConsistency } : result;
    };
    if (gatewayAbort.signal.aborted) {
      return finishResult(
        buildEarlyCancelledResult(
          normalizeAbortReason(gatewayAbort.signal.reason || getAbortReason())
        ),
        {
          error: `Cancelled: ${normalizeAbortReason(gatewayAbort.signal.reason || getAbortReason())}`,
        }
      );
    }

    // Plugin Chain: onBeforeRequest
    const pluginChain = require('./pluginChain');
    let pluginCtx;
    try {
      pluginCtx = await pluginChain.executeBeforeRequest({
        prompt,
        options,
        adapter: null,
        cancelled: false,
      });
    } catch (pluginErr) {
      return finishResult(
        {
          success: false,
          content: `Gateway plugin error: ${pluginErr.message || 'beforeRequest failed'}`,
          provider: 'plugin',
          adapter: 'plugin',
          attempts: [],
          errorType: 'plugin_error',
        },
        { error: `Gateway plugin beforeRequest error: ${pluginErr.message || 'unknown'}` }
      );
    }
    if (externalAbortSignal && externalAbortSignal.aborted) {
      return finishResult(buildEarlyCancelledResult(getAbortReason()), {
        error: `Cancelled: ${getAbortReason()}`,
      });
    }
    if (pluginCtx.cancelled) {
      return finishResult(
        {
          success: false,
          content: 'Request cancelled by gateway plugin',
          provider: 'plugin',
          attempts: [],
        },
        { error: 'Cancelled by plugin' }
      );
    }
    prompt = pluginCtx.prompt || prompt;
    options = pluginCtx.options || options;

    // Periodic adapter re-detection (every 30 minutes)
    const REFRESH_INTERVAL = 30 * 60 * 1000;
    if (Date.now() - this._lastRefreshTime > REFRESH_INTERVAL) {
      const nonBlockingRefresh =
        isSmallTask &&
        String(process.env.KHY_GATEWAY_REFRESH_NON_BLOCKING || 'true').toLowerCase() !== 'false';
      _logGenerateDiagEvent('llm.adapter_refresh', {
        blocking: !nonBlockingRefresh,
        isLargeTask,
        isSmallTask,
      });
      if (nonBlockingRefresh) {
        this._lastRefreshTime = Date.now();
        emitStatus('通道状态刷新已切换为后台执行（本次请求不等待）');
        this.refreshAdapters().catch(() => {});
      } else {
        await this.refreshAdapters();
      }
      if (externalAbortSignal && externalAbortSignal.aborted) {
        return finishResult(buildEarlyCancelledResult(getAbortReason()), {
          error: `Cancelled: ${getAbortReason()}`,
        });
      }
    }

    // ── Gateway-level app launch interception ─────────────────────────
    // 在 adapter cascade 循环之前统一拦截 "打开/启动/open <app>" 意图，
    // 直接通过 KHY open_app 工具执行，跳过 AI 推理。
    // 所有渠道（codex/claude/ollama/kiro/relay/api/trae/...）都经过此拦截点。
    try {
      const { tryAppLaunchIntent } = require('./appLaunchInterceptor');
      const appLaunchResult = await tryAppLaunchIntent(prompt, options);
      if (appLaunchResult) {
        return finishResult(appLaunchResult, { response: appLaunchResult });
      }
    } catch {
      /* interceptor load failure — continue to adapter cascade */
    }

    // ── Gateway-level desktop control interception ────────────────────
    // 识别 "关闭/激活/最小化 <应用> | 列出窗口" 这类窗口操控意图，直接走
    // DesktopControl 门面的窗口原语（受 KHY_DESKTOP_CONTROL 安全闸门裁决）。
    try {
      const { tryDesktopIntent } = require('./desktopIntentInterceptor');
      const desktopResult = await tryDesktopIntent(prompt, options);
      if (desktopResult) {
        return finishResult(desktopResult, { response: desktopResult });
      }
    } catch {
      /* interceptor load failure — continue to adapter cascade */
    }

    const allAttempts = [];
    const preferredAdapterFromOptions = options.preferredAdapter !== undefined;
    const preferredAdapterInput = String(
      preferredAdapterFromOptions
        ? options.preferredAdapter
        : process.env.GATEWAY_PREFERRED_ADAPTER || ''
    ).trim();
    const preferredAdapterLower = preferredAdapterInput.toLowerCase();
    let preferredAdapter = '';
    if (preferredAdapterLower) {
      if (preferredAdapterLower === 'localllm') {
        preferredAdapter = 'localLLM';
      } else {
        const matched = this._adapters.find(
          (a) => String(a.key || '').toLowerCase() === preferredAdapterLower
        );
        // Keep unknown preferred adapter values visible so strict mode can
        // fail fast with a clear "not registered" error instead of silently
        // dropping preference and falling through to other adapters.
        preferredAdapter = matched ? matched.key : preferredAdapterLower;
      }
    }
    // ── 池名 → api 适配器映射（桌面模型选择器契约）────────────────────────────
    // 桌面端 resolveModelPins 把选项的 channel（后端池 key：opencode-zen /
    // commandcode / glm / cc_switch_* …）放进 preferredAdapter。网关的适配器键
    // 是 api/claude/codex…，池名直接当适配器键会被判“未注册”，随后回落到 .env
    // 默认模型（实测：用户选 muse-ember-1.1-free，实际请求
    // commandcode:deepseek-v4.1-flash）。已知池名 → api 适配器 + apiPoolProvider，
    // 模型仍用调用方选的 preferredModel。
    if (
      preferredAdapter &&
      preferredAdapter !== 'auto' &&
      !this._adapters.some((a) => String(a.key || '').toLowerCase() === preferredAdapter)
    ) {
      try {
        const pool = require('../apiKeyPool');
        pool.init();
        const poolKey = _normalizeApiPoolProvider(preferredAdapter);
        const knownPools = new Set(
          (typeof pool.getProviders === 'function' ? pool.getProviders() : []).map((p) =>
            String(p || '').trim().toLowerCase()
          )
        );
        if (poolKey && knownPools.has(poolKey)) {
          options = { ...options, apiPoolProvider: poolKey, provider: poolKey };
          preferredAdapter = 'api';
        }
      } catch {
        /* pool unavailable → keep unknown value for the explicit not-registered error */
      }
    }
    // ── 外部智能体委派审批闸：env 钉选不是人类批准 ────────────────────────────
    // 此处（以及下方任何 options.preferredAdapter 解析）刻意**不设** delegationApprovedByUser
    // 批准标记：GATEWAY_PREFERRED_ADAPTER 有三条亲验的无人在环机器写入路径——
    // ① 预检探测胜者直写 process.env（aiMessageBuilder.js 预检，每轮 chat 触发，
    //    候选过滤只排 relay/relay_api/clipboard，claude/codex/opencode/cli 全是候选）；
    // ② 自检自动修复写 .env（baseSelfCheckService.js，跨进程生效）；
    // ③ setActiveChannel 运行时直写 env（aiGatewayRoutingMethods.js）。
    // 因此外部 key 的钉选（无论来自 env 还是 options）一律不带批准标记 → 在
    // _generateWithAdapterIsolation 的审批闸处询问用户——这也机械封死 AgentTool
    // delegation 判定抛异常后兜底钉 claude 的 fail-open 缝隙。唯一合法的批准标记
    // 字面值 'user-command' 只由用户亲手敲 `khy <agent>` 的入口写入
    // （cli/handlers/ide.js startChat）；任何其他值都会被闸当作未批准处理。
    // GATEWAY_ROUTING_MODE 四档只管模型 tier 选型，与本闸无关。
    // T-044:钉选来源快照(env 继承 vs 调用方显式),供下方 Tier1 有效性校验分流。
    // aiChatCore 快照 env 钉选时带 _pinSource='env';其余 options 传参(proxyServer/
    // 子代理等)与 userPinnedAdapter 一律按调用方显式对待(与 _maybeRelaxEnvPinnedUnavailable
    // 的 _callerExplicitPin 判据同一口径)。
    const _pinSourceNow = preferredAdapterFromOptions
      ? String(options._pinSource || '') === 'env'
        ? 'env'
        : 'caller'
      : 'env';
    // GLM 视觉改钉(api)是机器裁决,自带 fail-soft 契约与 OCR 兜底,不进 T-044 校验分流。
    let _glmVisionPinned = false;
    // ── GLM 视觉外层请求:强制钉 `api` 适配器(glmVisionApiPin)──────────────
    // 背景/实测根因:模型本身就是 GLM 视觉模型(glm/glm-4.6v-flash、glm-4v-flash)时,
    // decideVisionRouting 走 `keep` 分支 → 不进 describe 级联 → 从不钉 api;且用户常有一个
    // 环境级 GATEWAY_PREFERRED_ADAPTER(如 codex,非本次显式 options.preferredAdapter)——请求
    // 原样流进该非-api 通道,拿裸视觉模型名打自己上游 → 裸 404(既非「智谱AI:」也非「OpenAI:」
    // 前缀 → 真错因被吞,从不达 callZhipu)。只有 api→智谱端点能真正服务 glm-4Xv,故此处:带图 +
    // 非 describe 透传 + 模型是 GLM 视觉模型 + glm 池有 key + 当前非 api → 覆盖钉 api(即便已有
    // 环境级/非-api 首选亦覆盖,因其对该模型必 404),让请求定向智谱端点(callZhipu,模型确实存在
    // 处),真错因得以浮现;仍失败则既有 post-failure OCR 兜底照旧救回。门控 KHY_GLM_VISION_API_PIN
    // (parent KHY_GLM_VISION_MODEL,默认开)。全程 fail-soft:任何叶子/池不可用 → 不介入,逐字节
    // 回退通用级联。仅 GLM 视觉模型触发(纯文本/非-glm 不受影响)。
    if (hasImageInput && !options._visionDescribePass && preferredAdapter !== 'api') {
      try {
        const { shouldPinApiForGlmVision } = require('./glmVisionApiPin');
        const _apiEntry = this._adapters.find((a) => a.key === 'api' && a.enabled);
        if (_apiEntry) {
          let _glmKeyReady = false;
          try {
            _glmKeyReady = require('../apiKeyPool').hasAvailableKeys('glm');
          } catch {
            /* ignore */
          }
          if (
            shouldPinApiForGlmVision({
              hasImage: true,
              model: options.model,
              hasGlmKey: _glmKeyReady,
              env: process.env,
            })
          ) {
            preferredAdapter = 'api';
            _glmVisionPinned = true;
          }
        }
      } catch {
        /* fail-soft: 逐字节回退通用级联 */
      }
    }
    const preferredStrictRaw =
      options.preferredStrict !== undefined
        ? options.preferredStrict
        : process.env.GATEWAY_PREFERRED_STRICT;
    const strictPreferredByEnv = !!(
      preferredAdapter &&
      preferredAdapter !== 'auto' &&
      String(preferredStrictRaw).toLowerCase() !== 'false'
    );
    let strictPreferredOnly = require('./aiGatewayPreferredPolicy').resolveStrictPreferredOnly(options, strictPreferredByEnv);
    // 用户「显式钉选」渠道的不可放宽信号。与 env 默认 strict 严格区分：env 默认 strict
    // 仍保留连续失败后的自动放宽/兜底弹性（不破坏正常重试逻辑）；而当用户显式钉选了渠道
    // （模型串 adapter/model、显式 strict 路由规则、或调用方对具体适配器强制 strictPreferred），
    // 重试绝不擅自级联到用户未选择的其它渠道（如 trae），只在所选渠道内重试，失败则明确报错。
    // 来源：proxyServer 透传 route.userPinned → options.userPinnedAdapter；或直接调用方
    // 同时指定了具体 preferredAdapter 且 strictPreferred === true。
    // 非 auto 且钉选了具体模型：只走所选模型，失败即报错，禁止任何自动级联/换池/
    // 换模型；仅 auto 选择允许自动切换（2026-12-22 用户裁决：界面显示必须与实际响应
    // 一致，除 auto 外不要自动切换）。pinSource=env 与 STRICT=false 也不豁免——
    // 界面仍显示所选模型，换模型就是显示与实际分叉。用 preferredModel 而不是 model ——
    // model 可能已被剥成裸名，且既有 apiPoolCascade 测试只传 model，不应被这条收窄。
    const _requestedModelPin = String(
      options.preferredModel !== undefined
        ? options.preferredModel
        : process.env.GATEWAY_PREFERRED_MODEL || ''
    ).trim();
    const _explicitModelPinFromPreferred =
      !!preferredAdapter &&
      preferredAdapter !== 'auto' &&
      !!_requestedModelPin &&
      _requestedModelPin.toLowerCase() !== 'auto';
    // 前端选中的具体模型必须只走该模型 + 该端点：不允许失败后静默级联到别的通道/模型，
    // 否则界面显示与真实应答分叉。
    if (preferredAdapter && preferredAdapter !== 'auto' && _explicitModelPinFromPreferred) {
      strictPreferredOnly = true;
    }
    const userPinnedAdapter = !!(
      preferredAdapter &&
      preferredAdapter !== 'auto' &&
      (options.userPinnedAdapter === true ||
        (preferredAdapterFromOptions && options.strictPreferred === true) ||
        _explicitModelPinFromPreferred)
    );
    // 非 auto 且钉选了具体模型：实际应答模型必须与所选一致。任何自动换模型
    // （跨密钥池换默认模型、视觉改选等）都不得发生；auto 才允许自动切换。
    const _keepPinnedModel =
      _explicitModelPinFromPreferred ||
      require('./modelIdentity').isPinnedModelRequest({
        ...options,
        preferredAdapter,
      });
    let firstTriedAdapter = null;
    let failedPreferredReason = null;
    // 首选通道被委派审批闸拒绝（errorType='delegation_denied'）且**非用户显式钉选**
    // （userPinnedAdapter=false，即机器直写的 env pin：预检/自检/setActiveChannel）时置位。
    // 置位后 strict 的两处「只留在钉选通道内」分支放行：拒绝外部委派 ≠ 拒绝任务，
    // 级联继续尝试原生通道——env 默认 strict 本就保留兜底弹性（见上方 strict 注释），
    // 用户显式钉选（proxyServer userPinned / 显式 strictPreferred）的「绝不级联」契约不变。
    let _delegationDeniedOnPreferred = false;
    // 本轮是否已有外部智能体委派被审批闸拒绝。一次拒绝 = 本轮其余外部 key 静默跳过：
    // 用户的拒绝是对「把活交给外部智能体」这件事本身的拒绝，不是对某一个 key 的拒绝，
    // 接着问下一个 key 等于把同一个问题重问一遍。跨 jitter 整轮重试保留（不重置）——
    // 那一轮会重建 _triedAdapters，若不保留就会把已被拒的 key 再问一次。
    let _delegationDeniedThisRound = false;
    const defaultTotalAttemptsBudget = isLargeTask ? 12 : isSmallTask ? 3 : 6;
    const baseMaxTotalAttempts = _parsePositiveInt(
      options.maxTotalAttempts ??
        process.env.GATEWAY_MAX_TOTAL_ATTEMPTS ??
        String(defaultTotalAttemptsBudget),
      defaultTotalAttemptsBudget,
      1,
      64
    );
    const defaultRetryDelayBudgetMs = isLargeTask ? 45000 : isSmallTask ? 5000 : 15000;
    const baseMaxRetryDelayBudgetMs = _parseMs(
      options.maxRetryDelayBudgetMs ??
        process.env.GATEWAY_MAX_RETRY_DELAY_BUDGET_MS ??
        String(defaultRetryDelayBudgetMs),
      defaultRetryDelayBudgetMs,
      1000
    );
    let maxTotalAttempts = baseMaxTotalAttempts;
    let maxRetryDelayBudgetMs = baseMaxRetryDelayBudgetMs;
    const retryBudgetAutoBoostEnabled = (() => {
      if (options.retryBudgetJitterAutoBoost !== undefined) {
        return !!options.retryBudgetJitterAutoBoost;
      }
      const fallback = isKhyInteractiveRuntime ? 'true' : 'false';
      const raw = String(process.env.GATEWAY_RETRY_BUDGET_JITTER_AUTO_BOOST || fallback)
        .trim()
        .toLowerCase();
      return !['0', 'false', 'off', 'no'].includes(raw);
    })();
    const retryBudgetBoostExtraAttemptsDefault = isLargeTask ? 4 : isSmallTask ? 2 : 3;
    const retryBudgetBoostExtraAttempts = _parsePositiveInt(
      options.retryBudgetJitterExtraAttempts ??
        process.env.GATEWAY_RETRY_BUDGET_JITTER_EXTRA_ATTEMPTS ??
        String(retryBudgetBoostExtraAttemptsDefault),
      retryBudgetBoostExtraAttemptsDefault,
      1,
      24
    );
    const retryBudgetBoostExtraDelayMsDefault = isLargeTask ? 20000 : isSmallTask ? 6000 : 12000;
    const retryBudgetBoostExtraDelayMs = _parseMs(
      options.retryBudgetJitterExtraDelayMs ??
        process.env.GATEWAY_RETRY_BUDGET_JITTER_EXTRA_DELAY_MS ??
        String(retryBudgetBoostExtraDelayMsDefault),
      retryBudgetBoostExtraDelayMsDefault,
      1000
    );
    // 整轮级联瞬态自愈轮次(GATEWAY_CASCADE_JITTER_RETRY_ROUNDS,默认 4):网络抖动时若整轮
    // 级联均以非硬确定性错误终结,退避等待后清除相关通道的瞬态冷却并重跑整轮适配器级联,给网络恢复
    // 一个「几轮」机会,而非一轮耗尽直接甩「所有 AI 通道均不可用」墙。0/off/false/no → 关闭
    // (逐字节回退今日行为)。轮次上限本身受墙钟硬死线(KHY_GATEWAY_HARD_TIMEOUT)与级联总次数
    // 封顶(_gatewayHardDeadline)约束,杜绝病态 churn。
    const _cascadeJitterRaw = String(
      options.cascadeJitterRounds != null
        ? options.cascadeJitterRounds
        : process.env.GATEWAY_CASCADE_JITTER_RETRY_ROUNDS || '4'
    )
      .trim()
      .toLowerCase();
    const cascadeJitterRetryRounds = ['0', 'off', 'false', 'no'].includes(_cascadeJitterRaw)
      ? 0
      : _parsePositiveInt(_cascadeJitterRaw, 4, 0, 8);
    let _cascadeJitterRound = 0;
    // ── 断网自动续传配置 ──
    // 整轮自愈轮次用尽、网络仍未恢复时,挂起请求周期性轻探失败通道,一旦网络恢复即清除
    // 瞬态冷却并自动重跑级联,而不是立刻甩「所有 AI 通道均不可用」墙。门控
    // KHY_GATEWAY_NETWORK_RESUME(默认开);KHY_GATEWAY_NETWORK_RESUME_MAX_MS 等待上限
    // (默认 300000, clamp[1000, 1800000]);KHY_GATEWAY_NETWORK_RESUME_POLL_MS 探活间隔
    // (默认 5000, clamp[50, 30000]);KHY_GATEWAY_NETWORK_RESUME_PROBE_TIMEOUT_MS 单次
    // 探活超时(默认 8000, clamp[100, 20000])。仅前台用户请求且重试预算 >1 时启用——内部
    // 探活/后台任务(maxTotalAttempts=1 / requestSource≠foreground)不参与,避免 status 探活
    // 被自身续传挂死。等待受既有墙钟硬死线与本上限双约束,用户 abort 立即退出。
    const _networkResumeEnabled = (() => {
      if (options.networkResume !== undefined) {
        return !!options.networkResume;
      }
      const raw = String(process.env.KHY_GATEWAY_NETWORK_RESUME || 'true')
        .trim()
        .toLowerCase();
      return !['0', 'false', 'off', 'no'].includes(raw);
    })();
    const _networkResumeMaxMs = Math.min(
      1800000,
      Math.max(1000, _parseMs(process.env.KHY_GATEWAY_NETWORK_RESUME_MAX_MS || '300000', 300000))
    );
    const _networkResumePollMs = Math.min(
      30000,
      Math.max(50, _parseMs(process.env.KHY_GATEWAY_NETWORK_RESUME_POLL_MS || '5000', 5000))
    );
    const _networkResumeProbeTimeoutMs = Math.min(
      20000,
      Math.max(
        100,
        _parseMs(process.env.KHY_GATEWAY_NETWORK_RESUME_PROBE_TIMEOUT_MS || '8000', 8000)
      )
    );
    let _resumeRecovered = false;
    let _resumeNote = '';
    // 断网续传的请求级单一截止锚点:恢复后重跑再次失败时,续传不会重新起算 120s,
    // 而是累计同一份预算,杜绝「恢复→再断→再等」的无限续传 churn。
    let _resumeWaitStartedAt = 0;
    // 请求级续传闸:整个请求最多经历 N 轮「等待网络恢复→自动重跑」,防无限循环。
    // 每轮上限由 _resumeCycleMax 控制(默认 2,环境变量 KHY_GATEWAY_RESUME_MAX_CYCLES 可调)。
    let _resumeCyclesUsed = 0;
    const _resumeCycleMax = (() => {
      const raw = String(process.env.KHY_GATEWAY_RESUME_MAX_CYCLES || '2').trim();
      const n = parseInt(raw, 10);
      return Number.isFinite(n) && n >= 1 ? Math.min(n, 5) : 2;
    })();
    let retryBudgetBoostApplied = false;
    const _isNetworkJitterLikeFailure = (errorType, errorMessage, statusCode) => {
      const type = String(errorType || '')
        .trim()
        .toLowerCase();
      const msg = String(errorMessage || '').toLowerCase();
      const statusNum = Number(statusCode || 0);
      if ([502, 503, 504, 522, 524, 525, 526].includes(statusNum)) {
        return true;
      }
      if (
        /client network socket disconnected before secure tls connection was established/.test(msg)
      ) {
        return true;
      }
      if (
        /econnreset|socket hang up|eai_again|enotfound|tls|ssl|handshake|proxy error|upstream connect error|network .* disconnected|connection reset|temporarily unavailable/.test(
          msg
        )
      ) {
        return true;
      }
      if (
        (type === 'network' || type === 'timeout') &&
        /(socket|network|connection|tls|ssl|dns|proxy|upstream|disconnect|timeout)/.test(msg)
      ) {
        return true;
      }
      return false;
    };
    const _maybeBoostRetryBudgetForNetworkJitter = (
      errorType,
      errorMessage,
      statusCode,
      adapterKey = ''
    ) => {
      if (!retryBudgetAutoBoostEnabled || retryBudgetBoostApplied) {
        return false;
      }
      if (strictPreferredOnly && preferredAdapter && adapterKey === preferredAdapter) {
        return false;
      }
      if (!_isNetworkJitterLikeFailure(errorType, errorMessage, statusCode)) {
        return false;
      }
      const prevAttempts = maxTotalAttempts;
      const prevRetryDelay = maxRetryDelayBudgetMs;
      maxTotalAttempts = Math.max(
        prevAttempts,
        Math.min(20, prevAttempts + retryBudgetBoostExtraAttempts)
      );
      maxRetryDelayBudgetMs = Math.max(
        prevRetryDelay,
        Math.min(60000, prevRetryDelay + retryBudgetBoostExtraDelayMs)
      );
      retryBudgetBoostApplied = true;
      emitStatus(
        `检测到网络抖动，本次请求临时扩展重试预算: attempts ${prevAttempts}->${maxTotalAttempts}, retry-delay ${prevRetryDelay}ms->${maxRetryDelayBudgetMs}ms`
      );
      return true;
    };
    // ── 限流重试预算(GATEWAY_RATE_LIMIT_BUDGET_BOOST,默认开) ──────────────
    // 网络抖动上面有等价物,限流(429 / rate_limit)一直没有:默认等待预算只有
    // 5s/15s/45s(按任务规模)、单适配器轮次 2~3、退避固定 3s。于是一次真实的限流
    // 窗口(通常 30s~数分钟)会在约 10 秒内被两三次请求烧穿,紧接着就是
    // 「所有 AI 通道均不可用」墙 + 「内部已尝试 3 次请求」——把「上游正在限流」
    // 呈现成「整个平台坏了」。这里补上限流侧的对应物:把等待预算抬到「一个限流
    // 窗口」的量级、抬同适配器轮次,并把退避改成指数摊开(3s→6s→12s→24s,上限
    // 30s),Retry-After 仍然优先。门关 → 逐字节回退今日行为(固定 3s、不抬预算)。
    // 轮次与等待双双受既有墙钟硬死线(KHY_GATEWAY_HARD_TIMEOUT)与总次数封顶约束,
    // 不新开任何无限重试路径。
    const _rateLimitBudgetBoostEnabled = (() => {
      if (options.rateLimitBudgetBoost !== undefined) {
        return !!options.rateLimitBudgetBoost;
      }
      const raw = String(process.env.GATEWAY_RATE_LIMIT_BUDGET_BOOST || 'true')
        .trim()
        .toLowerCase();
      return !['0', 'false', 'off', 'no'].includes(raw);
    })();
    // 一个限流窗口的量级;上界留给人——占着交互会话等 3 分钟以上没有意义。
    const RATE_LIMIT_BOOST_MIN_DELAY_MS = 120000;
    const RATE_LIMIT_BOOST_MAX_DELAY_MS = 180000;
    // 抬起来的等待预算最多吃掉硬死线的 60%,剩下的留给后续适配器与流式输出。
    const RATE_LIMIT_BOOST_DEADLINE_SHARE = 0.6;
    const RATE_LIMIT_BOOST_EXTRA_ATTEMPTS = 4;
    const RATE_LIMIT_BOOST_BACKOFF_CAP_MS = 30000;
    let _rateLimitBoostApplied = false;
    const _maybeBoostRetryBudgetForRateLimit = (
      errorType,
      errorMessage,
      statusCode,
      adapterKey = ''
    ) => {
      if (!_rateLimitBudgetBoostEnabled || _rateLimitBoostApplied) {
        return 0;
      }
      if (strictPreferredOnly && preferredAdapter && adapterKey === preferredAdapter) {
        return 0;
      }
      const type = String(errorType || '')
        .trim()
        .toLowerCase();
      const msg = String(errorMessage || '').toLowerCase();
      const statusNum = Number(statusCode || 0);
      if (
        type !== 'rate_limit' &&
        statusNum !== 429 &&
        !/rate.?limit|too.?many.?requests/i.test(msg)
      ) {
        return 0;
      }
      const prevAttempts = maxTotalAttempts;
      const prevRetryDelay = maxRetryDelayBudgetMs;
      const deadlineMs = _gatewayHardDeadline
        ? Number(_gatewayHardDeadline.deadlineMs || 0)
        : 0;
      const ceiling =
        deadlineMs > 0
          ? Math.min(
              RATE_LIMIT_BOOST_MAX_DELAY_MS,
              Math.floor(deadlineMs * RATE_LIMIT_BOOST_DEADLINE_SHARE)
            )
          : RATE_LIMIT_BOOST_MAX_DELAY_MS;
      maxRetryDelayBudgetMs = Math.max(
        prevRetryDelay,
        Math.min(ceiling, RATE_LIMIT_BOOST_MIN_DELAY_MS)
      );
      maxTotalAttempts = Math.max(
        prevAttempts,
        Math.min(20, prevAttempts + RATE_LIMIT_BOOST_EXTRA_ATTEMPTS)
      );
      _rateLimitBoostApplied = true;
      emitStatus(
        `检测到限流，本次请求临时扩展重试预算: attempts ${prevAttempts}->${maxTotalAttempts}, retry-delay ${prevRetryDelay}ms->${maxRetryDelayBudgetMs}ms`
      );
      return RATE_LIMIT_BOOST_EXTRA_ATTEMPTS;
    };
    // 限流退避步长:门开 → 按 attempt 指数摊开(3s/6s/12s/24s…,上限 30s);
    // 门关或非限流 → 原样返回调用方的固定步长(逐字节回退)。
    const _rateLimitBackoffMs = (errorType, attempt, fallbackMs) => {
      if (!_rateLimitBudgetBoostEnabled) {
        return fallbackMs;
      }
      if (
        String(errorType || '')
          .trim()
          .toLowerCase() !== 'rate_limit'
      ) {
        return fallbackMs;
      }
      const step = Math.max(0, Number(attempt) || 0);
      return Math.min(RATE_LIMIT_BOOST_BACKOFF_CAP_MS, fallbackMs * Math.pow(2, step));
    };
    // 一次真实(非 virtual-skip)尝试是否属「硬确定性失败」:auth / permission /
    // model_not_found / bad_request / unsupported / config / token_format / cancelled,
    // 以及 4xx 客户端错误(除瞬态 408/409/425/429)都算——重跑也救不回,必须整体跳过
    // 自愈。process / unknown / unavailable / empty 等不算硬确定性:断网时进程桥(codex)
    // 常以 process/unknown 收尾,若仍要求「全部瞬态」会把这些混合失败整体挡在自愈之外
    // (这正是「断网后不自愈」的根因之一);放宽后只要存在至少一条网络抖动信号即可自愈。
    const _HARD_DETERMINISTIC_TYPES = new Set([
      'auth',
      'permission',
      'model_not_found',
      'bad_request',
      'unsupported',
      'config',
      'token_format',
      'cancelled',
    ]);
    const _isHardDeterministicAttempt = (a) => {
      if (!a || a.virtualSkip) {
        return true;
      }
      const _st = Number(a.statusCode || 0);
      const _ty = String(a.errorType || '')
        .trim()
        .toLowerCase();
      if (_HARD_DETERMINISTIC_TYPES.has(_ty)) {
        return true;
      }
      if (_st >= 400 && _st < 500 && ![408, 409, 425, 429].includes(_st)) {
        return true;
      }
      return false;
    };
    let totalAdapterAttempts = 0;
    let totalRetryDelayMs = 0;
    const buildCancelledResult = (reasonText = getAbortReason()) => ({
      success: false,
      content: `请求已取消: ${reasonText}`,
      provider: 'none',
      adapter: 'none',
      preferredAdapter,
      actualAdapter: firstTriedAdapter,
      fallbackReason: failedPreferredReason || null,
      attempts: allAttempts,
      errorType: 'cancelled',
      cancelled: true,
      abortReason: String(reasonText || ''),
    });
    const buildRetryBudgetExceededContent = (reasonText) => {
      const lines = [
        `请求重试预算已用尽: ${reasonText}`,
        '',
        '建议下一步:',
        '  1) 运行 `khy gateway status` 查看各通道状态',
        '  2) 拆分任务后重试，减少单次请求跨度',
        '  3) 如确需更多预算，设置 `GATEWAY_MAX_TOTAL_ATTEMPTS` / `GATEWAY_MAX_RETRY_DELAY_BUDGET_MS`',
      ];
      if (retryBudgetBoostApplied) {
        lines.push(
          `  4) 本次已自动扩展网络抖动预算（attempts ${baseMaxTotalAttempts}->${maxTotalAttempts}, delay ${baseMaxRetryDelayBudgetMs}ms->${maxRetryDelayBudgetMs}ms）`
        );
      }
      return lines.join('\n');
    };
    const failRetryBudgetExceeded = (reasonText) =>
      finishResult(
        {
          success: false,
          content: _prependFailureReason(
            buildRetryBudgetExceededContent(reasonText),
            allAttempts,
            8
          ),
          provider: 'none',
          adapter: 'none',
          preferredAdapter,
          actualAdapter: firstTriedAdapter,
          fallbackReason: reasonText,
          attempts: allAttempts,
          errorType: 'retry_budget_exceeded',
        },
        { error: reasonText }
      );
    const reserveAttemptBudget = () => {
      const nextAttemptCount = totalAdapterAttempts + 1;
      if (nextAttemptCount > maxTotalAttempts) {
        const reason = `总尝试次数超限 (${nextAttemptCount}/${maxTotalAttempts})`;
        emitStatus(`停止重试: ${reason}`);
        return failRetryBudgetExceeded(reason);
      }
      totalAdapterAttempts = nextAttemptCount;
      return null;
    };
    const releaseAttemptBudget = () => {
      if (totalAdapterAttempts > 0) {
        totalAdapterAttempts -= 1;
      }
    };
    // 非抛错失败结果的 Retry-After 解析(解析口径单一真源 adapters/_retryWithBackoff)。
    // apiAdapter 失败结果带 responseHeaders['retry-after'](retryAfterHeadersFromResult),
    // 其他适配器可能带 headers 或 retryAfter/retryAfterMs 字段。抛错路径已由
    // parseRetryAfter(err) 覆盖;结果路径此前只走本地退避,服务端背压指令被静默丢弃
    // —— 429 结果在网关级重试不等 Retry-After 就硬撞,正是「Retry-After 得到尊重」
    // 的缺口。解析失败/无头一律 0,绝不抛。
    const _parseResultRetryAfterMs = (result) => {
      if (!result || typeof result !== 'object') {
        return 0;
      }
      try {
        const { parseRetryAfterMs, extractRetryAfterHeader } = require(
          './adapters/_retryWithBackoff'
        );
        const direct = Number(result.retryAfterMs) || Number(result.retryAfter) || 0;
        if (direct > 0) {
          return parseRetryAfterMs(direct);
        }
        const header = extractRetryAfterHeader({
          headers: result.responseHeaders || result.headers || null,
          response: result.response || null,
        });
        return parseRetryAfterMs(header);
      } catch {
        return 0;
      }
    };
    const waitWithRetryDelayBudget = async (delayMs) => {
      const waitMs = Math.max(0, Math.floor(Number(delayMs) || 0));
      if (waitMs <= 0) {
        return null;
      }
      const nextDelay = totalRetryDelayMs + waitMs;
      if (nextDelay > maxRetryDelayBudgetMs) {
        const reason = `重试等待预算超限 (${nextDelay}ms/${maxRetryDelayBudgetMs}ms)`;
        emitStatus(`停止重试: ${reason}`);
        return failRetryBudgetExceeded(reason);
      }
      totalRetryDelayMs = nextDelay;
      // 取消响应性:退避等待期间用户 abort 必须立即返回,而非傻等整个退避窗口
      // (rate-limit 退避 30s+、Retry-After 最长 10min)。此前裸 setTimeout 让取消
      // 请求在重试等待里挂满整个退避才落地。
      const _cancelledNow = () => {
        const abortReason = normalizeAbortReason(
          gatewayAbort.signal.reason || getAbortReason()
        );
        return finishResult(buildCancelledResult(abortReason), {
          error: `Cancelled: ${abortReason}`,
        });
      };
      if (gatewayAbort.signal.aborted) {
        return _cancelledNow();
      }
      await new Promise((resolve) => {
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          gatewayAbort.signal.removeEventListener('abort', onAbort);
          resolve();
        }, waitMs);
        if (timer.unref) {
          timer.unref();
        }
        gatewayAbort.signal.addEventListener('abort', onAbort, { once: true });
      });
      if (gatewayAbort.signal.aborted) {
        return _cancelledNow();
      }
      return null;
    };

    // Use preferred adapter/model from env if set
    const preferredModel = String(
      options.preferredModel !== undefined
        ? options.preferredModel
        : process.env.GATEWAY_PREFERRED_MODEL || ''
    ).trim();

    const allowStrictAutoRelaxByEnv =
      options.strictAutoRelaxOnProcess !== undefined
        ? !!options.strictAutoRelaxOnProcess
        : String(process.env.GATEWAY_STRICT_AUTO_RELAX_ON_PROCESS || 'true').toLowerCase() !==
          'false';
    const strictAutoRelaxForLargeTasks =
      String(process.env.GATEWAY_STRICT_AUTO_RELAX_LARGE_TASKS || 'true').toLowerCase() !== 'false';
    const allowStrictAutoRelaxOnProcess =
      allowStrictAutoRelaxByEnv && (!isLargeTask || strictAutoRelaxForLargeTasks);
    const strictAutoRelaxMinFailures = Math.max(
      1,
      parseInt(process.env.GATEWAY_STRICT_AUTO_RELAX_MIN_FAILURES || '1', 10) || 1
    );
    // HTTP relay/api 首选通道遇「死端点」类失败（404/4xx/5xx）时自动放宽 strict，
    // 回退到可用通道，避免单个已死的 relay 端点拖垮整轮对话。默认开，可用
    // KHY_RELAY_DEADENDPOINT_RELAX={0|false|off|no} 关闭以逐字节回退旧行为。
    const relayDeadEndpointRelax = !['0', 'false', 'off', 'no'].includes(
      String(process.env.KHY_RELAY_DEADENDPOINT_RELAX || 'true')
        .trim()
        .toLowerCase()
    );
    if (
      strictPreferredOnly &&
      !userPinnedAdapter &&
      allowStrictAutoRelaxOnProcess &&
      preferredAdapter &&
      preferredAdapter !== 'auto' &&
      _isProcessSensitiveAdapter(preferredAdapter)
    ) {
      const recentPreferredFail = await this._getRecentFastFail(preferredAdapter);
      const recentIsProcess = !!(
        recentPreferredFail && recentPreferredFail.errorType === 'process'
      );
      const preferredFailureCount = Number(this._adapterFailures[preferredAdapter] || 0);
      if (recentIsProcess || preferredFailureCount >= strictAutoRelaxMinFailures) {
        strictPreferredOnly = false;
        emitStatus(
          `检测到 ${preferredAdapter} 通道连续 process 异常，本次请求临时放宽 strict 并启用兜底通道`
        );
      }
    }
    // [181] 二期:D4 判据收拢——S2/S3 放宽资格改由纯叶子单一真源判定
    // (fallbackEligibilityPolicy.strictRelaxQualifies;与旧内联实现全格等价,
    // 由 fallbackEligibilityPolicy.test.js D 组 ≈13 万组合对拍钉住)。
    const _shouldRelaxStrictPreferredOnFailure = (entryKey, errorType, errorMessage) =>
      _strictRelaxQualifies({
        strictPreferredOnly,
        userPinnedAdapter,
        preferredAdapter,
        entryKey,
        errorType,
        errorMessage,
        isHttpRelay: _isHttpRelayAdapter(preferredAdapter),
        isProcessSensitive: _isProcessSensitiveAdapter(preferredAdapter),
        failuresOnPreferred: this._adapterFailures[preferredAdapter],
        minFailures: strictAutoRelaxMinFailures,
        relayDeadEndpointRelax,
        allowStrictAutoRelaxOnProcess,
      });
    let _relaxRestart = false;
    const _maybeRelaxStrictPreferredOnFailure = (entryKey, errorType, errorMessage) => {
      if (!_shouldRelaxStrictPreferredOnFailure(entryKey, errorType, errorMessage)) {
        return false;
      }
      strictPreferredOnly = false;
      const normalizedType = String(errorType || '')
        .trim()
        .toLowerCase();
      const msg = String(errorMessage || '').toLowerCase();
      const isDeadEndpointType = _isDeadEndpointErrorType(normalizedType);
      const reasonLabel =
        relayDeadEndpointRelax && _isHttpRelayAdapter(entryKey) && isDeadEndpointType
          ? '端点不可用'
          : /adapter\s+\S+\s+queue timeout|queue task timeout/.test(msg)
            ? '队列异常'
            : normalizedType === 'timeout'
              ? '超时异常'
              : normalizedType === 'network'
                ? '网络异常'
                : 'process 异常';
      emitStatus(`检测到 ${entryKey} 通道${reasonLabel}，本次请求临时放宽 strict 并启用兜底通道`);
      // 标记需要重启级联，让更高优先级的适配器（如 Kiro）也有机会被尝试
      _relaxRestart = true;
      return true;
    };
    // env 级钉选 fail-soft：钉选仅来自 .env（非本次显式 options、非用户显式钉选）且该通道
    // 不可用/处于快速失败冷却时，不让 stale 钉选劫持整轮请求——解除 strict 继续级联到可用
    // 通道（如 .env 残留 GATEWAY_PREFERRED_ADAPTER=codex 而 codex 已不可用）。用户显式钉选
    // 语义不变。KHY_ENV_PIN_UNAVAILABLE_RELAX={0|false|off|no} 关闭以逐字节回退旧行为。
    const envPinUnavailableRelax = !['0', 'false', 'off', 'no'].includes(
      String(process.env.KHY_ENV_PIN_UNAVAILABLE_RELAX || 'true')
        .trim()
        .toLowerCase()
    );
    const _maybeRelaxEnvPinnedUnavailable = (entryKey, reasonLabel) => {
      if (!envPinUnavailableRelax) {
        return false;
      }
      // 探针/后台任务不得改写用户 .env：它们的失败不代表用户请求失败。
      if (options._toolCapProbe || options._probe) {
        return false;
      }
      // 显式模型钉选不参与 env 自动解钉：一次上游失败就把 .env 改成 auto，
      // 用户钉的模型会被静默抹掉（2026-12-22 起 env 钉模型同样禁止自动切换）。
      if (_explicitModelPinFromPreferred) {
        return false;
      }
      // [2026-10-09 修复] 原门槛 `!strictPreferredOnly ||` 让 STRICT=false 的常规配置
      // 直接绕过整个函数 —— 而网关自己的处方恰是「解钉 + STRICT=false 放行回退」,
      // 等于租约永不触发,坏钉选永久残留(复发史已 8 次:codex→windsurf→windsurf→
      // api→api→claude→windsurf→api)。非 strict 下调用点 true/false 都落到同一个
      // continue(见 4441/4489 现场),行为仅差在租约计数,故放宽为不依赖 strict;
      // strict 的解除与状态播报保持原语义,用户显式钉选仍然永不自动解除。
      // [T-003 修复 2026-11-22] 豁免判据从「options 传了 preferredAdapter」收窄为
      // 「调用方显式指定」:aiChatCore 每请求把 env 钉选快照进 options.preferredAdapter
      // (带 _pinSource='env'),旧判据把 env 钉选一并豁免 → 租约对 TUI 用户恒死代码。
      // _pinSource!=='env' 的 options 传参(proxyServer/子代理等)仍是调用方显式指定,
      // 豁免语义不变;userPinnedAdapter 豁免不变。
      const _callerExplicitPin = preferredAdapterFromOptions && options._pinSource !== 'env';
      if (userPinnedAdapter || _callerExplicitPin) {
        return false;
      }
      if (!preferredAdapter || preferredAdapter === 'auto' || entryKey !== preferredAdapter) {
        return false;
      }
      // [T-003] 租约只对「env 钉选原值仍在本轮生效」计数:GLM 视觉等机器改钉(上方
      // preferredAdapter='api' 覆盖)之后,失败不得拿 env 钉选抵命写回 .env —— 那会把
      // 用户钉的通道 A 因无关通道 B 的失败而误清。env 已被并发改写/租约刚写回 auto 时
      // 同样不计数(保守)。
      const _envPinNow = String(process.env.GATEWAY_PREFERRED_ADAPTER || '')
        .trim()
        .toLowerCase();
      if (!_envPinNow || _envPinNow !== String(preferredAdapter).toLowerCase()) {
        return false;
      }
      const _wasStrict = strictPreferredOnly;
      strictPreferredOnly = false;
      if (_wasStrict) {
        emitStatus(`环境钉选通道 ${preferredAdapter} ${reasonLabel}，解除钉选并继续级联兜底通道`);
      }
      // [DESIGN-ARCH-139] 二期:钉选租约(治本)。env 钉选通道连续 N 次(默认 2,10 分钟
      // 窗口内视为「连续」)不可用 → 自动解钉写回 .env(adapter=auto, strict=false)并披露。
      // 现有 _maybeRelax 只放宽当次请求,下次照样钉回 —— 改值不改机制 = 必复发
      // (已复发 6 次:codex→windsurf→windsurf→api→api→claude)。
      // 用户显式钉选(userPinnedAdapter)不走此处,语义不变。KHY_ENV_PIN_LEASE=off 关闭。
      // 纯计数/到期判定在 gateway/envPinLease.js;此处只做 IO(写 .env + 播报)。
      try {
        const _leaseEnabled = !['0', 'false', 'off', 'no'].includes(
          String(process.env.KHY_ENV_PIN_LEASE || 'true').trim().toLowerCase()
        );
        if (_leaseEnabled) {
          const _lease =
            this._envPinLeaseState || (this._envPinLeaseState = { key: '', count: 0, at: 0 });
          const _leaseResult = _recordEnvPinUnavailable({
            state: _lease,
            adapter: preferredAdapter,
            limit: process.env.KHY_ENV_PIN_LEASE_LIMIT || '2',
          });
          if (_leaseResult.expired) {
            const { writeEnvPatch } = require('../gatewayEnvFile');
            writeEnvPatch({ GATEWAY_PREFERRED_ADAPTER: 'auto', GATEWAY_PREFERRED_STRICT: 'false' });
            emitStatus(
              `钉选租约到期:env 钉选 ${preferredAdapter} 已连续 ${_leaseResult.limit} 次不可用,` +
                `已自动解钉写回 .env(adapter=auto, strict=false)。要固定通道请用 khy provider use <key>`
            );
          } else {
            emitStatus(
              `钉选租约:env 钉选 ${preferredAdapter} 不可用已计 ${_leaseResult.count}/${_leaseResult.limit} 次,` +
                `再 ${_leaseResult.limit - _leaseResult.count} 次将自动解钉`
            );
          }
        }
      } catch {
        /* fail-soft:租约失败不影响本次放宽 */
      }
      return true;
    };

    // Auto mode: select best adapter for this task
    const defaultRouteOptions = {
      ...options,
      prompt,
      taskType: options.taskType || 'conversation',
    };
    let orderedAdapters = this._orderAdaptersByDefaultRoutePreference(
      this._adapters,
      defaultRouteOptions
    );
    if (!Array.isArray(orderedAdapters) || orderedAdapters.length === 0) {
      orderedAdapters = this._adapters;
    }
    // UCB 选路读数只在「未被钉选/auto」时带出：钉选或重排后第一名不再代表 UCB 的选择，
    // 把它报成选路依据反而制造假事实。spread 重排会丢不可枚举旁路属性，故必须在此取。
    if (preferredAdapter === 'auto') {
      try {
        const _routing = require('./aiGatewayRoutingMethods');
        _ucbPick = orderedAdapters[_routing.UCB_PICK_KEY] || null;
      } catch {
        /* 诊断字段是 best-effort */
      }
    }
    let _autoRerankMode = null; // 选型时解析出的档位对象(请求内重排复用同一档位带)
    let _autoRerankRequiredContextTokens; // 选型时算出的上下文需求(重排复用)
    let _autoRerankCapability = null; // 选型时要求的通道能力(重排复用,避免换成不识图的)
    let protocolHintLockedAdapter = '';
    if (preferredAdapter === 'auto') {
      const _autoBranch = require('./autoAdapterBranch').runAutoAdapterBranch({
        gateway: this,
        options,
        prompt,
        hasImageInput,
        emitStatus,
        orderedAdapters,
        taskType: options.taskType || 'conversation',
      });
      options = _autoBranch.options;
      orderedAdapters = _autoBranch.orderedAdapters;
      protocolHintLockedAdapter = _autoBranch.protocolHintLockedAdapter;
      _autoRerankMode = _autoBranch.rerankMode;
      _autoRerankCapability = _autoBranch.rerankCapability;
      _autoRerankRequiredContextTokens = _autoBranch.rerankRequiredContextTokens;
    } else if (preferredAdapter) {
      // ── T-044:env/调用方钉选有效性校验(Tier1 准入闸,KHY_ENV_PIN_VALIDATION 默认开)──
      // env 继承钉选是机器写的默认值,本就可被租约自动解钉:无效 → 本请求解钉降级到
      // Tier2 last_verified(其自带「adapter 仍在用」校验)+ 每进程每死钉选一次明确通知;
      // 调用方显式钉选受「重试绝不擅自级联到用户未选渠道」契约保护:无效 → 首轮快速失败
      // +精确诊断(通道/模型/请 /model 重选),不再跑完 12 次级联才甩免费池额度错误。
      // 门控关 / 校验器异常 → _pinVerdict=null → 下方既有钉选分支逐字节回退。
      let _pinVerdict = null;
      if (!_glmVisionPinned) {
        // 未注册的钉选值不进校验分流:保持上方 2136 起的既有裁决 —— unknown 值必须
        // 可见,strict 下走「not registered」快速失败墙,不静默吞掉拼写错误。T-044 的
        // 校验降级针对的是**已注册但死**的通道(未启用 / registry available=false /
        // detect false;codex 未安装正是此形态)。
        const _pinEntry = this._adapters.find((a) => a && a.key === preferredAdapter);
        if (_pinEntry) {
          try {
            const _envPinValidator = require('./envPinValidator');
            if (_envPinValidator.isEnabled(process.env)) {
              _pinVerdict = _envPinValidator.validateEnvPin({
                adapter: preferredAdapter,
                model: preferredModel,
                pinSource: _pinSourceNow,
                // 判准与级联准入一致:未启用/registry available=false 即死;
                // 失败冷却不算死(瞬态,那是租约的领域),与 pinnedRequestTriesFirst 同口径。
                isAdapterAvailable: () => {
                  if (!_pinEntry.enabled) {
                    return false;
                  }
                  // Caller-supplied endpoint+key (ccSwitch relay bridge) makes
                  // relay_api usable even when env-based detect() is false.
                  return !(_pinEntry.available === false && !(options.apiEndpoint && options.apiKey));
                },
                resolveModel: (adapterKey, modelId) => {
                  // 请求已显式钉到某个池：按该池的目录判定，而不是只看 api 适配器的
                  // 全量静态目录。动态免费池（opencode-zen）的模型常不在静态表里
                  // （实测 muse-ember-1.1-free 被误判「未注册」→ 钉选无效 → 回落
                  // commandcode 默认模型），这类目录不可证伪 → 返回 unknown 放行。
                  // 只有「跨池已知、目标池没有」才返回 unroutable（真正的错配）。
                  const _reqPool = String(options.apiPoolProvider || '').trim();
                  if (_reqPool) {
                    try {
                      const check = require('./poolModelCatalog').validatePoolModel(
                        _reqPool,
                        modelId
                      );
                      if (check.checked) {
                        if (check.ok) {
                          return 'ok';
                        }
                        if (check.enforced) {
                          return 'unroutable';
                        }
                      }
                      return 'unknown';
                    } catch {
                      /* fall through to the adapter catalog */
                    }
                  }
                  // api 是多池代理：请求没有钉到具体池时，不能拿「api 适配器的静态
                  // 目录」判模型未注册 —— 该目录只含内置/自定义 provider 的静态模型，
                  // 动态池（opencode-zen 等）与精选子集外的模型都不在里面。实测
                  // 2026-12-15：显式钉 `muse-ember-1.1-free` + adapter api 被判
                  // env_pin_invalid（「未在路由表/通道清单注册」），实际它属于
                  // opencode-zen 免费池。这里按全局登记索引放行：任何池登记过该
                  // 模型 → 可经 api 路由；查无登记 → unknown（不可证伪，不拦）。
                  if (String(adapterKey || '').trim().toLowerCase() === 'api') {
                    try {
                      const _owners = require('./poolModelCatalog')
                        .getGlobalModelIndex()
                        .get(String(modelId || '').trim().toLowerCase());
                      if (_owners && _owners.size > 0) {
                        return 'ok';
                      }
                    } catch {
                      /* 索引不可用 → unknown，交给上游判定 */
                    }
                    return 'unknown';
                  }
                  const _defaultResolver =
                    this._envPinModelResolver ||
                    (this._envPinModelResolver = _envPinValidator.buildDefaultModelResolver());
                  return _defaultResolver(adapterKey, modelId);
                },
              });
            }
          } catch {
            _pinVerdict = null; // 校验器异常 → 既有钉选分支照旧
          }
        }
      }
      let _envPinDegraded = false;
      if (_pinVerdict && !_pinVerdict.valid) {
        const _isEnvInheritedPin = _pinSourceNow === 'env' && !userPinnedAdapter;
        if (!_isEnvInheritedPin) {
          // 调用方显式钉选无效:首轮快速失败(结构化 env_pin_invalid),不级联不替换。
          const _pinFailParts = [];
          if (!_pinVerdict.adapterOk) {
            _pinFailParts.push(`钉选通道 ${preferredAdapter} 未注册/未启用或当前不可用`);
          }
          if (preferredModel && !_pinVerdict.modelOk) {
            _pinFailParts.push(`钉选模型 ${preferredModel} 未在路由表/通道清单注册`);
          }
          const _pinFailMsg =
            _pinFailParts.join('，且') || `钉选通道 ${preferredAdapter} 不可用`;
          const _content = [
            `钉选无效: ${_pinFailMsg}。`,
            '',
            '本次未执行级联（显式钉选不擅自换道）。请运行 /model 重选可用模型，或 khy gateway status 查看通道状态。',
          ].join('\n');
          return finishResult(
            {
              success: false,
              content: _content,
              provider: 'none',
              adapter: 'none',
              preferredAdapter,
              actualAdapter: null,
              attempts: [],
              fallbackReason: _pinFailMsg,
              errorType: 'env_pin_invalid',
              pinInvalid: {
                adapter: preferredAdapter,
                model: preferredModel || '',
                pinSource: _pinSourceNow,
                adapterOk: _pinVerdict.adapterOk,
                modelOk: _pinVerdict.modelOk,
                reason: _pinVerdict.reason,
              },
            },
            { error: _pinFailMsg }
          );
        }
        // env 继承钉选无效 → 本请求解钉降级(不再是 Tier1)。
        _envPinDegraded = true;
        strictPreferredOnly = false;
        // ① 通道已死 → 从候选中移除死通道,请求不再撞它(移除后级联循环看不到它,
        //    _maybeRelaxEnvPinnedUnavailable 不会双计;租约计数挪到 _noteEnvPinInvalid)。
        if (!_pinVerdict.adapterOk) {
          orderedAdapters = orderedAdapters.filter((a) => a && a.key !== preferredAdapter);
        }
        // ② Tier2 last_verified:有 → 提头直走,无显式模型时挂它的模型(即"直接走
        //    step-5-preview"的请求侧落地);无 → 默认级联(Tier3)。
        let _lvTarget = '';
        try {
          const _lv = this._getLastVerifiedActiveAdapter();
          if (_lv && _lv.key && _lv.key !== preferredAdapter) {
            const _lvEntry = orderedAdapters.find((a) => a && a.key === _lv.key);
            if (_lvEntry) {
              orderedAdapters = [
                _lvEntry,
                ...orderedAdapters.filter((a) => a && a.key !== _lv.key),
              ];
              if (!options.model && _lv.activeModel) {
                options = { ...options, model: _lv.activeModel };
              }
              _lvTarget = String(_lv.activeModel || _lv.key);
            }
          }
        } catch {
          /* Tier2 读不到 → 默认级联 */
        }
        // ③ 每进程每死钉选一次通知 + 租约计数(仅通道维度计,模型维度不动租约)。
        this._noteEnvPinInvalid({
          emitStatus,
          adapter: preferredAdapter,
          model: preferredModel,
          verdict: _pinVerdict,
          fallbackTarget: _lvTarget,
        });
        // ④ 本请求彻底解钉:清空 preferredAdapter,级联循环按**非钉选**语义走 ——
        //    cascadeModelScope 不再把 Tier2 模型名当「首选通道专属模型」丢弃(否则
        //    step-5-preview 挂不到 api 上,降级白降);循环内租约也不会双计(验证时已计)。
        //    aiChatCore 若把 env 钉选模型快照进了 options.model(同值),一并丢弃,
        //    让 Tier2 模型接管,否则死模型名会被递给新通道。
        if (options.model && String(options.model) === String(preferredModel)) {
          options = { ...options, model: '' };
        }
        preferredAdapter = '';
        // env 死钉选分支到此为止:不做 pin 重排、不挂 env 模型、不发 pinnedBypass 提示。
      }
      if (!_envPinDegraded) {
        const preferredModelForAdapter = resolvePreferredModelForAdapter(
          preferredAdapter,
          preferredModel
        );
        if (!options.model && preferredModelForAdapter) {
          options = { ...options, model: preferredModelForAdapter };
        }
        protocolHintLockedAdapter = preferredAdapter;
        orderedAdapters = [
          ...orderedAdapters.filter((a) => a.key === preferredAdapter),
          ...orderedAdapters.filter((a) => a.key !== preferredAdapter),
        ];
        // R1：钉了渠道 ⇒ 上面整个 auto 分支（模式轴、四道 pass、样本、路由状态行）都不执行。
        // 这在此前是**零说明**的：用户只能从 /model 画面的置灰猜。只发状态，不改路由、不产生样本，
        // 也就不污染 §5.6 的软失败计数（实测钉选时 observeSelection 根本没被调用）。
        try {
          const _rm = require('./routingMode');
          const _envForPin = options.env || process.env;
          if (_rm.isEnabled(_envForPin) && _rm.pinnedBypass(_envForPin)) {
            emitStatus(
              `模式轴未参与：已钉选渠道/模型（${preferredModel || preferredAdapter}）` +
              '｜改档无效，需在 /model 选 Auto 才按档路由'
            );
          }
        } catch {
          /* 状态行失败不影响路由 */
        }
      }
    } else {
      // Habit-based preference: if no env override, use learned preference
      let habitPreferred = null;
      try {
        const { getPreferredModel } = require('../usageHabitService');
        habitPreferred = getPreferredModel('conversation');
      } catch {
        /* best effort */
      }

      if (habitPreferred && habitPreferred.adapter) {
        const habitEntry = this._adapters.find(
          (a) => a.key === habitPreferred.adapter && a.enabled
        );
        const habitAssessment = this._assessDefaultRouteCandidate(habitEntry, defaultRouteOptions);
        if (habitAssessment && habitAssessment.healthyDefault) {
          orderedAdapters = [
            ...orderedAdapters.filter((a) => a.key === habitPreferred.adapter),
            ...orderedAdapters.filter((a) => a.key !== habitPreferred.adapter),
          ];
          if (habitPreferred.model && !options.model) {
            options = { ...options, model: habitPreferred.model };
          }
        }
      }
    }

    const preserveLeadingKeys = protocolHintLockedAdapter ? [protocolHintLockedAdapter] : [];
    orderedAdapters = this._reorderAdaptersByModelProtocolHint(orderedAdapters, options, {
      preserveLeadingKeys,
    });

    // 工具调用能力实测:首次用到未实测渠道时,后台 fire-and-forget 探测一次。当前轮仍走
    // провизионально名字启发,下一轮起以实测缓存为准(「不硬编码,实测后才算」)。探测自身
    // (_toolCapProbe)绝不再触发,避免递归;绝不阻塞、绝不抛。
    if (!options._toolCapProbe && !requestContext.profileId) {
      try {
        this._maybeBackgroundProbeToolCalling(
          orderedAdapters[0] && orderedAdapters[0].key,
          options.model
        );
      } catch {
        /* best effort */
      }
    }

    orderedAdapters = await this._maybePromoteProcessFailoverAdapters(orderedAdapters, {
      preferredAdapter,
      strictPreferredOnly,
      emitStatus,
    });
    // Last candidate-layer boundary: every promotion/reorder above converges on
    // the profile allow-list before any fallback/cascade can observe a candidate.
    orderedAdapters = require('./familyCandidatePolicy').filterAdapters(
      orderedAdapters,
      familyPolicyOptions
    );

    // ── 外部委派 key 不进自动级联（PROCESS-004「默认自做，委派是例外」）───────────
    // 组装完成后剔除外部智能体 key，除非用户亲手敲 `khy <agent>`（humanPin）或显式钉选
    // 了其中一条（userPinnedAdapter）——后者是用户点名的通道。env 钉选的三条机器直写
    // 路径不构成人类批准（见上方 2124 起的钉选注释），故 env 钉到 codex/claude 时同样剔除：
    // 否则每轮普通问题都会拿它当首选候选，逐个弹「是否委派」的卡。
    {
      const _delegationStrip = delegationGate.stripUnapprovedExternalAdapters(orderedAdapters, {
        delegationApprovedByUser: options.delegationApprovedByUser,
        delegationPolicy: delegationGate.resolveDelegationPolicy(process.env),
        userPinnedAdapter,
        preferredAdapter,
      });
      if (_delegationStrip.removedKeys.length > 0) {
        orderedAdapters = _delegationStrip.kept;
        if (_delegationStrip.removedKeys.includes(preferredAdapter)) {
          // 钉选通道本身就是被剔除的外部 key：strict 的两处「只留在钉选通道内」分支
          // 与审批闸拒绝后同路放宽，让原生通道接手（拒绝委派 ≠ 拒绝任务）。
          _delegationDeniedOnPreferred = true;
        }
        emitStatus(
          `外部智能体通道 ${_delegationStrip.removedKeys.join('/')} 未获用户批准，本轮自动级联已跳过（需要该通道请 khy <agent> 显式指定）`
        );
      }
    }

    const _verbosity = String(process.env.KHY_STATUS_VERBOSITY || 'auto')
      .trim()
      .toLowerCase();
    const _isVerbose = _verbosity === 'detailed';

    // ── 纯文本模型多模态：带图自动改选视觉模型，无候选则 OCR 兜底 ──────────
    // 用户语义(Option A)：带图时优先在同 provider 候选里挑一个支持视觉的模型
    // (如 sensenova-u1)识图；候选中没有视觉模型才退回 OCR。决策由纯模块
    // decideVisionRouting 给出，本处只负责执行 keep / switch-model / ocr-fallback。
    if (
      hasImageInput &&
      !options._ocrFallbackApplied &&
      !options._visionDescribePass &&
      !options._visionCapProbe
    ) {
      // 首选/领先通道原生收图(如 codex direct 模式 → Responses API;实测 mindflow
      // gpt-5.3-codex-review 可真视觉读图)→ 不把图剥成 OCR,保留图让该通道真识别。
      // 单一真源 adapterVisionCapability.adapterHandlesImagesNatively(只此一处判定)。
      // 安全:若该通道实际拒图(404 / model_not_found / bad_request),下游 post-failure
      // OCR 网(shouldOcrRescue → extractImageOcrDetails → cascade)会兜底救回,不会毒会话。
      // 门控关 / 叶子不可用 → _nativeVisionAdapter=false → 走下方既有视觉路由,逐字节回退。
      const _leadAdapterKey =
        preferredAdapter && preferredAdapter !== 'auto'
          ? preferredAdapter
          : (orderedAdapters[0] && orderedAdapters[0].key) || '';
      let _nativeVisionAdapter = false;
      try {
        const _leadAdapterEntry = orderedAdapters.find((entry) => entry && entry.key === _leadAdapterKey);
        _nativeVisionAdapter = require('./adapterVisionCapability').adapterHandlesImagesNatively(
          _leadAdapterKey,
          process.env,
          {
            adapter: _leadAdapterEntry && _leadAdapterEntry.adapter,
            options,
          }
        );
      } catch {
        /* 叶子不可用 → 保持既有视觉路由 */
      }

      // Probe the concrete route before trusting adapter-level native support. A
      // native image transport only proves that the payload can be sent; the
      // selected endpoint/model may still reject or ignore image input.
      let _visionMeasured = null;
      try {
        const _visionProbe = require('./visionCapabilityProbe');
        const _visionStore = require('./visionCapabilityStore');
        if (_visionProbe.isEnabled(process.env) && options.model) {
          const _route = {
            adapter: _leadAdapterKey,
            pool: options.apiPoolProvider || options.provider || '',
            endpoint: options.apiEndpoint || '',
            apiFormat: options.apiFormat || '',
            model: options.model,
            apiKey: options.apiKey || '',
          };
          _visionMeasured = _visionStore.getVerdict(_route, process.env);
          if (_visionMeasured === null) {
            const _probeResult = await this.verifyVisionCapability(_route);
            _visionMeasured = _probeResult.verdict === 'supported' || _probeResult.verdict === 'unsupported'
              ? _probeResult.verdict
              : null;
            if (_isVerbose && _probeResult.reason) {
              emitStatus(`视觉能力实测：${_leadAdapterKey}/${options.model} → ${_probeResult.verdict}（${_probeResult.reason}）`);
            }
          }
        }
      } catch {
        /* fail-soft: static capability prior remains authoritative for this request */
      }

      // An explicit runtime rejection overrides the adapter's static native flag.
      if (_visionMeasured === 'unsupported') {
        _nativeVisionAdapter = false;
      }
      if (_nativeVisionAdapter) {
        emitStatus(
          `识图方法: 原生视觉 — 首选通道 ${_leadAdapterKey} 直接读图`
        );
      } else {
        try {
          const { decideVisionRouting } = require('./visionRouting');
          const siblings = collectProviderSiblingModels(options.model);
          // 默认视觉兜底 = GLM-4.6V-Flash(用户诉求「先以 GLM-4.6V-Flash」)。仅在:门开
          // (KHY_GLM_VISION_MODEL)+ 用户未自定义 KHY_VISION_FALLBACK_MODEL + GLM key 确实
          // 可用 时,才把该 pin 注入到 decideVisionRouting 的 env。诚实:无 GLM key 绝不路由
          // 到它(避免打到无凭据的模型),回退既有链(env-pin → sibling → OCR)。门关/异常 →
          // 不注入 → 逐字节回退。pin 带 glm/ 前缀 → poolHint='glm' → 定向 GLM 端点。
          let _routingEnv = process.env;
          // GLM 视觉就绪状态:同时供 ① 下面的 GLM pin 注入 ② 更下方 ocr-fallback 分支的
          // 「配 GLM 视觉 key」邀约 两处读取(单点求值,避免重复触 IO)。
          let _glmVisionOn = false;
          let _glmKeyReady = false;
          try {
            const glmVision = require('./glmVisionModel');
            _glmVisionOn = glmVision.glmVisionEnabled(process.env);
            if (_glmVisionOn) {
              try {
                _glmKeyReady = require('../apiKeyPool').hasAvailableKeys('glm');
              } catch {
                /* ignore */
              }
              if (!String(process.env.KHY_VISION_FALLBACK_MODEL || '').trim()) {
                const _pin = glmVision.glmVisionFallbackPin(process.env);
                if (_glmKeyReady && _pin) {
                  _routingEnv = { ...process.env, KHY_VISION_FALLBACK_MODEL: _pin };
                }
              }
            }
          } catch {
            /* fail-soft: 叶子/池不可用 → 用 process.env,逐字节回退 */
          }
          // 用户显式配置的视觉端点(vision_endpoint.json):与上方 GLM 默认兜底同一注入
          // 形态,让 visionRouting 的钉选分支零改动吃到 '<pool>/<model>'(语义 eyes-only:
          // 视觉模型只描述图片,描述回传当前文本模型作答)。两道注入缺一不可——只给 pin 的
          // 话,isVisionCapableModel 对带前缀 id 做精确集判定、名字启发式覆盖不了任意
          // model id,钉选会被静默跳过并退回 OCR;详见 visionRoutingEnvPatch 的注释。
          // 位置在 GLM 块之后:GLM 那个 if 判 process.env 而非 _routingEnv,放前面会被
          // 覆盖;放这里也顺带得到正确优先级(用户显式配置 > GLM 默认兜底)。用户手设
          // KHY_VISION_FALLBACK_MODEL / 池无可用 key / 叶不可用 → 原样返回,逐字节回退。
          // apiKeyPool 显式传入而非 store 自己 require:store 被本文件引用,而本文件在
          // 196 成员强连通分量里、apiKeyPool 也在环中,store 静态依赖它就会被拉进环。
          try {
            _routingEnv = require('../visionEndpointStore')
                .applyVisionRoutingEnv(_routingEnv, require('../apiKeyPool'));
          } catch {
            /* fail-soft: 叶不可用 → 用 GLM/既有 env,逐字节回退 */
          }
          const decision = decideVisionRouting({
            hasImage: true,
            currentModel: options.model,
            candidateModels: siblings,
            env: _routingEnv,
            measured: _visionMeasured,
          });
          if (decision.action === 'switch-model' && decision.model) {
            // 视觉候选已定。两种执行方式(门控 KHY_VISION_DESCRIBE_RETURN,默认开):
            //   ① describe-and-return(门开):视觉模型**只描述**图片 → 描述文本注入 prompt →
            //      **原文本模型**据此作答(用户选定的强模型始终是回答者;视觉模型仅当「眼睛」)。
            //   ② switch-model 替换(门关 / 描述失败 / 叶子不可用):视觉模型直接接管整轮作答
            //      (逐字节回退到既有行为)。
            // 复用既有 poolHint→apiPoolProvider 覆盖逻辑(pinned 跨 pool 视觉兜底须定向端点)。
            const pinnedPool =
              decision.reason === 'switched_to_pinned_vision_model'
                ? _normalizeApiPoolProvider(decision.poolHint)
                : null;
            let _describeReturnOn = false;
            try {
              _describeReturnOn = require('./visionDescribeReturn').isVisionDescribeReturnEnabled(
                process.env
              );
            } catch {
              /* 叶子不可用 → 当门关处理,走下方 switch 替换,逐字节回退 */
            }

            let _describeDone = false;
            let _describeAttempted = false;
            if (_describeReturnOn) {
              // describe-and-return:嵌套调视觉模型识图(precedent:RecognizeImage 亦经
              // gateway.generate 识图)。_visionDescribePass 短路本视觉块防二次进入;嵌套模型
              // 本就视觉可用故 decideVisionRouting 也判 keep,无限递归双保险。绝不外抛:任何
              // 失败/空描述 → 试下一备用视觉候选;全部失败 → 诚实说明 + OCR 兜底(见下),
              // 不违反「非视觉模型永不收到裸图」不变量(始终由视觉模型收图,失败则剥图)。

              // 用户可见中间消息门控(KHY_VISION_INTERMEDIATE_MESSAGE)——单次求值,供每个候选复用。
              let _intermediateEnabled = false;
              try {
                const flagReg = require('../flagRegistry');
                _intermediateEnabled = flagReg.isFlagEnabled(
                  'KHY_VISION_INTERMEDIATE_MESSAGE',
                  process.env
                );
              } catch {
                /* 叶子不可用 → 当门关 */
              }

              // 有序描述尝试列表:主视觉模型 +(门开 KHY_VISION_FALLBACK_CASCADE)有 key 的备用视觉
              // 模型(GLM 优先,排除主模型)。门关 → 只含主模型 = 逐字节回退单次尝试。
              const _attempts = [{ model: decision.model, poolHint: pinnedPool || undefined }];
              try {
                const flagReg = require('../flagRegistry');
                if (flagReg.isFlagEnabled('KHY_VISION_FALLBACK_CASCADE', process.env)) {
                  const { collectVisionFallbackCandidates } = require('./visionFallbackCandidates');
                  const _cands = collectVisionFallbackCandidates({
                    failedModel: decision.model,
                    env: process.env,
                  });
                  for (const c of Array.isArray(_cands) ? _cands : []) {
                    if (c && c.model) {
                      _attempts.push({
                        model: c.model,
                        poolHint: _normalizeApiPoolProvider(c.poolHint) || undefined,
                      });
                    }
                  }
                }
              } catch {
                /* 叶子不可用 → 只试主模型,逐字节回退 */
              }

              const _primaryModel = decision.model;
              const vdr = require('./visionDescribeReturn');
              let _lastRawError = null;
              // v2: 始终告知用户当前识图方法（不依赖 verbose）
              emitStatus(
                `识图方法: 视觉模型代理 — 调用 ${_primaryModel} 识图，结果回传当前模型作答`
              );
              // OPS-MAN-145:级联候选索引 + 前一候选模型名,供 visionCascadeAttemptNotice 把候选 2..N 的
              // 冗余首句「我无法直接识别图片内容。」折成「<prev> 不可用，正在改用 <model> 继续识别...」。
              let _attIdx = 0;
              let _prevAttemptModel = null;
              // v2 阶段通知：进入视觉代理（describe-and-return）前发带 phase 的 status chunk，
              // TUI 回合阶段链显示「视觉模型识图中」。status 通道是静默旁路（非 assistant 消息），
              // 不受 KHY_VISION_INTERMEDIATE_MESSAGE 门控；fail-soft，emitStatus 自带去重与吞错。
              emitStatus(
                `当前模型不支持图片，已切换视觉模型 ${_primaryModel} 识别图片，识别结果将回传给当前模型作答`,
                'vision'
              );
              let _successModel = null;
              for (const _att of _attempts) {
                _describeAttempted = true;
                if (_intermediateEnabled && _attIdx === 0) {
                  // A vision turn exposes one start message. Candidate failover remains
                  // internal progress and is summarized once when recognition completes.
                  try {
                    // OPS-MAN-150:仅在**显示边界**去 provider 路由前缀(glm/glm-4.6v-flash → glm-4.6v-flash,
                    // 保大小写)。首候选 = 被切换钉住的视觉模型带路由前缀,其余候选是裸 id → 不归一则 prose
                    // 前后不一致泄漏内部路由。门关/叶不可用 → 原样(逐字节回退,含前缀)。内部 _att.model /
                    // _prevAttemptModel 路由态完全不动(poolHint 解析仍靠原始带前缀 id)。
                    let _dispModel = _att.model;
                    let _dispPrev = _prevAttemptModel;
                    try {
                      const _vmdn = require('./visionModelDisplayName');
                      _dispModel = _vmdn.toDisplayModelName(_att.model, process.env);
                      _dispPrev =
                        _prevAttemptModel == null
                          ? _prevAttemptModel
                          : _vmdn.toDisplayModelName(_prevAttemptModel, process.env);
                    } catch {
                      /* 叶不可用 → 原样带前缀,逐字节回退 */
                    }
                    const _note = require('./visionCascadeAttemptNotice').buildCascadeAttemptNotice(
                      {
                        index: _attIdx,
                        model: _dispModel,
                        prevModel: _dispPrev,
                        env: process.env,
                      }
                    );
                    if (_note) {
                      emitAssistantMessage(_note);
                    }
                  } catch {
                    const visionModel = _att.model || '视觉模型';
                    emitAssistantMessage(
                      `我无法直接识别图片内容。正在调用 ${visionModel} 进行识别，请稍候...`
                    );
                  }
                }
                try {
                  // ⚠️ 关键:poolHint(如 'glm')只在 `api` 适配器内部被读取
                  // (_resolveApiPoolProviderForRequest → 仅 entry.key==='api' 时消费)。
                  // 若不同时把 preferredAdapter 钉到 'api',这个嵌套 generate() 会从头跑
                  // 完整适配器级联(kiro→cursor→trae→…→api),排在 api 前面的 OpenAI 兼容
                  // 通道会先接住请求、拿到裸视觉模型名(glm-4.6v-flash)打到自己的上游 →
                  // 那里没有此模型 → `OpenAI: 404 model_not_found`,识图永远失败(实测根因)。
                  // 故:有 poolHint → 强制钉 api 适配器 + strictPreferred(失败不擅自级联到
                  // 别的通道,而是返回失败结果,由本 _attempts 循环去试下一个 GLM 视觉候选)。
                  // 无 poolHint(裸候选,默认同池)→ 保持原样让级联自然解析(逐字节回退)。
                  const _pinApiAdapter = this._shouldPinApiAdapterForVisionDescribe(_att.poolHint);
                  // 默认值走 samplingDefaults 叶（懒加载 + fail-soft，理由见叶头注）。
                  let _sd;
                  try {
                    _sd = require('./samplingDefaults').getDefaults('precise', 'visionDescribe');
                  } catch {
                    _sd = null;
                  }
                  const _r = await this.generate(vdr.buildDescribePrompt(), {
                    model: _att.model,
                    images: options.images,
                    maxTokens: _sd ? _sd.maxTokens : 2048,
                    temperature: _sd ? _sd.temperature : 0.2,
                    apiPoolProvider: _att.poolHint || undefined,
                    provider: undefined,
                    preferredAdapter: _pinApiAdapter ? 'api' : 'auto',
                    strictPreferred: _pinApiAdapter ? true : false,
                    _visionDescribePass: true,
                  });
                  if (_r && _r.success && _r.content) {
                    const _injection = vdr.buildDescriptionInjection([String(_r.content)], {
                      model: _att.model,
                    });
                    if (_injection) {
                      _successModel = _att.model || _primaryModel;
                      prompt = `${prompt || ''}\n\n${_injection}`;
                      // 复用 _ocrFallbackApplied 防重入 + _ocrFallbackText 供 finishResult 网络
                      // 中断时用已识别文本诚实兜底(等同 OCR 兜底的落盘语义)。剥图:原文本模型
                      // 是纯文本,只据描述作答。
                      options = {
                        ...options,
                        images: undefined,
                        _ocrFallbackApplied: true,
                        _ocrFallbackText: _injection,
                      };
                      hasImageInput = false;
                      _describeDone = true;
                      if (_intermediateEnabled) {
                        // Keep failover context and completion in one terminal notice so a
                        // vision turn has one start message and one result closure.
                        const _failoverNote =
                          _att.model !== _primaryModel
                            ? `主视觉模型 ${_primaryModel} 不可用，已自动改用 ${_att.model} 完成识别，`
                            : '';
                        emitAssistantMessage(
                          `${_failoverNote}视觉识别完成，正在根据识别结果为您作答。`
                        );
                      }
                      if (_isVerbose) {
                        emitStatus(
                          `检测到图片输入：已用视觉模型 ${_att.model} 描述图片并回传给当前文本模型作答`
                        );
                      }
                      break;
                    }
                  } else {
                    // 失败结果(非抛错):记录真因供后续诚实说明(脱敏在 buildVisionFailureMessage 内)。
                    _lastRawError = (_r && (_r.content || _r.error)) || _lastRawError;
                  }
                } catch (descErr) {
                  _lastRawError = (descErr && descErr.message) || _lastRawError;
                  /* 描述失败 → 试下一备用候选 / 落下方诚实兜底,绝不外抛保图 */
                }
                // OPS-145:本候选已失败(成功分支在上方 break),记下模型名供下一候选提示「<prev> 不可用」。
                _prevAttemptModel = _att.model || _prevAttemptModel;
                _attIdx += 1;
              }

              // v2 阶段通知：视觉代理阶段收口（成功/失败都发，tracker 的 vision 阶段不悬挂）。
              if (_describeAttempted) {
                emitStatus(
                  _describeDone
                    ? `视觉模型 ${_successModel || _primaryModel} 识图完成，结果已回传当前模型继续作答`
                    : '视觉模型识图未成功，转入兜底路径（OCR / 模型替换）继续处理图片',
                  'vision-done'
                );
              }

              if (!_describeDone && _describeAttempted) {
                // 全部视觉候选失败。两件事必须**解耦**:
                //   ① 人可见失败说明(门 KHY_VISION_FAILURE_SUMMARY = _summaryOn,纯装饰);
                //   ② 剥图 + OCR 兜底 + 「图片确实收到但读不出」诚实底线(**安全不变量**)。
                // 历史缺陷(2026-07-12 用户实测「Khy 无法正确读图 / 没有附带图片」):底线代码被错误地
                // 嵌在 `if (_summaryOn)` 内 —— 当失败说明门关时,底线被一并跳过,控制流落到下方 switch
                // 替换,把读不出的图**留着**改投**刚刚 404 的视觉模型**,最终文本模型在**毫无「图片存在」
                // 说明**下作答 → 如实却荒谬地回「消息里没有附带图片」。故用独立 default-on 门
                // KHY_VISION_DESCRIBE_FAIL_OCR_FLOOR(_floorOn)把底线与失败说明拆开:底线门开(默认)→
                // 无论是否展示失败说明,都剥图 + OCR + 底线;门关 → 逐字节回退旧行为(底线仅 _summaryOn
                // 触发,再落下方 switch 替换)。
                let _summaryOn = false;
                try {
                  _summaryOn = require('./visionFailureSummary').isVisionFailureSummaryEnabled(
                    process.env
                  );
                } catch {
                  /* 叶子不可用 → 当门关 */
                }
                let _floorOn = false;
                try {
                  _floorOn = require('./visionOcrFallback').isDescribeFailFloorEnabled(process.env);
                } catch {
                  /* 叶子不可用 → 当门关,逐字节回退到仅 _summaryOn 触发底线 */
                }
                // OPS-MAN-142(承 OPS-140「减少显示的心灵噪音」):失败墙(含「粘贴 API Key」)原本在
                // 此处 OCR 兜底**之前**无条件发射。当图是含字图、随后本地 OCR **成功读出**时,那块吓人
                // 失败墙已先甩给用户,与紧接着的「已用 OCR 成功识别」自相矛盾 = 最响噪音。门
                // KHY_VISION_FAILURE_SUMMARY_OCR_SUPPRESS default-on → 把失败墙**推迟**到 OCR 结果已知
                // 之后:OCR 成功 → 抑制(_deferredFailureMsg 永不发);OCR 读空 → 照发。门关 → 逐字节
                // 回退(墙在 OCR 之前无条件发射)。
                let _ocrSuppressOn = false;
                try {
                  _ocrSuppressOn =
                    require('./visionFailureSummary').isFailureSummaryOcrSuppressEnabled(
                      process.env
                    );
                } catch {
                  /* 叶子不可用 → 当门关,墙照旧于 OCR 前发射 */
                }
                let _deferredFailureMsg = null;
                if (_summaryOn) {
                  try {
                    const _msg = require('./visionFailureSummary').buildVisionFailureMessage({
                      rawError: _lastRawError,
                      model: _primaryModel,
                      env: process.env,
                    });
                    if (_msg) {
                      if (_ocrSuppressOn) {
                        _deferredFailureMsg = _msg;
                      } // 推迟到 OCR 结果已知后再决定
                      else {
                        emitAssistantMessage(_msg);
                      } // 门关 → 逐字节回退:OCR 前无条件发射
                    }
                  } catch {
                    /* fail-soft:说明失败不阻断兜底 */
                  }
                }
                if (_summaryOn || _floorOn) {
                  // 剥图 + OCR 兜底 + 保留原文本模型(与 ocr-fallback 分支同款不变量处理)。
                  let _ocrTexts = [];
                  let _ocrDetails = [];
                  try {
                    _ocrDetails = await extractImageOcrDetailsAsync(options.images, {
                      maxImages: 3,
                      maxChars: 1200,
                    });
                    _ocrTexts = _ocrDetails.map((d) => d.text);
                  } catch {
                    _ocrDetails = [];
                    _ocrTexts = [];
                  }
                  if (_ocrTexts.length > 0) {
                    const _ocrBlock = _ocrTexts
                      .map((t, i) => `【图片${i + 1} OCR 文本】\n${t}`)
                      .join('\n\n');
                    prompt = `${prompt || ''}\n\n[视觉模型不可用，以下为图片 OCR 识别文本，请据此作答]\n${_ocrBlock}`;
                    prompt = _appendOcrLowConfidenceCaveat(prompt, _ocrDetails);
                    prompt = _appendOcrCoverageNotice(prompt, {
                      totalImages: mediaCap
                        ? mediaCap.total
                        : Array.isArray(options.images)
                          ? options.images.length
                          : 0,
                      ocrTextCount: _ocrTexts.length,
                      maxImages: mediaCap ? mediaCap.maxImages : 3,
                    });
                    prompt = _appendOcrTruncationNotice(prompt, _ocrDetails);
                    prompt = _appendOcrLanguageNotice(prompt, _ocrDetails);
                    prompt = _appendOcrOrientationNotice(prompt, _ocrDetails);
                    prompt = _appendOcrResolutionNotice(prompt, _ocrDetails);
                    // OCR 成功路径「使用 OCR 透明告知」(无条件):上面六条告诫都是条件型,干净成功时全静默,
                    // 模型据 OCR 文本作答却从不告诉用户用了 OCR。本条要求模型无感但明显地向用户披露。门关回退。
                    prompt = _appendOcrUsageDisclosure(prompt, { count: _ocrTexts.length });
                    prompt = _appendVisionKeyOffer(prompt, _glmVisionOn, _glmKeyReady);
                    options = {
                      ...options,
                      images: undefined,
                      _ocrFallbackApplied: true,
                      _ocrFallbackText: _ocrBlock,
                      _ocrImageTextRead: true,
                      _ocrImageTextCount: _ocrTexts.length,
                    };
                    // OPS-MAN-132(承 OPS-127):把「已降级到 OCR」无条件实时状态从 Site3 扩到 prep 期 Site1。
                    // 下方 1618 的 emitStatus 仅 _isVerbose 时发 → 非 verbose 用户在 prep 期 OCR 降级时实时进度层
                    // 沉默。此处仅 !_isVerbose 时补一条(verbose 用户已有既有状态,避免重复)。门 KHY_OCR_RESCUE_STATUS_PREP
                    // 关 / 叶不可用 → 返 null 不 emit,逐字节回退历史「非 verbose prep 期静默」。
                    // OPS-MAN-148(承 OPS-132+OPS-144「减少心灵噪音」):下方 OPS-144 闭合(1675)在本 Site1 路径上
                    // 也会发一条同义「已改用本地 OCR 成功识别…据此作答」的 assistant_message,且 prep-status 含「成功」
                    // 被 emitRuntimeStatus 误分类为永久「模型已连接」行 → 两条永久行叠同一公告 = 冗余噪音。故:闭合确将
                    // 发射时(_intermediateEnabled && 闭合门开)抑制这条冗余 prep-status,只留更清晰的闭合。门
                    // KHY_OCR_RESCUE_PREP_CLOSURE_DEDUP 关 / 叶不可用 → 不抑制 = 逐字节回退(prep+闭合并存)。仅 Site1;
                    // Site2(ocr-fallback 无级联无闭合,~1796)不调用本守卫,始终保留 prep-status。fail-soft。
                    if (!_isVerbose) {
                      try {
                        const _ors = require('./ocrRescueStatusNotice');
                        let _closureWillFire = false;
                        try {
                          _closureWillFire =
                            _intermediateEnabled &&
                            require('./visionOcrSuccessClosure').isVisionOcrSuccessClosureEnabled(
                              process.env
                            );
                        } catch {
                          _closureWillFire = false;
                        }
                        const _suppressPrep = _ors.shouldSuppressPrepForClosure({
                          intermediateEnabled: _intermediateEnabled === true,
                          closureEnabled: _closureWillFire === true,
                          env: process.env,
                        });
                        if (!_suppressPrep) {
                          const _prep = _ors.buildOcrRescuePrepStatus({
                            count: _ocrTexts.length,
                            modelName: _primaryModel,
                            env: process.env,
                          });
                          if (_prep) {
                            emitStatus(_prep);
                          }
                        }
                      } catch {
                        /* fail-soft:叶不可用则按历史静默 */
                      }
                    }
                    // OPS-MAN-144:describe-fail → OCR-成功的用户可见闭合。上面每个候选视觉模型识别前
                    // 都发过「正在调用 <模型>,请稍候...」(KHY_VISION_INTERMEDIATE_MESSAGE),但视觉全失败后
                    // 走 OCR 成功兜底时,那 N 条「请稍候」承诺无人闭合(describe-成功在 line 1554 有闭合,此处没有)。
                    // 补一条「视觉模型均不可用,已改用本地 OCR 成功识别<N 张>图片,正在据此作答」:闭合悬空承诺 +
                    // 中间消息层无感明显告知已降级到 OCR。共享 _intermediateEnabled 前提(中间消息门关则整体不发);
                    // 独立门 KHY_VISION_OCR_SUCCESS_CLOSURE 关 → 叶返 null → 逐字节回退(不发闭合)。fail-soft。
                    if (_intermediateEnabled) {
                      try {
                        const _closure =
                          require('./visionOcrSuccessClosure').buildOcrSuccessClosure({
                            count: _ocrTexts.length,
                            env: process.env,
                          });
                        if (_closure) {
                          emitAssistantMessage(_closure);
                        }
                      } catch {
                        /* fail-soft:叶不可用则不发闭合 */
                      }
                    }
                  } else {
                    // OPS-MAN-142:OCR 读空 = 真失败 → 补发被推迟的失败墙(门开时才有 _deferredFailureMsg;
                    // 门关时墙已在 OCR 前发过,此处 _deferredFailureMsg 恒 null 不重发 = 逐字节等价)。
                    if (_deferredFailureMsg) {
                      try {
                        emitAssistantMessage(_deferredFailureMsg);
                      } catch {
                        /* fail-soft */
                      }
                    }
                    const _imgCount = Array.isArray(options.images) ? options.images.length : 0;
                    let _unreadableNote = null;
                    try {
                      _unreadableNote = require('./visionOcrFallback').buildVisionUnreadableNote({
                        count: _imgCount,
                      });
                    } catch {
                      /* 叶子不可用 → 保持后续清图 */
                    }
                    // OPS-120(承 OPS-118「安全不变量绝不该由装饰门决定去留」):下面剥图是**无条件**的,
                    // 但上面的「收到图但读不出」说明 buildVisionUnreadableNote 受 KHY_VISION_OCR_FALLBACK
                    // (OCR **功能门**)约束——用户关掉 OCR 兜底功能时它返 null → 说明缺席、图却照样被剥 →
                    // 文本模型收到无图无说明的裸 prompt → 谎称「消息里没有附带图片」(2026-07-12 用户实测)。
                    // 故:说明缺席时退回**不提 OCR 的最小诚实底线**(独立 default-on 门 KHY_VISION_STRIP_IMAGE_FLOOR,
                    // 与 OCR 功能门正交),保住「剥图 ⟹ 必留『图收到但读不出』痕迹」不变量。门关/叶子不可用 →
                    // 底线返 null → 逐字节回退历史行为(剥图无痕)。
                    if (!_unreadableNote) {
                      try {
                        _unreadableNote =
                          require('./visionOcrFallback').buildStrippedImageFloorNote({
                            count: _imgCount,
                            env: process.env,
                          });
                      } catch {
                        /* 叶子不可用 → 门关等价,逐字节回退(剥图无痕) */
                      }
                    }
                    if (_unreadableNote) {
                      prompt = `${prompt || ''}\n\n${_unreadableNote}`;
                      prompt = _appendVisionKeyOffer(prompt, _glmVisionOn, _glmKeyReady);
                    }
                    options = { ...options, images: undefined, _ocrFallbackApplied: true };
                  }
                  hasImageInput = false;
                  _describeDone = true; // 已优雅兜底,勿再落下方 switch 替换
                  if (_isVerbose) {
                    emitStatus(
                      `检测到图片输入：视觉模型 ${_primaryModel} 及全部备用候选均失败，已诚实说明并剥图/OCR 兜底,由原文本模型作答`
                    );
                  }
                }
              }
            }

          if (!_describeDone) {
            // 门关(describe-return / failure-summary)/ 叶子不可用 → 既有 switch-model 替换(逐字节回退)。
            const prevModel = options.model;
            options = { ...options, model: decision.model };
            emitStatus(`识图方法: 模型替换 — 改选视觉模型 ${decision.model} 直接作答`);
              if (decision.reason === 'switched_to_pinned_vision_model') {
                // 跨 pool 视觉兜底(KHY_VISION_FALLBACK_MODEL):钉选模型可能不在当前 pool
                // (如当前 SenseNova、兜底 relay/gpt-4o-mini)。_resolveApiPoolProviderForRequest
                // 优先用 options.apiPoolProvider/provider,会把请求钉回旧 pool 端点 → 404。
                // 故用钉选模型自带的 provider 前缀(decision.poolHint,纯叶子解析)覆盖 scope;
                // 无前缀(裸名,默认同 pool)→ 清空 scope,交下游按模型名/默认解析,绝不钉回旧 pool。
                options = {
                  ...options,
                  apiPoolProvider: pinnedPool || undefined,
                  provider: undefined,
                };
              }
              if (_isVerbose) {
                emitStatus(
                  `检测到图片输入：当前模型不支持视觉，已自动改选视觉模型 ${decision.model}（原 ${prevModel || '默认'}）`
                );
              }
            }
          } else if (decision.action === 'mcp-vision') {
            // MCP 视觉工具：通过 deepseek-eyes 等 MCP 服务器识图，将描述注入 prompt
            // 由当前纯文本模型作答。失败则退到同 provider 视觉兄弟模型，再失败才 OCR。
            const mcpServerName = decision.mcpServer || process.env.KHY_MCP_VISION_SERVER;
            let mcpVisionText = '';
            emitStatus(`识图方法: MCP 视觉工具 — ${mcpServerName} 识图中…`);
            try {
              const mcpResult = await _callMcpVisionTool(mcpServerName, options.images);
              const _mcpErrors = Array.isArray(mcpResult.errors) ? mcpResult.errors : [];
              if (mcpResult.text && mcpResult.text.trim()) {
                mcpVisionText = mcpResult.text.trim();
                const _mcpImageCount = Array.isArray(options.images) ? options.images.length : 0;
                let _mcpSuccessNote = '';
                try {
                  const _visionFallback = require('./visionOcrFallback');
                  prompt = _visionFallback.stripConsumedImageBridgeText(prompt || '');
                  if (Array.isArray(options.messages)) {
                    options = {
                      ...options,
                      messages: _visionFallback.stripConsumedImageBridgeMessages(options.messages),
                    };
                  }
                  _mcpSuccessNote = _visionFallback.buildMcpVisionSuccessNote({
                    count: _mcpImageCount,
                  });
                } catch {
                  /* helper unavailable: retain the summary-only behavior */
                }
                prompt = `${prompt || ''}\n\n${_mcpSuccessNote || '[图片已完成视觉识别] 请依据以下描述直接回答，不要再次读取历史图片路径。'}\n${mcpVisionText}`;
                options = {
                  ...options,
                  images: undefined,
                  _ocrFallbackApplied: true,
                  _mcpVisionApplied: true,
                  _imageTransportConsumed: true,
                  _mcpVisionText: mcpVisionText,
                };
                hasImageInput = false;
                emitStatus(`识图方法: MCP ${mcpServerName} 识别完成 ✓`);
              } else if (_mcpErrors.length) {
                const errSummary = _mcpErrors.join('；');
                emitStatus(
                  `[MCP] ${mcpServerName} 识别失败：${errSummary}。将尝试其他视觉模型或 OCR 兜底。`
                );
                // MCP 失败属于转场状态，不单独插入助手消息；后续视觉候选或 OCR
                // 路径会发出唯一的结果闭合，避免用户看到断裂的双重进度块。
              }
            } catch (mcpErr) {
              emitStatus(
                `[MCP] ${mcpServerName} 识别失败(${mcpErr.message})，尝试同 provider 视觉模型…`
              );
            }
            // MCP 无结果：先在同 provider 兄弟里找视觉模型；auto 模式下还会扫描
            // 所有 provider 找跨 provider 视觉模型（如 step-3.7-flash）。
            if (!mcpVisionText) {
              const {
                pickVisionCandidate,
                _candidateModelId,
                isVisionCapableModel,
              } = require('./visionCapability');
              let visionModel = null;
              let poolHint = null;

              // 1) 同 provider 兄弟
              const others = (Array.isArray(siblings) ? siblings : []).filter((c) => {
                const id = String(_candidateModelId(c) || '')
                  .trim()
                  .toLowerCase();
                return (
                  id &&
                  id !==
                    String(options.model || '')
                      .trim()
                      .toLowerCase()
                );
              });
              const picked = pickVisionCandidate(others, { env: process.env });
              if (picked) {
                visionModel = String(_candidateModelId(picked) || '').trim();
              }

              // 2) 同 provider 没有 → 看 KHY_VISION_FALLBACK_MODEL
              //    - 具体模型名（如 step-3.7-flash）：直接用
              //    - 'auto'：扫描所有 provider 的模型池，找第一个支持视觉的
              if (!visionModel) {
                const fallback = String(process.env.KHY_VISION_FALLBACK_MODEL || '')
                  .trim()
                  .toLowerCase();
                if (fallback === 'auto') {
                  // 扫描所有 provider 的模型池，排除当前模型
                  const currentLower = String(options.model || '')
                    .trim()
                    .toLowerCase();
                  try {
                    const registry = require('../customProviderRegistry');
                    const allProviders = registry.listProviders();
                    for (const provider of allProviders) {
                      const models = Array.isArray(provider.models) ? provider.models : [];
                      for (const m of models) {
                        const mLower = String(m || '')
                          .trim()
                          .toLowerCase();
                        if (!mLower || mLower === currentLower) {
                          continue;
                        }
                        if (isVisionCapableModel(m, { env: process.env })) {
                          visionModel = String(m).trim();
                          poolHint = String(provider.poolKey || '').trim() || null;
                          break;
                        }
                      }
                      if (visionModel) {
                        break;
                      }
                    }
                  } catch {
                    /* 叶子不可用 → 跳过 auto 扫描 */
                  }
                } else if (fallback) {
                  const fallbackLower = fallback.toLowerCase();
                  if (
                    fallbackLower !==
                    String(options.model || '')
                      .trim()
                      .toLowerCase()
                  ) {
                    visionModel = fallback;
                    poolHint = require('./visionRouting')._modelProviderPrefix(fallback);
                  }
                }
              }

              if (visionModel) {
                const _pinnedPool = poolHint ? _normalizeApiPoolProvider(poolHint) : null;
                let _describeReturnOn = false;
                try {
                  _describeReturnOn =
                    require('./visionDescribeReturn').isVisionDescribeReturnEnabled(process.env);
                } catch {
                  /* 门关 */
                }
                let _describeDone = false;
                if (_describeReturnOn) {
                  const vdr = require('./visionDescribeReturn');
                  const _pinApiAdapter =
                    typeof this._shouldPinApiAdapterForVisionDescribe === 'function'
                      ? this._shouldPinApiAdapterForVisionDescribe(_pinnedPool)
                      : false;
                  const _r = await this.generate(vdr.buildDescribePrompt(), {
                    model: visionModel,
                    images: options.images,
                    maxTokens: 2048,
                    apiPoolProvider: _pinnedPool || undefined,
                    provider: undefined,
                    preferredAdapter: _pinApiAdapter ? 'api' : 'auto',
                    strictPreferred: _pinApiAdapter ? true : false,
                    _visionDescribePass: true,
                  });
                  if (_r && _r.success && _r.content) {
                    const _injection = vdr.buildDescriptionInjection([String(_r.content)], {
                      model: visionModel,
                    });
                    if (_injection) {
                      prompt = `${prompt || ''}\n\n${_injection}`;
                      options = {
                        ...options,
                        images: undefined,
                        _ocrFallbackApplied: true,
                        _visionDescribePass: true,
                      };
                      hasImageInput = false;
                      _describeDone = true;
                      emitStatus(`视觉模型 ${visionModel} 描述图片完成（MCP 不可用回退）`);
                    }
                  }
                }
                if (!_describeDone) {
                  if (_keepPinnedModel) {
                    // 非 auto 钉选了具体模型：不自动改选视觉模型，保持所选模型作答。
                    let _noSwitchNote = '';
                    try {
                      _noSwitchNote =
                        require('./visionOcrFallback').buildVisionUnreadableNote({
                          count: Array.isArray(options.images) ? options.images.length : 0,
                        }) || '';
                    } catch {
                      _noSwitchNote = '';
                    }
                    prompt = `${prompt || ''}\n\n${
                      _noSwitchNote ||
                      '[用户发送了图片，但当前所选模型不支持视觉；按所选模型设置未自动切换模型]'
                    }`;
                    options = { ...options, images: undefined, _ocrFallbackApplied: true };
                    hasImageInput = false;
                    emitStatus(
                      `已钉选模型不支持图片，保持所选模型 ${String(options.preferredModel || options.model || '').trim()} 作答（不自动切换模型）`
                    );
                  } else {
                    options = { ...options, model: visionModel };
                    if (_pinnedPool) {
                      options = { ...options, apiPoolProvider: _pinnedPool, provider: undefined };
                    }
                    const source = poolHint ? '跨 provider' : '同 provider';
                    emitStatus(`已改选视觉模型 ${visionModel}（MCP 不可用，${source}切换）`);
                  }
                }
              }
              // 同 provider 和跨 provider 都找不到 → 自然落到下方 OCR fallback
            }
            } else if (decision.action === 'ocr-fallback') {
              // OCR 提取**绝不能**把异常抛到本块外层 catch(visionErr) —— 那条 catch 会「保持
              // 当前通道」即把原图**留下**,于是无视觉能力的模型收到读不懂的图,如实却荒谬地回
              // 「我没有收到图片」(用户实测)。此处 decideVisionRouting 已判定当前 provider 无
              // 任何视觉模型,故无论 OCR 成败,图都**必须**被剥离:成功 → 注入 OCR 文本;失败/抛错
              // /无文本 → 注入诚实「收到图但读不出」说明并清图。把提取包进本地 try,抛错等价于「无
              // 文本」,保证「非视觉模型永不收到裸图」这一不变量。
              emitStatus('识图方法: 本地 OCR — 无可用视觉模型，提取图片文字后由当前模型作答');
              let ocrTexts = [];
            let ocrDetails = [];
            try {
              ocrDetails = await extractImageOcrDetailsAsync(options.images, { maxImages: 3, maxChars: 1200 });
              ocrTexts = ocrDetails.map((d) => d.text);
            } catch {
              ocrDetails = [];
              ocrTexts = []; /* 抛错 → 当作无文本,落下方诚实清图路径,绝不外抛保图 */
            }
            if (ocrTexts.length > 0) {
              const ocrBlock = ocrTexts
                .map((t, i) => `【图片${i + 1} OCR 文本】\n${t}`)
                .join('\n\n');
              prompt = `${prompt || ''}\n\n[当前模型不支持视觉，以下为图片 OCR 识别文本，请据此作答]\n${ocrBlock}`;
              // 若 OCR 引擎自评置信偏低,追加诚实告诫(别把误识文字当铁定事实)。门关/无低置信 →
              // 逐字节回退。必须在 _appendVisionKeyOffer 之前:告诫紧随 OCR 文本块,邀约收尾。
              prompt = _appendOcrLowConfidenceCaveat(prompt, ocrDetails);
              // 覆盖率诚实:上述文本可能没覆盖全部图片(超上限被丢 / 部分读不出)→ 追加告诫,别让
              // 模型默认已看到所有图片。与置信度告诫正交。无缺口/门关 → 逐字节回退。
              prompt = _appendOcrCoverageNotice(prompt, {
                totalImages: Array.isArray(options.images) ? options.images.length : 0,
                ocrTextCount: ocrTexts.length,
                maxImages: 3,
              });
              // 单图内文本完整性诚实:某张稠密图 OCR 全文超上限被截断 → 追加告诫,别把残缺文本当
              // 完整依据。与置信度、覆盖率两条正交。无截断/门关 → 逐字节回退。
              prompt = _appendOcrTruncationNotice(prompt, ocrDetails);
              // 语言包可用性诚实:请求的 OCR 语言被本机缺包窄化 → 被丢弃语言的文字未能识别,追加告诫。
              // 与置信度、覆盖率、截断三条正交。无丢弃/门关 → 逐字节回退。
              prompt = _appendOcrLanguageNotice(prompt, ocrDetails);
              // 方向自动校正诚实(纠正型轴):侧拍/旋转图经 docHelper 旋正后才识别成功,告知模型文本
              // 取自旋正后的图。门 KHY_OCR_AUTO_ORIENT 关 → docHelper 不旋转 → 无数据 → 逐字节回退。
              prompt = _appendOcrOrientationNotice(prompt, ocrDetails);
              // 低分辨率自动放大诚实(第二条纠正型轴):过小/低分辨率图经 docHelper 放大后才识别成功,
              // 告知模型文本取自放大后的图。门 KHY_OCR_UPSCALE 关 → docHelper 不放大 → 无数据 → 回退。
              prompt = _appendOcrResolutionNotice(prompt, ocrDetails);
              // OCR 成功路径「使用 OCR 透明告知」(无条件):上面六条告诫都是条件型,干净成功时全静默,模型
              // 据 OCR 文本作答却从不告诉用户用了 OCR。本条要求模型无感但明显地向用户披露。门关回退。
              prompt = _appendOcrUsageDisclosure(prompt, { count: ocrTexts.length });
              // 顺带:若 GLM 视觉门控开、但用户尚未配置 GLM key(_glmVisionOn && !_glmKeyReady),
              // 追加一句面向模型的邀约,让模型在末尾主动问「要不要配 GLM 视觉 key 让我直接看图」——
              // 统一「透明视觉降级」三种出路。门控关/无缺失 → 叶子返 null,不注入,逐字节回退。
              prompt = _appendVisionKeyOffer(prompt, _glmVisionOn, _glmKeyReady);
              // 同时记下已识别文本:若随后调远端模型遇网络中断,finishResult 会用它给诚实降级
              // 兜底,而不是把离线已能识别的文字丢掉(KHY_OCR_TEXT_ON_NETFAIL)。
              options = {
                ...options,
                images: undefined,
                _ocrFallbackApplied: true,
                _ocrFallbackText: ocrBlock,
                _ocrImageTextRead: true,
                _ocrImageTextCount: ocrTexts.length,
              };
              hasImageInput = false;
              // OPS-MAN-132(承 OPS-127):把「已降级到 OCR」无条件实时状态从 Site3 扩到 prep 期 Site2。
              // 下方 emitStatus 仅 _isVerbose 时发 → 非 verbose 用户在 prep 期 OCR 降级时实时进度层沉默。
              // 此处仅 !_isVerbose 时补一条(verbose 用户已有既有状态,避免重复)。门 KHY_OCR_RESCUE_STATUS_PREP
              // 关 / 叶不可用 → 返 null 不 emit,逐字节回退历史「非 verbose prep 期静默」。
              if (!_isVerbose) {
                try {
                  const _prep = require('./ocrRescueStatusNotice').buildOcrRescuePrepStatus({
                    count: ocrTexts.length,
                    env: process.env,
                  });
                  if (_prep) {
                    emitStatus(_prep);
                  }
                } catch {
                  /* fail-soft:叶不可用则按历史静默 */
                }
              }
              if (_isVerbose) {
                emitStatus(
                  `检测到图片输入：无可用视觉模型，已用 OCR 提取 ${ocrTexts.length} 张图片文本兜底`
                );
              }
            } else {
              // OCR 也取不到文字(常见:非文字类图像如照片/场景,或缺对应语言字库)。
              // 原先这里静默保留无法识别的图、什么都不告诉模型 → 模型收到一条没有图也没有
              // 任何说明的纯文本消息,于是如实却荒谬地回「我没有收到可识别的图片」。改为如实
              // 注入提示(单一真源 visionOcrFallback.buildVisionUnreadableNote)让模型大方承认
              // 「收到图但读不出」并给方案,并清掉无法消费的图。此处 decideVisionRouting 已判定
              // 当前 provider 无任何视觉模型,故清图不会误伤下游视觉适配器。门控关 → note 为 null
              // → 走下方原 verbose 分支,行为字节回退。
              const _imgCount = Array.isArray(options.images) ? options.images.length : 0;
              let _unreadableNote = null;
              try {
                _unreadableNote = require('./visionOcrFallback').buildVisionUnreadableNote({
                  count: _imgCount,
                });
              } catch {
                /* 叶子不可用则保持原行为 */
              }
              if (_unreadableNote) {
                prompt = `${prompt || ''}\n\n${_unreadableNote}`;
                prompt = _appendVisionKeyOffer(prompt, _glmVisionOn, _glmKeyReady);
                options = { ...options, images: undefined, _ocrFallbackApplied: true };
                hasImageInput = false;
                if (_isVerbose) {
                  emitStatus(
                    '检测到图片输入：无可用视觉模型且 OCR 未提取到文本，已如实告知模型并清除无法识别的图片'
                  );
                }
              } else {
                // 主底线(buildVisionUnreadableNote)因功能门关闭或叶子不可用而返回 null,
                // 图片仍无条件剥离——但用 buildStrippedImageFloorNote 作为独立门控的兜底底线,
                // 保住「剥图 ⟹ 必留痕」安全不变量。只有 KHY_VISION_STRIP_IMAGE_FLOOR 也关闭
                // 时才逐字节回退(图留着但不注入任何痕迹)。
                let _floorNote = null;
                try {
                  _floorNote = require('./visionOcrFallback').buildStrippedImageFloorNote({
                    count: _imgCount,
                  });
                } catch {
                  /* 叶子不可用 → 逐字节回退 */
                }
                if (_floorNote) {
                  prompt = `${prompt || ''}\n\n${_floorNote}`;
                  prompt = _appendVisionKeyOffer(prompt, _glmVisionOn, _glmKeyReady);
                  options = { ...options, images: undefined, _ocrFallbackApplied: true };
                  hasImageInput = false;
                  if (_isVerbose) {
                    emitStatus(
                      '检测到图片输入：无可用视觉模型且 OCR 未提取到文本，已用最低底线告知模型并清除无法识别的图片'
                    );
                  }
                } else if (_isVerbose) {
                  emitStatus('检测到图片输入：无可用视觉模型且 OCR 未提取到文本，保持当前通道');
                }
              }
            }
          } else if (_isVerbose) {
            emitStatus('检测到图片输入：当前模型支持视觉，保持当前通道');
          }
        } catch (visionErr) {
          if (_isVerbose) {
            emitStatus(
              `检测到图片输入：视觉路由判定失败（${visionErr.message}），保持当前通道并按适配器兜底`
            );
          }
        }
      }
    } else if (hasImageInput && _isVerbose) {
      emitStatus('检测到图片输入：保持当前通道，按适配器能力自动处理并兜底');
    }
    if (_isVerbose && preferredAdapter && preferredAdapter !== 'auto') {
      emitStatus(`首选通道: ${preferredAdapter}`);
    }
    if (_isVerbose) {
      if (isSmallTask) {
        emitStatus('任务模式: 快速（小任务，优先低延迟）');
      } else if (isLargeTask) {
        emitStatus('任务模式: 稳态（大任务，优先稳定性）');
      }
    }

    // 当前尝试实际要送出的模型串(每轮 adapterOptions 构建后刷新)。供 model_not_found 冷却按模型
    // 放行(modelNotFoundCooldownScope)与失败记录归因(_recordAdapterFailure 的 meta.model)共用。
    let _currentAttemptModel = String(options.model || '').trim();

    const inspectCachedFastFail = async (adapterKey, adapterDisplayName) => {
      const stateKey = scopedAdapterKey(adapterKey);
      const cached = await this._getRecentFastFail(stateKey);
      if (!cached) {
        return null;
      }
      // model_not_found 是**按模型**的错误(某模型名对本账号不可用/未开通),而 fast-fail 缓存按
      // adapter 键控。视觉 describe 级联会在同一 GLM 池内从主视觉模型(如 glm-4.6v-flash,部分账号
      // 未实名/未领取 → 官方端点回 404 model_not_found)有序降级到次选(glm-4v-flash,几乎恒可用)。
      // 若让主模型的 model_not_found 冷却挡住次选,同一次 describe 里第二个候选会被首个候选刚写下的
      // 冷却直接跳过 → 级联永远救不回,用户只见「recent model_not_found failure cached (cooldown …)」。
      // 修:describe 透传(_visionDescribePass,恒带显式候选 model)遇 model_not_found 冷却不跳过,
      // 让这个**不同的**显式模型获得真实尝试(见 _shouldBypassCooldownForVisionDescribe)。
      if (this._shouldBypassCooldownForVisionDescribe(options, cached)) {
        return null;
      }
      // model_not_found 冷却按模型放行(modelNotFoundCooldownScope):当前请求模型串 ≠ 造成 404 的
      // 模型串(如复合 id 剥成裸名后)→ 该冷却与本模型无关,放行做真实尝试,当轮即可救回。相同模型串
      // 仍尊重冷却(不硬撞确实不存在的模型)。门关 / 缺模型串 → 逐字节回退今日按通道冷却。绝不抛。
      try {
        const _mnfScope = require('./modelNotFoundCooldownScope');
        if (
          _mnfScope.shouldBypassModelNotFoundCooldown({
            cached,
            currentModel: _currentAttemptModel,
            env: process.env,
          })
        ) {
          return null;
        }
      } catch {
        /* 叶子不可用 → 今日行为 */
      }
      // server_error 冷却按池放行(serverErrorCooldownScope):当前尝试的池段 ≠ 造成上游 5xx 的
      // 池段(冷却记录 model 字段归因)→ 该冷却与本池无关,放行真实尝试,后备池当轮即可救回。
      // 同池仍尊重冷却(不硬撞确实 5xx 的端点)。门关 / 缺模型串 → 逐字节回退今日按通道冷却。绝不抛。
      try {
        const _seScope = require('./serverErrorCooldownScope');
        if (
          _seScope.shouldBypassServerErrorCooldown({
            cached,
            currentModel: _currentAttemptModel,
            env: process.env,
          })
        ) {
          return null;
        }
      } catch {
        /* 叶子不可用 → 今日行为 */
      }
      // unavailable 冷却按池放行(unavailableCooldownScope):池级 404(如 request_scheme_not_found)
      // 不命中 model_not_found 词族,被状态码兜底归成 unavailable,冷却同样落在整条 api 通道键上。
      // 当前尝试的池段 ≠ 造成失败的池段(冷却记录 model 字段归因)→ 放行真实尝试,钉选的健康池
      // 不再被别的池的失败连坐成「通道不存在」。同池仍尊重冷却。门关 / 归不出池段 → 逐字节回退。
      try {
        const _unScope = require('./unavailableCooldownScope');
        if (
          _unScope.shouldBypassUnavailableCooldown({
            cached,
            currentModel: _currentAttemptModel,
            env: process.env,
          })
        ) {
          emitStatus(
            `${adapterDisplayName} 放行真实尝试（${cached.errorType} 冷却来自密钥池 ${_unScope.extractPoolSegment(cached.model)}，不连坐密钥池 ${_unScope.extractPoolSegment(_currentAttemptModel)}）`
          );
          return null;
        }
      } catch {
        /* 叶子不可用 → 今日行为 */
      }
      // 显式钉选的跨模型冷却放行（pinnedModelCooldownScope）：relay_api 的失败
      // 按 adapter 记入 Redis，另一个模型的超时会连坐当前钉选模型（10-30ms 空
      // end_turn）。当前模型与造成冷却的模型不同 → 真实尝试；同模型仍尊重冷却。
      try {
        const _pinScope = require('./pinnedModelCooldownScope');
        if (
          _pinScope.shouldBypassPinnedModelCooldown({
            cached,
            currentModel: _currentAttemptModel,
            options,
            env: process.env,
          })
        ) {
          emitStatus(
            `${adapterDisplayName} 放行真实尝试（钉选模型 ${_currentAttemptModel} 不与其它模型的冷却连坐）`,
          );
          return null;
        }
      } catch {
        /* 叶子不可用 → 今日行为 */
      }
      // transient 冷却按模型/密钥/端点收窄（transientCooldownScope）：rate_limit /
      // overloaded / timeout / network 是**瞬时**错误，归因是这一次请求的
      // (模型×密钥×端点)，不是整条通道。实测(2026-12-15 会话 c01feddd)：zen 免费池
      // 单模型 mimo 429(按出口 IP 计额) → 冷却记成通道级 → 同池 10 条健康候选被
      // channel_cooldown 全部跳过 → 只剩失效的 claude 通道 →「所有 AI 通道均不可用」。
      // 当前尝试与造成冷却的 scope 不同 → 放行真实尝试；同 scope(同模型再撞)仍尊重。
      // circuitOpen 不放行（叶子内判）。门 KHY_FASTFAIL_SCOPE 显式 0 关回通道级连坐。
      try {
        const _tScope = require('./transientCooldownScope');
        const _tVerdict = _tScope.evaluate({
          cached,
          currentModel: _currentAttemptModel,
          env: process.env,
        });
        if (_tVerdict.action === 'bypass') {
          try {
            require('./routeDecisionStore').recordCooldownScope({
              turnId: options.__khyTurnId || null,
              scopeField: _tVerdict.scopeField,
              reason: _tVerdict.reason,
              errorType: String(cached.errorType || ''),
              cachedModel: _tVerdict.cachedModel,
              currentModel: _tVerdict.currentModel,
            });
          } catch {
            /* 样本落盘 fail-soft */
          }
          emitStatus(
            `${adapterDisplayName} 放行真实尝试（${cached.errorType} 冷却来自 ${_tVerdict.cachedModel || '其它 scope'}，不连坐当前尝试）`,
          );
          return null;
        }
      } catch {
        /* 叶子不可用 → 今日行为 */
      }
      // unknown/network 一次放行:长空闲后的死 keep-alive 连接错误(socket hang up /
      // ECONNRESET)会被记成 unknown/network 失败,但换新连接即可恢复——用户的新消息
      // 不该被这类瞬时性失败的冷却短路直接落本地兜底。放行状态存在独立的
      // _fastFailProbeMeta(不被 _recordAdapterFailure 的失败覆写影响):每个探测
      // 窗口内最多放行一次真实探测——即使持续断网下失败记录被反复覆写也不会突破该
      // 频率,避免真实外网重试风暴。判定与写入同步完成(JS 单线程下 check+set 即原子):
      // 并发请求只有首个能通过,其余仍短路。
      // auth/permission/model_not_found 等确定性错误不放行(硬撞没有意义)。
      //
      // 熔断态(circuitOpen)此前**完全不放行**,这是「一次失败永久失败、无法恢复」的第二个
      // 死锁点:冷却在熔断后按 2 的幂放大到 300s 上限,而熔断态既关掉这里的放行,又只剩
      // 自愈探针一条路 —— 而 api/relay 通道的自愈探针是**深探针**(要求 generation 成功),
      // 只要造成熔断的原因同时让 generation 失败,它就每 15s 返回一次 still_unhealthy,
      // 永远清不掉。两者叠加 = 没有任何路径能把通道救回来。
      // 修:熔断态保留 half-open 单请求放行,但探测间隔**不再跟随被指数放大的 cooldownMs**,
      // 而走有上界的独立间隔(KHY_CIRCUIT_HALF_OPEN_PROBE_MS,默认 30s)。每 30s 最多一次
      // 真实请求既算不上 hammering,又让「通道必然可恢复」成为结构性保证而非运气。
      // 门控设 0 → 回到熔断态不放行的旧行为。
      // 真实尝试成功后由既有成功路径 _clearAdapterFailure 清除失败缓存与探测 meta。
      try {
        const _cachedType = String(cached.errorType || '').toLowerCase();
        const _probeTypes = String(
          process.env.KHY_FAST_FAIL_PROBE_TYPES || 'unknown,network,timeout'
        )
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean);
        const _circuitOpen = cached.circuitOpen === true;
        // 熔断态的 half-open 探测间隔。非法值回落默认;显式 0 = 关闭放行(旧行为)。
        const _halfOpenRaw = String(
          process.env.KHY_CIRCUIT_HALF_OPEN_PROBE_MS ?? ''
        ).trim();
        const _halfOpenParsed = _halfOpenRaw === '' ? 30000 : Number(_halfOpenRaw);
        const _halfOpenMs =
          Number.isFinite(_halfOpenParsed) && _halfOpenParsed >= 0 ? _halfOpenParsed : 30000;
        if (_probeTypes.includes(_cachedType) && (!_circuitOpen || _halfOpenMs > 0)) {
          this._fastFailProbeMeta = this._fastFailProbeMeta || {};
          const _meta =
            this._fastFailProbeMeta[stateKey] ||
            (this._fastFailProbeMeta[stateKey] = { lastProbeAt: 0 });
          // cooldownMs 缺失/非法时保守不放行(窗口为 0 会退化成每次都放行)。
          // 熔断态额外把窗口夹到 half-open 间隔:300s 的冷却不该换来 300s 的探测间隔。
          let _probeWindowMs = Number(cached.cooldownMs);
          if (_circuitOpen && Number.isFinite(_probeWindowMs) && _probeWindowMs > 0) {
            _probeWindowMs = Math.min(_probeWindowMs, _halfOpenMs);
          }
          if (
            Number.isFinite(_probeWindowMs) &&
            _probeWindowMs > 0 &&
            Date.now() - (_meta.lastProbeAt || 0) >= _probeWindowMs
          ) {
            _meta.lastProbeAt = Date.now(); // 同步写入,封死同窗口并发放行
            emitStatus(
              _circuitOpen
                ? `${adapterDisplayName} 熔断中放行一次真实尝试（half-open 试探，约每 ${Math.max(1, Math.round(_probeWindowMs / 1000))}s 一次；成功即立刻解除熔断）`
                : `${adapterDisplayName} 冷却期内放行一次真实尝试（${_cachedType} 类失败可能来自已断开的空闲连接，每冷却窗口仅探测1次）`
            );
            return null;
          }
        }
      } catch {
        /* 放行判定绝不阻断原有短路路径 */
      }
      if (process.env.KHY_GATEWAY_DEBUG === '1') {
        console.error(
          `[fast-fail] adapter=${adapterKey} state=${stateKey} type=${cached.errorType} model=${cached.model || '-'} current=${_currentAttemptModel} pinned=${options.userPinnedAdapter === true}/${options.strictPreferred === true} circuit=${cached.circuitOpen === true} remaining=${cached.remainingMs || 0}`,
        );
      }
      this._maybeScheduleCooldownSelfHealProbe(stateKey, cached, {
        emitStatus,
        adapterDisplayName,
        source: 'generate_skip',
      });
      if (cached.remainingMs > 0) {
        emitStatus(
          `${adapterDisplayName} 重试中（等待冷却窗口，约 ${Math.max(1, Math.ceil(cached.remainingMs / 1000))}s）`
        );
      }
      const cooldownSuffix =
        cached.remainingMs > 0
          ? ` (cooldown ${Math.max(1, Math.ceil(cached.remainingMs / 1000))}s)`
          : '';
      const cachedMsg = `recent ${cached.errorType} failure cached: ${cached.error}${cooldownSuffix}`;
      emitStatus(`跳过不稳定通道 ${adapterDisplayName}: ${cachedMsg}`);
      return {
        error: cachedMsg,
        rawError: cached.error,
        errorType: cached.errorType || 'unknown',
      };
    };

    // A delegation-stripped preferred adapter is absent from orderedAdapters BY DESIGN
    // (see the strip block above), so the terminal failure below would report a
    // registered, available channel as "not registered" and end the round with zero
    // attempts — leaving the native channels the strip intended to hand over to never
    // tried. Denying external delegation is not denying the task: relax the pin here
    // exactly like the two in-loop strict branches, which already gate on the same flag.
    if (
      strictPreferredOnly &&
      preferredAdapter &&
      preferredAdapter !== 'auto' &&
      !_delegationDeniedOnPreferred
    ) {
      const preferredEntry = orderedAdapters.find((a) => a.key === preferredAdapter);
      if (!preferredEntry) {
        const missingMsg = `preferred adapter "${preferredAdapter}" is not registered`;
        allAttempts.push({
          provider: preferredAdapter,
          adapterKey: preferredAdapter,
          success: false,
          error: missingMsg,
          statusCode: 0,
          errorType: 'unavailable',
        });
        return finishResult(
          {
            success: false,
            content: _prependFailureReason(
              buildPreferredAdapterRecoveryHint(preferredAdapter, missingMsg),
              allAttempts,
              4
            ),
            provider: 'none',
            adapter: 'none',
            preferredAdapter,
            actualAdapter: firstTriedAdapter,
            fallbackReason: missingMsg,
            attempts: allAttempts,
            errorType: 'unavailable',
          },
          { error: missingMsg }
        );
      }
      if (!preferredEntry.enabled) {
        const disabledMsg = `${preferredAdapter} disabled by configuration`;
        allAttempts.push({
          provider: preferredEntry.adapter.getStatus().name,
          adapterKey: preferredAdapter,
          success: false,
          error: disabledMsg,
          statusCode: 0,
          errorType: 'unavailable',
        });
        return finishResult(
          {
            success: false,
            content: _prependFailureReason(
              buildPreferredAdapterRecoveryHint(preferredAdapter, disabledMsg),
              allAttempts,
              4
            ),
            provider: 'none',
            adapter: 'none',
            preferredAdapter,
            actualAdapter: firstTriedAdapter,
            fallbackReason: disabledMsg,
            attempts: allAttempts,
            errorType: 'unavailable',
          },
          { error: disabledMsg }
        );
      }
    }

    // ── [DESIGN-ARCH-162 增补] 请求内「失败后重排」状态 ─────────────────────────
    // 借鉴 openrouter 的 failover:某 (adapter, model) 失败后把它剔除,对**剩余候选重新
    // 按模型级 rank 排序**再试,而不是沿固定 adapter 顺序盲走。只在 auto 模式且
    // KHY_ROUTE_APPLY 生效时启用;门控 KHY_AUTO_MODEL_RERANK(默认开,关=逐字节回退)。
    let _autoRerankEnabled = false;
    try {
      const _amrForRerank = require('./autoModelRouting');
      _autoRerankEnabled =
        preferredAdapter === 'auto' &&
        _amrForRerank.isEnabled(options.env || process.env) &&
        _amrForRerank.isRerankEnabled(options.env || process.env) &&
        require('./routingMode').isApplyEnabled(options.env || process.env);
    } catch {
      _autoRerankEnabled = false;
    }
    const _failedPairs = new Set(); // 归一后的 'adapter|model'
    const _failedPairTypes = new Map(); // 同上 key → errorType(判断是否模型级失败)
    const _rerankModels = new Map(); // adapter → 重排为该渠道挑中的模型
    let _autoRerankDue = false;
    let _autoRerankCount = 0;

    // 每次失败记录都带上「本次请求是否带附件」:带附件且失败属于「上游读不了该附件」的
    // 模型拒绝/不支持格式类时,_recordAdapterFailure 会判其为载荷级失败,不毒化整条通道
    // (否则一个坏文件会让后续连纯文本请求都被熔断 fast-fail)。用 live hasImageInput——
    // 图像 OCR 降级后它已被置 false,届时不再算带附件,正确。
    const _recordAdapterFailureWithAttachment = (key, type, msg, m = null) => {
      const _failedModel =
        (m && m.model != null && String(m.model).trim()) || _currentAttemptModel;
      if (_autoRerankEnabled && _failedModel) {
        try {
          const _pair = require('./modelHealthLedger').keyOf(key, _failedModel);
          if (_pair) {
            _failedPairs.add(_pair);
            _failedPairTypes.set(
              _pair,
              String(type || '')
                .trim()
                .toLowerCase()
            );
            _autoRerankDue = true;
          }
        } catch {
          /* 重排标记失败绝不影响失败记录主路径 */
        }
      }
      return this._recordAdapterFailure(scopedAdapterKey(key), type, msg, {
        ...(m || {}),
        model: _failedModel,
        // turnId 透传给模型粒度失败账本，使 failure 样本能连回同一轮的 select [DESIGN-ARCH-185] §3.5
        turnId: options.__khyTurnId || null,
        attachmentPresent:
          hasImageInput || (Array.isArray(options.documents) && options.documents.length > 0),
      });
    };

    // 用 index 循环代替 for-of，以支持 strict 放宽后从头重试更高优先级适配器。
    // 外层 cascadeLoop 包裹整轮级联:网络抖动使整轮耗尽且全为瞬态失败时,退避等待后清除
    // 相关通道的瞬态冷却并重跑整轮(上限 cascadeJitterRetryRounds),实现「自愈几轮」。
    let _triedAdapters = new Set();

    /**
     * 请求内失败后重排(借鉴 openrouter 的 failover):把本请求已失败的 (adapter, model)
     * 从候选里剔除,按模型级 rank 重新排剩余通道,并在下一次 for 迭代前生效。
     *
     * 两类动作:
     *   ① 同渠道换模型 —— 只有该渠道此前**只发生模型级失败**(model_not_found)时才做:
     *      这正是「一个坏默认模型毒化整渠道」的解法。channel 级失败(429/5xx/timeout)不换模型,
     *      因为换模型也躲不开通道冷却,只会白撞一次。
     *   ② 跨渠道重排 —— 剩余未试通道按 rank 位次排序,rank 外的通道保持原相对顺序垫后。
     *
     * 上限 2 次/请求(防 churn);只在 auto + S3 生效;任何异常都不影响级联主路径。
     */
    const _applyAutoRerank = () => {
      if (!_autoRerankEnabled || !_autoRerankDue) {
        return;
      }
      _autoRerankDue = false;
      if (_autoRerankCount >= 2) {
        return;
      }
      let v = null;
      try {
        v = require('./autoModelRouting').rank(
          this,
          options.taskType || 'conversation',
          {
            taskScale: options.taskScale,
            mode: _autoRerankMode,
            requiredContextTokens: _autoRerankRequiredContextTokens,
            capabilityRequired: _autoRerankCapability,
            exclude: Array.from(_failedPairs),
            max: 50,
          },
          options.env || process.env
        );
      } catch {
        v = null;
      }
      if (!v || !Array.isArray(v.ranked) || v.ranked.length === 0) {
        return;
      }

      const _head = orderedAdapters.slice(0, _adapterIdx);
      const _tail = orderedAdapters.slice(_adapterIdx);
      const _pos = new Map();
      v.ranked.forEach((r, i) => {
        const k = String(r.adapter || '').toLowerCase();
        if (!_pos.has(k)) {
          _pos.set(k, i);
        }
      });
      const _decorated = _tail.map((a, i) => ({
        a,
        i,
        tried: _triedAdapters.has(a.key),
        p: _pos.has(String(a.key || '').toLowerCase())
          ? _pos.get(String(a.key || '').toLowerCase())
          : Number.MAX_SAFE_INTEGER,
      }));
      _decorated.sort(
        (x, y) => (x.tried ? 1 : 0) - (y.tried ? 1 : 0) || x.p - y.p || x.i - y.i
      );
      let _nextOrder = [..._head, ..._decorated.map((d) => d.a)];

      // ① 同渠道换模型(仅模型级失败)
      const _top = v.ranked[0];
      let _sameChannel = false;
      if (_top && _top.adapter && _triedAdapters.has(_top.adapter)) {
        let _pair = '';
        try {
          _pair = require('./modelHealthLedger').keyOf(_top.adapter, _top.model) || '';
        } catch {
          _pair = '';
        }
        const _adapterLower = String(_top.adapter).toLowerCase();
        const _types = Array.from(_failedPairTypes.entries())
          .filter(([k]) => k.startsWith(`${_adapterLower}|`))
          .map(([, t]) => t);
        const _modelScoped = _types.length > 0 && _types.every((t) => t === 'model_not_found');
        let _cooled = null;
        try {
          _cooled =
            typeof this._getRecentFastFail === 'function'
              ? this._getRecentFastFail(_top.adapter)
              : null;
        } catch {
          _cooled = null;
        }
        const _cachedModel = _cooled ? String(_cooled.model || '').trim().toLowerCase() : '';
        const _cachedType = _cooled ? String(_cooled.errorType || '').toLowerCase() : '';
        // 与 modelNotFoundCooldownScope 同口径:冷却来自另一个模型的 model_not_found 时放行;
        // 其它冷却(429/5xx/timeout)照旧尊重 —— 换模型也躲不开通道级冷却。
        const _coolBypass =
          !_cooled ||
          (_cachedType === 'model_not_found' &&
            !!_cachedModel &&
            _cachedModel !== String(_top.model).trim().toLowerCase());
        const _entry = orderedAdapters.find(
          (a) => a && String(a.key || '').toLowerCase() === _adapterLower
        );
        if (
          _modelScoped &&
          _coolBypass &&
          _entry &&
          _entry.enabled &&
          _pair &&
          !_failedPairs.has(_pair)
        ) {
          const _headIdx = _nextOrder.findIndex(
            (a, i) =>
              i < _adapterIdx && a && String(a.key || '').toLowerCase() === _adapterLower
          );
          if (_headIdx >= 0) {
            _triedAdapters.delete(_entry.key);
            // 移出已试区这条 → 游标回退一格 → 插回游标:长度不变、不产生副本
            // (副本会在 _relaxRestart 从 0 重扫时多试一次),游标后的候选也不丢。
            _nextOrder.splice(_headIdx, 1);
            _adapterIdx -= 1;
            _nextOrder.splice(_adapterIdx, 0, _entry);
            _rerankModels.set(_entry.key, _top.model);
            _sameChannel = true;
          }
        }
      }

      orderedAdapters = _nextOrder;
      const _next =
        orderedAdapters.slice(_adapterIdx).find((a) => !_triedAdapters.has(a.key)) ||
        orderedAdapters[_adapterIdx] ||
        null;
      if (!_sameChannel && _next) {
        const _win = v.ranked.find(
          (r) => String(r.adapter || '').toLowerCase() === String(_next.key || '').toLowerCase()
        );
        if (_win && _win.model) {
          _rerankModels.set(_next.key, _win.model);
        }
      }
      _autoRerankCount += 1;
      try {
        emitStatus(
          `路由重排: 已剔除 ${_failedPairs.size} 个失败组合，下一候选 ` +
            (_sameChannel
              ? `${_top.adapter}/${_top.model}(同渠道换模型)`
              : _next
                ? `${_next.key}/${_rerankModels.get(_next.key) || '默认模型'}`
                : '无')
        );
      } catch {
        /* 状态行失败不影响级联 */
      }
      try {
        require('./autoModelRouting').observeRerank({
          turnId: options.__khyTurnId || null,
          at: Date.now(),
          failed: Array.from(_failedPairs).slice(0, 10),
          next: _sameChannel
            ? { adapter: _top.adapter, model: _top.model }
            : _next
              ? { adapter: _next.key, model: _rerankModels.get(_next.key) || null }
              : null,
          reason: _sameChannel ? 'same_channel_new_model' : 'ranked_order',
        });
      } catch {
        /* 样本落盘 fail-soft */
      }
    };

    // [181] 二期:环境级跳过状态袋(policyOn=回滚面;floor=本证据窗口;announced=单次宣布)。
    const _envGuard = { policyOn: options.fallbackOwnership !== false, localKeys: this._localAdapters, armed: false, floor: 0, announced: false };
    let _adapterIdx = 0;
    let _retryableFailoverCount = 0;
    cascadeLoop: while (true) {
      if (process.env.KHY_DEBUG_TOOLS === '1') {
        console.error(
          `[DEBUG-ADAPTER] cascadeLoop START ordered=${orderedAdapters.map((a) => a.key).join(',')}`
        );
      }
      for (; _adapterIdx < orderedAdapters.length; _adapterIdx++) {
        // 「本 attempt 是否已向用户吐出可见文本」—— 声明在**适配器循环**这一层，
        // 而不是 attempt 循环或 pool 重试循环里：那两个循环是兄弟（pool 循环在
        // attempt 循环之前开合），在任一个里声明另一个都读不到，会在运行时抛
        // ReferenceError 而不是编译期报错（这个坑本仓踩过一次，见 toolCalling.js 的
        // traceSessionId 注释）。每个 attempt / 每次 pool 重试开头显式复位。
        let attemptSawVisibleOutput = false;
        // strict 放宽后从头遍历，让 Kiro 等高优先级适配器也有机会兜底
        if (_relaxRestart) {
          _relaxRestart = false;
          // 从头重走限次:杜绝 strict 反复放宽导致的无限从头重启(1437 次膨胀的元凶之一)。
          _relaxRestartCount += 1;
          try {
            const { resolveMaxTotalAttempts } = require('./_gatewayHardDeadline');
            const cap = resolveMaxTotalAttempts(process.env);
            const restartCap = Number.isFinite(cap)
              ? Math.max(1, Math.min(4, Math.floor(cap / 12)))
              : Infinity;
            if (_relaxRestartCount > restartCap) {
              emitStatus(`级联从头重启已达上限(${restartCap})，停止重走`);
              break;
            }
          } catch {
            /* 判定失败 → 不额外限制(今日行为) */
          }
          _adapterIdx = -1; // for 的 _adapterIdx++ 会使其变为 0
          continue;
        }
        // 失败后重排必须在选 entry 之前:它可能改写 orderedAdapters 的当前位次。
        _applyAutoRerank();
        const entry = orderedAdapters[_adapterIdx];
        // 本通道上游调用起点(排除排队/限流等待),供成功延迟 EWMA。
        let _attemptStartedAt = 0;
    let _attemptAbortInfo = null;
        // 硬死线命中:返回 timeout 结构化结果(先于通用 cancelled 分支识别真实原因)。
        if (
          gatewayAbort.signal.aborted &&
          /hard timeout/i.test(normalizeAbortReason(gatewayAbort.signal.reason || ''))
        ) {
          const hardReason = normalizeAbortReason(gatewayAbort.signal.reason);
          emitStatus(`网关硬超时，终止级联(${hardReason})`);
          return finishResult(
            {
              success: false,
              content: `请求超时: 已达网关硬超时上限(${hardReason})`,
              provider: 'none',
              adapter: 'none',
              attempts: allAttempts,
              errorType: 'timeout',
            },
            { error: hardReason }
          );
        }
        // 级联总次数封顶:跨所有重试维度的聚合上限,兜住病态 churn(门控关 → 不封顶,今日行为)。
        try {
          const { shouldStopForAttemptCap } = require('./_gatewayHardDeadline');
          if (shouldStopForAttemptCap(_totalAdapterAttempts, process.env)) {
            emitStatus(`级联尝试已达总次数上限(${_totalAdapterAttempts})，终止本次请求`);
            return finishResult(
              {
                success: false,
                content: `请求超时: 网关级联尝试已达总次数上限(${_totalAdapterAttempts})`,
                provider: 'none',
                adapter: 'none',
                attempts: allAttempts,
                errorType: 'timeout',
              },
              { error: `gateway attempt cap (${_totalAdapterAttempts})` }
            );
          }
        } catch {
          /* 判定失败 → 不封顶(今日行为) */
        }
        // Gateway idle watchdog: only terminates when the full chain stops making progress.
        // 必须先于下方的通用 abort 分支判定，否则空闲保护的专项提示永远不可达。
        if (
          gatewayAbort.signal.aborted &&
          /gateway idle timeout/i.test(normalizeAbortReason(gatewayAbort.signal.reason || ''))
        ) {
          const idleReason = normalizeAbortReason(gatewayAbort.signal.reason);
          emitStatus(`网关链路空闲保护触发(${idleReason})，终止级联`);
          return finishResult(
            {
              success: false,
              content: `请求超时: 网关链路空闲保护触发（${idleReason}）`,
              provider: 'none',
              adapter: 'none',
              attempts: allAttempts,
              errorType: 'timeout',
            },
            { error: idleReason }
          );
        }
        if (gatewayAbort.signal.aborted) {
          return finishResult(
            buildCancelledResult(
              normalizeAbortReason(gatewayAbort.signal.reason || getAbortReason())
            ),
            {
              error: `Cancelled: ${normalizeAbortReason(gatewayAbort.signal.reason || getAbortReason())}`,
            }
          );
        }
        // [DESIGN-ARCH-139] 一期:strict 钉选下的非首选通道跳过必须留痕。
        // 旧行为:静默 continue → 整轮零 attempts → 信封只能报 NO_ATTEMPT
        // (「注册表为空或全部未就绪」的猜测,掩盖了真正的钉选原因)。
        // 记录与既有 virtualSkip 同型(manual-relay :3934 / 冷却 :4090),
        // _pickPrimaryCause 会把 virtualSkip 排在实失败之后,不毒化诊断与熔断。
        if (
          strictPreferredOnly &&
          String(preferredAdapter || '').trim() !== '' &&
          String(preferredAdapter || '').trim().toLowerCase() !== 'auto' &&
          entry.key !== preferredAdapter &&
          !_delegationDeniedOnPreferred
        ) {
          const _skipAlreadyLogged = allAttempts.some(
            (a) => a && a.adapterKey === entry.key && a.errorType === 'strict_pinned_skip'
          );
          if (!_skipAlreadyLogged) {
            allAttempts.push({
              provider: entry.key,
              adapterKey: entry.key,
              success: false,
              error: `${entry.key} skipped: strict pinned to ${preferredAdapter}, fallback suppressed`,
              statusCode: 0,
              errorType: 'strict_pinned_skip',
              virtualSkip: true,
            });
            emitStatus(`strict 钉选(${preferredAdapter})生效,跳过 ${entry.key},本轮不回退`);
          }
          continue;
        }
        if (_triedAdapters.has(entry.key)) {
          continue;
        }
        if (!entry.enabled) {
          // [DESIGN-ARCH-139] 一期:disabled 跳过同样留痕(旧行为静默,是零尝试的
          // 另一条生产路径)。文本含 "disabled by configuration",信封可据此路由到
          // CHANNEL_UNAVAILABLE 并给出「gateway status / gateway model」的正确指引。
          const _disabledAlreadyLogged = allAttempts.some(
            (a) => a && a.adapterKey === entry.key && a.errorType === 'adapter_disabled'
          );
          if (!_disabledAlreadyLogged) {
            allAttempts.push({
              provider: entry.key,
              adapterKey: entry.key,
              success: false,
              error: `${entry.key} skipped: disabled by configuration`,
              statusCode: 0,
              errorType: 'adapter_disabled',
              virtualSkip: true,
            });
          }
          continue;
        }
        // [181] 二期(D2/消费点一):环境级(跨通道网络不可达)成立后,跳过剩余远端/桥接类
        // 适配器(本地通道仍可尝试);留痕同 strict_pinned_skip 的 virtualSkip 型,不毒化熔断;
        // 回滚面 options.fallbackOwnership=false 时 _planEnvOutageSkipStep 恒空转。
        const _envStep = _planEnvOutageSkipStep(_envGuard, entry.key, allAttempts);
        if (_envStep.arm) _envGuard.armed = true;
        if (_envStep.statusText) { _envGuard.announced = true; emitStatus(_envStep.statusText); }
        if (_envStep.skip) { if (_envStep.skipEntry) allAttempts.push(_envStep.skipEntry); continue; }
        // 一次外部委派被拒后，本轮其余外部 key 直接跳过（不再弹卡）：用户的拒绝是对
        // 「把活交给外部智能体」这件事本身的拒绝。留痕走 virtualSkip 同型（不毒化冷却）。
        if (delegationGate.shouldSilenceExternalOnRoundDenial(entry.key, _delegationDeniedThisRound)) {
          const _skipAlreadyLogged = allAttempts.some(
            (a) => a && a.adapterKey === entry.key && a.errorType === 'delegation_denied_skip'
          );
          if (!_skipAlreadyLogged) {
            emitStatus(`外部智能体通道 ${entry.key} 本轮已有委派被拒，已跳过（不再询问）`);
            allAttempts.push({
              provider: entry.key,
              adapterKey: entry.key,
              success: false,
              error: `${entry.key} skipped: external delegation already declined this round`,
              statusCode: 0,
              errorType: 'delegation_denied_skip',
              virtualSkip: true,
            });
          }
          continue;
        }
        if (!firstTriedAdapter) {
          firstTriedAdapter = entry.key;
        }
        _triedAdapters.add(entry.key);
        _totalAdapterAttempts += 1; // 计入级联总次数封顶
        // Reset the shrink-priority floor when entering a NEW adapter: a
        // context-overflow shrink is specific to the adapter/model that
        // overflowed, so the floor must only constrain in-place retries of that
        // same adapter. Carrying it across the cascade would pollute later
        // adapters' preflight maxTokens resolution. contextOverflowAdjusted
        // intentionally stays request-level (at most 1 adjustment per request).
        _maxTokensShrunkTo = 0;
        const adapterDisplayName = entry.adapter.getStatus().name;
        if (process.env.KHY_DEBUG_TOOLS === '1') {
          console.error(
            `[DEBUG-ADAPTER] cascade: key=${entry.key} name=${adapterDisplayName} available=${entry.available}`
          );
        }
        // 自动切换透明化(AGENTS 规则 2:动作+目标+进度):上一个通道失败后切到下一个
        // 通道时,无条件向用户说明原通道、失败原因、新通道与级联进度,而非静默换道。
        {
          const _prevAttempt = allAttempts.length > 0 ? allAttempts[allAttempts.length - 1] : null;
          if (_prevAttempt && _prevAttempt.success === false) {
            const _prevWhy = String(_prevAttempt.error || _prevAttempt.errorType || 'unknown')
              .replace(/\s+/g, ' ')
              .slice(0, 120);
            emitStatus(
              `通道 ${_prevAttempt.provider} 不可用（${_prevWhy}），已切换到 ${adapterDisplayName}，第 ${_triedAdapters.size}/${orderedAdapters.length} 个适配器`
            );
          }
        }
        if (_isVerbose) {
          emitStatus(`尝试通道: ${adapterDisplayName}`);
        }
        // 人肉中转(relay/clipboard)需人在场复制粘贴,绝不作为自动兜底;仅用户显式指定时放行。
        // 跳过后让本地模式(ollama/localLLM)成为真正的自动终端兜底;云端+本地都不可用时走末尾
        // 失败引导而非静默进入 5 分钟等人的剪贴板循环。门控 KHY_MANUAL_RELAY_NO_AUTO_FALLBACK(默认开)。
        if (
          this._isManualFallbackOnlyKey(entry.key) &&
          shouldSkipManualRelayInAutoCascade(
            {
              isManualFallbackOnly: true,
              adapterKey: entry.key,
              preferredAdapter,
              forceAdapter: options.forceAdapter,
            },
            process.env
          )
        ) {
          emitStatus(`${adapterDisplayName} 需人工复制粘贴，自动级联跳过(如需请显式选择该通道)`);
          allAttempts.push({
            provider: adapterDisplayName,
            adapterKey: entry.key,
            success: false,
            error: `${adapterDisplayName} skipped: manual relay is not an automatic fallback`,
            statusCode: 0,
            errorType: 'manual_fallback_skipped',
            virtualSkip: true,
          });
          continue;
        }
        const allowOllamaOnDemand = entry.key === 'ollama' && preferredAdapter === 'ollama';
        // ── 级联模型作用域(KHY_CASCADE_MODEL_SCOPE,默认开)──────────────────
        // 回落到**非首选**通道时,不把只属于首选通道的模型名递过去(它对该通道多半不存在
        // → 必然 404 → 重试才答出话,白付一个往返)。丢弃 = null = 用该通道自有默认模型,
        // 与 normalizeModelForAdapter 的既定丢弃语义一致。门关则恒携带,逐字节回退今日行为。
        // 与下方既有的 `preferredAdapter === 'ollama' → null` 同源——那是本规则的单通道特例。
        let _carryPreferredModel = true;
        try {
          const _scope = require('./cascadeModelScope');
          _carryPreferredModel =
            !_scope.isEnabled(process.env) ||
            _scope.shouldCarryPreferredModel(entry.key, preferredAdapter);
        } catch {
          /* 叶子不可用 → 维持今日行为 */
        }
        // 请求内重排为这个渠道挑中的模型优先于全局 options.model(只作用在它自己的渠道,
        // 不把 A 渠道的模型名带给 B —— 那正是 cascadeModelScope 要消灭的 404 往返)。
        const _rerankModel = _rerankModels.get(entry.key);
        const adapterOptions = {
          ...options,
          _khyVisibleUserStream: !!originalOnChunk,
          model: _rerankModel
            ? normalizeModelForAdapter(entry.key, _rerankModel)
            : allowOllamaOnDemand || entry.key === 'ollama'
              ? normalizeModelForAdapter(entry.key, options.model)
              : preferredAdapter === 'ollama' || !_carryPreferredModel
                ? null
                : normalizeModelForAdapter(entry.key, options.model),
        };
        // 工具线材加固档：仅在 400/422 之后设置，让这次重试换上压缩过的工具表。
        if (toolWireHardened && Array.isArray(options.tools)) {
          adapterOptions.tools = toolWireHardened.defs;
        }
        // ── Preflight dynamic max_tokens resolution (KHY_MAX_TOKENS_AUTO_RESOLVE,
        // default on) ── derive a safe completion budget from known model metadata
        // (context window cache + model output limit cache + prompt estimate)
        // instead of leaving small adapter fallbacks (e.g. 1024) to truncate the
        // answer. Only injects when the policy resolves a concrete value; unknown
        // metadata → abstain, adapter fallbacks stay authoritative (fail-soft).
        if (_isFlagEnabled('KHY_MAX_TOKENS_AUTO_RESOLVE', process.env)) {
          try {
            const _policy = require('./maxTokensPolicy');
            const { estimateTokens: _estTokens } = require('../tokenPricing');
            const _pfModel = String(adapterOptions.model || options.model || '').trim();
            let _pfPromptTokens =
              _estTokens(String(prompt || '')) + _estTokens(String(options.system || ''));
            if (Array.isArray(options.messages)) {
              for (const _m of options.messages) {
                const _c = _m && _m.content;
                _pfPromptTokens += _estTokens(
                  typeof _c === 'string' ? _c : JSON.stringify(_c || '')
                );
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
              // Shrink-priority: after an in-request overflow shrink, never raise
              // maxTokens above the shrunk value again (shrink beats preflight).
              const _pfMax =
                _maxTokensShrunkTo > 0
                  ? Math.min(_pfDecision.maxTokens, _maxTokensShrunkTo)
                  : _pfDecision.maxTokens;
              adapterOptions.maxTokens = _pfMax;
              adapterOptions._maxTokensPolicy = {
                source: _pfDecision.source,
                preflightMax: _pfMax,
                shrunk: _maxTokensShrunkTo > 0,
              };
            }
          } catch {
            /* fail-soft: keep caller-supplied / adapter fallback maxTokens */
          }
        }
        // 刷新本轮实际送出的模型串(捕获复合 id 是否被剥:strip 关时此处即复合串,是 404 的真凶),
        // 供 model_not_found 冷却按模型放行与失败记录归因共用。
        _currentAttemptModel = String(adapterOptions.model || options.model || '').trim();
        const languageRecoveryState = {
          prompt,
          retriesUsed: 0,
          maxRetries: _resolveCodexChineseRecoveryRetryBudget(entry.key, prompt, adapterOptions),
        };

        // Re-check availability for api adapter (keys might have changed)
        if (entry.key === 'api') {
          entry.available = entry.adapter.detect();
        }

        if (
          !entry.available &&
          entry.key !== 'relay' &&
          !(entry.key === 'relay_api' && options.apiEndpoint && options.apiKey) &&
          !allowOllamaOnDemand &&
          !options.forceAdapter
        ) {
          emitStatus(`${adapterDisplayName} 不可用，跳过`);
          // virtualSkip 与 :4998 冷却跳过、:5620/:6324 gatewaySkipFastFail 同语义：
          // 本机没装/没启用的通道从未发起请求，不是本次请求的失败。此前漏标它，
          // 失败墙把它与真实失败平级罗列（2026-11-30 用户实测 15 条墙里 12 条是它），
          // 「内部已尝试 N 次请求」也把它算成发出去的请求。
          allAttempts.push({
            provider: adapterDisplayName,
            adapterKey: entry.key,
            success: false,
            error: `${adapterDisplayName} unavailable`,
            statusCode: 0,
            errorType: 'unavailable',
            virtualSkip: true,
          });
          if (preferredAdapter && entry.key === preferredAdapter && !failedPreferredReason) {
            failedPreferredReason = `${preferredAdapter} unavailable`;
          }
          if (_maybeRelaxEnvPinnedUnavailable(entry.key, '不可用')) {
            continue;
          }
          if (strictPreferredOnly && entry.key === preferredAdapter) {
            const baseContent = [
              `已选择模型通道不可用: ${preferredAdapter}。`,
              '',
              '建议下一步:',
              '  1) 运行 `khy gateway status` 查看各通道实测状态',
              '  2) 运行 `khy gateway model` 仅选择”可执行”模型',
              '  3) 若仍失败，检查登录状态或网络',
              `  4) 运行 \`khy gateway reconnect ${preferredAdapter}\` 强制重新连接`,
            ].join('\n');
            return finishResult(
              {
                success: false,
                content: _prependFailureReason(baseContent, allAttempts, 6),
                provider: 'none',
                adapter: 'none',
                preferredAdapter,
                actualAdapter: firstTriedAdapter,
                fallbackReason:
                  failedPreferredReason || `preferred adapter ${preferredAdapter} unavailable`,
                attempts: allAttempts,
                errorType: 'unavailable',
              },
              {
                error: failedPreferredReason || `preferred adapter ${preferredAdapter} unavailable`,
              }
            );
          }
          continue;
        }

        const recentFailInfo = await inspectCachedFastFail(entry.key, adapterDisplayName);
        if (recentFailInfo) {
          allAttempts.push({
            provider: adapterDisplayName,
            adapterKey: entry.key,
            success: false,
            error: recentFailInfo.error,
            statusCode: 0,
            errorType: recentFailInfo.errorType,
            virtualSkip: true,
          });
          if (preferredAdapter && entry.key === preferredAdapter && !failedPreferredReason) {
            failedPreferredReason = recentFailInfo.rawError || recentFailInfo.error;
          }
          if (_maybeRelaxEnvPinnedUnavailable(entry.key, '处于失败冷却')) {
            continue;
          }
          if (strictPreferredOnly && entry.key === preferredAdapter) {
            // 限流终局 OCR 兜底:用户钉选的视觉通道正处于瞬态冷却(如 429),此刻重试无意义,
            // 但手里握着图 → 先退回本地 OCR 把图中文字读出来诚实作答,而非甩缓存的冷却消息。
            if (hasImageInput && Array.isArray(options.images) && options.images.length) {
              const _ocrRescued = tryRateLimitOcrRescue({
                images: options.images,
                prompt,
                errorType: recentFailInfo.errorType,
                finishResult,
                allAttempts,
                emitStatus,
                env: process.env,
              });
              if (_ocrRescued) {
                return _ocrRescued;
              }
            }
            return finishResult(
              {
                success: false,
                content: _prependFailureReason(
                  buildPreferredAdapterRecoveryHint(
                    preferredAdapter,
                    recentFailInfo.rawError || recentFailInfo.error,
                    recentFailInfo.errorType,
                    undefined,
                    hasImageInput
                  ),
                  allAttempts,
                  6
                ),
                provider: 'none',
                adapter: 'none',
                preferredAdapter,
                actualAdapter: firstTriedAdapter,
                fallbackReason:
                  failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                attempts: allAttempts,
                errorType: recentFailInfo.errorType || 'unavailable',
              },
              { error: failedPreferredReason || `preferred adapter ${preferredAdapter} failed` }
            );
          }
          continue;
        }

        // If user preferred adapter is unavailable/unstable, fail over quickly.
        // Skip anti-ban delay on non-preferred adapters during this failover window.
        const skipRateLimit = !!(
          preferredAdapter &&
          failedPreferredReason &&
          entry.key !== preferredAdapter
        );
        const defaultTimeoutByAdapter = {
          claude: 300000,
          codex: 180000,
          cli: 300000,
          localLLM: 120000,
          ollama: 180000,
        };
        let fallbackTimeout = defaultTimeoutByAdapter[entry.key] || 60000;
        if (isSmallTask) {
          const codexSmallTaskCap = _parseMs(
            process.env.GATEWAY_CODEX_SMALL_TASK_TIMEOUT_MS || '120000',
            120000,
            30000
          );
          const defaultGeneralSmallTaskCap = _parseMs(
            process.env.GATEWAY_GENERAL_SMALL_TASK_TIMEOUT_MS ||
              process.env.KHY_GENERAL_SMALL_TASK_TIMEOUT_MS ||
              '120000',
            120000,
            30000
          );
          const claudeSmallTaskCap = _parseMs(
            process.env.GATEWAY_CLAUDE_SMALL_TASK_TIMEOUT_MS ||
              process.env.KHY_CLAUDE_SMALL_TASK_TIMEOUT_MS ||
              '90000',
            90000,
            10000
          );
          const cliSmallTaskCap = _parseMs(
            process.env.GATEWAY_CLI_SMALL_TASK_TIMEOUT_MS || String(defaultGeneralSmallTaskCap),
            defaultGeneralSmallTaskCap,
            30000
          );
          const imageSmallTaskCap = _parseMs(
            process.env.GATEWAY_IMAGE_SMALL_TASK_TIMEOUT_MS ||
              process.env.KHY_IMAGE_SMALL_TASK_TIMEOUT_MS ||
              '120000',
            120000,
            30000
          );
          const localLlmSmallTaskCap = _parseMs(
            process.env.GATEWAY_LOCAL_LLM_SMALL_TASK_TIMEOUT_MS || '90000',
            90000,
            30000
          );
          const ollamaSmallTaskCap = _parseMs(
            process.env.GATEWAY_OLLAMA_SMALL_TASK_TIMEOUT_MS || '180000',
            180000,
            30000
          );
          // 通用兜底小任务上限(I1 修复:此前是**唯一**没有 env 覆盖、且最紧的裸 30000)。
          // relay/api/gemini/glm 等通道(最常见运行路径)的小任务(prompt ≤220 字符,如交互式
          // 短问 / /goal 单轮)全落这里,模型思考 >30s 即被 adapter 超时中断——而其余分支底线全 ≥90s。
          // 门 KHY_GENERIC_SMALL_TASK_RELAX(默认开)开 → 抬到 90s 且可经 env 覆盖;门关 → 裸 30000 字节等价。
          const _relaxOff = new Set(['0', 'false', 'off', 'no']);
          const genericRelaxOn = !_relaxOff.has(
            String(process.env.KHY_GENERIC_SMALL_TASK_RELAX || '')
              .trim()
              .toLowerCase()
          );
          const genericSmallTaskCap = genericRelaxOn
            ? _parseMs(process.env.GATEWAY_GENERIC_SMALL_TASK_TIMEOUT_MS || '90000', 90000, 30000)
            : 30000;
          let fastCap =
            entry.key === 'localLLM'
              ? localLlmSmallTaskCap
              : entry.key === 'ollama'
                ? ollamaSmallTaskCap
                : entry.key === 'codex'
                  ? codexSmallTaskCap
                  : entry.key === 'claude'
                    ? claudeSmallTaskCap
                    : entry.key === 'cli'
                      ? cliSmallTaskCap
                      : genericSmallTaskCap;

          // Image + execution tasks frequently exceed the generic 30s "small task"
          // cap (e.g. model reasoning + file writes). Relax timeout to avoid false
          // adapter timeout failures in these flows.
          if (hasImageInput) {
            if (entry.key === 'codex') {
              fastCap = Math.max(fastCap, imageSmallTaskCap);
            } else if (entry.key === 'localLLM' || entry.key === 'ollama') {
              fastCap = Math.max(fastCap, 120000);
            } else {
              fastCap = Math.max(fastCap, imageSmallTaskCap);
            }
          }
          // 通用通道(api/relay/gemini/glm...)没有专属默认，上一步的 60000 会把
          // 刚抬到 90s 的 genericSmallTaskCap 再压回去 —— fastCap 既是上限也是
          // 通用通道的目标值；只有带专属默认的通道(claude/codex/cli/本地)才取 min。
          fallbackTimeout = defaultTimeoutByAdapter[entry.key]
            ? Math.min(fallbackTimeout, fastCap)
            : fastCap;
        } else if (isLargeTask) {
          const largeTaskFloor = _parseMs(
            process.env.GATEWAY_LARGE_TASK_ADAPTER_TIMEOUT_MS ||
              process.env.KHY_AI_REQUEST_TIMEOUT_LARGE_MS ||
              '900000',
            900000,
            90000
          );
          const steadyFloor =
            entry.key === 'localLLM' || entry.key === 'ollama'
              ? Math.max(240000, largeTaskFloor)
              : Math.max(90000, largeTaskFloor);
          fallbackTimeout = Math.max(fallbackTimeout, steadyFloor);
        }
        const PER_ADAPTER_TIMEOUT_MS = this._resolveAdapterTimeoutMs(entry.key, fallbackTimeout);
        const recordFailureEarly = async (rawResult) => {
          if (!rawResult || rawResult.success !== false) {
            return;
          }
          const sc = rawResult.statusCode || 0;
          const errType = rawResult.errorType || classifyError(sc, rawResult.error);
          await _recordAdapterFailureWithAttachment(
            entry.key,
            errType,
            rawResult.error || 'unknown'
          );
        };
        const recordThrownFailureEarly = async (err, abortSignal = null) => {
          if (!err) {
            return;
          }
          const sc = err.status || err.statusCode || err.response?.status || 0;
          let errorType = classifyError(sc, err.message);
          let errorMessage = err.message || 'unknown';
          if (abortSignal && abortSignal.aborted) {
            const abortReason = normalizeAbortReason(abortSignal.reason);
            // Anti-jitter: a language-mismatch abort is an INTENTIONAL internal correction
            // (the chunk gate aborted the attempt to re-issue it with a Chinese-recovery prompt),
            // NOT a channel fault. Recording it as a failure poisons the channel with a cooldown,
            // which then fast-fails the very recovery retry it is supposed to enable. Skip recording
            // entirely — the dedicated language-recovery path (resolveAttemptLanguageMismatch) owns it.
            if (
              /language mismatch/i.test(abortReason) ||
              /language mismatch/i.test(String(errorMessage))
            ) {
              return;
            }
            if (/idle timeout/i.test(abortReason)) {
              // When gateway-side idle timeout actively aborts the adapter process,
              // downstream bridges may surface a generic "canceled". Keep it as timeout.
              errorType = 'timeout';
              if (!errorMessage || /\bcancel(?:ed|led)\b/i.test(String(errorMessage))) {
                errorMessage = abortReason;
              }
            }
          }
          await _recordAdapterFailureWithAttachment(entry.key, errorType, errorMessage);
        };

        // API Key Pool integration: for relay/api adapters, try multiple keys
        let poolProvider = null;
        try {
          const pool = require('../apiKeyPool');
          pool.init();
          // Map adapter key to pool provider
          if (entry.key === 'relay_api' || entry.key === 'relay') {
            // Caller-supplied endpoint+key (ccSwitch relay bridge) must win over
            // the env relay pool, which would otherwise overwrite model/key/endpoint.
            poolProvider =
              entry.key === 'relay_api' && options.apiEndpoint && options.apiKey ? null : 'relay';
          } else if (entry.key === 'api') {
            // 默认模型兜底：无显式模型、无显式 pool/provider 提示、且 habit 偏好未注入（健康
            // 评估软降权/无习惯数据）时，消费用户在 model_overrides.json 为 api 适配器设定的
            // defaultModel。此前该配置仅用于 UI 列表 isDefault 标注、运行时无人消费 → 空 model
            // 解析不出 pool → 无 key 直连必「All providers failed」并污染 fast-fail 冷却缓存。
            // 调用方已显式指定 apiPoolProvider/provider 时不介入（那走池默认模型路径）。零硬
            // 编码：值全部来自用户配置文件；fail-soft：读取异常/未配置 → 保持原空 model 行为。
            if (
              !String(adapterOptions.model || '').trim() &&
              !String(adapterOptions.apiPoolProvider || '').trim() &&
              !String(adapterOptions.provider || '').trim()
            ) {
              try {
                const curated = require('./modelCuration').getAdapterOverride('api');
                const curatedDefault = String((curated && curated.defaultModel) || '').trim();
                if (curatedDefault) {
                  adapterOptions.model = curatedDefault;
                }
              } catch {
                /* 配置不可用 → 保持原行为 */
              }
            }
            poolProvider = _resolveApiPoolProviderForRequest(adapterOptions);
          }
          if (poolProvider) {
            // Determine pool providers to try: primary + fallbacks (if configured via GATEWAY_API_POOL_FALLBACK)
            // Format: "primary:fallback1,primary:fallback2" or "primary:fallback1,other:fallback2"
            let poolProvidersToTry = [poolProvider];
            try {
              const fallbackRaw = String(process.env.GATEWAY_API_POOL_FALLBACK || '').trim();
              if (fallbackRaw) {
                const entries = fallbackRaw
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean);
                for (const fbEntry of entries) {
                  const parts = fbEntry
                    .split(':')
                    .map((s) => s.trim())
                    .filter(Boolean);
                  if (parts.length >= 2 && parts[0] === poolProvider) {
                    for (let fi = 1; fi < parts.length; fi++) {
                      if (parts[fi] && !poolProvidersToTry.includes(parts[fi])) {
                        poolProvidersToTry.push(parts[fi]);
                      }
                    }
                  }
                }
              }
            } catch {
              /* ignore fallback parse errors */
            }
            // 非 auto 钉选了具体模型：不得跨池换到后备 provider 的默认模型，只留在所选池。
            if (_keepPinnedModel && poolProvider) {
              poolProvidersToTry = [poolProvider];
            }
            // [T-049] 池级级联候选:以上「主池 + env fallback」是今日行为,逐字节保留;
            // 门控 KHY_API_POOL_CASCADE 默认开时,按池健康枚举追加可用池有序清单
            // (判据单一真源 cliFailureEnvelope.enumerateUsableApiPools,与失败信封共用,
            // 治「信封说可用、级联说没这门」的两面声明)。strict/userPinned 不让步
            // (T-005 fail-fast 语义不动);仅 api 条目享受——relay_api/relay 的 relay 池是
            // 另一类通道,不并入 api 池清单。_legacyPoolCandidateCount 是「今日行为区间」
            // 的下界:门控关时没有级联池入列,后续换池播报据此逐字节回退静默切换。
            const _poolCascadeOn =
              entry.key === 'api' &&
              !strictPreferredOnly &&
              !userPinnedAdapter &&
              !_keepPinnedModel &&
              // 显式模型钉选（含 auto + env GATEWAY_PREFERRED_MODEL）不跨池换 provider。
              !_explicitModelPinFromPreferred &&
              _isFlagEnabled('KHY_API_POOL_CASCADE', process.env);
            const _legacyPoolCandidateCount = poolProvidersToTry.length;
            if (_poolCascadeOn) {
              for (const _cascadePool of _collectApiPoolCascadeCandidates({
                pool,
                exclude: poolProvidersToTry,
                defaultModelFor: _defaultModelForApiPoolProvider,
                allowCascade: true,
                env: process.env,
              })) {
                poolProvidersToTry.push(_cascadePool);
              }
            }
            const _familyPoolOptions = requestContext.profileId
              ? { profileId: requestContext.profileId, keyRefs: profile && profile.keyRefs }
              : {};
            poolProvidersToTry = require('./familyCandidatePolicy').filterPoolProviders(
              poolProvidersToTry,
              { ...familyPolicyOptions, profile }
            );
            // [T-049] 真实尝试过的池有序清单:换池播报与耗尽播报只列实际撞过的池(零编造)。
            const _attemptedPoolProviders = [];
            // Try each pool provider in order (primary first, then fallbacks)
            poolLoop: for (let pIdx = 0; pIdx < poolProvidersToTry.length; pIdx++) {
              poolProvider = poolProvidersToTry[pIdx];
              const hasDirectFamilyCredential = Boolean(
                requestContext.profileId && adapterOptions.apiKey && adapterOptions.apiEndpoint
              );
              if (!hasDirectFamilyCredential && !pool.hasAvailableKeys(poolProvider, _familyPoolOptions)) {
                // [T-058] 无 key 跳过：留痕 + 播报（判据/门控/回退见 _tracePoolNoKeySkip 头注）；决策不变仍 continue。
                _tracePoolNoKeySkip(poolProvider, {
                  adapterKey: entry.key,
                  adapterDisplayName,
                  allAttempts,
                  emitStatus,
                });
                continue;
              }
              // 回退到后备 provider 时，自动切换模型为后备 provider 的默认模型
              if (pIdx > 0 && !_keepPinnedModel) {
                const fbDefaultModel = _defaultModelForApiPoolProvider(poolProvider);
                // [T-056] 取不到默认模型时绝不静默复用旧 composite:旧复合串的模型段属于
                // **上一个**池,原样发到新池端点即「把不是这个池的模型发给这个池」
                // (用户实测 404 model_not_found 的病因,cc-switch 等池默认模型为「—」)。
                // 改为从该池登记数据里选一个它真实拥有的模型;一个都选不出 → 跳过该池
                // (没有已知模型的池不配承接任意模型)并如实播报,绝不静默。
                const cascadeModel =
                  fbDefaultModel ||
                  _pickModelForCascadePool(
                    poolProvider,
                    _bareModelFromRoutingId(adapterOptions.model)
                  );
                if (!cascadeModel) {
                  emitStatus(
                    `跳过密钥池 ${poolProvider}: 无默认模型且无登记模型清单，不默认复用其它池的模型`
                  );
                  continue;
                }
                adapterOptions.model = `api:${poolProvider}:${cascadeModel}`;
                // 刷新本轮模型串:冷却按池放行与失败归因需据此识别已切到后备池,
                // 否则仍拿着主池模型串比对 → 同池判定 → 后备池被主池冷却 virtualSkip。
                _currentAttemptModel = String(adapterOptions.model || '').trim();
                // [T-049] 换池播报(仅门控开的级联池;env fallback 在 legacy 区间内,
                // 不播——逐字节回退今日静默切换)。emitStatus 进 TUI 状态行;onFallback
                // 让 TUI 打「通道不可用 → 准备切换」步骤行并撤回已流出草稿。
                // [T-056] 默认模型走既有文案(逐字节不变);登记清单选出的模型用
                // 「模型 X」措辞,不冒充「默认」。
                if (pIdx >= _legacyPoolCandidateCount) {
                  const _modelSeg = fbDefaultModel
                    ? `（默认模型 ${fbDefaultModel}）`
                    : `（模型 ${cascadeModel}）`;
                  const _poolFrom =
                    _attemptedPoolProviders[_attemptedPoolProviders.length - 1] ||
                    poolProvidersToTry[0];
                  emitStatus(
                    `密钥池不可用，切换密钥池: ${_poolFrom} → ${poolProvider}${_modelSeg}`
                  );
                  emitAdapterFallbackReset();
                  if (options.onFallback) {
                    try {
                      options.onFallback({
                        failedAdapter: `${adapterDisplayName} [密钥池 ${_poolFrom}]`,
                        failedError: `密钥池 ${_poolFrom} 不可用，切换到下一可用池`,
                        failedErrorType: 'pool_exhausted',
                        nextAdapter: `${adapterDisplayName} [密钥池 ${poolProvider}]`,
                        fromPool: _poolFrom,
                        nextPool: poolProvider,
                      });
                    } catch (fallbackErr) {
                      emitStatus(
                        `Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`
                      );
                    }
                  }
                }
              }
              _attemptedPoolProviders.push(poolProvider);
              // Pool-based multi-key retry loop
              const maxPoolRetries = Math.max(
                1,
                parseInt(process.env.GATEWAY_POOL_MAX_RETRIES || '5', 10) || 5
              );
              const poolStrategy = keySelector.resolveStrategy(poolProvider);
              const attemptedPoolKeyIds = new Set();
              const slots = require('../concurrencySlots');
              for (let pi = 0; pi < maxPoolRetries; pi++) {
                attemptSawVisibleOutput = false; // 每次 pool 重试重新计（适配器层声明）
                let candidates =
                  typeof pool.listAvailableKeys === 'function'
                    ? pool.listAvailableKeys(poolProvider)
                    : [];
                if (candidates.length === 0) {
                  // [T-058] 同类无 key 路径（进池后键冷却/占满）：同一留痕（同池去重），决策仍 break 不变。
                  _tracePoolNoKeySkip(poolProvider, {
                    adapterKey: entry.key,
                    adapterDisplayName,
                    allAttempts,
                    emitStatus,
                  });
                  break;
                }

                const freshCandidates = candidates.filter((c) => !attemptedPoolKeyIds.has(c.keyId));
                if (freshCandidates.length > 0) {
                  candidates = freshCandidates;
                } else {
                  // 没有未尝试的 key：绝不把同一把 key 再打一遍。旧行为在单 key 池上
                  // 会把同一个 400/401/429 重放 3–6 次（2026-12-15 实测），既慢又掩盖
                  // 真因。退出池循环，把「是否退避重试」交给外层 attempt 预算。
                  emitStatus(
                    `池 ${poolProvider} 已无未尝试的 key，退出同池重试（交给外层退避）`
                  );
                  break;
                }

                const selected = keySelector.selectCandidate(candidates, {
                  provider: poolProvider,
                  strategy: poolStrategy,
                });
                if (!selected) {
                  break;
                }
                attemptedPoolKeyIds.add(selected.keyId);

                const picked =
                  typeof pool.pickById === 'function'
                    ? pool.pickById(poolProvider, selected.keyId)
                    : pool.pick(poolProvider);
                if (!picked) {
                  continue;
                }

                // Acquire concurrency slot
                const releaseSlot = slots.acquire(picked.keyId);

                try {
                  const apiServiceProvider =
                    entry.key === 'api' ? _mapApiPoolProviderToServiceProvider(poolProvider) : null;
                  const apiDefaultModel =
                    entry.key === 'api' ? _defaultModelForApiPoolProvider(poolProvider) : null;
                  // fast-fail 是**跨请求**的准入闸（该适配器刚失败过就先别试），
                  // 而 attempt 预算是**请求内**的重试预算。只在池内第一次尝试时读
                  // fast-fail：否则 pi=0 的失败会同步写进 _adapterLastError
                  // （_recordAdapterFailure 在任何 await 之前就写镜像），
                  // pi=1 紧接着读到这条冷却 → virtualSkip → 池重试退化成 1 次。
                  // single-key 分支早已是同型守卫（attempt === 0 ? … : null，
                  // 见 5597 行），pool 分支此前漏了（GW-02）。
                  const cachedFastFail =
                    pi === 0 ? await inspectCachedFastFail(entry.key, adapterDisplayName) : null;
                  if (cachedFastFail) {
                    allAttempts.push({
                      provider: adapterDisplayName,
                      adapterKey: entry.key,
                      success: false,
                      error: cachedFastFail.error,
                      statusCode: 0,
                      errorType: cachedFastFail.errorType,
                      virtualSkip: true,
                    });
                    if (
                      preferredAdapter &&
                      entry.key === preferredAdapter &&
                      !failedPreferredReason
                    ) {
                      failedPreferredReason = cachedFastFail.rawError || cachedFastFail.error;
                    }
                    if (strictPreferredOnly && entry.key === preferredAdapter) {
                      return finishResult(
                        {
                          success: false,
                          content: _prependFailureReason(
                            buildPreferredAdapterRecoveryHint(
                              preferredAdapter,
                              cachedFastFail.rawError || cachedFastFail.error,
                              cachedFastFail.errorType,
                              undefined,
                              hasImageInput
                            ),
                            allAttempts,
                            6
                          ),
                          provider: 'none',
                          adapter: 'none',
                          preferredAdapter,
                          actualAdapter: firstTriedAdapter,
                          fallbackReason:
                            failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                          attempts: allAttempts,
                          errorType: cachedFastFail.errorType || 'unavailable',
                        },
                        {
                          error:
                            failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                        }
                      );
                    }
                    continue;
                  }
                  throwIfCancelled();
                  const attemptBudgetExceeded = reserveAttemptBudget();
                  if (attemptBudgetExceeded) {
                    return attemptBudgetExceeded;
                  }
                  if (!skipRateLimit) {
                    await this._enforceRateLimit(entry.key, {
                      onWait: (...waitArgs) => {
                        _touchGatewayActivity();
                        if (typeof options.onWait === 'function') options.onWait(...waitArgs);
                      },
                      fastInteractive: fastInteractiveRateLimit,
                      attemptIndex: pi,
                    });
                  }
                  throwIfCancelled();

                  const attemptAbort = createLinkedAbortController(gatewayAbort.signal);
                  let idleTimeout = null;
                  let firstByte = null;
                  let result;
                  let stopPulse = () => {};
                  try {
                    idleTimeout = createAdapterIdleTimeout(
                      entry.key,
                      PER_ADAPTER_TIMEOUT_MS,
                      attemptAbort
                    );
                    // 首包看门狗（同 attempt 主循环那条，门控关 → null → 不挂臂）。
                    firstByte = createFirstByteTimeout({
                      adapterKey: entry.key,
                      env: process.env,
                      taskScale: { isLargeTask, isSmallTask },
                      attemptAbort,
                      onFire: (reason) => {
                        _logGenerateDiagEvent('llm.first_byte_timeout', {
                          adapterKey: entry.key,
                          timeoutMs: firstByte?.timeoutMs || null,
                          isLargeTask,
                          isSmallTask,
                        });
                        emitStatus(`⏱ ${reason} —— 中断并切换通道`);
                      },
                    });
                    if (firstByte) {
                      _logGenerateDiagEvent('llm.first_byte_watchdog', {
                        adapterKey: entry.key,
                        timeoutMs: firstByte.timeoutMs,
                        isLargeTask,
                        isSmallTask,
                      });
                    }
                    languageTracker = _createKhyLanguageConsistencyTracker(
                      entry,
                      adapterOptions,
                      languageRecoveryState.prompt
                    );
                    const touchActivity = () => {
                      _touchGatewayActivity();
                      if (idleTimeout) {
                        idleTimeout.touch();
                      }
                    };
                    // Nested vision-description requests are internal work. Their generic
                    // "generating response" pulse conflicts with the outer "recognizing image"
                    // phase, so keep the watchdog active but suppress that user-facing pulse.
                    stopPulse = options._visionDescribePass
                      ? () => {}
                      : startAdapterPulse(adapterDisplayName);
                    _attemptStartedAt = Date.now();
                    const adapterPromise = this._generateWithAdapterIsolation(
                      entry,
                      languageRecoveryState.prompt,
                      {
                        ...adapterOptions,
                        timeoutMs: PER_ADAPTER_TIMEOUT_MS,
                        provider: apiServiceProvider || adapterOptions.provider,
                        apiPoolProvider: poolProvider || adapterOptions.apiPoolProvider,
                        model: adapterOptions.model || apiDefaultModel || adapterOptions.model,
                        apiKey: picked.key,
                        apiEndpoint: picked.endpoint || undefined,
                        onChunk: (chunk) => {
                          touchActivity();
                          if (chunk && chunk.type === 'text' && chunk.text) {
                            attemptSawVisibleOutput = true;
                          }
                          if (firstByte && isFirstByteProgressChunk(chunk)) {
                            firstByte.markFirstByte();
                          }
                          if (typeof adapterOptions.onChunk === 'function') {
                            try {
                              adapterOptions.onChunk(chunk);
                            } catch {
                              /* best effort */
                            }
                          }
                        },
                        abortSignal: attemptAbort.signal,
                        beforeRun: async () => {
                          // fast-fail 是**跨请求**的准入闸，请求内的重试预算由
                          // attempt 维度管。池内只有第一次尝试读冷却：否则 pi=0 的
                          // 失败（同步写进冷却镜像）会把 pi=1 自己锁掉 ——
                          // 「同池换 key 重试」退化成 1 次真实尝试（GW-02）。
                          // single-key 分支没有这道 beforeRun 检查，只有循环顶部的
                          // attempt === 0 守卫（5597 行），口径一致。
                          if (pi !== 0) {
                            return null;
                          }
                          const cached = await inspectCachedFastFail(entry.key, adapterDisplayName);
                          if (!cached) {
                            return null;
                          }
                          return {
                            skip: true,
                            error: cached.error,
                            errorType: cached.errorType,
                          };
                        },
                        afterRun: recordFailureEarly,
                        onRunError: async (err) => {
                          await recordThrownFailureEarly(err, attemptAbort.signal);
                        },
                      }
                    );
                    const _raceC = _buildAdapterRaceArms(
                      adapterPromise,
                      idleTimeout.timeoutPromise,
                      attemptAbort.signal,
                      firstByte ? firstByte.timeoutPromise : null
                    );
                    try {
                      result = await Promise.race(_raceC.arms);
                    } finally {
                      _raceC.cleanup();
                    }
                  } finally {
                    stopPulse();
                    if (idleTimeout) {
                      idleTimeout.stop();
                    }
                    if (firstByte) {
                      firstByte.stop();
                    }
                    attemptAbort.cleanup();
                    languageChunkGate = null;
                  }

                  throwIfCancelled();
                  if (releaseSlot) {
                    releaseSlot();
                  }
                  if (result.attempts) {
                    allAttempts.push(...result.attempts);
                  }
                  if (result && result.gatewaySkipFastFail) {
                    releaseAttemptBudget();
                    allAttempts.push({
                      provider: adapterDisplayName,
                      adapterKey: entry.key,
                      success: false,
                      error: result.error || 'adapter skipped',
                      statusCode: 0,
                      errorType: result.errorType || 'unavailable',
                      virtualSkip: true,
                    });
                    if (
                      preferredAdapter &&
                      entry.key === preferredAdapter &&
                      !failedPreferredReason
                    ) {
                      failedPreferredReason = result.error || 'preferred adapter skipped';
                    }
                    if (strictPreferredOnly && entry.key === preferredAdapter) {
                      return finishResult(
                        {
                          success: false,
                          content: _prependFailureReason(
                            buildPreferredAdapterRecoveryHint(
                              preferredAdapter,
                              result.error || 'adapter skipped',
                              result.errorType,
                              undefined,
                              hasImageInput
                            ),
                            allAttempts,
                            6
                          ),
                          provider: 'none',
                          adapter: 'none',
                          preferredAdapter,
                          actualAdapter: firstTriedAdapter,
                          fallbackReason:
                            failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                          attempts: allAttempts,
                          errorType: result.errorType || 'unavailable',
                        },
                        {
                          error:
                            failedPreferredReason ||
                            result.error ||
                            `preferred adapter ${preferredAdapter} failed`,
                        }
                      );
                    }
                    continue;
                  }

                  if (result.success) {
                    emitStatus(`${adapterDisplayName} 已连接并响应`);
                    pool.markSuccess(picked.keyId);
                    await this._clearAdapterFailure(scopedAdapterKey(entry.key), {
                      model: _currentAttemptModel,
                      latencyMs: _attemptStartedAt > 0 ? Date.now() - _attemptStartedAt : 0,
                    });
                    if (_advDiag) {
                      _advDiag.recordLatency(`adapter:${entry.key}`, Date.now() - startTime);
                    }
                    try {
                      const latencyStore = require('./routeLatencyStore');
                      const elapsed = Date.now() - startTime;
                      // 同上:fail-soft 必须覆盖 setImmediate 内部,遥测异常绝不外逃。
                      if (typeof latencyStore.record === 'function') {
                        const _rec = latencyStore.record.bind(latencyStore);
                        setImmediate(() => {
                          try {
                            _rec(`adapter:${entry.key}`, elapsed);
                          } catch {
                            /* 延迟遥测 fail-soft */
                          }
                        });
                      }
                    } catch {
                      /* 延迟遥测 fail-soft */
                    }
                    try {
                      await pluginChain.executeAfterResponse({
                        prompt,
                        options,
                        response: result,
                        adapter: entry.key,
                      });
                    } catch (hookErr) {
                      emitStatus(
                        `Gateway plugin warning: ${hookErr.message || 'afterResponse failed'}`
                      );
                    }
                    const canonicalProvider = result.provider || entry.key;
                    const providerDisplay = picked.label
                      ? `${canonicalProvider} [${picked.label}]`
                      : canonicalProvider;
                    const pooledResult = {
                      success: true,
                      content: result.content,
                      thinking: result.thinking || null,
                      ...require('./adapters/_reasoningExtract').reasoningResultFields(result),
                      provider: canonicalProvider,
                      providerDisplay,
                      adapter: result.adapter,
                      preferredAdapter,
                      actualAdapter: entry.key,
                      fallbackReason:
                        preferredAdapter && entry.key !== preferredAdapter
                          ? failedPreferredReason || `preferred adapter ${preferredAdapter} failed`
                          : null,
                      model: result.model || null,
                      tokenUsage: result.tokenUsage || null,
                      // 这三个字段必须和下方非池化成功路径(successResult)保持一致。
                      // 漏掉 toolUseBlocks 的后果不是「少点元数据」而是**功能性失效**:
                      // 模型以纯 tool_calls 应答(content 为空)是完全正常的一轮 —— 恰恰是
                      // 「我的桌面上有什么」这类需要动手的请求的标准形态。丢了工具块,上层
                      // 只看到 content:'' → 报「AI 未返回有效回复 / 可能被 max_tokens 截断」,
                      // 把用户支去调 maxTokens,而真实原因是工具调用在网关里被丢掉了。
                      // 于是只有「你好」这种纯文本问答能通,凡是要用工具的一律哑火。
                      toolUseBlocks:
                        Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0
                          ? result.toolUseBlocks
                          : undefined,
                      toolCallLog: result.toolCallLog || null,
                      toolSummary: result.toolSummary || null,
                      // 同理:没有 stopReason,toolUseLoop 的 max-tokens 自动续写永不触发。
                      stopReason:
                        result.stopReason || result.stop_reason || result.finishReason || null,
                      attempts: allAttempts,
                    };
                    await maybeRecoverFromRefusal(pooledResult);
                    return finishResult(pooledResult, {
                      response: {
                        // FIX 3 — trace/billing 元数据从恢复后的 pooledResult 取数,与实际
                        // 回复一致;未发生恢复时它逐字节等于原始值。
                        content: pooledResult.content,
                        model: pooledResult.model || result.model,
                        provider: canonicalProvider,
                        providerDisplay,
                        tokens: pooledResult.tokenUsage || null,
                      },
                    });
                  }

                  // Failed but no exception
                  const sc = result.statusCode || 0;
                  const resolvedErrMsg = _extractResultErrorMessage(result);
                  const errType = _resolveResultErrorType(sc, resolvedErrMsg, result.errorType);
                  const resHeaders = result.headers || null;
                  // OPS-MAN-164:视觉→OCR 兜底成功时,视觉池 404 是次级噪音 → 人话化(门关/非兜底/非视觉池逐字节回退)。
                  let _failStatus2589 = `${entry.adapter.getStatus().name} 失败: ${resolvedErrMsg}`;
                  try {
                    const _h = require('./visionPoolFailStatus').buildVisionPoolFailStatus({
                      poolName: entry.adapter.getStatus().name,
                      ocrRescued: options._ocrImageTextRead === true,
                      env: process.env,
                    });
                    if (_h) {
                      _failStatus2589 = _h;
                    }
                  } catch {
                    /* fail-soft → 原始诊断行 */
                  }
                  emitStatus(_failStatus2589);
                  pool.markFailure(picked.keyId, sc, resolvedErrMsg, resHeaders);
                  allAttempts.push({
                    provider: entry.adapter.getStatus().name,
                    adapterKey: entry.key,
                    success: false,
                    error: resolvedErrMsg,
                    statusCode: sc,
                    errorType: errType,
                    // [T-056] 失败归因三件套:实际发出的模型串 + 池 + 端点。信封与
                    // 确定性诊断据此点名「哪个池/端点的哪个模型」,不再说「该通道」。
                    model: result.model || _currentAttemptModel,
                    poolProvider,
                    endpoint: picked.endpoint || '',
                  });
                  // 发送前预校验（如池↔模型不匹配）判定的确定性配置错误：
                  // 不换 Provider、不重试，直接把明确错误交给用户。
                  if (result.noCascade === true) {
                    return finishResult(
                      {
                        success: false,
                        content: result.content || resolvedErrMsg || 'request rejected before sending',
                        provider: 'none',
                        adapter: 'none',
                        preferredAdapter,
                        actualAdapter: entry.key,
                        attempts: allAttempts,
                        errorType: errType,
                        poolModelIssue: result.poolModelIssue || null,
                      },
                      { error: resolvedErrMsg || 'request rejected before sending' }
                    );
                  }
                  _maybeBoostRetryBudgetForNetworkJitter(errType, resolvedErrMsg, sc, entry.key);
                  await _recordAdapterFailureWithAttachment(entry.key, errType, resolvedErrMsg);
                  if (
                    preferredAdapter &&
                    entry.key === preferredAdapter &&
                    !failedPreferredReason
                  ) {
                    failedPreferredReason = resolvedErrMsg || 'preferred adapter failed';
                  }
                  monitor.addCascadeAttempt(traceId, {
                    adapter: entry.key,
                    success: false,
                    error: resolvedErrMsg,
                    model: options.model,
                  });
                  if (strictPreferredOnly && entry.key === preferredAdapter) {
                    if (_maybeRelaxStrictPreferredOnFailure(entry.key, errType, resolvedErrMsg)) {
                      continue;
                    }
                    return finishResult(
                      {
                        success: false,
                        content: _prependFailureReason(
                          buildPreferredAdapterRecoveryHint(
                            preferredAdapter,
                            resolvedErrMsg || 'unknown error',
                            errType,
                            options.model
                          ),
                          allAttempts,
                          6
                        ),
                        provider: 'none',
                        adapter: 'none',
                        preferredAdapter,
                        actualAdapter: firstTriedAdapter,
                        fallbackReason:
                          failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                        attempts: allAttempts,
                        errorType: errType,
                        diagnostics: result.diagnostics || null,
                      },
                      {
                        error:
                          failedPreferredReason || resolvedErrMsg || 'preferred adapter failed',
                      }
                    );
                  }
                  // 模型级错误与 key 无关：换 key 不能修复（模型不在池/协议不匹配/参数被拒），
                  // 立即退出同池重试，避免单 key 池把同一个 400/404 重打 3–6 次。
                  // 2026-12-15 实测：cc_switch_c_222383dba8:tierflow 被同一个 key 重试 3 次，
                  // 最终报 retry_budget_exceeded，掩盖了真正的「模型不属于该池」。
                  if (
                    ['model_not_found', 'bad_request', 'unsupported', 'config', 'token_format'].includes(
                      String(errType || '').toLowerCase()
                    )
                  ) {
                    // 退出**池循环**，不只是当前 key 循环：换池也修不了模型级错误。
                    break poolLoop;
                  }
                  // 上游 5xx 快速切池:server_error 属「换通道比重试同通道更有价值」的错误类别 ——
                  // 同池换 key 重试大概率仍 5xx,原地重试只会耗尽整体预算。break 内层 key 循环,
                  // 立即推进到下一 pool provider(门控默认开,fail-soft 回退今日同池重试行为)。
                  try {
                    const _seScope = require('./serverErrorCooldownScope');
                    if (_seScope.shouldFastSwitchPoolOnServerError(errType, process.env)) {
                      emitStatus(
                        `切换通道: ${adapterDisplayName} 上游 5xx，跳过同池重试，立即推进下一池`
                      );
                      break;
                    }
                  } catch {
                    /* 叶子不可用 → 今日行为(继续同池下一 key) */
                  }
                  // Continue to next pool key
                } catch (err) {
                  if (releaseSlot) {
                    releaseSlot();
                  }
                  if (gatewayAbort.signal.aborted) {
                    const abortReason = normalizeAbortReason(
                      gatewayAbort.signal.reason || getAbortReason()
                    );
                    if (/gateway idle timeout/i.test(abortReason)) {
                      return finishResult(
                        {
                          success: false,
                          content: `请求超时: 网关链路空闲保护触发（${abortReason}）`,
                          provider: 'none',
                          adapter: 'none',
                          attempts: allAttempts,
                          errorType: 'timeout',
                        },
                        { error: abortReason }
                      );
                    }
                    return finishResult(buildCancelledResult(abortReason), {
                      error: `Cancelled: ${abortReason}`,
                    });
                  }
                  emitStatus(
                    `${entry.adapter.getStatus().name} 错误: ${err.message || '未知错误'}`
                  );
                  const sc = err.status || err.statusCode || err.response?.status || 0;
                  const errHeaders = err.response?.headers || null;
                  const firstByteTimeout = isFirstByteTimeoutError(err);
                  const errType = firstByteTimeout ? 'first_byte_timeout' : classifyError(sc, err.message);
                  pool.markFailure(picked.keyId, sc, err.message, errHeaders);
                  allAttempts.push({
                    provider: adapterDisplayName,
                    adapterKey: entry.key,
                    success: false,
                    error: err.message,
                    statusCode: sc,
                    errorType: errType,
                    // [T-056] 失败归因三件套(同上):模型串 + 池 + 端点。
                    model: _currentAttemptModel,
                    poolProvider,
                    endpoint: picked.endpoint || '',
                  });
                  _maybeBoostRetryBudgetForNetworkJitter(errType, err.message, sc, entry.key);
                  await _recordAdapterFailureWithAttachment(
                    entry.key,
                    errType,
                    err.message || 'unknown'
                  );
                  if (
                    preferredAdapter &&
                    entry.key === preferredAdapter &&
                    !failedPreferredReason
                  ) {
                    failedPreferredReason = err.message || 'preferred adapter failed';
                  }
                  if (strictPreferredOnly && entry.key === preferredAdapter) {
                    if (_maybeRelaxStrictPreferredOnFailure(entry.key, errType, err.message)) {
                      continue;
                    }
                    return finishResult(
                      {
                        success: false,
                        content: _prependFailureReason(
                          buildPreferredAdapterRecoveryHint(
                            preferredAdapter,
                            err.message,
                            errType,
                            options.model
                          ),
                          allAttempts,
                          6
                        ),
                        provider: 'none',
                        adapter: 'none',
                        preferredAdapter,
                        actualAdapter: firstTriedAdapter,
                        fallbackReason:
                          failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                        attempts: allAttempts,
                        errorType: errType,
                        diagnostics: err?.diagnostics || null,
                      },
                      { error: failedPreferredReason || err.message || 'preferred adapter failed' }
                    );
                  }
                  // B: background fast-fail — tagged background requests do not
                  // rotate pool keys on overload; cascade to the next adapter.
                  if (bgFastFailEnabled && (sc === 529 || errType === 'overloaded')) {
                    emitStatus('后台请求遇过载: 快速失败并切换通道（不重试）');
                    break;
                  }
                  // C: auto credential refresh — before rotating pool keys on 401/403,
                  // try the adapter's optional refreshCredential() once per request.
                  if ([401, 403].includes(sc)) {
                    const refreshedOk = await tryCredentialRefresh(entry, adapterDisplayName);
                    if (refreshedOk) {
                      continue;
                    } // retry pool loop with refreshed credential
                  }
                  // Turn-scoped credential recovery: use errorClassifier to decide
                  // whether to rotate to next pool key or break to next adapter
                  let shouldRotateKey =
                    [429, 403, 401, 529].includes(sc) ||
                    /rate.?limit|overloaded/i.test(err.message);
                  if (!shouldRotateKey) {
                    try {
                      const errorClassifierMod = require('../errorClassifier');
                      const recovery = errorClassifierMod.classifyError(sc, err.message);
                      shouldRotateKey = recovery.shouldRotateCredential;
                    } catch {
                      /* errorClassifier not available */
                    }
                  }
                  if (!shouldRotateKey) {
                    break; // Non-retryable and non-credential, move to next adapter
                  }
                } finally {
                  // 兜底释放并发槽。try 体内有多条 continue / return 路径
                  // （fast-fail 跳过、attempt 预算超限、preferred 终局返回……），
                  // 它们都绕过 releaseSlot() ⇒ 槽只增不减，累计到上限后该 key
                  // 被永久排除（max=1 的适配器一次泄漏即判死），且无自愈路径。
                  // release 是幂等的（concurrencySlots.acquire 返回的 release 带
                  // released 标志），与成功路径和 catch 里的释放互不冲突。
                  if (releaseSlot) {
                    releaseSlot();
                  }
                }
              }
            } // end of outer pool provider for-loop (try next fallback provider)
            // All pool providers exhausted for this adapter
            if (!(externalAbortSignal && externalAbortSignal.aborted) && options.onFallback) {
              const nextEntry = orderedAdapters.find(
                (a) => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay')
              );
              // [T-049] 播报带池名:这一条 api 通道里死过哪些池(真实尝试清单,零编造)。
              // 门控 KHY_API_POOL_CASCADE 关(或 strict/userPinned/relay 条目)→ 不追加池名,
              // 播报文本与 onFallback 载荷逐字节回退今日形态(金帧对比见测试)。
              const _exhaustedPools = _poolCascadeOn ? _attemptedPoolProviders.join('、') : '';
              emitStatus(
                `密钥池耗尽，切换通道: ${adapterDisplayName}${_exhaustedPools ? `（已尝试密钥池: ${_exhaustedPools}）` : ''}${nextEntry ? ` → ${nextEntry.adapter.getStatus().name}` : ''}`
              );
              // Retract any visible draft this adapter streamed before switching.
              emitAdapterFallbackReset();
              try {
                // [T-049] 载荷键集门控关时与今日逐字节一致(failedPools 只在级联开时追加)。
                const _poolFallbackPayload = {
                  failedAdapter: adapterDisplayName,
                  failedError: _exhaustedPools
                    ? `all pool keys exhausted: ${_exhaustedPools}`
                    : 'all pool keys exhausted',
                  failedErrorType: 'pool_exhausted',
                  nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null,
                };
                if (_poolCascadeOn) {
                  _poolFallbackPayload.failedPools = _attemptedPoolProviders.slice();
                }
                options.onFallback(_poolFallbackPayload);
              } catch (fallbackErr) {
                emitStatus(
                  `Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`
                );
              }
            }
            continue; // Move to next adapter in cascade
          }
        } catch {
          /* pool not available, fall through to normal flow */
        }

        // Standard single-key flow (no pool or pool not applicable)
        // Retry budget is configurable for long/large tasks.
        const baseAttempts = isLargeTask
          ? 3
          : isSmallTask
            ? entry.key === 'relay_api' || entry.key === 'api'
              ? 2
              : 1
            : 2;
        const maxLanguageRecoveryRetries = Number(languageRecoveryState.maxRetries || 0);
        let maxAdapterAttempts = _parsePositiveInt(
          options.maxAdapterAttempts ||
            process.env.GATEWAY_ADAPTER_MAX_ATTEMPTS ||
            String(baseAttempts),
          baseAttempts,
          1,
          8
        );
        let maxLoopAttempts = maxAdapterAttempts + maxLanguageRecoveryRetries;
        // 限流抬预算的本地落地:boost 可能在**本次适配器的重试循环中途**才触发
        // (第一次 429 之后),而 maxAdapterAttempts / maxLoopAttempts 在块入口已定值。
        // 只抬「总次数/总等待」不够——`attempt < maxAdapterAttempts - 1` 与循环上界
        // 仍按旧值,第一次限流后照样 break 去下一个适配器,抬起来的等待预算一个轮次
        // 都用不上。extra<=0(未抬升/门关)时两个值逐字节保持原样。
        const _applyRateLimitAdapterBoost = (extra) => {
          if (!(extra > 0)) {
            return;
          }
          maxAdapterAttempts = Math.min(8, maxAdapterAttempts + extra);
          maxLoopAttempts = maxAdapterAttempts + maxLanguageRecoveryRetries;
        };
        const buildLanguageMismatchStatusPrefix = (languageConsistency = null) =>
          String(languageConsistency?.source || '')
            .trim()
            .toLowerCase() === 'final_response'
            ? '最终答复语言纠偏'
            : '首段语言纠偏';
        const beginLanguageRecoveryRetry = (languageConsistency = null, attemptIndex = 0) => {
          if (!languageConsistency) {
            return false;
          }
          if (languageRecoveryState.retriesUsed >= languageRecoveryState.maxRetries) {
            return false;
          }
          languageRecoveryState.retriesUsed += 1;
          // Retract the already-streamed draft BEFORE regenerating: without this
          // frame, buffer-based consumers append the retry to the discarded draft
          // and append-only consumers show two full answers. Reuses the existing
          // responseDebounce reset-chunk protocol (same shape as toolUseLoop's
          // _emitStreamReset). Fail-soft: reset emission must never block retry.
          if (_forwardedVisibleTextLen > 0) {
            try {
              forwardGatewayChunk(
                require('../domain/query/query/responseDebounce').buildResetChunk('language-recovery-retry'),
                false
              );
            } catch {
              /* best effort */
            }
            _forwardedVisibleTextLen = 0;
          }
          languageRecoveryState.prompt = _injectKhyChineseRecoveryPrompt(
            languageRecoveryState.prompt
          );
          adapterOptions.system = _injectKhyChineseRecoverySystem(
            adapterOptions.system || options.system || ''
          );
          emitStatus(
            `${adapterDisplayName} ${buildLanguageMismatchStatusPrefix(languageConsistency)}：检测=${languageConsistency.detectedLanguage}，期望=${languageConsistency.expectedLanguage}，正在追加中文指令后重试 ${attemptIndex + 2}/${maxLoopAttempts}（纠偏 ${languageRecoveryState.retriesUsed}/${languageRecoveryState.maxRetries}）`
          );
          return true;
        };
        for (let attempt = 0; attempt < maxLoopAttempts; attempt++) {
          let attemptLanguageMismatch = null;
          attemptSawVisibleOutput = false; // 每个 attempt 重新计（上面适配器层声明）
          const resolveAttemptLanguageMismatch = () => {
            if (!attemptLanguageMismatch) {
              return null;
            }
            const mismatchError = _buildLanguageMismatchFailureMessage(attemptLanguageMismatch);
            const mismatchStatusPrefix = buildLanguageMismatchStatusPrefix(attemptLanguageMismatch);
            allAttempts.push({
              provider: adapterDisplayName,
              adapterKey: entry.key,
              success: false,
              error: mismatchError,
              statusCode: 0,
              errorType: 'language_mismatch',
            });
            if (preferredAdapter && entry.key === preferredAdapter && !failedPreferredReason) {
              failedPreferredReason = mismatchError;
            }
            if (beginLanguageRecoveryRetry(attemptLanguageMismatch, attempt)) {
              return 'retry';
            }
            if (strictPreferredOnly && !userPinnedAdapter && entry.key === preferredAdapter) {
              strictPreferredOnly = false;
              _relaxRestart = true;
              emitStatus(
                `${adapterDisplayName} ${mismatchStatusPrefix}：检测=${attemptLanguageMismatch.detectedLanguage}，期望=${attemptLanguageMismatch.expectedLanguage}，本次请求临时放宽 strict 并启用中文兜底通道`
              );
            } else if (userPinnedAdapter && entry.key === preferredAdapter) {
              emitStatus(
                `${adapterDisplayName} ${mismatchStatusPrefix}：检测=${attemptLanguageMismatch.detectedLanguage}，期望=${attemptLanguageMismatch.expectedLanguage}，已钉选该渠道，按所选渠道结果处理（不切换到其它通道）`
              );
            } else {
              emitStatus(
                `${adapterDisplayName} ${mismatchStatusPrefix}：检测=${attemptLanguageMismatch.detectedLanguage}，期望=${attemptLanguageMismatch.expectedLanguage}，切换到下一通道继续生成`
              );
            }
            if (!(externalAbortSignal && externalAbortSignal.aborted) && options.onFallback) {
              const nextEntry = orderedAdapters.find(
                (a) => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay')
              );
              // Retract any visible draft this adapter streamed before switching.
              emitAdapterFallbackReset();
              try {
                options.onFallback({
                  failedAdapter: adapterDisplayName,
                  failedError: mismatchError,
                  failedErrorType: 'language_mismatch',
                  failedStatusCode: 0,
                  nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null,
                });
              } catch (fallbackErr) {
                emitStatus(
                  `Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`
                );
              }
            }
            return 'next_adapter';
          };
          try {
            // Fast-fail is a cross-request admission guard. Once this request has
            // started the adapter, its in-request retries are governed by the
            // attempt and delay budgets below; the failure recorded by attempt 0
            // must not virtual-skip attempt 1.
            const cachedFastFail =
              attempt === 0 ? await inspectCachedFastFail(entry.key, adapterDisplayName) : null;
            if (cachedFastFail) {
              allAttempts.push({
                provider: adapterDisplayName,
                adapterKey: entry.key,
                success: false,
                error: cachedFastFail.error,
                statusCode: 0,
                errorType: cachedFastFail.errorType,
                virtualSkip: true,
              });
              if (preferredAdapter && entry.key === preferredAdapter && !failedPreferredReason) {
                failedPreferredReason = cachedFastFail.rawError || cachedFastFail.error;
              }
              if (strictPreferredOnly && entry.key === preferredAdapter) {
                return finishResult(
                  {
                    success: false,
                    content: _prependFailureReason(
                      buildPreferredAdapterRecoveryHint(
                        preferredAdapter,
                        cachedFastFail.rawError || cachedFastFail.error
                      ),
                      allAttempts,
                      6
                    ),
                    provider: 'none',
                    adapter: 'none',
                    preferredAdapter,
                    actualAdapter: firstTriedAdapter,
                    fallbackReason:
                      failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                    attempts: allAttempts,
                    errorType: cachedFastFail.errorType || 'unavailable',
                  },
                  { error: failedPreferredReason || `preferred adapter ${preferredAdapter} failed` }
                );
              }
              break;
            }
            const attemptBudgetExceeded = reserveAttemptBudget();
            if (attemptBudgetExceeded) {
              return attemptBudgetExceeded;
            }
            throwIfCancelled();
            if (attempt > 0) {
              emitStatus(`重试 ${adapterDisplayName} (${attempt + 1}/${maxLoopAttempts})`);
            }
            // Anti-ban: enforce per-adapter rate limit with jitter
            if (!skipRateLimit) {
              await this._enforceRateLimit(entry.key, {
                onWait: (...waitArgs) => {
                  _touchGatewayActivity();
                  if (typeof options.onWait === 'function') options.onWait(...waitArgs);
                },
                fastInteractive: fastInteractiveRateLimit,
                attemptIndex: attempt,
              });
            }
            throwIfCancelled();

            // Per-adapter idle-timeout: only timeout when no activity for timeout window.
            const attemptAbort = createLinkedAbortController(gatewayAbort.signal);
            let idleTimeout = null;
            let firstByte = null;
            let result;
            let stopPulse = () => {};
            try {
              idleTimeout = createAdapterIdleTimeout(
                entry.key,
                PER_ADAPTER_TIMEOUT_MS,
                attemptAbort
              );
              // 首包看门狗（对标 mcode「首个响应 300s」）：从 attempt 起手计墙钟，
              // **不被任何活动重置**（没有 touch API），只在第一个 chunk 到达时解除。
              // 门控关 → 返 null → 不挂这条 race 臂，行为与今日逐字节一致。
              firstByte = createFirstByteTimeout({
                adapterKey: entry.key,
                env: process.env,
                taskScale: { isLargeTask, isSmallTask },
                attemptAbort,
                onFire: (reason) => {
                  _logGenerateDiagEvent('llm.first_byte_timeout', {
                    adapterKey: entry.key,
                    timeoutMs: firstByte?.timeoutMs || null,
                    isLargeTask,
                    isSmallTask,
                  });
                  emitStatus(`⏱ ${reason} —— 中断并切换通道`);
                },
              });
              if (firstByte) {
                _logGenerateDiagEvent('llm.first_byte_watchdog', {
                  adapterKey: entry.key,
                  timeoutMs: firstByte.timeoutMs,
                  isLargeTask,
                  isSmallTask,
                });
              }
              languageTracker = _createKhyLanguageConsistencyTracker(
                entry,
                adapterOptions,
                languageRecoveryState.prompt
              );
              languageChunkGate = _createCodexChineseChunkGate(
                entry.key,
                adapterDisplayName,
                languageRecoveryState.prompt,
                adapterOptions,
                attemptAbort,
                emitStatus
              );
              _attemptAborted = false;
              const touchActivity = () => {
                _touchGatewayActivity();
                if (idleTimeout) {
                  idleTimeout.touch();
                }
              };
              stopPulse = startAdapterPulse(adapterDisplayName);
              _attemptStartedAt = Date.now();
              const adapterPromise = this._generateWithAdapterIsolation(
                entry,
                languageRecoveryState.prompt,
                {
                  ...adapterOptions,
                  timeoutMs: PER_ADAPTER_TIMEOUT_MS,
                  onChunk: (chunk) => {
                    touchActivity();
                    if (chunk && chunk.type === 'text' && chunk.text) {
                      attemptSawVisibleOutput = true;
                    }
                    if (firstByte && isFirstByteProgressChunk(chunk)) {
                      firstByte.markFirstByte();
                    }
                    if (typeof adapterOptions.onChunk === 'function') {
                      try {
                        adapterOptions.onChunk(chunk);
                      } catch {
                        /* best effort */
                      }
                    }
                  },
                  abortSignal: attemptAbort.signal,
                  beforeRun: async () => {
                    if (attempt > 0) {
                      return null;
                    }
                    const cached = await inspectCachedFastFail(entry.key, adapterDisplayName);
                    if (!cached) {
                      return null;
                    }
                    return {
                      skip: true,
                      error: cached.error,
                      errorType: cached.errorType,
                    };
                  },
                  afterRun: recordFailureEarly,
                  onRunError: async (err) => {
                    await recordThrownFailureEarly(err, attemptAbort.signal);
                  },
                }
              );
              const _raceC2 = _buildAdapterRaceArms(
                adapterPromise,
                idleTimeout.timeoutPromise,
                attemptAbort.signal,
                firstByte ? firstByte.timeoutPromise : null
              );
              try {
                result = await Promise.race(_raceC2.arms);
              } finally {
                _raceC2.cleanup();
              }
            } finally {
              stopPulse();
              if (idleTimeout) {
                idleTimeout.stop();
              }
              if (firstByte) {
                firstByte.stop();
              }
              _attemptAbortInfo = attemptAbort.signal.aborted
                ? { aborted: true, reason: normalizeAbortReason(attemptAbort.signal.reason || '') }
                : null;
              attemptAbort.cleanup();
              attemptLanguageMismatch = languageChunkGate?.mismatchInfo || null;
              languageChunkGate = null;
            }

            throwIfCancelled();
            if (attemptLanguageMismatch) {
              const mismatchAction = resolveAttemptLanguageMismatch();
              if (mismatchAction === 'retry') {
                _forwardedVisibleTextLen = 0;
                continue;
              }
              break;
            }
            if (result.attempts) {
              allAttempts.push(...result.attempts);
            }
            if (result && result.gatewaySkipFastFail) {
              releaseAttemptBudget();
              allAttempts.push({
                provider: adapterDisplayName,
                adapterKey: entry.key,
                success: false,
                error: result.error || 'adapter skipped',
                statusCode: 0,
                errorType: result.errorType || 'unavailable',
                virtualSkip: true,
              });
              if (preferredAdapter && entry.key === preferredAdapter && !failedPreferredReason) {
                failedPreferredReason = result.error || 'preferred adapter skipped';
              }
              // 机器钉选（env 直写，非用户显式钉选 userPinnedAdapter）下首选外部通道被
              // 审批闸拒绝 → strict 的「留在钉选通道内」两处分支放行，级联继续原生通道：
              // 拒绝外部委派 ≠ 拒绝任务。外部智能体适配器 poolProvider=null 恰走本
              // single-key 分支（pooled 分支只有 relay/relay/api，闸不涉）。
              if (result.errorType === 'delegation_denied') {
                _delegationDeniedThisRound = true;
                if (entry.key === preferredAdapter && !userPinnedAdapter) {
                  _delegationDeniedOnPreferred = true;
                  emitStatus(
                    `外部智能体 ${adapterDisplayName} 委派未获批准（1 次拒绝），strict 钉选放宽：继续尝试原生通道`
                  );
                }
              }
              if (
                strictPreferredOnly &&
                entry.key === preferredAdapter &&
                !_delegationDeniedOnPreferred
              ) {
                return finishResult(
                  {
                    success: false,
                    content: _prependFailureReason(
                      buildPreferredAdapterRecoveryHint(
                        preferredAdapter,
                        result.error || 'adapter skipped'
                      ),
                      allAttempts,
                      6
                    ),
                    provider: 'none',
                    adapter: 'none',
                    preferredAdapter,
                    actualAdapter: firstTriedAdapter,
                    fallbackReason:
                      failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                    attempts: allAttempts,
                    errorType: result.errorType || 'unavailable',
                  },
                  {
                    error:
                      failedPreferredReason ||
                      result.error ||
                      `preferred adapter ${preferredAdapter} failed`,
                  }
                );
              }
              continue;
            }

            // 给所有模型「装上眼睛」：带图请求在本适配器上以「模型拒绝 / 不支持图像」类
            // 错误（404 / model_not_found / bad_request）失败时，提升为 vision-fallback，
            // 触发下方既有的 OCR 辅助（把图转文本继续 cascade），而非把 404 直接甩给用户。
            // 「该不该退回 OCR」的判定收口在纯叶子 visionOcrFallback（门控
            // KHY_VISION_OCR_FALLBACK 默认开；复用 failureExplainer 的模型拒绝信号）。
            if (result && result.success === false && !result._visionFallback) {
              try {
                const { shouldOcrRescue } = require('./visionOcrFallback');
                const _imgPresent =
                  hasImageInput &&
                  Array.isArray(adapterOptions.images) &&
                  adapterOptions.images.length > 0;
                if (shouldOcrRescue({ result, hasImage: _imgPresent })) {
                  result._visionFallback = true;
                }
              } catch {
                /* 叶子不可用则按原失败路径处理 */
              }
            }

            // Vision fallback: 适配器不支持图像时，用 OCR 提取文本辅助，然后让 cascade 继续
            if (result && result._visionFallback) {
              releaseAttemptBudget();
              allAttempts.push({
                provider: adapterDisplayName,
                adapterKey: entry.key,
                success: false,
                error: result.error || 'adapter does not support vision',
                statusCode: 0,
                errorType: 'vision_unsupported',
                virtualSkip: true,
              });

              // OCR 辅助：将图像转为文本注入 prompt，使非视觉适配器也能理解图像内容
              if (
                !adapterOptions._ocrFallbackApplied &&
                Array.isArray(adapterOptions.images) &&
                adapterOptions.images.length > 0
              ) {
                try {
                  const ocrDetails = await extractImageOcrDetailsAsync(adapterOptions.images, {
                    maxImages: 3,
                    maxChars: 1200,
                  });
                  const ocrTexts = ocrDetails.map((d) => d.text);
                  if (ocrTexts.length > 0) {
                    const ocrAugment = '\n\n[OCR 图像文本识别结果]\n' + ocrTexts.join('\n---\n');
                    prompt = prompt + ocrAugment;
                    // 低置信 OCR 追加诚实告诫(门 KHY_OCR_LOW_CONFIDENCE_CAVEAT;无低置信/门关 → 逐字节回退)。
                    prompt = _appendOcrLowConfidenceCaveat(prompt, ocrDetails);
                    // 覆盖率诚实:超上限被丢 / 部分读不出 → 追加告诫,别让模型默认已看到全部图片。
                    // totalImages 用**用户原始给的张数**（mediaCap.total）而不是封顶后的
                    // adapterOptions.images.length —— 否则「封顶丢掉的图」在告诫里看不见，
                    // 模型照样会以为它看到了全部附件。
                    prompt = _appendOcrCoverageNotice(prompt, {
                      totalImages: mediaCap
                        ? mediaCap.total
                        : Array.isArray(adapterOptions.images)
                          ? adapterOptions.images.length
                          : 0,
                      ocrTextCount: ocrTexts.length,
                      maxImages: mediaCap ? mediaCap.maxImages : 3,
                    });
                    // 单图内文本完整性诚实:某张稠密图 OCR 全文超上限被截断 → 追加告诫,别把残缺
                    // 文本当完整依据。与置信度、覆盖率两条正交。无截断/门关 → 逐字节回退。
                    prompt = _appendOcrTruncationNotice(prompt, ocrDetails);
                    // 语言包可用性诚实:请求的 OCR 语言被本机缺包窄化 → 被丢弃语言的文字未能识别,
                    // 追加告诫。与置信度、覆盖率、截断三条正交。无丢弃/门关 → 逐字节回退。
                    prompt = _appendOcrLanguageNotice(prompt, ocrDetails);
                    // 方向自动校正诚实(纠正型轴):旋转图经 docHelper 旋正后识别成功,告知模型文本取自
                    // 旋正后的图。门 KHY_OCR_AUTO_ORIENT 关 → 无 orientationCorrected 数据 → 逐字节回退。
                    prompt = _appendOcrOrientationNotice(prompt, ocrDetails);
                    // 低分辨率自动放大诚实(第二条纠正型轴):过小图经 docHelper 放大后识别成功,告知
                    // 模型文本取自放大后的图。门 KHY_OCR_UPSCALE 关 → 无 upscaledFactor 数据 → 逐字节回退。
                    prompt = _appendOcrResolutionNotice(prompt, ocrDetails);
                    // OCR 成功路径「使用 OCR 透明告知」(无条件):上面六条告诫都是条件型,干净成功时全静默,
                    // 模型据 OCR 文本作答却从不告诉用户用了 OCR。本条要求模型无感但明显地向用户披露。门关回退。
                    prompt = _appendOcrUsageDisclosure(prompt, { count: ocrTexts.length });
                    adapterOptions.images = []; // 清空图像，后续适配器用纯文本
                    adapterOptions._ocrFallbackApplied = true;
                    // 关键：adapterOptions 每个适配器都从 options 重建（见 ~4168），故必须也
                    // 清掉外层 options.images，否则 break 到下一适配器又会带图重蹈 404；prompt
                    // 已含 OCR 文本，下一适配器的 languageRecoveryState 会从更新后的 prompt 初始化。
                    options = {
                      ...options,
                      images: undefined,
                      _ocrFallbackApplied: true,
                      _ocrImageTextRead: true,
                      _ocrImageTextCount: ocrTexts.length,
                    };
                    // OPS-MAN-127(承 OPS-124/126):实时进度层透明告知。prep 期 Site1/Site2 的 OCR 成功
                    // 都发一条 emitStatus 当场告诉用户已降级到 OCR,唯独此处 post-failure 救援网(用户实测的
                    // gpt-4o keep→运行时 404→救援网路径)成功分支历史上从不 emitStatus → 实时进度层沉默。
                    // 补齐一条,与 Site1/Site2 对齐。门 KHY_OCR_RESCUE_STATUS 关 → 返 null 不 emit,逐字节回退。
                    try {
                      const _msg = require('./ocrRescueStatusNotice').buildOcrRescueStatus({
                        count: ocrTexts.length,
                        adapterName: adapterDisplayName,
                        env: process.env,
                      });
                      if (_msg) {
                        emitStatus(_msg);
                      }
                    } catch {
                      /* fail-soft:叶不可用则按历史静默 */
                    }
                  } else {
                    emitStatus(
                      `${adapterDisplayName} 不支持图像识别，OCR 未提取到文本，切换到视觉适配器`
                    );
                  }
                } catch (ocrErr) {
                  emitStatus(
                    `${adapterDisplayName} 不支持图像识别，OCR 辅助失败: ${ocrErr.message || 'unknown'}`
                  );
                }
              } else {
                emitStatus(`${adapterDisplayName} 不支持图像识别，切换到视觉适配器`);
              }
              // ── OPS-122(承 OPS-118/120,第三处「剥图 ⟹ 必留痕」断桥)────────────────
              // 上面 OCR 辅助只在**提取到文本**时剥图 + 注入;当 OCR **无文本 / 抛错**走到这里而图仍
              // 在(常见:照片/场景类无字图,或 OCR 引擎抛错),历史上只 emitStatus 就 break → 级联带着
              // **裸图**继续 → 下游纯文本适配器静默丢图、如实却荒谬地回「消息里没有附带图片」(2026-07-12
              // 用户实测,与 prep 期 Site1/Site2 同症,但此处 post-failure 救援网从未加固)。shouldOcrRescue
              // 已判定此适配器以模型拒绝类错误拒图、prep 期视觉路由亦已穷尽更优选项 → 应与上方 OCR-成功
              // 分支同款**无条件剥图**并留下诚实底线,而非把裸图交给神话中的下游视觉适配器。独立
              // default-on 门 KHY_VISION_RESCUE_STRIP_FLOOR;门关/叶子不可用 → 逐字节回退(图留着,仅状态
              // 提示),与今日行为完全一致。
              try {
                const _rescueFloorOn = require('./visionOcrFallback').isRescueStripFloorEnabled(
                  process.env
                );
                if (
                  _rescueFloorOn &&
                  hasImageInput &&
                  !adapterOptions._ocrFallbackApplied &&
                  Array.isArray(adapterOptions.images) &&
                  adapterOptions.images.length > 0
                ) {
                  const _imgCount = adapterOptions.images.length;
                  let _note = null;
                  try {
                    _note = require('./visionOcrFallback').buildVisionUnreadableNote({
                      count: _imgCount,
                    });
                  } catch {
                    /* 叶子不可用 → 试最小底线 */
                  }
                  if (!_note) {
                    try {
                      _note = require('./visionOcrFallback').buildStrippedImageFloorNote({
                        count: _imgCount,
                        env: process.env,
                      });
                    } catch {
                      /* 门关等价 → 剥图无痕 */
                    }
                  }
                  if (_note) {
                    prompt = `${prompt || ''}\n\n${_note}`;
                  }
                  adapterOptions.images = [];
                  adapterOptions._ocrFallbackApplied = true;
                  options = { ...options, images: undefined, _ocrFallbackApplied: true };
                  hasImageInput = false;
                  emitStatus(
                    '已剥离无法识别的图片并如实告知模型(OCR 未提取到文本,且无可用视觉通道)'
                  );
                }
              } catch {
                /* 叶子不可用 → 逐字节回退历史行为(图留着,仅上方状态提示) */
              }
              break; // 跳出重试循环，让外层 cascade 继续下一个适配器
            }

            if (result.success) {
              const languageConsistency = languageTracker ? languageTracker.finalize(result) : null;
              if (
                _shouldAutoRecoverCodexChineseMismatch(
                  entry.key,
                  languageConsistency,
                  languageRecoveryState.prompt,
                  adapterOptions,
                  languageRecoveryState
                )
              ) {
                const mismatchError = _buildLanguageMismatchFailureMessage(languageConsistency);
                const mismatchStatusPrefix = buildLanguageMismatchStatusPrefix(languageConsistency);
                allAttempts.push({
                  provider: adapterDisplayName,
                  adapterKey: entry.key,
                  success: false,
                  error: mismatchError,
                  statusCode: 0,
                  errorType: 'language_mismatch',
                });
                if (preferredAdapter && entry.key === preferredAdapter && !failedPreferredReason) {
                  failedPreferredReason = mismatchError;
                }
                if (beginLanguageRecoveryRetry(languageConsistency, attempt)) {
                  continue;
                }
                if (strictPreferredOnly && !userPinnedAdapter && entry.key === preferredAdapter) {
                  strictPreferredOnly = false;
                  _relaxRestart = true;
                  emitStatus(
                    `${adapterDisplayName} ${mismatchStatusPrefix}：检测=${languageConsistency.detectedLanguage}，期望=${languageConsistency.expectedLanguage}，本次请求临时放宽 strict 并启用中文兜底通道`
                  );
                } else if (userPinnedAdapter && entry.key === preferredAdapter) {
                  emitStatus(
                    `${adapterDisplayName} ${mismatchStatusPrefix}：检测=${languageConsistency.detectedLanguage}，期望=${languageConsistency.expectedLanguage}，已钉选该渠道，按所选渠道结果处理（不切换到其它通道）`
                  );
                } else {
                  emitStatus(
                    `${adapterDisplayName} ${mismatchStatusPrefix}：检测=${languageConsistency.detectedLanguage}，期望=${languageConsistency.expectedLanguage}，切换到下一通道继续生成`
                  );
                }
                if (!(externalAbortSignal && externalAbortSignal.aborted) && options.onFallback) {
                  const nextEntry = orderedAdapters.find(
                    (a) => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay')
                  );
                  // Retract any visible draft this adapter streamed before switching.
                  emitAdapterFallbackReset();
                  try {
                    options.onFallback({
                      failedAdapter: adapterDisplayName,
                      failedError: mismatchError,
                      failedErrorType: 'language_mismatch',
                      failedStatusCode: 0,
                      nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null,
                    });
                  } catch (fallbackErr) {
                    emitStatus(
                      `Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`
                    );
                  }
                }
                break;
              }
              emitStatus(`${adapterDisplayName} 已连接并响应`);
              await this._clearAdapterFailure(scopedAdapterKey(entry.key), {
                model: _currentAttemptModel,
                latencyMs: _attemptStartedAt > 0 ? Date.now() - _attemptStartedAt : 0,
              });
              if (_advDiag) {
                _advDiag.recordLatency(`adapter:${entry.key}`, Date.now() - startTime);
              }
              try {
                const latencyStore = require('./routeLatencyStore');
                const elapsed = Date.now() - startTime;
                // fail-soft 必须覆盖到 setImmediate 内部:此前 record 在 try/catch
                // 之外执行,遥测叶缺失/抛错时异常直接炸掉进程(uncaught in immediate),
                // 「延迟遥测 fail-soft」契约形同虚设。
                if (typeof latencyStore.record === 'function') {
                  const _rec = latencyStore.record.bind(latencyStore);
                  setImmediate(() => {
                    try {
                      _rec(`adapter:${entry.key}`, elapsed);
                    } catch {
                      /* 延迟遥测 fail-soft */
                    }
                  });
                }
              } catch {
                /* 延迟遥测 fail-soft */
              }
              try {
                await pluginChain.executeAfterResponse({
                  prompt,
                  options,
                  response: result,
                  adapter: entry.key,
                });
              } catch (hookErr) {
                emitStatus(`Gateway plugin warning: ${hookErr.message || 'afterResponse failed'}`);
              }

              let usageTrackErr = null;
              try {
                // Track usage and emit diagnostic
                const reqDuration = Date.now() - startTime;
                usageTracker.record({
                  sessionId: options.sessionId || 'default',
                  model: result.model || 'unknown',
                  provider: result.provider || entry.key,
                  inputTokens: result.tokenUsage?.inputTokens || 0,
                  outputTokens: result.tokenUsage?.outputTokens || 0,
                  durationMs: reqDuration,
                  cached: !!result.tokenUsage?.cached,
                  success: true,
                });
                // [DESIGN-ARCH-185] §6.1 本轮收尾。成本走 modelPricing 的**带状态**估算：
                // 价格不可知时写 null，绝不写那个会把路由带偏的编造 default。
                try {
                  const _amr = require('./autoModelRouting');
                  if (options.__khyTurnId && _amr.isEnabled()) {
                    const mp = require('../modelPricing');
                    const _mid = result.model || '';
                    const _pr = mp.resolvePrice(_mid);
                    const _c = mp.estimateCostDetailed(
                      result.tokenUsage?.inputTokens || 0,
                      result.tokenUsage?.outputTokens || 0,
                      _mid
                    );
                    _amr.observeOutcome({
                      turnId: options.__khyTurnId,
                      ok: true,
                      mode: options.__khyRoutingMode || null,
                      picked: {
                        adapter: entry.key,
                        model: _mid || null,
                        provider: result.provider || null,
                      },
                      priceState: _pr.state,
                      costUSD: _c.costUSD,
                      tokens: {
                        i: result.tokenUsage?.inputTokens || 0,
                        o: result.tokenUsage?.outputTokens || 0,
                        cached: !!result.tokenUsage?.cached,
                      },
                      latencyMs: reqDuration,
                    });
                  }
                } catch {
                  /* 记账尽力而为，绝不影响成功返回 */
                }
                diagnostics.emitModelResponse(
                  result.model || 'unknown',
                  result.provider || entry.key,
                  result.tokenUsage,
                  reqDuration,
                  { traceId: options._diagTraceId, requestId: options.requestId }
                );
                // Cache-economy probe (DESIGN-ARCH-047): record per-adapter cache
                // hit rate + whether this adapter discloses cache-billing fields,
                // so the default route can softly down-weight opaque relays that
                // never expose caching. Telemetry only — never affects this result.
                try {
                  require('./cacheEconomyStore').record(entry.key, {
                    tokenUsage: result.tokenUsage,
                    family: `${result.provider || ''} ${entry.key || ''}`,
                  });
                } catch {
                  /* probe is best-effort, must never break the request */
                }
              } catch (diagErr) {
                usageTrackErr = diagErr;
              }

              const successResult = {
                success: true,
                content: result.content,
                thinking: result.thinking || null,
                ...require('./adapters/_reasoningExtract').reasoningResultFields(result),
                provider: result.provider,
                adapter: result.adapter,
                preferredAdapter,
                actualAdapter: entry.key,
                fallbackReason:
                  preferredAdapter && entry.key !== preferredAdapter
                    ? failedPreferredReason || `preferred adapter ${preferredAdapter} failed`
                    : null,
                model: result.model || null,
                tokenUsage: result.tokenUsage || null,
                toolUseBlocks:
                  Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0
                    ? result.toolUseBlocks
                    : undefined,
                toolSummary: result.toolSummary || null,
                toolCallLog: result.toolCallLog || null,
                // `finishReason` is the canonical field SSE/streaming adapters set
                // (e.g. 'length' when the model is cut off at max_tokens). Without it
                // in this fallback chain a streamed truncation surfaces as a null stop
                // reason, so toolUseLoop's max-tokens auto-continue never fires and the
                // answer is silently left half-finished. Keep it last so explicit
                // stop_reason/stopReason still win.
                stopReason: result.stopReason || result.stop_reason || result.finishReason || null,
                attempts: allAttempts,
              };
              await maybeRecoverFromRefusal(successResult);
              const finalized = finishResult(successResult, {
                response: {
                  // FIX 3 — trace/billing 元数据从恢复后的 successResult 取数,与实际
                  // 回复一致;未发生恢复时它逐字节等于原始值。
                  content: successResult.content,
                  model: successResult.model || result.model,
                  provider: successResult.provider || result.provider,
                  tokens: successResult.tokenUsage || null,
                },
              });
              if (usageTrackErr) {
                emitStatus(
                  `Gateway telemetry warning: ${usageTrackErr.message || 'usage tracking failed'}`
                );
              }
              // 状态透明:实际响应的模型 ≠ 用户所选模型时,明确告知(所选通道不可用自动回退)。
              // 仅发一个 status 帧;buildSubstitutionNotice 纯叶子、fail-soft,绝不抛。
              try {
                const substituteNotice = require('./modelSubstitutionNotice').buildSubstitutionNotice({
                  requestedModel: options.model,
                  servingModel: successResult.model || result.model,
                  servingProvider: result.provider || entry.key,
                  env: process.env,
                });
                if (substituteNotice) {
                  emitStatus(substituteNotice);
                }
              } catch {
                /* fail-soft:替代模型披露是尽力而为,绝不阻断请求 */
              }
              return finalized;
            }

            // Not success but no exception — extract error info if present
            const resolvedErrMsg = _extractResultErrorMessage(result);
            let errType = _resolveResultErrorType(
              result.statusCode,
              resolvedErrMsg,
              result.errorType
            );
            const _attemptElapsedMs = _attemptStartedAt > 0 ? Date.now() - _attemptStartedAt : 0;
            const _fo = require('./gatewayFailoverPolicy').planRetryableFailover({
              errorType: errType,
              statusCode: result.statusCode,
              message: resolvedErrMsg,
              abortInfo: _attemptAbortInfo,
              abortReason: _attemptAbortInfo && _attemptAbortInfo.reason,
              externalAborted: !!(externalAbortSignal && externalAbortSignal.aborted),
              entryKey: entry.key,
              failoverCount: _retryableFailoverCount,
              orderedAdapters,
              adapterIdx: _adapterIdx,
              triedKeys: _triedAdapters,
              elapsedMs: _attemptElapsedMs,
              nextModel: options.model || '',
            });
            if (_fo.userCancelled) {
              return finishResult(
                buildCancelledResult((_attemptAbortInfo && _attemptAbortInfo.reason) || 'Interrupted by user'),
                { error: 'Cancelled by user' }
              );
            }
            if (_fo.gatewayErrorType) errType = _fo.gatewayErrorType;
            // OPS-MAN-164:视觉→OCR 兜底成功时,视觉池 404 是次级噪音 → 人话化(门关/非兜底/非视觉池逐字节回退)。
            let _failStatus3202 = `${entry.adapter.getStatus().name} 失败: ${resolvedErrMsg}`;
            try {
              const _h = require('./visionPoolFailStatus').buildVisionPoolFailStatus({
                poolName: entry.adapter.getStatus().name,
                ocrRescued: options._ocrImageTextRead === true,
                env: process.env,
              });
              if (_h) {
                _failStatus3202 = _h;
              }
            } catch {
              /* fail-soft → 原始诊断行 */
            }
            emitStatus(_failStatus3202);
            allAttempts.push({
              provider: entry.adapter.getStatus().name,
              adapterKey: entry.key,
              success: false,
              error: resolvedErrMsg,
              statusCode: result.statusCode,
              errorType: errType,
              taskErrorClass: _fo.classification.code,
              elapsedMs: _attemptElapsedMs,
              // [T-056] 失败归因:实际发出的模型串(适配器自报的裸名优先,否则本轮路由串)。
              // api 条目无池 key 时也走这里,信封照样能点名模型(池/端点为空则只说模型)。
              model: result.model || _currentAttemptModel,
              poolProvider: poolProvider || '',
              endpoint: '',
            });
            _maybeBoostRetryBudgetForNetworkJitter(
              errType,
              resolvedErrMsg,
              result.statusCode,
              entry.key
            );
            await _recordAdapterFailureWithAttachment(entry.key, errType, resolvedErrMsg, {
              stallFingerprint:
                result?.diagnostics?.stallFingerprint ||
                result?.diagnostics?.progressEvidence?.stallFingerprint ||
                '',
            });

            // A: reactive context-overflow auto-adjust (non-thrown failure path) —
            // shrink maxTokens in place and retry the same adapter once. The retry
            // skips the per-adapter loop budget (attempt--) but still counts
            // against the global attempt budget via reserveAttemptBudget, so it
            // remains bounded by maxTotalAttempts.
            if (errType === 'context_length' || result.statusCode === 413) {
              const overflowAdjust = tryContextOverflowAdjust(
                adapterOptions,
                resolvedErrMsg,
                attempt,
                maxLoopAttempts
              );
              // 实际探测：从错误消息中缓存真实上下文窗口
              if (overflowAdjust.tokenInfo?.limitTokens > 0) {
                _cacheProbedContextWindow(
                  String(adapterOptions.model || '').trim(),
                  overflowAdjust.tokenInfo.limitTokens
                );
              }
              if (overflowAdjust.adjusted) {
                attempt--; // guarded by contextOverflowAdjusted (max 1 per request)
                continue;
              }
              if (overflowAdjust.tokenInfo) {
                // No usable window — attach parsed token info for upstream compaction.
                result.diagnostics = {
                  ...(result.diagnostics || {}),
                  contextOverflowTokens: overflowAdjust.tokenInfo,
                };
              }
            }

            // B: 工具表线材兜底 —— 400/422 且本次带工具、且还没加固过，压缩一次重试。
            // 放在 413 分支之后：真正的上下文超限上面已经处理，这里只管归因不了的 400/422。
            if (
              (errType === 'bad_request' ||
                result.statusCode === 400 ||
                result.statusCode === 422) &&
              !toolWireHardened &&
              Array.isArray(options.tools) &&
              options.tools.length > 0
            ) {
              const healed = tryToolWireHeal(options.tools);
              if (healed) {
                const s = healed.stats;
                emitStatus(
                  `工具表超限: 已压缩 ${s.renamed}/${s.count} 个工具名` +
                    `${s.droppedBySize + s.droppedByCount > 0 ? `、丢弃 ${s.droppedBySize + s.droppedByCount} 个` : ''}，` +
                    `正在重试 ${Math.min(attempt + 2, maxLoopAttempts)}/${maxLoopAttempts}`
                );
                adapterOptions.tools = healed.defs;
                attempt--;
                continue;
              }
            }

            // Account-pool credential rotation: classify and route to ban or cooldown
            if (
              errType === 'auth' ||
              errType === 'auth_permanent' ||
              [401, 403].includes(result.statusCode) ||
              /suspended|banned|locked/i.test(resolvedErrMsg)
            ) {
              await this._handleAccountPoolAuthError(
                entry.key,
                errType,
                resolvedErrMsg,
                emitStatus
              );
            }
            if (preferredAdapter && entry.key === preferredAdapter && !failedPreferredReason) {
              failedPreferredReason = resolvedErrMsg || 'preferred adapter failed';
            }
            if (strictPreferredOnly && entry.key === preferredAdapter) {
              if (_fo.allowFailover && !userPinnedAdapter) {
                strictPreferredOnly = false;
                _retryableFailoverCount += 1;
                emitStatus(_fo.notice);
                break;
              }
              if (_maybeRelaxStrictPreferredOnFailure(entry.key, errType, resolvedErrMsg)) {
                continue;
              }
              return finishResult(
                {
                  success: false,
                  content: _prependFailureReason(
                    buildPreferredAdapterRecoveryHint(
                      preferredAdapter,
                      resolvedErrMsg || 'unknown error',
                      errType,
                      options.model
                    ),
                    allAttempts,
                    6
                  ),
                  provider: 'none',
                  adapter: 'none',
                  preferredAdapter,
                  actualAdapter: firstTriedAdapter,
                  fallbackReason:
                    failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                  attempts: allAttempts,
                  errorType: errType,
                  diagnostics: result.diagnostics || null,
                },
                { error: failedPreferredReason || resolvedErrMsg || 'preferred adapter failed' }
              );
            }

            // Retry non-throwing transient failures as well.
            if (attempt < maxAdapterAttempts - 1 && _isRetryableResultErrorType(errType)) {
              _applyRateLimitAdapterBoost(
                _maybeBoostRetryBudgetForRateLimit(
                  errType,
                  resolvedErrMsg,
                  result.statusCode,
                  entry.key
                )
              );
              // Respect server Retry-After surfaced on the failure result — same
              // policy as the thrown path below (parseRetryAfter(err)). Adapters
              // like apiAdapter attach responseHeaders['retry-after'] to 429
              // results; ignoring it here meant the gateway-level retry hammered
              // the upstream on local backoff alone.
              const serverDelay = _parseResultRetryAfterMs(result);
              const baseDelay =
                serverDelay > 0
                  ? serverDelay
                  : _rateLimitBackoffMs(
                      errType,
                      attempt,
                      errType === 'rate_limit' ? 3000 : 1200
                    );
              const jitter = Math.random() * baseDelay * 0.5;
              const budgetExceeded = await waitWithRetryDelayBudget(baseDelay + jitter);
              if (budgetExceeded) {
                return budgetExceeded;
              }
              continue;
            }
            if (_fo.stopForLimit) {
              return finishResult(
                {
                  success: false,
                  content: _prependFailureReason(
                    `故障转移已达上限 ${require('./gatewayFailoverPolicy').MAX_FAILOVER} 次: ${resolvedErrMsg}`,
                    allAttempts,
                    6
                  ),
                  provider: 'none',
                  adapter: 'none',
                  preferredAdapter,
                  actualAdapter: firstTriedAdapter,
                  fallbackReason: resolvedErrMsg || 'failover limit reached',
                  attempts: allAttempts,
                  errorType: errType,
                },
                { error: resolvedErrMsg || 'failover limit reached' }
              );
            }
            if (_fo.allowFailover && !userPinnedAdapter) {
              _retryableFailoverCount += 1;
              emitStatus(_fo.notice);
              break;
            }

            // Notify caller about fallback (don't silently switch)
            if (!(externalAbortSignal && externalAbortSignal.aborted) && options.onFallback) {
              const nextEntry = orderedAdapters.find(
                (a) => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay')
              );
              emitStatus(
                `切换通道: ${entry.adapter.getStatus().name}${nextEntry ? ` → ${nextEntry.adapter.getStatus().name}` : ''}`
              );
              try {
                options.onFallback({
                  failedAdapter: entry.adapter.getStatus().name,
                  failedError: resolvedErrMsg,
                  failedErrorType: errType,
                  failedStatusCode: result.statusCode,
                  nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null,
                });
              } catch (fallbackErr) {
                emitStatus(
                  `Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`
                );
              }
            }
            break; // non-exception failure, move to next adapter
          } catch (err) {
            // The language gate intentionally aborts the current attempt. Some
            // linked controllers surface that reason on the request-level signal,
            // so handle the explicit mismatch evidence before generic cancellation.
            if (attemptLanguageMismatch) {
              const mismatchAction = resolveAttemptLanguageMismatch();
              if (mismatchAction === 'retry') {
                _forwardedVisibleTextLen = 0;
                continue;
              }
              break;
            }
            if (gatewayAbort.signal.aborted) {
              const abortReason = normalizeAbortReason(
                gatewayAbort.signal.reason || getAbortReason()
              );
              if (/gateway idle timeout/i.test(abortReason)) {
                return finishResult(
                  {
                    success: false,
                    content: `请求超时: 网关链路空闲保护触发（${abortReason}）`,
                    provider: 'none',
                    adapter: 'none',
                    attempts: allAttempts,
                    errorType: 'timeout',
                  },
                  { error: abortReason }
                );
              }
              return finishResult(buildCancelledResult(abortReason), {
                error: `Cancelled: ${abortReason}`,
              });
            }
            const status = err.status || err.statusCode || err.response?.status;
            const _attemptElapsedMsT = _attemptStartedAt > 0 ? Date.now() - _attemptStartedAt : 0;
            const _fo = require('./gatewayFailoverPolicy').planRetryableFailover({
              errorType: classifyError(status, err.message),
              statusCode: status,
              message: err.message,
              abortInfo: _attemptAbortInfo,
              abortReason: _attemptAbortInfo && _attemptAbortInfo.reason,
              externalAborted: !!(externalAbortSignal && externalAbortSignal.aborted),
              entryKey: entry.key,
              failoverCount: _retryableFailoverCount,
              orderedAdapters,
              adapterIdx: _adapterIdx,
              triedKeys: _triedAdapters,
              elapsedMs: _attemptElapsedMsT,
              nextModel: options.model || '',
            });
            if (_fo.userCancelled) {
              return finishResult(
                buildCancelledResult((_attemptAbortInfo && _attemptAbortInfo.reason) || err.message || 'Interrupted by user'),
                { error: 'Cancelled by user' }
              );
            }
            const errorType = _fo.gatewayErrorType || classifyError(status, err.message);
            emitStatus(`${entry.adapter.getStatus().name} 错误: ${err.message || '未知错误'}`);

            allAttempts.push({
              provider: entry.adapter.getStatus().name,
              adapterKey: entry.key,
              success: false,
              error: err.message,
              statusCode: status,
              errorType,
              taskErrorClass: _fo.classification.code,
              elapsedMs: _attemptElapsedMsT,
            });
            _maybeBoostRetryBudgetForNetworkJitter(errorType, err.message, status, entry.key);
            await _recordAdapterFailureWithAttachment(
              entry.key,
              errorType,
              err.message || 'unknown',
              {
                stallFingerprint:
                  err?.codexProgressFingerprint ||
                  err?.codexProgressEvidence?.stallFingerprint ||
                  '',
              }
            );

            // A: reactive context-overflow auto-adjust (KHY_CONTEXT_OVERFLOW_AUTO_ADJUST)
            // — shrink maxTokens in place and retry the same adapter once. The retry
            // skips the per-adapter loop budget (attempt--) but still counts
            // against the global attempt budget via reserveAttemptBudget, so it
            // remains bounded by maxTotalAttempts.
            if (errorType === 'context_length' || status === 413) {
              const overflowAdjust = tryContextOverflowAdjust(
                adapterOptions,
                err.message,
                attempt,
                maxLoopAttempts
              );
              // 实际探测：从错误消息中缓存真实上下文窗口
              if (overflowAdjust.tokenInfo?.limitTokens > 0) {
                _cacheProbedContextWindow(
                  String(adapterOptions.model || '').trim(),
                  overflowAdjust.tokenInfo.limitTokens
                );
              }
              if (overflowAdjust.adjusted) {
                attempt--; // guarded by contextOverflowAdjusted (max 1 per request)
                continue;
              }
              if (overflowAdjust.tokenInfo) {
                // No usable window — attach parsed token info for upstream compaction.
                err.diagnostics = {
                  ...(err.diagnostics || {}),
                  contextOverflowTokens: overflowAdjust.tokenInfo,
                };
              }
            }

            // B: 工具表线材兜底（thrown 路径，与返回体路径同一策略）。
            if (
              (errorType === 'bad_request' || status === 400 || status === 422) &&
              !toolWireHardened &&
              Array.isArray(options.tools) &&
              options.tools.length > 0
            ) {
              const healed = tryToolWireHeal(options.tools);
              if (healed) {
                const s = healed.stats;
                emitStatus(
                  `工具表超限: 已压缩 ${s.renamed}/${s.count} 个工具名` +
                    `${s.droppedBySize + s.droppedByCount > 0 ? `、丢弃 ${s.droppedBySize + s.droppedByCount} 个` : ''}，` +
                    `正在重试 ${Math.min(attempt + 2, maxLoopAttempts)}/${maxLoopAttempts}`
                );
                adapterOptions.tools = healed.defs;
                attempt--;
                continue;
              }
            }

            // C: auto credential refresh — try the adapter's optional
            // refreshCredential() before account-pool ban/cooldown; success retries
            // the same adapter once (consumes the regular attempt budget).
            if (errorType === 'auth' || [401, 403].includes(status)) {
              const credentialRefreshedOk = await tryCredentialRefresh(
                entry,
                entry.adapter.getStatus().name
              );
              if (credentialRefreshedOk) {
                continue;
              }
            }

            // Account-pool credential rotation on thrown auth errors (cooldown vs ban)
            if (
              errorType === 'auth' ||
              errorType === 'auth_permanent' ||
              [401, 403].includes(status) ||
              /suspended|banned|locked/i.test(err.message)
            ) {
              await this._handleAccountPoolAuthError(entry.key, errorType, err.message, emitStatus);
            }
            if (preferredAdapter && entry.key === preferredAdapter && !failedPreferredReason) {
              failedPreferredReason = err.message || 'preferred adapter failed';
            }
            if (strictPreferredOnly && entry.key === preferredAdapter) {
              if (_fo.allowFailover && !userPinnedAdapter) {
                strictPreferredOnly = false;
                _retryableFailoverCount += 1;
                emitStatus(_fo.notice);
                break;
              }
              if (_maybeRelaxStrictPreferredOnFailure(entry.key, errorType, err.message)) {
                continue;
              }
              return finishResult(
                {
                  success: false,
                  content: _prependFailureReason(
                    buildPreferredAdapterRecoveryHint(
                      preferredAdapter,
                      err.message,
                      errorType,
                      options.model
                    ),
                    allAttempts,
                    6
                  ),
                  provider: 'none',
                  adapter: 'none',
                  preferredAdapter,
                  actualAdapter: firstTriedAdapter,
                  fallbackReason:
                    failedPreferredReason || `preferred adapter ${preferredAdapter} failed`,
                  attempts: allAttempts,
                  errorType,
                  diagnostics: err?.diagnostics || null,
                },
                { error: failedPreferredReason || err.message || 'preferred adapter failed' }
              );
            }

            // B: background fast-fail (KHY_BG_FAST_FAIL) — explicitly tagged
            // background requests skip same-adapter retries on overloaded/rate_limit
            // and cascade straight to the next adapter (fall through to break below).
            const _bgSkipRetry =
              bgFastFailEnabled && (errorType === 'overloaded' || errorType === 'rate_limit');
            if (_bgSkipRetry) {
              emitStatus('后台请求遇过载: 快速失败并切换通道（不重试）');
            }

            // 已输出不重试（对标 mcode「已开始输出可见内容则本轮直接失败不重试」）。
            // 门 KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT 默认 off → 恒 skipRetry:false，
            // 下方重试口径与今日逐字节一致。门开 + 本 attempt 已吐可见文本 → 跳过
            // 同适配器重试（重试一个流到一半的 attempt 只会让用户看到两份互相矛盾的开头），
            // 直接走 break 去下一个适配器。
            const _noRetryAfterOutput = _shouldFailWithoutRetry({
              sawVisibleOutput: attemptSawVisibleOutput,
              errorType,
              err,
              env: process.env,
            });
            if (_noRetryAfterOutput.skipRetry) {
              emitStatus(_noRetryAfterOutput.reason);
            }

            // Auto-retry transient thrown errors within configured budget.
            if (
              !_bgSkipRetry &&
              !_noRetryAfterOutput.skipRetry &&
              attempt < maxAdapterAttempts - 1 &&
              isRetryableError(err)
            ) {
              _applyRateLimitAdapterBoost(
                _maybeBoostRetryBudgetForRateLimit(errorType, err.message, status, entry.key)
              );
              // Respect server Retry-After header if present
              const serverDelay = parseRetryAfter(err);
              const baseDelay =
                serverDelay ||
                _rateLimitBackoffMs(errorType, attempt, errorType === 'rate_limit' ? 3000 : 1500);
              const jitter = Math.random() * baseDelay * 0.5;
              const budgetExceeded = await waitWithRetryDelayBudget(baseDelay + jitter);
              if (budgetExceeded) {
                return budgetExceeded;
              }
              continue; // retry same adapter
            }

            if (_fo.stopForLimit) {
              return finishResult(
                {
                  success: false,
                  content: _prependFailureReason(
                    `故障转移已达上限 ${require('./gatewayFailoverPolicy').MAX_FAILOVER} 次: ${err.message || 'unknown'}`,
                    allAttempts,
                    6
                  ),
                  provider: 'none',
                  adapter: 'none',
                  preferredAdapter,
                  actualAdapter: firstTriedAdapter,
                  fallbackReason: err.message || 'failover limit reached',
                  attempts: allAttempts,
                  errorType,
                },
                { error: err.message || 'failover limit reached' }
              );
            }
            if (_fo.allowFailover && !userPinnedAdapter) {
              _retryableFailoverCount += 1;
              emitStatus(_fo.notice);
              break;
            }

            // Notify caller about fallback (don't silently switch)
            if (!(externalAbortSignal && externalAbortSignal.aborted) && options.onFallback) {
              const nextEntry = orderedAdapters.find(
                (a) => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay')
              );
              emitStatus(
                `切换通道: ${entry.adapter.getStatus().name}${nextEntry ? ` → ${nextEntry.adapter.getStatus().name}` : ''}`
              );
              try {
                options.onFallback({
                  failedAdapter: entry.adapter.getStatus().name,
                  failedError: err.message,
                  failedErrorType: errorType,
                  failedStatusCode: status,
                  nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null,
                });
              } catch (fallbackErr) {
                emitStatus(
                  `Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`
                );
              }
            }
            break; // non-retryable or already retried, move to next adapter
          }
        }
      }

      if (gatewayAbort.signal.aborted) {
        const abortReason = normalizeAbortReason(gatewayAbort.signal.reason || getAbortReason());
        if (/gateway idle timeout/i.test(abortReason)) {
          return finishResult(
            {
              success: false,
              content: `请求超时: 网关链路空闲保护触发（${abortReason}）`,
              provider: 'none',
              adapter: 'none',
              attempts: allAttempts,
              errorType: 'timeout',
            },
            { error: abortReason }
          );
        }
        return finishResult(buildCancelledResult(abortReason), {
          error: `Cancelled: ${abortReason}`,
        });
      }

      // ── Emergency bypass: pick adapter with shortest cooldown, clear & retry once ─
      // When ALL adapters are fast-fail skipped (all virtualSkip), pick the one with the
      // shortest remaining cooldown, clear its failure cache, and give it one real attempt.
      // This prevents empty-reply scenarios where every adapter is in cooldown.
      if (
        !gatewayAbort.signal.aborted &&
        allAttempts.length > 0 &&
        allAttempts.every((a) => a.virtualSkip)
      ) {
        try {
          let shortestEntry = null;
          let shortestRemainingMs = Infinity;
          for (const entry of orderedAdapters) {
            if (!entry.enabled || !entry.available) {
              continue;
            }
            // 本轮外部委派已被拒：紧急放行不得把外部 key 捞回来再弹一次卡。
            if (delegationGate.shouldSilenceExternalOnRoundDenial(entry.key, _delegationDeniedThisRound)) {
              continue;
            }
            const cached = await this._getRecentFastFail(scopedAdapterKey(entry.key));
            if (
              cached &&
              cached.remainingMs >= 0 &&
              cached.remainingMs < shortestRemainingMs &&
              cached.circuitOpen !== true
            ) {
              shortestRemainingMs = cached.remainingMs;
              shortestEntry = entry;
            }
          }
          if (shortestEntry) {
            const adapterDisplayName = shortestEntry.adapter
              ? typeof shortestEntry.adapter.getStatus === 'function'
                ? shortestEntry.adapter.getStatus().name
                : shortestEntry.key
              : shortestEntry.key;
            emitStatus(
              `紧急放行: 清除 ${adapterDisplayName} 冷却缓存并重试一次（剩余冷却 ${Math.max(1, Math.ceil(shortestRemainingMs / 1000))}s）`
            );
            await this._clearAdapterFailure(scopedAdapterKey(shortestEntry.key));
            // Single retry: call adapter directly with minimal options
            try {
              const emergencyResult = await this._generateWithAdapterIsolation(
                shortestEntry,
                prompt,
                {
                  ...options,
                  timeoutMs: 30000,
                  onChunk: forwardGatewayChunk,
                  abortSignal: gatewayAbort.signal,
                }
              );
              if (emergencyResult && emergencyResult.success) {
                return finishResult(emergencyResult);
              }
              if (emergencyResult) {
                allAttempts.push({
                  provider: adapterDisplayName,
                  adapterKey: shortestEntry.key,
                  success: false,
                  error: emergencyResult.error || 'emergency retry failed',
                  statusCode: emergencyResult.statusCode || 0,
                  errorType: emergencyResult.errorType || 'unknown',
                });
              }
            } catch (emergencyErr) {
              allAttempts.push({
                provider: adapterDisplayName,
                adapterKey: shortestEntry.key,
                success: false,
                error: emergencyErr.message || 'emergency retry exception',
                statusCode: 0,
                errorType: emergencyErr.errorType || 'unknown',
              });
            }
          }
        } catch {
          /* fail-soft: emergency bypass must never block original flow */
        }
      }

      // ── 瞬态网络抖动整轮自愈 ────────────────────────────────────────────────
      // 级联穷尽全部适配器后,若真实尝试均非「硬确定性失败」且至少一次属网络抖动类
      // (ECONNRESET / socket hang up / 502 / 503 / 504 / 超时等),退避等待后清除相关
      // 通道的瞬态冷却并重跑整轮级联,给网络恢复「几轮」机会,而非一轮耗尽直接甩
      // 「所有 AI 通道均不可用」墙。受轮次上限(cascadeJitterRetryRounds)、墙钟硬死线
      // (KHY_GATEWAY_HARD_TIMEOUT)与级联总次数封顶(_gatewayHardDeadline)约束,杜绝病态 churn。
      // [181] 二期(消费点二):环境级(跨通道网络不可达)命中时不跑 jitter 轮,直接交「等待网络恢复」。
      if (
        cascadeJitterRetryRounds > 0 &&
        _cascadeJitterRound < cascadeJitterRetryRounds &&
        !gatewayAbort.signal.aborted &&
        !_isEnvOutageActive(_envGuard, allAttempts) // [181] 二期:环境级前置(回滚面见 _envGuard.policyOn)
      ) {
        const _realFailures = allAttempts.filter((a) => a && !a.virtualSkip);
        const _anyJitter = _realFailures.some((a) =>
          _isNetworkJitterLikeFailure(
            String(a.errorType || ''),
            a.error || '',
            Number(a.statusCode || 0)
          )
        );
        const _allRetryable =
          _realFailures.length > 0 && _realFailures.every((a) => !_isHardDeterministicAttempt(a));
        if (_anyJitter && _allRetryable) {
          _cascadeJitterRound += 1;
          const waitMs = Math.round(
            Math.min(12000, 1000 * Math.pow(2, _cascadeJitterRound - 1)) + Math.random() * 500
          );
          await new Promise((r) => setTimeout(r, waitMs));
          // 清除本轮真实失败通道的冷却缓存,让下一轮获得真实尝试而非 virtual-skip。
          // 仅清真实失败者;本轮 virtual-skip 的通道(冷却来自更早请求)继续由冷却自愈
          // ticker / fast-fail probe 放行,避免越权清除确定性的冷却状态。
          const _clearedKeys = new Set();
          for (const a of _realFailures) {
            if (a.adapterKey && !_clearedKeys.has(a.adapterKey)) {
              _clearedKeys.add(a.adapterKey);
              try {
                await this._clearAdapterFailure(scopedAdapterKey(a.adapterKey));
              } catch {
                /* fail-soft */
              }
            }
          }
          emitStatus(
            `检测到网络抖动(${_realFailures.length} 个通道失败)，第 ${_cascadeJitterRound}/${cascadeJitterRetryRounds} 轮整轮自愈重试（等待 ${waitMs}ms，已清除 ${_clearedKeys.size} 个通道的瞬态冷却）`
          );
          // 重置级联与预算计数后从头重跑本轮(轮次上限 + 硬死线约束总量)。
          totalAdapterAttempts = 0;
          totalRetryDelayMs = 0;
          _triedAdapters = new Set();
          _resetEnvOutagePass(_envGuard, allAttempts); // [181] 二期:新一轮重置证据窗口(防上轮证据误判)
          _adapterIdx = 0;
          continue cascadeLoop;
        }
      }

      // ── 断网自动续传:等待网络恢复后自动重跑级联 ──────────────────────────────
      // 整轮自愈轮次用尽(或已关闭)后,若失败集合仍属「可恢复网络类」(至少一条抖动信号、
      // 无硬确定性失败),不立即甩墙,而是进入「等待网络恢复」状态:周期性轻探失败通道,
      // 一旦探活成功即清除瞬态冷却并从头重跑级联。受 KHY_GATEWAY_NETWORK_RESUME_MAX_MS
      // 与既有墙钟硬死线双约束;用户 abort 立即退出;每次探活视为网关活动(续命 idle
      // 看门狗),状态行持续上报「动作+目标+进度」。仅前台用户请求且重试预算 >1 参与。
      if (
        _networkResumeEnabled &&
        _resumeCyclesUsed < _resumeCycleMax &&
        requestSource === 'foreground' &&
        baseMaxTotalAttempts > 1 &&
        !gatewayAbort.signal.aborted
      ) {
        const _realFailures = allAttempts.filter((a) => a && !a.virtualSkip);
        const _anyJitter = _realFailures.some((a) =>
          _isNetworkJitterLikeFailure(
            String(a.errorType || ''),
            a.error || '',
            Number(a.statusCode || 0)
          )
        );
        const _allRetryable =
          _realFailures.length > 0 && _realFailures.every((a) => !_isHardDeterministicAttempt(a));
        if (_anyJitter && _allRetryable) {
          _resumeCyclesUsed += 1;
          const _probeCandidate = _realFailures.find((a) =>
            _isNetworkJitterLikeFailure(
              String(a.errorType || ''),
              a.error || '',
              Number(a.statusCode || 0)
            )
          );
          const _probeKeys =
            _probeCandidate && _probeCandidate.adapterKey
              ? [_probeCandidate.adapterKey]
              : _realFailures.map((a) => a.adapterKey).filter(Boolean);
          if (_resumeWaitStartedAt === 0) {
            _resumeWaitStartedAt = Date.now();
          }
          const _resumeStart = _resumeWaitStartedAt;
          while (!gatewayAbort.signal.aborted) {
            const _elapsed = Date.now() - _resumeStart;
            if (_elapsed >= _networkResumeMaxMs) {
              break;
            }
            if (_gatewayHardDeadline && _gatewayHardDeadline.exceeded(Date.now())) {
              break;
            }
            _touchGatewayActivity();
            const _remainingSec = Math.max(0, Math.floor((_networkResumeMaxMs - _elapsed) / 1000));
            emitStatus(
              `网络中断: 等待网络恢复后自动重试（已等待 ${Math.floor(_elapsed / 1000)}s，剩余上限 ${_remainingSec}s）`
            );
            let _recovered = false;
            for (const _pk of _probeKeys) {
              try {
                const _pr = await this.testAdapter(_pk, {
                  quick: true,
                  timeoutMs: _networkResumeProbeTimeoutMs,
                });
                if (this._isHealthyProbeResult(_pr)) {
                  _recovered = true;
                  break;
                }
              } catch {
                /* probe error → keep waiting */
              }
            }
            if (_recovered) {
              emitStatus('网络已恢复，正在自动重试全部通道');
              _logGenerateDiagEvent('llm.network_resume_recovered', {
                waitedMs: Date.now() - _resumeStart,
                recoveredVia: _probeKeys.join(','),
              });
              for (const a of _realFailures) {
                if (a.adapterKey) {
                  try {
                    await this._clearAdapterFailure(scopedAdapterKey(a.adapterKey));
                  } catch {
                    /* fail-soft */
                  }
                }
              }
              totalAdapterAttempts = 0;
              totalRetryDelayMs = 0;
              _triedAdapters = new Set();
              _resetEnvOutagePass(_envGuard, allAttempts); // [181] 二期:探活成功,重置证据窗口,允许诚实重试
              _adapterIdx = 0;
              _resumeRecovered = true;
              continue cascadeLoop;
            }
            await new Promise((resolve) => {
              const t = setTimeout(resolve, _networkResumePollMs);
              if (t.unref) {
                t.unref();
              }
              gatewayAbort.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true }
              );
            });
          }
          const _waitedSec = Math.floor((Date.now() - _resumeStart) / 1000);
          if (_waitedSec >= 1) {
            _resumeNote = `已等待网络恢复 ${_waitedSec}s 仍不可用，本次请求放弃。可修复网络/代理后说「继续」自动重试。\n\n`;
          }
        }
      }
      break;
    } // end cascadeLoop while

    // All adapters failed — increment failures via healthStore for attempted adapters
    const attemptedAdapterKeys = new Set(
      allAttempts
        .filter((a) => a && !a.virtualSkip)
        .map((a) => a.adapterKey)
        .filter(Boolean)
    );
    let totalFailures = 0;
    for (const entry of orderedAdapters) {
      if (entry.enabled && entry.available && attemptedAdapterKeys.has(entry.key)) {
        const newCount = await this._healthStore.incrFailure(entry.key);
        this._adapterFailures[entry.key] = newCount; // keep mirror in sync
        totalFailures += newCount;
      }
    }
    if (totalFailures >= 2) {
      // Force re-detect adapters on next call (IDE might have updated tokens)
      this.refreshAdapters().catch(() => {});
    }

    if (_advDiag) {
      _advDiag.recordError('gateway', 'All adapters failed');
    }

    // 限流终局 OCR 兜底:级联已穷尽所有通道,末条尝试若属瞬态类(如所有视觉通道都 429)、
    // 且本轮仍握图 → 退回本地 OCR 把图中文字读出来诚实作答,而非甩「所有通道不可用」。
    // OCR 无文本 → 返回 null 落回下方原失败报告(不谎报成功)。
    if (hasImageInput && Array.isArray(options.images) && options.images.length) {
      const _terminalErrorType =
        allAttempts.length > 0 ? allAttempts[allAttempts.length - 1].errorType : 'unknown';
      const _ocrRescued = tryRateLimitOcrRescue({
        images: options.images,
        prompt,
        errorType: _terminalErrorType,
        finishResult,
        allAttempts,
        emitStatus,
        env: process.env,
      });
      if (_ocrRescued) {
        return _ocrRescued;
      }
    }

    // 视觉级联耗尽的确定性根因诊断:带图请求穷尽所有通道、且 OCR 也救不回时,若 allAttempts 里
    // 出现视觉专属信号(404/model_not_found = 账号未领取模型;429/rate_limit = 账号限流),前置一段
    // 指名道姓的可执行指引到笼统兜底墙之前,替代「所有通道不可用」的沉默。门控 KHY_VISION_EXHAUSTION_DIAG
    // (默认开);null / 关门 / 任何异常 → 不前置(fail-soft:诊断绝不阻断兜底)。
    let _visionExhaustionNote = '';
    if (hasImageInput) {
      try {
        const { diagnoseVisionExhaustion } = require('./visionExhaustionDiagnostic');
        const _visDiag = diagnoseVisionExhaustion({
          attempts: allAttempts,
          hasImageInput,
          env: process.env,
        });
        if (_visDiag && _visDiag.message) {
          _visionExhaustionNote = `${_visDiag.message}\n\n`;
        }
      } catch {
        /* fail-soft */
      }
    }

    // 通用通道失败诊断(非带图 / 带图均可):把各通道高频确定性失败(5xx / auth / 限流 /
    // 网络 / 模型不存在)翻译成可操作指引,前置到笼统兜底墙之前。门控
    // KHY_CHANNEL_FAILURE_ADVICE(默认开);null / 关门 / 任何异常 → 不前置(fail-soft)。
    let _channelAdviceNote = '';
    try {
      const { buildChannelFailureAdvice } = require('./buildChannelFailureAdvice');
      // 钉选是**元原因**:把「本轮是怎么被路由的」一并交给叶子。否则
      // 「首选通道被 strict 钉死导致不回退」会被翻译成 auth/404 之类的表象,
      // 排障者会一直去查密钥——2026-09-13→15 连续三天的对齐报告就是这样误诊的
      // (详见 buildChannelFailureAdvice.js 的 _pinAdvice 注释)。
      const _pinnedKeys = new Set(
        (Array.isArray(allAttempts) ? allAttempts : [])
          .map((a) => (a && (a.adapterKey || a.adapter || a.key)) || '')
          .filter(Boolean)
      );
      const _adv = buildChannelFailureAdvice({
        attempts: allAttempts,
        env: process.env,
        pin: {
          adapter: preferredAdapter,
          strict: strictPreferredOnly || userPinnedAdapter,
          hard: userPinnedAdapter,
          // 本轮只试过被钉的那一个通道 → 回退确实被抑制了(无 attempts 元信息时
          // 保守取真:strict 生效即意味着不回退)。
          fallbackSuppressed:
            _pinnedKeys.size === 0 ||
            (_pinnedKeys.size === 1 && _pinnedKeys.has(preferredAdapter)),
        },
      });
      if (_adv && _adv.message) {
        _channelAdviceNote = `${_adv.message}\n\n`;
      }
    } catch {
      /* fail-soft */
    }

    // 自愈轮次诚实披露:若本轮请求已自动重跑整轮级联仍失败,先向用户说明自愈尝试过
    // 多少轮、当前处于第几轮上限,避免「所有通道不可用」墙被误读为一次都没试过。
    let _jitterRoundsNote = '';
    if (_cascadeJitterRound > 0) {
      _jitterRoundsNote = `已自动执行 ${_cascadeJitterRound}/${cascadeJitterRetryRounds} 轮网络抖动整轮自愈重试，网络仍未恢复。\n\n`;
    }
    // 断网自动续传诚实披露:等待过网络恢复仍失败,如实说明已等待的时长;若等待恢复后
    // 重试又失败,也如实说明「恢复过并自动重试,但重试未成功」。
    if (_resumeRecovered && !_resumeNote) {
      _resumeNote = `已等待网络恢复并自动重试（${_resumeCyclesUsed} 轮续传），重试仍未成功。\n\n`;
    }

    // Build detailed failure report
    const guidanceContent =
      (_isEnvOutageActive(_envGuard, allAttempts) ? _ENV_OUTAGE_REPORT_NOTE : '') + // [181] 二期(消费点三):环境级注记置顶
      _visionExhaustionNote +
      _channelAdviceNote +
      _jitterRoundsNote +
      _resumeNote +
      [
        '所有 AI 通道均不可用。',
        '',
        '免费方案 (推荐):',
        '  • Kiro IDE — 免费 Claude 4 额度: https://kiro.dev',
        '  • Trae IDE — 免费 Claude/GPT 额度: https://trae.ai',
        '  • Ollama 本地模型 — 无需网络，运行 /models 安装',
        '',
        '付费订阅:',
        '  • Claude: https://claude.ai/pricing',
        '  • OpenAI: https://platform.openai.com',
        '  • Cursor: https://cursor.com/pricing',
        '  • 智谱AI (国内直连): https://open.bigmodel.cn',
        '  • 通义千问 (国内直连): https://dashscope.aliyun.com',
        '',
        '快速配置:',
        '  • ai config — 配置 API 密钥',
        '  • /proxy — 配置代理 (Clash/VPN)',
        '  • khy gateway relay — 启动 Web 中转服务',
      ].join('\n');

    return finishResult(
      {
        success: false,
        content: _prependFailureReason(guidanceContent, allAttempts, 10),
        provider: 'none',
        adapter: 'none',
        preferredAdapter,
        actualAdapter: firstTriedAdapter,
        fallbackReason: preferredAdapter
          ? failedPreferredReason || `preferred adapter ${preferredAdapter} unavailable`
          : null,
        attempts: allAttempts,
        errorType:
          allAttempts.length > 0 ? allAttempts[allAttempts.length - 1].errorType : 'unknown',
        // [DESIGN-ARCH-139] 一期:注册表实况。信封报 NO_ATTEMPT 时用实数替代
        // 「注册表为空,或全部通道未启用/未就绪」的猜测性 hint。
        registryFacts: {
          registered: orderedAdapters.length,
          enabled: orderedAdapters.filter((e) => e && e.enabled).length,
          preferred: preferredAdapter || '',
          strictPinned: !!strictPreferredOnly,
        },
      },
      { error: 'All adapters failed' }
    );
  },
};


module.exports = { AIGatewayGenerateMethod, setAiGatewayGenerateMethodDeps };
