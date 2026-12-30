'use strict';

function createForwardGatewayChunk(getContext) {
  let ctx;
  return (chunk, isRealProgress = true) => {
    if (!ctx) ctx = getContext();
    
      if (ctx.gatewayAbort.signal.aborted) {
        return;
      }
      if (ctx._attemptAborted) {
        return;
      }
      if (!chunk) {
        return;
      }
      if (!ctx._firstChunkLogged && isRealProgress) {
        ctx._firstChunkLogged = true;
        ctx._logGenerateDiagEvent('llm.first_chunk', {
          chunkType: String(chunk.type || 'unknown'),
          elapsedMs: Date.now() - ctx.startTime,
        });
      }
      // 单一 idle 重置 choke-point:仅「真实推进」(适配器 token / assistant 内容)重置 idle;
      // 网关自造心跳(status/activity 脉冲/预警)以 isRealProgress=false 传入,门开时不再续命。
      // 默认 true → options.onChunk 收到的真实适配器 chunk 逐字节保持「重置 idle」行为。
      if (ctx._shouldResetIdleForProgress(isRealProgress)) {
        ctx._touchGatewayActivity();
      }
      if (ctx.languageTracker) {
        try {
          ctx.languageTracker.captureChunk(chunk);
        } catch {
          /* best effort */
        }
      }
      if (ctx.languageChunkGate) {
        try {
          const decision = ctx.languageChunkGate.handleChunk(chunk);
          if (decision && decision.forward === false) {
            // Keep the gate object alive until the attempt's finally block reads
            // mismatchInfo. _attemptAborted already suppresses all later chunks.
            ctx._attemptAborted = true;
            return;
          }
        } catch {
          /* best effort */
        }
      }
      if (!ctx.originalOnChunk) {
        return;
      }
      if (chunk.type === 'text' && chunk.text) {
        ctx._forwardedVisibleTextLen += String(chunk.text).length;
      }
      try {
        ctx.originalOnChunk(chunk);
      } catch {
        /* best effort */
      }
    
  };
}

