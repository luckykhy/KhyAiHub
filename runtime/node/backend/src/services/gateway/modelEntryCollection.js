'use strict';

/**
 * 模型列表**采集**的单一真源。
 *
 * 桌面端（Electron host）与终端（CLI / Ink TUI）此前各写一套采集：终端在
 * cli/handlers/gatewayModelChoices.js 的 buildGatewayModelChoices 里探全部启用
 * 通道、判可用性、跑可靠性裁剪；桌面端 apps/khyos-desktop/src/host/index.ts 的
 * listModelOptions 只把静态预置表投影出来、不探活。于是同一个模型在两边
 * 「可不可选、归哪组、叫什么」全不一致。
 *
 * 本叶做「决策 + 原始数据采集」，**不出任何呈现**：返回的 entry 只有原始字段与
 * 纯文本 display（composeModelDisplay 产出），没有 chalk、没有 name/primary/
 * secondary 的彩色串。呈现由各表面自理——终端用 cli/handlers/gateway.js 的四个
 * chalk 格式化器组装（画面字节不变），桌面映射成 ModelOption。
 *
 * 无 cli 层依赖：不 require chalk / inquirer / readline / ./proxy。终端专属的
 * switch-center 同步经 `beforeCollect` 钩子由调用方注入，桌面端可注入同一个
 * 函数以保持初始化序列一致（cli/handlers/proxy.js 的 require 图只有
 * chalk/formatters/http，可安全进 Electron 主进程）。
 */

const {
  STRICT_OPERATIONAL_ADAPTERS,
  isAdapterOperational,
  _filterModelsByReliability,
  shouldTreatGenerationFailureAsWarning,
  _classifyHiddenReason,
  _shouldRetryProbeByDebounce,
  _isTransientProbeLikeReason,
  _isTimeoutLikeReason,
  _compactReasonText,
  composeModelDisplay,
  FILTER_REASON_LABELS,
} = require('./modelOperationality');
const { isExternalDelegationAdapter, CLI_COVERED_BY_POOL } = require('./delegationGate');

// ── 探测时限常量（只在此声明一次；gateway.js 的其它路径 re-import）───────────
const MODEL_DEEP_PROBE_CACHE_MS = Math.max(
  10000,
  parseInt(process.env.KHY_MODEL_DEEP_PROBE_CACHE_MS || '300000', 10) || 300000
);
const KIRO_PROBE_TIMEOUT_MS = Math.max(
  8000,
  parseInt(process.env.KHY_MODEL_KIRO_PROBE_TIMEOUT_MS || '20000', 10) || 20000
);
const KIRO_MODEL_LIST_TIMEOUT_MS = Math.max(
  KIRO_PROBE_TIMEOUT_MS,
  parseInt(process.env.KHY_MODEL_KIRO_LIST_TIMEOUT_MS || '25000', 10) || 25000
);
// commandcode 的清单来自**远端** `/models?view=client`（不只读本地配置，见
// adapters/commandCodeAdapter.js `_fetchRemoteModels`）：实测 136 条 / 981ms，
// 但默认的 max(3s, probeTimeout 4s) 闸门在慢网/大目录下会先砍断它，结果就是
// 「远端没回来 → 只剩本地钉的那 1 条」。给它和 kiro 同类的独立时限。
const COMMANDCODE_MODEL_LIST_TIMEOUT_MS = Math.max(
  3000,
  parseInt(process.env.KHY_MODEL_COMMANDCODE_LIST_TIMEOUT_MS || '8000', 10) || 8000
);
// api 是多个 HTTP 池的聚合口：listModels 要对每个同端点组探远端 /v1/models
// （内层 upstreamModelProbe 单次 5s，组内失败还要换成员 key）。默认外层
// max(3s, probeTimeout 4s) 比内层还短 —— 慢网下整池被砍，采集叶兜底把头号
// 兜底器换成 CommandCode 本地 CLI 行（agent:true），用户选中即被 external_delegation
// 闸拦成「外派给 CommandCode」（2026-12-17 桌面/TUI 同日复现）。给与 kiro /
// commandcode 同型的独立时限，并允许 env 覆盖。
const API_MODEL_LIST_TIMEOUT_MS = Math.max(
  3000,
  parseInt(process.env.KHY_MODEL_API_LIST_TIMEOUT_MS || '20000', 10) || 20000
);
// Health classifications must recover after new outcomes. Local ledger writes invalidate
// immediately via getOutcomeVersion(); this TTL also catches writes from other processes.
const MODEL_HEALTH_CACHE_MS = (() => {
  const parsed = Number.parseInt(process.env.KHY_MODEL_HEALTH_CACHE_MS ?? '5000', 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 5000;
})();

function getAdapterProbeTimeoutMs(adapterType, fallbackMs) {
  const type = String(adapterType || '').toLowerCase();
  if (type === 'kiro') {
    return Math.max(fallbackMs, KIRO_PROBE_TIMEOUT_MS);
  }
  return fallbackMs;
}

function getAdapterModelListTimeoutMs(adapterType, fallbackMs) {
  const type = String(adapterType || '').toLowerCase();
  if (type === 'kiro') {
    return Math.max(fallbackMs, KIRO_MODEL_LIST_TIMEOUT_MS);
  }
  if (type === 'commandcode') {
    return Math.max(fallbackMs, COMMANDCODE_MODEL_LIST_TIMEOUT_MS);
  }
  if (type === 'api') {
    return Math.max(fallbackMs, API_MODEL_LIST_TIMEOUT_MS);
  }
  return fallbackMs;
}

// 深测缓存 + in-flight 表：终端与桌面共用同一份，避免两边对同一通道各测一遍。
const _modelDeepProbeCache = new Map(); // key: adapter type -> { at, test }
const _modelDeepProbeInFlight = new Map();

function _getDeepProbeCache(adapterType) {
  const key = String(adapterType || '').toLowerCase();
  if (!key) {
    return null;
  }
  const entry = _modelDeepProbeCache.get(key);
  if (!entry) {
    return null;
  }
  if (Date.now() - entry.at > MODEL_DEEP_PROBE_CACHE_MS) {
    _modelDeepProbeCache.delete(key);
    return null;
  }
  return entry;
}

function _setDeepProbeCache(adapterType, test) {
  const key = String(adapterType || '').toLowerCase();
  if (!key) {
    return;
  }
  _modelDeepProbeCache.set(key, { at: Date.now(), test });
}

// ── 模型级健康度（zenModelStability 账本的判级）────────────────────────────
// 为什么要它：上面的 `test` / `adapterOk` 答的是「**这条通道**通不通」，
// 而用户在选择器里选的是**模型**。2026-11-25 实测：`api` 通道实测绿 1704ms，
// 它旗下的 4 个 opencode-zen 协议池共 338 个模型于是全部打着绿色 `[可用]`，
// 而其中 `mimo-v2.6-flash-free` 已 22/22 全失败（免费配额墙，约 9 小时后恢复）、
// `step-5-preview` 30/30 失败。⇒ 通道真相被当成模型真相展示，
// 这正是「选择器一片绿、选下来全失败」的本体。
//
// 只查询、不记账：记账在 services/multiFreeService.js 的 `_noteZenStability`，
// 两边同一个账本、同一把裸模型 id 作键（见该函数头注）。
// ⚠ 键必须走 `bareModelId` 剥前缀，**不能直接拿 `m.id`**：模型列表里的 id 是
// `<pool>:<bare>` 三段式（实测 `api:opencode-zen:mimo-v2.6-flash-free`、
// `api:stepfun-step-plan:step-5-preview`），而账本的键是裸 id
// （`mimo-v2.6-flash-free`）。直接拿 `m.id` 去查 → 411 行全部 miss，
// 健康度静默全空（2026-11-25 实测踩到，且不报错）。
// 复用 glmVisionApiPin 的既有切分器而不另写一个：那正是 SSOT 规则要防的第二真源。
// fail-open：门关 / 样本不足 / 抛错 → 返回 null，不挂字段 ⇒ 与今日逐字节相同。
// 呈现（紧凑标签、ETA 文案）由各表面自理——本叶只交判级与 epoch ms，
// **不预烤字符串**：账本可能是几小时前写的，烤死的「17 小时后」今天就成谎话。
const _healthCache = new Map(); // key: 裸模型 id -> {at, version, value}

function _clearHealthCache() {
  _healthCache.clear();
}

function _healthOf(modelId) {
  const { bareModelId } = require('./glmVisionApiPin');
  const key = bareModelId(modelId);
  if (!key) {
    return null;
  }
  let out = null;
  try {
    const stability = require('../zenModelStability');
    const version = stability.getOutcomeVersion();
    const cached = _healthCache.get(key);
    if (
      cached &&
      cached.version === version &&
      Date.now() - cached.at < MODEL_HEALTH_CACHE_MS
    ) {
      return cached.value;
    }
    const d = stability.classify(key);
    // 只透传两个**会影响用户选择**的判级；stable / 样本不足（null）一律不挂。
    if (d && (d.tier === 'exhausted' || d.tier === 'flappy')) {
      out = { tier: String(d.tier), resetAt: Number(d.quotaResetAt) || 0 };
    }
    _healthCache.set(key, { at: Date.now(), version, value: out });
  } catch {
    /* 健康度是附加信息，绝不让它把整个列表构建搞失败 */
  }
  return out;
}

/**
 * 这一行会不会委派 —— 问通道自述（claude `::direct` 走 Messages HTTP、codex direct 走
 * Responses API 是纯 api 渠道）。取不到适配器 / 没自述 / 抛错 → true：仍按委派通道
 * 呈现（fail-closed）。标了却不审批、或该审批却没标，都会让用户按错的直觉选通道。
 * modelId 传 null 表示「这条通道的默认入口」（占位行）。
 */
function _rowNeedsDelegation(gateway, adapterType, modelId) {
  try {
    const adapter =
      gateway && typeof gateway.getAdapter === 'function'
        ? gateway.getAdapter(adapterType)
        : null;
    if (!adapter || typeof adapter.declaresDelegation !== 'function') {
      return true;
    }
    return adapter.declaresDelegation(modelId, {}) !== false;
  } catch {
    return true;
  }
}

// 与 utils/withTimeout 的「只 resolve 不 reject」契约不同：探测要的是「到点即失败」，
// 才能让 Promise.race 在整体超时后继续用已到手的结果，故此处保留 reject 语义。
async function withTimeout(promise, ms, label = 'operation') {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

const EMPTY_RESULT = {
  entries: [],
  diagnostics: {
    hiddenAdapters: [],
    skippedUnavailableAdapters: 0,
    generationWarnCount: 0,
    filteredModelCount: 0,
    filteredModelReasonCount: {},
    debounceRetried: 0,
    debounceRecovered: 0,
    backgroundDeepProbeStarted: 0,
  },
  auto: null,
  preferredIssueAfterProbe: null,
  empty: true,
};

/**
 * 采集可执行的模型条目。
 *
 * @param {object} opts
 * @param {object} opts.gateway aiGateway 实例（必须已可调 getStatus/testAdapter/listModels）
 * @param {(msg:string)=>void} [opts.onNotice] 诊断/进度旁白（原样转发，终端据此打印）
 * @param {(msg:string)=>void} [opts.onError]
 * @param {(p:object)=>void} [opts.onProgress] {kind:'stage'|'count', current, total, label}
 * @param {()=>Promise<object|null>} [opts.beforeCollect] 探测前的初始化钩子（终端传 switch-center 同步）
 * @param {boolean} [opts.quickFailMode]
 * @returns {Promise<{entries:Array, diagnostics:object, auto:object|null, preferredIssueAfterProbe:object|null, empty:boolean}>}
 */
async function collectModelEntries({
  gateway,
  onNotice = () => {},
  onError = () => {},
  onProgress = () => {},
  beforeCollect = null,
  quickFailMode = String(process.env.KHY_MODEL_QUICK_FAIL || 'false').toLowerCase() === 'true',
} = {}) {
  const diagnostics = {
    hiddenAdapters: [],
    skippedUnavailableAdapters: 0,
    generationWarnCount: 0,
    filteredModelCount: 0,
    filteredModelReasonCount: {},
    debounceRetried: 0,
    debounceRecovered: 0,
    backgroundDeepProbeStarted: 0,
  };
  if (!gateway || typeof gateway.getStatus !== 'function') {
    onError('无已启用 AI 通道');
    return { ...EMPTY_RESULT, diagnostics };
  }

  try {
    // Phase-start markers: use 'stage' kind for multi-phase init sequence.
    // These show as ●●●○○ Step N/5 — honest about which phase we're in.
    onProgress({ kind: 'stage', current: 1, total: 5, label: '初始化网关' });
    onNotice('正在初始化网关...');

    if (!quickFailMode) {
      if (beforeCollect) {
        onProgress({ kind: 'stage', current: 2, total: 5, label: '同步 switch-center' });
        onNotice('正在同步 switch-center...');
      }
      const autoSync = beforeCollect
        ? await withTimeout(
            Promise.resolve().then(() => beforeCollect('gateway-model')),
            10000,
            'switch-center-sync'
          ).catch(() => null)
        : null;

      if (!gateway.isInitialized()) {
        onProgress({ kind: 'stage', current: 3, total: 5, label: '初始化网关适配器' });
        onNotice('正在初始化网关适配器...');
        await withTimeout(gateway.init(), 15000, 'gateway-init').catch((err) => {
          onNotice(`网关初始化失败: ${err?.message || 'unknown'}`);
        });
      }

      if (autoSync && autoSync.synced && (autoSync.changed || autoSync.activeChanged)) {
        try {
          onProgress({ kind: 'stage', current: 4, total: 5, label: '刷新适配器' });
          onNotice('正在刷新适配器...');
          await withTimeout(gateway.refreshAdapters(), 15000, 'refresh-adapters');
        } catch {
          /* best effort */
        }
        onNotice(
          `已自动同步 switch-center: ${autoSync.profileName || autoSync.profileId || 'trae-auto'} (${autoSync.modelsCount || 0} models)`
        );
      }
    } else {
      onProgress({ kind: 'stage', current: 3, total: 5, label: '快速初始化' });
      onNotice('快速失败模式：跳过耗时初始化');
      // Ensure gateway is at least minimally initialized
      if (!gateway.isInitialized()) {
        try {
          await Promise.race([
            gateway.init(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('init timeout')), 3000))
          ]);
        } catch {
          onNotice('快速初始化失败，使用当前状态');
        }
      }
    }

    onProgress({ kind: 'stage', current: 5, total: 5, label: '获取适配器状态' });
    onNotice('正在获取适配器状态...');
    const statuses = gateway.getStatus();
    const enabledAdapters = statuses.filter((s) => s.enabled);
    const verboseAdapterDetails =
      String(process.env.KHY_MODEL_VERBOSE_ADAPTER_DETAILS || 'false').toLowerCase() === 'true';

    if (enabledAdapters.length === 0) {
      onError('无已启用 AI 通道');
      return { ...EMPTY_RESULT, diagnostics };
    }

    if (verboseAdapterDetails) {
      const traeStatus = statuses.find((s) => String(s.type || '').toLowerCase() === 'trae');
      if (traeStatus && traeStatus.tokenPath) {
        onNotice(`Trae token 位置: ${traeStatus.tokenPath}`);
        const official = traeStatus.officialModels || null;
        if (official) {
          if (official.hit) {
            const endpointLabel = official.endpoint ? ` (${official.endpoint})` : '';
            onNotice(
              `Trae 官方模型列表: 已命中${endpointLabel} · 官方 ${official.officialCount} / 本地 ${official.localCount} / 合并 ${official.mergedCount}`
            );
          } else {
            const reason = String(official.error || '').trim();
            onNotice(
              `Trae 官方模型列表: 未命中${reason ? ` (${reason})` : '（已回退本地发现）'}`
            );
          }
        }
      }
    }

    const preferredIssueBeforeProbe = resolvePreferredAdapterIssue(statuses, {});
    if (preferredIssueBeforeProbe && preferredIssueBeforeProbe.type === 'invalid') {
      onError(preferredIssueBeforeProbe.message);
      onNotice('当前将忽略该无效配置，并仅展示可执行通道');
    }

    // Fast probe for model-selection UX.
    // For unstable-prone adapters, include a lightweight generation probe
    // to avoid "detected but unusable" false positives in /model.
    // Reduced default timeouts to prevent hanging on unreachable adapters
    const probeTimeoutMs = Math.max(
      2000,
      parseInt(process.env.KHY_MODEL_PROBE_TIMEOUT_MS || '4000', 10) || 4000
    );
    const generationProbeTimeoutMs = Math.max(
      probeTimeoutMs,
      parseInt(process.env.KHY_MODEL_PROBE_GENERATION_TIMEOUT_MS || '8000', 10) || 8000
    );
    const strictOperationalAdapters = STRICT_OPERATIONAL_ADAPTERS;
    const twoPhaseProbeEnabled =
      String(process.env.KHY_MODEL_TWO_PHASE_PROBE || 'true').toLowerCase() !== 'false';

    // Overall timeout protection: prevent hanging when multiple adapters are slow/unreachable
    const overallTimeoutMs = Math.max(
      15000,
      parseInt(process.env.KHY_MODEL_OVERALL_TIMEOUT_MS || '30000', 10) || 30000
    );

    // UX2: 通道探测百分比进度 — 每完成一个通道就更新进度
    const totalAdapters = enabledAdapters.length;
    let probedCount = 0;
    onNotice(`检测各通道连通性（${totalAdapters} 通道，总超时 ${Math.round(overallTimeoutMs / 1000)}s）...`);
    const testResults = {};
    const strictCandidates = [];
    const testPromises = enabledAdapters.map(async (s) => {
      const adapterType = String(s.type || '').toLowerCase();
      const requireGenerationProbe = strictOperationalAdapters.has(adapterType);
      const adapterProbeTimeoutMs = getAdapterProbeTimeoutMs(adapterType, probeTimeoutMs);
      const adapterGenerationProbeTimeoutMs = Math.max(
        adapterProbeTimeoutMs,
        generationProbeTimeoutMs
      );
      if (requireGenerationProbe) {
        strictCandidates.push(s);
      }
      try {
        testResults[s.type] = await withTimeout(
          gateway.testAdapter(s.type, {
            quick: !requireGenerationProbe,
            timeoutMs: adapterProbeTimeoutMs,
            probeGenerationTimeoutMs: adapterGenerationProbeTimeoutMs,
          }),
          Math.max(adapterProbeTimeoutMs + 1000, adapterGenerationProbeTimeoutMs + 1000),
          `${s.type} probe`
        );
      } catch (err) {
        testResults[s.type] = {
          connectivity: {
            success: false,
            latencyMs: adapterProbeTimeoutMs,
            error: err && err.message ? err.message : 'probe failed',
          },
        };
      } finally {
        probedCount++;
        const pct = totalAdapters > 0 ? (probedCount / totalAdapters) * 100 : 100;
        const latency = testResults[s.type]?.connectivity?.latencyMs;
        const ok = testResults[s.type]?.connectivity?.success;
        const statusIcon = ok ? '✓' : '✗';
        onNotice(`  [${probedCount}/${totalAdapters} ${pct.toFixed(1).padStart(5)}%] ${statusIcon} ${s.type}${latency ? ` (${latency}ms)` : ''}`);
        // Real count: probedCount / totalAdapters
        onProgress({ kind: 'count', current: probedCount, total: totalAdapters, label: `探测 ${s.type}` });
      }
    });

    // Race all probes against overall timeout
    try {
      await Promise.race([
        Promise.all(testPromises),
        new Promise((_, reject) => {
          // 兜底计时器必须 unref：探测提前结束时这个 timer 还挂着，会把调用方
          // （脚本 / 单测）多拖满一个总超时周期——实测一次 1 通道采集在 80ms 完成、
          // 进程却 30s 才退出。与 _withTimeout 里同款处理。
          const timer = setTimeout(() => reject(new Error('overall timeout')), overallTimeoutMs)
          if (timer && typeof timer.unref === 'function') {
            timer.unref()
          }
        })
      ]);
    } catch (err) {
      if (err && err.message === 'overall timeout') {
        onNotice('部分通道探测超时，显示当前可用结果');
        // Continue with whatever results we have so far
      } else {
        throw err;
      }
    }
    const preferredIssueAfterProbe = resolvePreferredAdapterIssue(enabledAdapters, testResults);

    let debounceRetried = 0;
    let debounceRecovered = 0;
    if (MODEL_PROBE_DEBOUNCE_ENABLED) {
      const retryCandidates = enabledAdapters.filter((s) => {
        const firstTest = testResults[s.type];
        if (isAdapterOperational(s, firstTest, strictOperationalAdapters)) {
          return false;
        }
        return _shouldRetryProbeByDebounce(s, firstTest);
      });
      if (retryCandidates.length > 0) {
        debounceRetried = retryCandidates.length;
        diagnostics.debounceRetried = debounceRetried;
        await Promise.all(
          retryCandidates.map(async (s) => {
            const adapterType = String(s.type || '').toLowerCase();
            const requireGenerationProbe = strictOperationalAdapters.has(adapterType);
            const adapterProbeTimeoutMs = getAdapterProbeTimeoutMs(adapterType, probeTimeoutMs);
            const adapterGenerationProbeTimeoutMs = Math.max(
              adapterProbeTimeoutMs,
              generationProbeTimeoutMs
            );
            for (let attempt = 1; attempt <= MODEL_PROBE_DEBOUNCE_MAX_RETRIES; attempt++) {
              if (MODEL_PROBE_DEBOUNCE_DELAY_MS > 0) {
                const waitMs = MODEL_PROBE_DEBOUNCE_DELAY_MS * attempt;
                await new Promise((resolve) => setTimeout(resolve, waitMs));
              }
              try {
                const retried = await withTimeout(
                  gateway.testAdapter(s.type, {
                    quick: !requireGenerationProbe,
                    timeoutMs: adapterProbeTimeoutMs,
                    probeGenerationTimeoutMs: adapterGenerationProbeTimeoutMs,
                  }),
                  Math.max(adapterProbeTimeoutMs + 1000, adapterGenerationProbeTimeoutMs + 1000),
                  `${s.type} debounce-probe`
                );
                testResults[s.type] = retried;
                if (isAdapterOperational(s, retried, strictOperationalAdapters)) {
                  debounceRecovered += 1;
                  break;
                }
                if (!_shouldRetryProbeByDebounce(s, retried)) {
                  break;
                }
              } catch (err) {
                testResults[s.type] = {
                  connectivity: {
                    success: false,
                    latencyMs: adapterProbeTimeoutMs,
                    error: err && err.message ? err.message : 'debounce probe failed',
                  },
                };
              }
            }
          })
        );
        diagnostics.debounceRecovered = debounceRecovered;
      }
    }

    let backgroundDeepProbeStarted = 0;
    if (twoPhaseProbeEnabled && strictCandidates.length > 0) {
      for (const s of strictCandidates) {
        const adapterType = String(s.type || '').toLowerCase();
        const currentGeneration = testResults[s.type]?.generation || null;
        if (currentGeneration?.success) {
          continue;
        }
        if (
          currentGeneration &&
          !_isTransientProbeLikeReason(String(currentGeneration.error || ''))
        ) {
          continue;
        }
        const cached = _getDeepProbeCache(adapterType);
        if (cached && cached.test && cached.test.generation) {
          const cachedGeneration = cached.test.generation;
          // Prefer fresh live probe result; only use cache when it can improve confidence.
          if (!currentGeneration || (cachedGeneration?.success && !currentGeneration.success)) {
            testResults[s.type] = {
              ...(testResults[s.type] || {}),
              generation: cachedGeneration,
            };
          }
          continue;
        }
        if (_modelDeepProbeInFlight.has(adapterType)) {
          continue;
        }
        backgroundDeepProbeStarted += 1;
        diagnostics.backgroundDeepProbeStarted = backgroundDeepProbeStarted;
        const deepTask = (async () => {
          try {
            const adapterProbeTimeoutMs = getAdapterProbeTimeoutMs(s.type, probeTimeoutMs);
            const adapterGenerationProbeTimeoutMs = Math.max(
              adapterProbeTimeoutMs,
              generationProbeTimeoutMs
            );
            const deep = await withTimeout(
              gateway.testAdapter(s.type, {
                quick: false,
                timeoutMs: adapterProbeTimeoutMs,
                probeGenerationTimeoutMs: adapterGenerationProbeTimeoutMs,
              }),
              Math.max(adapterProbeTimeoutMs + 3000, adapterGenerationProbeTimeoutMs + 3000),
              `${s.type} deep-probe`
            );
            _setDeepProbeCache(adapterType, deep);
          } catch (err) {
            _setDeepProbeCache(adapterType, {
              connectivity: {
                success: false,
                error: err && err.message ? err.message : 'deep probe failed',
              },
              generation: {
                success: false,
                error: err && err.message ? err.message : 'deep probe failed',
              },
            });
          } finally {
            _modelDeepProbeInFlight.delete(adapterType);
          }
        })();
        _modelDeepProbeInFlight.set(adapterType, deepTask);
        deepTask.catch(() => {});
      }
    }

    // Collect models from all available adapters with indicators
    onProgress({ kind: 'count', current: 0, total: enabledAdapters.length, label: '获取模型列表' });
    // 并发拉各通道清单（2026-12-10，P1）。原来是在下面的 for 里逐通道串行
    // `await gateway.listModels(s.type)`，每通道上限 max(3s, probeTimeout)（Kiro 25s），
    // N 个通道就是 N 倍——首开慢的主要来源之一。这里先并发拉一遍，落成
    // type → {models}|{error} 的表；for 循环只做投影，消费顺序仍是
    // enabledAdapters 原序，条目与诊断文案与串行版逐条一致。
    // 不可用通道直接跳过（循环里本来也会 skip），不浪费一次探测。
    const listResults = new Map();
    let prefetchedCount = 0;
    await Promise.all(
      enabledAdapters.map(async (s) => {
        if (!isAdapterOperational(s, testResults[s.type])) return;
        try {
          const modelListTimeoutMs = getAdapterModelListTimeoutMs(
            s.type,
            Math.max(3000, probeTimeoutMs)
          );
          const models = await withTimeout(
            gateway.listModels(s.type),
            modelListTimeoutMs,
            `${s.type} listModels`
          );
          listResults.set(s.type, { models });
        } catch (err) {
          listResults.set(s.type, { error: err });
        } finally {
          prefetchedCount++;
          onProgress({
            kind: 'count',
            current: prefetchedCount,
            total: enabledAdapters.length,
            label: '获取模型列表',
          });
        }
      })
    );
    const entries = [];
    for (const s of enabledAdapters) {
      const test = testResults[s.type];
      const adapterOk = isAdapterOperational(s, test);
      if (!adapterOk) {
        diagnostics.skippedUnavailableAdapters += 1;
        diagnostics.hiddenAdapters.push({
          name: s.name || s.type,
          type: s.type,
          reason: _classifyHiddenReason(s, test),
        });
        continue;
      }
      const generationWarn = !!(
        test?.generation &&
        !test.generation.success &&
        shouldTreatGenerationFailureAsWarning(s.type)
      );
      if (generationWarn) {
        diagnostics.generationWarnCount += 1;
      }
      // 委派标（agent）逐行判：先看这是不是委派表内的通道，再问通道这次会不会
      // 真去 spawn 本地智能体（claude ::direct / codex direct 只是 api 渠道，2026-12-15）。
      // 挂得比 base 细：model / 占位行各按自己的 modelId 问自述。
      const _isExternal = isExternalDelegationAdapter(s.type);
      const base = {
        adapter: { type: s.type, name: s.name || s.type },
        generationWarn,
        generationError: generationWarn ? String(test.generation.error || '实测告警') : '',
        latencyMs: Number(test?.connectivity?.latencyMs) || 0,
        disabled: false,
      };
      const _rowAgentSpread = (modelId) =>
        _isExternal && _rowNeedsDelegation(gateway, s.type, modelId) ? { agent: true } : {};

      let listModelsErr;
      try {
        // 清单已在上面并发拉好，这里只取结果；缺项按失败处理（不会静默补一轮串行）。
        const prefetched = listResults.get(s.type);
        if (!prefetched) {
          throw new Error(`${s.type} listModels: 未参与并发采集`);
        }
        if (prefetched.error) {
          throw prefetched.error;
        }
        const models = prefetched.models;
        if (models && models.length > 0) {
          // 禁用占位行（如 api 池「有 key 但拿不到模型清单」）不参与可靠性过滤：
          // 它本来就不是候选模型，被 malformed / 未验证之类判掉，就等于把「这家存在」
          // 的提示一起删了 —— 又回到静默消失。
          const pinned = models.filter((m) => m && m.disabled === true);
          // 完整列表保证：上游权威已产出全量（如 commandcode 与 commandcode-free
          // 同端点的 116 条）时，不再在这层按代次/来源二次裁剪。否则「远端全量」
          // 在进入桌面之前就被砍成几条，用户看到的是残缺列表。真值收敛（不存在的
          // 模型 ID）已在可靠性过滤的开头做完，这里只保证 provider 列表里不被
          // 上游总榜截断——健康判断改由「可用/不可用徽章」呈现，而非删行。
          const filterable = models.filter((m) => !(m && m.disabled === true));
          const completeListEnv = String(process.env.KHY_MODEL_LIST_COMPLETE || 'true')
            .toLowerCase();
          const keepComplete = !['0', 'false', 'off', 'no'].includes(completeListEnv);
          const reliabilityFiltered = keepComplete
            ? { models: filterable, filtered: 0, reasons: [] }
            : _filterModelsByReliability(s, test, filterable);
          if (reliabilityFiltered.filtered > 0) {
            diagnostics.filteredModelCount += reliabilityFiltered.filtered;
            for (const reason of reliabilityFiltered.reasons) {
              diagnostics.filteredModelReasonCount[reason] =
                (diagnostics.filteredModelReasonCount[reason] || 0) + 1;
            }
          }
          for (const m of [...reliabilityFiltered.models, ...pinned]) {
            const _display = composeModelDisplay({
              model: m,
              adapterName: s.name,
              adapterType: s.type,
            });
            entries.push({
              ...base,
              ..._rowAgentSpread(m.id),
              kind: 'model',
              model: m,
              // 模型身份单一真源（alias/displayName/resolvedModel/provider/tier/…）：
              // 桌面选择器、上下文信息、响应头都只消费这一份，避免各拼各的字符串
              // （2026-12-16 别名与真实模型展示不一致）。
              identity: require('./modelIdentity').identityFromRoute({
                route: m.id,
                adapterType: s.type,
                modelName: _display.primary,
                contextWindow:
                  m.contextWindow || m.context_length || m.maxInputTokens || 0,
              }),
              // 模型级健康度（通道绿灯 ≠ 这个模型能答，见 `_healthOf` 头注）。
              // 挂在 entry 上而非 `base`：同一通道下逐模型不同。
              health: _healthOf(m.id),
              disabled: m.disabled === true,
              // 占位行的描述就是「为什么它不能用」（key 被拒 / 端点连不上 / 没清单），
              // 只管 disabled 行：正常模型那行描述是「Pool provider: xxx」，带上去只是噪音。
              ...(m.disabled === true && m.description ? { description: String(m.description) } : {}),
              group: _display.group,
              display: _display,
              value: { adapter: s.type, model: m.id },
            });
          }
        } else {
          // Adapter available but no model list (e.g. relay)
          entries.push({
            ...base,
            ..._rowAgentSpread(null),
            kind: 'default-model',
            note: 'no-models',
            model: null,
            group: s.name || s.type,
            display: {
              primary: s.name || s.type,
              secondary: '(默认模型)',
              group: s.name || s.type,
            },
            value: { adapter: s.type, model: null },
          });
        }
      } catch (err) {
        listModelsErr = err;
      } finally {
        // 进度已在并发采集阶段按通道报过，这里不再重复计数。
        const reasonText = listModelsErr && listModelsErr.message ? listModelsErr.message : 'listModels failed';
        if (String(s.type || '').toLowerCase() === 'kiro' && _isTimeoutLikeReason(reasonText)) {
          // Keep Kiro selectable when model listing is slow; selection still works
          // and runtime can refresh models in background.
          entries.push({
            ...base,
            ..._rowAgentSpread(null),
            kind: 'default-model',
            note: 'list-timeout',
            model: null,
            group: s.name || s.type,
            display: {
              primary: s.name || s.type,
              secondary: '(模型列表超时，使用默认模型)',
              group: s.name || s.type,
            },
            value: { adapter: s.type, model: null },
          });
          diagnostics.hiddenAdapters.push({
            name: s.name || s.type,
            type: s.type,
            reason: `模型列表超时，已保留默认模型入口: ${_compactReasonText(reasonText)}`,
          });
          continue;
        }
        if (listModelsErr) {
          diagnostics.skippedUnavailableAdapters += 1;
          diagnostics.hiddenAdapters.push({
            name: s.name || s.type,
            type: s.type,
            reason: _classifyHiddenReason(s, test, reasonText),
          });
        }
      }
    }

    // ── 外部智能体模型投影(自动发现 opencode / claude-code 已配置的模型,复用其配置)──
    // 投影为 `<模型>(<来源>·<池>)`,如 agnes-video-2.5(opencode·agnes) ·
    // step-5-preview(claudecode·api.stepfun.com)——后缀即 T-054 项③ 的消歧位,同名模型
    // 多来源命中时可辨识。选中后路由到对应 gateway 适配器:
    //   · opencode    → opencodeAdapter(指挥 `opencode run`,读它自己的 opencode.json)
    //   · claude-code → claudeAdapter(会话内先采纳其 env,复用同款 endpoint/token/model)
    // khy 不需要替用户重复配置 endpoint/key——各自 agent 的配置文件就是真源。
    try {
      const projection = require('./agentModelProjection');
      // 采纳 claude-code env + opencode 便携配置定位,让对应适配器在本会话即可调出配置同款模型。
      try {
        projection.ensureClaudeCodeEnv(process.env);
      } catch {
        /* fail-soft */
      }
      try {
        projection.ensureOpenCodeEnv(process.env);
      } catch {
        /* fail-soft */
      }
      const proj = projection.discover(process.env);
      if (proj.ok && Array.isArray(proj.models) && proj.models.length) {
        // 只投影其 gateway 适配器通道**已启用**的智能体模型,避免展示「选中但不可调用」的入口。
        const enabledTypes = new Set(
          enabledAdapters.map((s) => String(s.type || '').trim().toLowerCase())
        );
        const projectedShown = proj.models.filter(
          (pm) => enabledTypes.has(String(pm.adapter || '').trim().toLowerCase())
        );
        for (const pm of projectedShown) {
          const connPlain = pm.protocol === 'anthropic' ? '中继' : '直连';
          const keyPlain = pm.hasKey ? '● ready' : '● 未含 key';
          entries.push({
            kind: 'external-agent',
            adapter: { type: pm.adapter, name: pm.adapter },
            model: pm.model,
            generationWarn: false,
            generationError: '',
            latencyMs: 0,
            group: pm.adapter,
            display: {
              // primary = agentModelProjection 的 `<模型>(<来源>·<池>)`（T-054 项③:
              // 同名模型多来源命中时可辨识）。name 缺失才退化成裸 model（防御,不丢行）。
              primary: pm.name || pm.model,
              secondary: `${connPlain} ${keyPlain}`.trim(),
              group: pm.adapter,
            },
            identity: require('./modelIdentity').identityFromRoute({
              route: pm.model,
              adapterType: pm.adapter,
              modelName: pm.name || pm.model,
            }),
            // 投影行没有 per-adapter 探测状态，组级三件套里只有 key 就绪度可挂。
            connPlain,
            keyPlain,
            // 池身份随条目结构化带出(与 display.primary 的后缀同源):桌面投影层
            // (T-053 家族)拿它不用从标签串反解析;claudecode 走字面 ANTHROPIC_* env 时
            // 这里是 endpoint 主机名而非协议名 'anthropic'(见 agentModelProjection._poolToken)。
            pool: pm.provider || '',
            value: { adapter: pm.adapter, model: pm.model },
            disabled: false,
            // externalAgent 是投影行的历史字段（来源是外部智能体自己的配置）；
            // agent 才是呈现层认的「本地智能体」标——与 model 行同名字段，桌面/终端
            // 只读这一个，不必再分别判 kind。是否该标与 model 行同判据：通道自述。
            ...(isExternalDelegationAdapter(pm.adapter) &&
            _rowNeedsDelegation(gateway, pm.adapter, pm.model)
              ? { agent: true }
              : {}),
            externalAgent: true,
          });
        }
      }
    } catch {
      /* fail-soft: 投影失败绝不影响主线模型列表 */
    }

    // ── 同源清单去重：本地 CLI 行让位给覆盖它的 HTTP 池 ─────────────────
    // commandcode 与 commandcode-free 是**同一个端点**（api.commandcode.ai/provider/v1）：
    // 前者由本地 cmdc 的账号拉清单、调用是起子进程（要走委派审批），后者是用户本机
    // key 的 HTTP 池。两组名字逐字相同，用户选中 CLI 行就被要求批准外部智能体——
    // 2026-12-14 实测连中两次「我只是用它的 API」。池在时不再列 CLI 行：免费子集已由
    // 池覆盖，选中即直连。（付费子集只有 CLI 能跑，但那是显式钉选 `khy` 的事，
    // 不该把整组塞进选择器让人误点。）
    const coveredPools = new Set();
    for (const e of entries) {
      const m = e && e.value && e.value.model;
      if (e && e.value && e.value.adapter === 'api' && typeof m === 'string') {
        // 池条目的 model 是 `api:<poolKey>:<model>`（实测形状，与终端钉选的同一对值）；
        // 老的 `<poolKey>:<model>` 两段式也在（同一条链路两个年代都出现过），都认。
        const parts = m.split(':');
        const rest = parts[0] === 'api' ? parts.slice(1) : parts;
        if (rest.length >= 2) coveredPools.add(rest[0].toLowerCase());
      }
    }
    for (const [cliKey, poolKey] of Object.entries(CLI_COVERED_BY_POOL)) {
      if (!coveredPools.has(poolKey)) continue;
      const prefix = `api:${poolKey}:`;
      const legacyPrefix = `${poolKey}:`;
      // 给池行记下它替代的本地 CLI 行 id：settings.json 里旧选中可能仍钉在
      // `commandcode/<model>` 上，桌面据此迁移到同模型的 HTTP 行，用户不必重选，
      // 也不会继续按 CLI 通道发请求（2026-12-15）。
      for (const e of entries) {
        const m = e && e.value && e.value.model;
        if (!e || !e.value || e.value.adapter !== 'api' || typeof m !== 'string') continue;
        let bare = '';
        if (m.startsWith(prefix)) bare = m.slice(prefix.length);
        else if (m.startsWith(legacyPrefix)) bare = m.slice(legacyPrefix.length);
        if (!bare) continue;
        // commandcode 本地 CLI 的 /models?view=client 会给免费档模型再吐一条带
        // `:free` 后缀的行（如 `commandcode/meituan/LongCat-2.0:free`），HTTP 池的
        // 远端清单只有裸名（`api:commandcode-free:meituan/LongCat-2.0`）。只登记裸
        // 别名会漏掉旧选中——桌面 reconcile 找不到它，发送退成无钉选 auto 级联，
        // 又落回 CommandCode 委派审批。免费池行把 `:free` 变体也登记成同一行别名。
        const cliAliases = [`${cliKey}/${bare}`];
        if (!/:free$/i.test(bare)) cliAliases.push(`${cliKey}/${bare}:free`);
        e.aliases = Array.isArray(e.aliases) ? [...e.aliases, ...cliAliases] : cliAliases;
      }
      const before = entries.length;
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const e = entries[i];
        if (e && e.value && String(e.value.adapter || '').toLowerCase() === cliKey) entries.splice(i, 1);
      }
      if (entries.length !== before) {
        onNotice(`已合并 ${cliKey}：本地 CLI 清单与 api 池 ${poolKey} 同源，只保留 HTTP 池入口（选中不再触发委派审批）`);
      }
    }

    if (entries.length === 0) {
      onNotice('当前无可执行模型可选（已过滤未通过实测的通道）');
      if (preferredIssueAfterProbe && preferredIssueAfterProbe.type === 'unavailable') {
        onNotice(preferredIssueAfterProbe.message);
        onNotice('可先运行 khy gateway status 查看失败细节，再切换到可执行通道');
      }
      return { entries: [], diagnostics, auto: null, preferredIssueAfterProbe, empty: true };
    }

    // ── 读得出但调不通 / 读不出的应用：列事实，不伪造可用入口 ──────────────
    // 放在空态判定**之后**：这些行全是 disabled，不能因为它们让「一个能用的都没有」
    // 变成「列表非空」。分界与上面 agentModelProjection 不同——
    //   · WorkBuddy 的模型清单读得到（它自己远端下发），但调用走自家账号协议，khy 直连不了；
    //   · Qoder 的目录是加密二进制，连模型名都读不出来。
    // 口径：WorkBuddy 列出来但标 disabled（选中也发不出请求，伪装成可用才是骗人）；
    // Qoder 只在诊断里说一句「看见了但读不出」，一条空模型都不造。
    try {
      const facts = require('./unroutableAppModels').discover(process.env);
      if (facts.workbuddy.detected) {
        if (facts.workbuddy.models.length > 0) {
          for (const m of facts.workbuddy.models) {
            entries.push({
              kind: 'unroutable-app',
              adapter: { type: 'workbuddy', name: 'WorkBuddy' },
              model: m.id,
              generationWarn: false,
              generationError: '',
              latencyMs: 0,
              group: 'workbuddy',
              display: {
                primary: m.name && m.name !== m.id ? `${m.name}(${m.id})` : m.id,
                secondary: '不可选 · WorkBuddy 自家账号协议',
                group: 'workbuddy',
              },
              connPlain: '不可直连',
              keyPlain: '',
              pool: 'workbuddy',
              value: { adapter: 'workbuddy', model: m.id },
              disabled: true,
              externalAgent: false,
            });
          }
          onNotice(
            `已列出 WorkBuddy 的 ${facts.workbuddy.models.length} 个模型（标灰不可选：走它自家账号协议）`
          );
        } else {
          onNotice('已检测到 WorkBuddy，但读不到它的模型清单');
        }
      }
      if (facts.qoder.detected) {
        onNotice('已检测到 Qoder，但它的模型目录为加密格式（catalog-v6），无法读取模型名');
      }
    } catch {
      /* fail-soft: 读外部应用事实失败绝不影响主线模型列表 */
    }

    // 外部委派通道不进模型选择器：前端展示的每一行都必须是模型 + 端点；
    // 需要外派审批的本地智能体行混在模型列表里，会把「选模型」变成「选外派」。
    // 用户明确要委派时走 `khy <agent>` 显式入口，不靠模型选择器顺手触发。
    {
      const _delegationRows = entries.filter((e) => e && e.agent === true);
      if (_delegationRows.length > 0) {
        for (let i = entries.length - 1; i >= 0; i -= 1) {
          if (entries[i] && entries[i].agent === true) entries.splice(i, 1);
        }
        onNotice(
          `已隐藏 ${_delegationRows.length} 个需外派审批的外部智能体通道（仅用 khy <agent> 显式调用时生效）`
        );
      }
    }

    // 诊断脚注：终端打印、桌面展示，两边同一批文案（不再只有终端说实话）。
    emitDiagnostics(diagnostics, {
      enabledAdapters,
      twoPhaseProbeEnabled,
      preferredIssueAfterProbe,
      onNotice,
    });

    // 模型列表顶部增设可选「Auto」入口(/goal「khy 在模型列表下设置一个 auto 模型」)。
    // 门控 KHY_AUTO_MODEL_SELECT 默认开。这里只产出**决策数据**（预览模型、四档规格），
    // 具体画几行、怎么上色由各表面自理——终端仍调 autoModelSelect.buildAutoChoice /
    // buildModeChoices，桌面渲染自己的 Auto 行。
    const auto = collectAutoSpec(entries);

    onProgress({ kind: 'count', current: 100, total: 100, label: '完成' });

    return { entries, diagnostics, auto, preferredIssueAfterProbe, empty: false };
  } catch (err) {
    onError(`构建模型列表失败: ${(err && err.message) || 'unknown'}`);
    return { ...EMPTY_RESULT, diagnostics };
  }
}