function createAdapterIdleTimeout(getContext) {
  let ctx;
  return (adapterKey, timeoutMs, attemptAbort) => {
    if (!ctx) ctx = getContext();
    
      const resolvedTimeoutMs = Math.max(1000, ctx._parseMs(timeoutMs, 60000, 1000));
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
            ctx.emitActivity(`⚠ ${adapterKey} 已 ${idleSec}s 无响应，可能 stale`, true);
          }

          // Critical: 闲置超过完整阈值 → abort + failover
          if (idleMs >= staleCriticalMs) {
            stopped = true;
            if (timer) {
              clearInterval(timer);
              timer = null;
            }
            const idleSec = Math.floor(idleMs / 1000);
            ctx.emitActivity(`✗ ${adapterKey} stale ${idleSec}s — 中断并尝试故障转移`, true);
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
}

function createMaybeRecoverFromRefusal(getContext) {
  let ctx;
  return async (result) => {
    if (!ctx) ctx = getContext();
    
      if (
        !result ||
        result.success !== true ||
        ctx.options._refusalDecomposeDepth ||
        (ctx.options.tools && ctx.options.tools.length > 0) ||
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
        const recoveryCount = Number(ctx.options._refusalRecoveryCount) || 0;
        if (recoveryCount >= maxRetries) {
          return result;
        }
        const _mit = require('../modelIdentityTruth');
        const userText = _mit.pickUserText(ctx.prompt, ctx.options);
        if (!rr.detectFalseRefusal(result.content, userText, process.env).detected) {
          return result;
        }
        const streamActive = typeof ctx.originalOnChunk === 'function';
        const recovered = await rr.recover({
          originalPrompt: ctx.prompt,
          options: ctx.options,
          emitStatus: ctx.emitStatus,
          generate: (p, o) =>
            ctx.self.generate(p, {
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
                  ctx.forwardGatewayChunk(chunk, true);
                } catch {
                  /* best effort */
                }
              }
            : null,
          emitReset: streamActive
            ? () => {
                try {
                  ctx.forwardGatewayChunk(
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
          ctx.emitStatus(`误拒恢复跳过 (fail-soft): ${e && e.message}`);
        } catch {
          /* best effort */
        }
        // fail-soft: 任何异常都保留原始响应逐字节不变
      }
      return result;
    
  };
}

function createMaybeRelaxEnvPinnedUnavailable(getContext) {
  let ctx;
  return (entryKey, reasonLabel) => {
    if (!ctx) ctx = getContext();
    
      if (!ctx.envPinUnavailableRelax) {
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
      const _callerExplicitPin = ctx.preferredAdapterFromOptions && ctx.options._pinSource !== 'env';
      if (ctx.userPinnedAdapter || _callerExplicitPin) {
        return false;
      }
      if (!ctx.preferredAdapter || ctx.preferredAdapter === 'auto' || entryKey !== ctx.preferredAdapter) {
        return false;
      }
      // [T-003] 租约只对「env 钉选原值仍在本轮生效」计数:GLM 视觉等机器改钉(上方
      // preferredAdapter='api' 覆盖)之后,失败不得拿 env 钉选抵命写回 .env —— 那会把
      // 用户钉的通道 A 因无关通道 B 的失败而误清。env 已被并发改写/租约刚写回 auto 时
      // 同样不计数(保守)。
      const _envPinNow = String(process.env.GATEWAY_PREFERRED_ADAPTER || '')
        .trim()
        .toLowerCase();
      if (!_envPinNow || _envPinNow !== String(ctx.preferredAdapter).toLowerCase()) {
        return false;
      }
      const _wasStrict = ctx.strictPreferredOnly;
      ctx.strictPreferredOnly = false;
      if (_wasStrict) {
        ctx.emitStatus(`环境钉选通道 ${ctx.preferredAdapter} ${reasonLabel}，解除钉选并继续级联兜底通道`);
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
            ctx.self._envPinLeaseState || (ctx.self._envPinLeaseState = { key: '', count: 0, at: 0 });
          const _leaseResult = ctx._recordEnvPinUnavailable({
            state: _lease,
            adapter: ctx.preferredAdapter,
            limit: process.env.KHY_ENV_PIN_LEASE_LIMIT || '2',
          });
          if (_leaseResult.expired) {
            const { writeEnvPatch } = require('../gatewayEnvFile');
            writeEnvPatch({ GATEWAY_PREFERRED_ADAPTER: 'auto', GATEWAY_PREFERRED_STRICT: 'false' });
            ctx.emitStatus(
              `钉选租约到期:env 钉选 ${ctx.preferredAdapter} 已连续 ${_leaseResult.limit} 次不可用,` +
                `已自动解钉写回 .env(adapter=auto, strict=false)。要固定通道请用 khy provider use <key>`
            );
          } else {
            ctx.emitStatus(
              `钉选租约:env 钉选 ${ctx.preferredAdapter} 不可用已计 ${_leaseResult.count}/${_leaseResult.limit} 次,` +
                `再 ${_leaseResult.limit - _leaseResult.count} 次将自动解钉`
            );
          }
        }
      } catch {
        /* fail-soft:租约失败不影响本次放宽 */
      }
      return true;
    
  };
}

function createInspectCachedFastFail(getContext) {
  let ctx;
  return async (adapterKey, adapterDisplayName) => {
    if (!ctx) ctx = getContext();
    
      const stateKey = ctx.scopedAdapterKey(adapterKey);
      const cached = await ctx.self._getRecentFastFail(stateKey);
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
      if (ctx.self._shouldBypassCooldownForVisionDescribe(ctx.options, cached)) {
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
            currentModel: ctx._currentAttemptModel,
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
            currentModel: ctx._currentAttemptModel,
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
            currentModel: ctx._currentAttemptModel,
            env: process.env,
          })
        ) {
          ctx.emitStatus(
            `${adapterDisplayName} 放行真实尝试（${cached.errorType} 冷却来自密钥池 ${_unScope.extractPoolSegment(cached.model)}，不连坐密钥池 ${_unScope.extractPoolSegment(ctx._currentAttemptModel)}）`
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
          ctx.self._fastFailProbeMeta = ctx.self._fastFailProbeMeta || {};
          const _meta =
            ctx.self._fastFailProbeMeta[stateKey] ||
            (ctx.self._fastFailProbeMeta[stateKey] = { lastProbeAt: 0 });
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
            ctx.emitStatus(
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
      ctx.self._maybeScheduleCooldownSelfHealProbe(stateKey, cached, {
        emitStatus: ctx.emitStatus,
        adapterDisplayName,
        source: 'generate_skip',
      });
      if (cached.remainingMs > 0) {
        ctx.emitStatus(
          `${adapterDisplayName} 重试中（等待冷却窗口，约 ${Math.max(1, Math.ceil(cached.remainingMs / 1000))}s）`
        );
      }
      const cooldownSuffix =
        cached.remainingMs > 0
          ? ` (cooldown ${Math.max(1, Math.ceil(cached.remainingMs / 1000))}s)`
          : '';
      const cachedMsg = `recent ${cached.errorType} failure cached: ${cached.error}${cooldownSuffix}`;
      ctx.emitStatus(`跳过不稳定通道 ${adapterDisplayName}: ${cachedMsg}`);
      return {
        error: cachedMsg,
        rawError: cached.error,
        errorType: cached.errorType || 'unknown',
      };
    
  };
}

function createResolveAttemptLanguageMismatch(getContext) {
  let ctx;
  return () => {
    if (!ctx) ctx = getContext();
    
            if (!ctx.attemptLanguageMismatch) {
              return null;
            }
            const mismatchError = ctx._buildLanguageMismatchFailureMessage(ctx.attemptLanguageMismatch);
            const mismatchStatusPrefix = ctx.buildLanguageMismatchStatusPrefix(ctx.attemptLanguageMismatch);
            ctx.allAttempts.push({
              provider: ctx.adapterDisplayName,
              adapterKey: ctx.entry.key,
              success: false,
              error: mismatchError,
              statusCode: 0,
              errorType: 'language_mismatch',
            });
            if (ctx.preferredAdapter && ctx.entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
              ctx.failedPreferredReason = mismatchError;
            }
            if (ctx.beginLanguageRecoveryRetry(ctx.attemptLanguageMismatch, ctx.attempt)) {
              return 'retry';
            }
            if (ctx.strictPreferredOnly && !ctx.userPinnedAdapter && ctx.entry.key === ctx.preferredAdapter) {
              ctx.strictPreferredOnly = false;
              ctx._relaxRestart = true;
              ctx.emitStatus(
                `${ctx.adapterDisplayName} ${mismatchStatusPrefix}：检测=${ctx.attemptLanguageMismatch.detectedLanguage}，期望=${ctx.attemptLanguageMismatch.expectedLanguage}，本次请求临时放宽 strict 并启用中文兜底通道`
              );
            } else if (ctx.userPinnedAdapter && ctx.entry.key === ctx.preferredAdapter) {
              ctx.emitStatus(
                `${ctx.adapterDisplayName} ${mismatchStatusPrefix}：检测=${ctx.attemptLanguageMismatch.detectedLanguage}，期望=${ctx.attemptLanguageMismatch.expectedLanguage}，已钉选该渠道，按所选渠道结果处理（不切换到其它通道）`
              );
            } else {
              ctx.emitStatus(
                `${ctx.adapterDisplayName} ${mismatchStatusPrefix}：检测=${ctx.attemptLanguageMismatch.detectedLanguage}，期望=${ctx.attemptLanguageMismatch.expectedLanguage}，切换到下一通道继续生成`
              );
            }
            if (!(ctx.externalAbortSignal && ctx.externalAbortSignal.aborted) && ctx.options.onFallback) {
              const nextEntry = ctx.orderedAdapters.find(
                (a) => a.key !== ctx.entry.key && a.enabled && (a.available || a.key === 'relay')
              );
              // Retract any visible draft this adapter streamed before switching.
              ctx.emitAdapterFallbackReset();
              try {
                ctx.options.onFallback({
                  failedAdapter: ctx.adapterDisplayName,
                  failedError: mismatchError,
                  failedErrorType: 'language_mismatch',
                  failedStatusCode: 0,
                  nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null,
                });
              } catch (fallbackErr) {
                ctx.emitStatus(
                  `Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`
                );
              }
            }
            return 'next_adapter';
          
  };
}

module.exports = {
  createForwardGatewayChunk,
    createAdapterIdleTimeout,
    createMaybeRecoverFromRefusal,
    createMaybeRelaxEnvPinnedUnavailable,
    createInspectCachedFastFail,
    createResolveAttemptLanguageMismatch,
};