/**
 * 诊断脚注：隐藏了几个通道、过滤了几个模型及原因。终端打印、桌面展示，
 * 两边同一批文案——此前只有终端说实话，桌面把「为什么某些模型不见了」整个吞掉。
 */
function emitDiagnostics(diagnostics, ctx) {
  const { enabledAdapters, twoPhaseProbeEnabled, preferredIssueAfterProbe, onNotice } = ctx;
  if (diagnostics.skippedUnavailableAdapters > 0) {
    onNotice(
      `已隐藏 ${diagnostics.skippedUnavailableAdapters} 个未通过实测的通道（可用 khy gateway status 查看详情）`
    );
    const shown = [];
    const seen = new Set();
    for (const item of diagnostics.hiddenAdapters) {
      const key = `${String(item.type || '').toLowerCase()}|${String(item.reason || '').toLowerCase()}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      shown.push(item);
      if (shown.length >= 3) {
        break;
      }
    }
    for (const item of shown) {
      onNotice(`  - ${item.name} (${item.type}): ${item.reason}`);
    }
    if (diagnostics.hiddenAdapters.length > shown.length) {
      onNotice(
        `  - 其余 ${diagnostics.hiddenAdapters.length - shown.length} 个通道请用 khy gateway status 查看完整原因`
      );
    }
  }
  if (preferredIssueAfterProbe && preferredIssueAfterProbe.type === 'unavailable') {
    onNotice(preferredIssueAfterProbe.message);
  }
  if (diagnostics.generationWarnCount > 0) {
    onNotice(`探测告警 ${diagnostics.generationWarnCount} 项：为快速健康探测结果，不等同于运行时必然失败`);
  }
  if (diagnostics.filteredModelCount > 0) {
    const reasonSummary = Object.keys(diagnostics.filteredModelReasonCount)
      .map(
        (key) =>
          `${FILTER_REASON_LABELS[key] || key}×${diagnostics.filteredModelReasonCount[key]}`
      )
      .join('，');
    onNotice(`已过滤 ${diagnostics.filteredModelCount} 个低置信模型（${reasonSummary || '默认可靠性策略'}）`);

    // Smart adapter suggestion: if Claude models were filtered due to cross-provider,
    // suggest switching to claude adapter
    if (diagnostics.filteredModelReasonCount['cross-provider-claude'] > 0) {
      const claudeAdapterAvailable = enabledAdapters.find(
        (s) => String(s.type || '').toLowerCase() === 'claude' && s.available
      );
      if (claudeAdapterAvailable) {
        onNotice(`提示: 若需使用 Claude Opus 4.8/4.7 等模型，可切换到 Claude 适配器`);
        onNotice(`   快速切换: export GATEWAY_PREFERRED_ADAPTER=claude && khy`);
      }
    }
  }
  if (diagnostics.debounceRetried > 0) {
    onNotice(`防抖复检: 已复检 ${diagnostics.debounceRetried} 个抖动通道，恢复 ${diagnostics.debounceRecovered} 个`);
  }
  if (twoPhaseProbeEnabled && diagnostics.backgroundDeepProbeStarted > 0) {
    onNotice(
      `已启动 ${diagnostics.backgroundDeepProbeStarted} 个后台深测任务（strict 通道），下次 /model 会显示更准确告警`
    );
  }
}

/**
 * Auto / 模式轴的决策数据。[DESIGN-ARCH-185] §4.4：模式轴开启时产出四行规格
 * (Auto/极致/性能/经济)，关 → 单行 Auto。档名不在此硬编码，一律取 routingMode 的档位卡。
 */
function collectAutoSpec(entries) {
  try {
    const autoSelect = require('./autoModelSelect');
    if (!autoSelect.isEnabled()) {
      return null;
    }
    const selectable = entries.filter((e) => e && e.value && !e.disabled && e.value.model);
    if (selectable.length === 0) {
      return null;
    }
    const modelTier = require('../modelTier');
    const candidates = selectable.map((e) => ({
      model: e.value.model,
      adapter: e.value.adapter,
      tier: modelTier.resolveTier(e.value.model),
    }));

    let routingMode = null;
    try {
      const rm = require('./routingMode');
      if (rm.isEnabled()) routingMode = rm;
    } catch {
      /* 模式轴不可用 → 退回单行 Auto */
    }

    if (routingMode) {
      const card = routingMode._loadCard();
      const currentName = routingMode.currentModeName();
      // §14-D11：钉选时模式轴整体旁路，四行档画出来可选却不生效 ⇒ 置灰并说明原因。
      // 顺带**不**再给「当前最优」预览：那一行会声称某模型将被选中，而档根本不会生效。
      const inert = routingMode.pinnedBypass();
      const inertNote = inert
        ? `已钉选${
            String(process.env.GATEWAY_PREFERRED_MODEL || '').trim() &&
            String(process.env.GATEWAY_PREFERRED_MODEL).trim().toLowerCase() !== 'auto'
              ? '模型'
              : '渠道'
          } · 档位不生效`
        : '';
      // 档名列表**不在这儿硬编码**：§7-① 说档位卡是档名/floor/ceiling 的唯一真源，
      // 而 `if (!mode) continue` 会让「卡里改了名」的这一档在选择器里静默消失——
      // 硬编码 ORDER 就是一条第二条真源，卡与画面会分叉且没有测试会红。
      const ORDER = routingMode.listModes({ card });
      const specs = [];
      for (const entry of ORDER) {
        const mode = routingMode.resolveMode(entry.key, { card });
        if (!mode) continue;
        const hint = routingMode.costHintOf(mode, candidates);
        let preview = '';
        if (!inert) {
          try {
            const picked = autoSelect.rankAutoModels('conversation', candidates, {
              band: { floorIdx: mode.floorIdx, ceilingIdx: mode.ceilingIdx },
              max: 1,
            });
            preview = picked && picked[0] ? picked[0].model : '';
          } catch {
            /* 无预览不阻断 */
          }
        }
        specs.push({
          key: entry.key,
          label: mode.label,
          intent: mode.intent,
          costHint: hint.label,
          preview,
          current: entry.key === currentName,
        });
      }
      return {
        kind: 'mode-axis',
        inert,
        inertNote,
        modes: specs,
        previewModel: '',
      };
    }

    const preview = autoSelect.pickAutoModel('conversation', candidates);
    return {
      kind: 'single-auto',
      inert: false,
      inertNote: '',
      modes: [],
      previewModel: preview && preview.model ? preview.model : '',
    };
  } catch {
    /* fail-soft: no Auto entry, picker unchanged */
    return null;
  }
}

/**
 * 首选通道配置诊断（从 cli/handlers/gateway.js 随采集一并迁入，桌面与终端同一判据）。
 * STRICT 是**放大器**([DESIGN-ARCH-136] 第 3 期)：单通道不可用只损失一个通道，但 STRICT
 * 未显式关闭时会抑制回退，把「该通道不可用」升级成「每轮 AI 调用必然硬失败」。
 */
function resolvePreferredAdapterIssue(statuses = [], testResults = {}) {
  const configuredRaw = String(process.env.GATEWAY_PREFERRED_ADAPTER || '').trim();
  const configured = configuredRaw.toLowerCase();
  if (!configured || configured === 'auto') {
    return null;
  }
  const strict =
    String(process.env.GATEWAY_PREFERRED_STRICT || '')
      .trim()
      .toLowerCase() !== 'false';
  const matched = Array.isArray(statuses)
    ? statuses.find(
        (s) =>
          String(s?.type || '')
            .trim()
            .toLowerCase() === configured
      )
    : null;
  if (!matched) {
    return {
      type: 'invalid',
      configured: configuredRaw,
      strict,
      message: `首选通道配置错误: "${configuredRaw}" 未注册`,
    };
  }

  const test = testResults && typeof testResults === 'object' ? testResults[matched.type] : null;
  const reason = _compactReasonText(
    test?.generation?.error ||
      test?.models?.error ||
      test?.connectivity?.error ||
      matched.detail ||
      ''
  );
  if (!matched.enabled || !matched.available) {
    return {
      type: 'unavailable',
      configured: configuredRaw,
      strict,
      adapterType: matched.type,
      reason,
      message: reason
        ? `首选通道当前不可用: ${matched.type}（${reason}）`
        : `首选通道当前不可用: ${matched.type}`,
    };
  }
  return null;
}

const MODEL_PROBE_DEBOUNCE_ENABLED =
  String(process.env.KHY_MODEL_PROBE_DEBOUNCE || 'true').toLowerCase() !== 'false';
const MODEL_PROBE_DEBOUNCE_MAX_RETRIES = Math.max(
  1,
  parseInt(process.env.KHY_MODEL_PROBE_DEBOUNCE_RETRIES || '2', 10) || 2
);
const MODEL_PROBE_DEBOUNCE_DELAY_MS = Math.max(
  0,
  parseInt(process.env.KHY_MODEL_PROBE_DEBOUNCE_DELAY_MS || '600', 10) || 600
);

module.exports = {
  collectModelEntries,
  collectAutoSpec,
  resolvePreferredAdapterIssue,
  getAdapterProbeTimeoutMs,
  getAdapterModelListTimeoutMs,
  _getDeepProbeCache,
  _setDeepProbeCache,
  _healthOf,
  _clearHealthCache,
  withTimeout,
  FILTER_REASON_LABELS,
};
