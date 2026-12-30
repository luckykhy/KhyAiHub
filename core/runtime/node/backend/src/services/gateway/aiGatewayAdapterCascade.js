"use strict";
async function runAdapterCascade(ctx) {
  for (; ctx._adapterIdx < ctx.orderedAdapters.length; ctx._adapterIdx++) {
    // 「本 attempt 是否已向用户吐出可见文本」—— 声明在**适配器循环**这一层，
    // 而不是 attempt 循环或 pool 重试循环里：那两个循环是兄弟（pool 循环在
    // attempt 循环之前开合），在任一个里声明另一个都读不到，会在运行时抛
    // ReferenceError 而不是编译期报错（这个坑本仓踩过一次，见 toolCalling.js 的
    // traceSessionId 注释）。每个 attempt / 每次 pool 重试开头显式复位。
    let attemptSawVisibleOutput = false;
    // strict 放宽后从头遍历，让 Kiro 等高优先级适配器也有机会兜底
    if (ctx._relaxRestart) {
      ctx._relaxRestart = false;
      // 从头重走限次:杜绝 strict 反复放宽导致的无限从头重启(1437 次膨胀的元凶之一)。
      ctx._relaxRestartCount += 1;
      try {
        const {
          resolveMaxTotalAttempts
        } = require('./_gatewayHardDeadline');
        const cap = resolveMaxTotalAttempts(process.env);
        const restartCap = Number.isFinite(cap) ? Math.max(1, Math.min(4, Math.floor(cap / 12))) : Infinity;
        if (ctx._relaxRestartCount > restartCap) {
          ctx.emitStatus(`级联从头重启已达上限(${restartCap})，停止重走`);
          break;
        }
      } catch {
        /* 判定失败 → 不额外限制(今日行为) */
      }
      ctx._adapterIdx = -1; // for 的 _adapterIdx++ 会使其变为 0
      continue;
    }
    const entry = ctx.orderedAdapters[ctx._adapterIdx];
    // 硬死线命中:返回 timeout 结构化结果(先于通用 cancelled 分支识别真实原因)。
    if (ctx.gatewayAbort.signal.aborted && /hard timeout/i.test(ctx.normalizeAbortReason(ctx.gatewayAbort.signal.reason || ''))) {
      const hardReason = ctx.normalizeAbortReason(ctx.gatewayAbort.signal.reason);
      ctx.emitStatus(`网关硬超时，终止级联(${hardReason})`);
      return {
        __cascadeReturn: true,
        value: ctx.finishResult({
          success: false,
          content: `请求超时: 已达网关硬超时上限(${hardReason})`,
          provider: 'none',
          adapter: 'none',
          attempts: ctx.allAttempts,
          errorType: 'timeout'
        }, {
          error: hardReason
        })
      };
    }
    // 级联总次数封顶:跨所有重试维度的聚合上限,兜住病态 churn(门控关 → 不封顶,今日行为)。
    try {
      const {
        shouldStopForAttemptCap
      } = require('./_gatewayHardDeadline');
      if (shouldStopForAttemptCap(ctx._totalAdapterAttempts, process.env)) {
        ctx.emitStatus(`级联尝试已达总次数上限(${ctx._totalAdapterAttempts})，终止本次请求`);
        return {
          __cascadeReturn: true,
          value: ctx.finishResult({
            success: false,
            content: `请求超时: 网关级联尝试已达总次数上限(${ctx._totalAdapterAttempts})`,
            provider: 'none',
            adapter: 'none',
            attempts: ctx.allAttempts,
            errorType: 'timeout'
          }, {
            error: `gateway attempt cap (${ctx._totalAdapterAttempts})`
          })
        };
      }
    } catch {
      /* 判定失败 → 不封顶(今日行为) */
    }
    // Gateway idle watchdog: only terminates when the full chain stops making progress.
    // 必须先于下方的通用 abort 分支判定，否则空闲保护的专项提示永远不可达。
    if (ctx.gatewayAbort.signal.aborted && /gateway idle timeout/i.test(ctx.normalizeAbortReason(ctx.gatewayAbort.signal.reason || ''))) {
      const idleReason = ctx.normalizeAbortReason(ctx.gatewayAbort.signal.reason);
      ctx.emitStatus(`网关链路空闲保护触发(${idleReason})，终止级联`);
      return {
        __cascadeReturn: true,
        value: ctx.finishResult({
          success: false,
          content: `请求超时: 网关链路空闲保护触发（${idleReason}）`,
          provider: 'none',
          adapter: 'none',
          attempts: ctx.allAttempts,
          errorType: 'timeout'
        }, {
          error: idleReason
        })
      };
    }
    if (ctx.gatewayAbort.signal.aborted) {
      return {
        __cascadeReturn: true,
        value: ctx.finishResult(ctx.buildCancelledResult(ctx.normalizeAbortReason(ctx.gatewayAbort.signal.reason || ctx.getAbortReason())), {
          error: `Cancelled: ${ctx.normalizeAbortReason(ctx.gatewayAbort.signal.reason || ctx.getAbortReason())}`
        })
      };
    }
    // [DESIGN-ARCH-139] 一期:strict 钉选下的非首选通道跳过必须留痕。
    // 旧行为:静默 continue → 整轮零 attempts → 信封只能报 NO_ATTEMPT
    // (「注册表为空或全部未就绪」的猜测,掩盖了真正的钉选原因)。
    // 记录与既有 virtualSkip 同型(manual-relay :3934 / 冷却 :4090),
    // _pickPrimaryCause 会把 virtualSkip 排在实失败之后,不毒化诊断与熔断。
    // strict 钉选只对**具体**通道生效：auto/空值不是通道，不能拿它当「首选」去
    // 跳过所有真实适配器（否则 strict+auto 会产出零尝试的 strict_pinned_skip）。
    const _strictPinnedAdapter = String(ctx.preferredAdapter || '').trim();
    const _strictPinToConcrete =
      !!_strictPinnedAdapter && _strictPinnedAdapter.toLowerCase() !== 'auto';
    if (ctx.strictPreferredOnly && _strictPinToConcrete && entry.key !== ctx.preferredAdapter && !ctx._delegationDeniedOnPreferred) {
      const _skipAlreadyLogged = ctx.allAttempts.some(a => a && a.adapterKey === entry.key && a.errorType === 'strict_pinned_skip');
      if (!_skipAlreadyLogged) {
        ctx.allAttempts.push({
          provider: entry.key,
          adapterKey: entry.key,
          success: false,
          error: `${entry.key} skipped: strict pinned to ${ctx.preferredAdapter}, fallback suppressed`,
          statusCode: 0,
          errorType: 'strict_pinned_skip',
          virtualSkip: true
        });
        ctx.emitStatus(`strict 钉选(${ctx.preferredAdapter})生效,跳过 ${entry.key},本轮不回退`);
      }
      continue;
    }
    if (ctx._triedAdapters.has(entry.key)) {
      continue;
    }
    if (!entry.enabled) {
      // [DESIGN-ARCH-139] 一期:disabled 跳过同样留痕(旧行为静默,是零尝试的
      // 另一条生产路径)。文本含 "disabled by configuration",信封可据此路由到
      // CHANNEL_UNAVAILABLE 并给出「gateway status / gateway model」的正确指引。
      const _disabledAlreadyLogged = ctx.allAttempts.some(a => a && a.adapterKey === entry.key && a.errorType === 'adapter_disabled');
      if (!_disabledAlreadyLogged) {
        ctx.allAttempts.push({
          provider: entry.key,
          adapterKey: entry.key,
          success: false,
          error: `${entry.key} skipped: disabled by configuration`,
          statusCode: 0,
          errorType: 'adapter_disabled',
          virtualSkip: true
        });
      }
      continue;
    }
    // [181] 二期(D2/消费点一):环境级(跨通道网络不可达)成立后,跳过剩余远端/桥接类
    // 适配器(本地通道仍可尝试);留痕同 strict_pinned_skip 的 virtualSkip 型,不毒化熔断;
    // 回滚面 options.fallbackOwnership=false 时 _planEnvOutageSkipStep 恒空转。
    const _envStep = ctx._planEnvOutageSkipStep(ctx._envGuard, entry.key, ctx.allAttempts);
    if (_envStep.arm) ctx._envGuard.armed = true;
    if (_envStep.statusText) {
      ctx._envGuard.announced = true;
      ctx.emitStatus(_envStep.statusText);
    }
    if (_envStep.skip) {
      if (_envStep.skipEntry) ctx.allAttempts.push(_envStep.skipEntry);
      continue;
    }
    // 一次外部委派被拒后，本轮其余外部 key 直接跳过（不再弹卡）：用户的拒绝是对
    // 「把活交给外部智能体」这件事本身的拒绝。留痕走 virtualSkip 同型（不毒化冷却）。
    if (ctx.delegationGate.shouldSilenceExternalOnRoundDenial(entry.key, ctx._delegationDeniedThisRound)) {
      const _skipAlreadyLogged = ctx.allAttempts.some(a => a && a.adapterKey === entry.key && a.errorType === 'delegation_denied_skip');
      if (!_skipAlreadyLogged) {
        ctx.emitStatus(`外部智能体通道 ${entry.key} 本轮已有委派被拒，已跳过（不再询问）`);
        ctx.allAttempts.push({
          provider: entry.key,
          adapterKey: entry.key,
          success: false,
          error: `${entry.key} skipped: external delegation already declined this round`,
          statusCode: 0,
          errorType: 'delegation_denied_skip',
          virtualSkip: true
        });
      }
      continue;
    }
    if (!ctx.firstTriedAdapter) {
      ctx.firstTriedAdapter = entry.key;
    }
    ctx._triedAdapters.add(entry.key);
    ctx._totalAdapterAttempts += 1; // 计入级联总次数封顶
    // Reset the shrink-priority floor when entering a NEW adapter: a
    // context-overflow shrink is specific to the adapter/model that
    // overflowed, so the floor must only constrain in-place retries of that
    // same adapter. Carrying it across the cascade would pollute later
    // adapters' preflight maxTokens resolution. contextOverflowAdjusted
    // intentionally stays request-level (at most 1 adjustment per request).
    ctx.recoveryState.maxTokensShrunkTo = 0;
    const adapterDisplayName = entry.adapter.getStatus().name;
    if (process.env.KHY_DEBUG_TOOLS === '1') {
      console.error(`[DEBUG-ADAPTER] cascade: key=${entry.key} name=${adapterDisplayName} available=${entry.available}`);
    }
    // 自动切换透明化(AGENTS 规则 2:动作+目标+进度):上一个通道失败后切到下一个
    // 通道时,无条件向用户说明原通道、失败原因、新通道与级联进度,而非静默换道。
    {
      const _prevAttempt = ctx.allAttempts.length > 0 ? ctx.allAttempts[ctx.allAttempts.length - 1] : null;
      if (_prevAttempt && _prevAttempt.success === false) {
        const _prevWhy = String(_prevAttempt.error || _prevAttempt.errorType || 'unknown').replace(/\s+/g, ' ').slice(0, 120);
        ctx.emitStatus(`通道 ${_prevAttempt.provider} 不可用（${_prevWhy}），已切换到 ${adapterDisplayName}，第 ${ctx._triedAdapters.size}/${ctx.orderedAdapters.length} 个适配器`);
      }
    }
    if (ctx._isVerbose) {
      ctx.emitStatus(`尝试通道: ${adapterDisplayName}`);
    }
    // 人肉中转(relay/clipboard)需人在场复制粘贴,绝不作为自动兜底;仅用户显式指定时放行。
    // 跳过后让本地模式(ollama/localLLM)成为真正的自动终端兜底;云端+本地都不可用时走末尾
    // 失败引导而非静默进入 5 分钟等人的剪贴板循环。门控 KHY_MANUAL_RELAY_NO_AUTO_FALLBACK(默认开)。
    if (ctx.self._isManualFallbackOnlyKey(entry.key) && ctx.shouldSkipManualRelayInAutoCascade({
      isManualFallbackOnly: true,
      adapterKey: entry.key,
      preferredAdapter: ctx.preferredAdapter,
      forceAdapter: ctx.options.forceAdapter
    }, process.env)) {
      ctx.emitStatus(`${adapterDisplayName} 需人工复制粘贴，自动级联跳过(如需请显式选择该通道)`);
      ctx.allAttempts.push({
        provider: adapterDisplayName,
        adapterKey: entry.key,
        success: false,
        error: `${adapterDisplayName} skipped: manual relay is not an automatic fallback`,
        statusCode: 0,
        errorType: 'manual_fallback_skipped',
        virtualSkip: true
      });
      continue;
    }
    const allowOllamaOnDemand = entry.key === 'ollama' && ctx.preferredAdapter === 'ollama';
    // ── 级联模型作用域(KHY_CASCADE_MODEL_SCOPE,默认开)──────────────────
    // 回落到**非首选**通道时,不把只属于首选通道的模型名递过去(它对该通道多半不存在
    // → 必然 404 → 重试才答出话,白付一个往返)。丢弃 = null = 用该通道自有默认模型,
    // 与 normalizeModelForAdapter 的既定丢弃语义一致。门关则恒携带,逐字节回退今日行为。
    // 与下方既有的 `preferredAdapter === 'ollama' → null` 同源——那是本规则的单通道特例。
    let _carryPreferredModel = true;
    try {
      const _scope = require('./cascadeModelScope');
      _carryPreferredModel = !_scope.isEnabled(process.env) || _scope.shouldCarryPreferredModel(entry.key, ctx.preferredAdapter);
    } catch {
      /* 叶子不可用 → 维持今日行为 */
    }
    const adapterOptions = {
      ...ctx.options,
      _khyVisibleUserStream: !!ctx.originalOnChunk,
      model: allowOllamaOnDemand || entry.key === 'ollama' ? ctx.normalizeModelForAdapter(entry.key, ctx.options.model) : ctx.preferredAdapter === 'ollama' || !_carryPreferredModel ? null : ctx.normalizeModelForAdapter(entry.key, ctx.options.model)
    };
    // ── Preflight dynamic max_tokens resolution (KHY_MAX_TOKENS_AUTO_RESOLVE,
    // default on) ── derive a safe completion budget from known model metadata
    // (context window cache + model output limit cache + prompt estimate)
    // instead of leaving small adapter fallbacks (e.g. 1024) to truncate the
    // answer. Only injects when the policy resolves a concrete value; unknown
    // metadata → abstain, adapter fallbacks stay authoritative (fail-soft).
    if (ctx._isFlagEnabled('KHY_MAX_TOKENS_AUTO_RESOLVE', process.env)) {
      try {
        const _policy = require('./maxTokensPolicy');
        const {
          estimateTokens: _estTokens
        } = require('../tokenPricing');
        const _pfModel = String(adapterOptions.model || ctx.options.model || '').trim();
        let _pfPromptTokens = _estTokens(String(ctx.prompt || '')) + _estTokens(String(ctx.options.system || ''));
        if (Array.isArray(ctx.options.messages)) {
          for (const _m of ctx.options.messages) {
            const _c = _m && _m.content;
            _pfPromptTokens += _estTokens(typeof _c === 'string' ? _c : JSON.stringify(_c || ''));
          }
        }
        const _pfDecision = _policy.resolveMaxTokens({
          explicitMaxTokens: ctx.options.maxTokens,
          promptTokenEstimate: _pfPromptTokens,
          contextWindow: _pfModel ? ctx.self.getModelContextWindow(_pfModel) : 0,
          maxOutputTokens: _pfModel && typeof ctx.self.getModelMaxOutputTokens === 'function' ? ctx.self.getModelMaxOutputTokens(_pfModel) : 0,
          safetyBuffer: ctx._resolveNumeric('KHY_CONTEXT_SAFETY_BUFFER_TOKENS', process.env),
          minCompletion: ctx._resolveNumeric('KHY_CONTEXT_MIN_COMPLETION_TOKENS', process.env),
          defaultFallback: ctx._resolveNumeric('KHY_DEFAULT_MAX_TOKENS', process.env),
          reason: 'preflight'
        });
        if (_pfDecision && _pfDecision.maxTokens != null) {
          // Shrink-priority: after an in-request overflow shrink, never raise
          // maxTokens above the shrunk value again (shrink beats preflight).
          const _pfMax = ctx.recoveryState.maxTokensShrunkTo > 0 ? Math.min(_pfDecision.maxTokens, ctx.recoveryState.maxTokensShrunkTo) : _pfDecision.maxTokens;
          adapterOptions.maxTokens = _pfMax;
          adapterOptions._maxTokensPolicy = {
            source: _pfDecision.source,
            preflightMax: _pfMax,
            shrunk: ctx.recoveryState.maxTokensShrunkTo > 0
          };
        }
      } catch {
        /* fail-soft: keep caller-supplied / adapter fallback maxTokens */
      }
    }
    // 刷新本轮实际送出的模型串(捕获复合 id 是否被剥:strip 关时此处即复合串,是 404 的真凶),
    // 供 model_not_found 冷却按模型放行与失败记录归因共用。
    ctx._currentAttemptModel = String(adapterOptions.model || ctx.options.model || '').trim();
    const languageRecoveryState = {
      prompt: ctx.prompt,
      retriesUsed: 0,
      maxRetries: ctx._resolveCodexChineseRecoveryRetryBudget(entry.key, ctx.prompt, adapterOptions)
    };

    // Re-check availability for api adapter (keys might have changed)
    if (entry.key === 'api') {
      entry.available = entry.adapter.detect();
    }
    if (!entry.available && entry.key !== 'relay' && !allowOllamaOnDemand && !ctx.options.forceAdapter) {
      ctx.emitStatus(`${adapterDisplayName} 不可用，跳过`);
      // virtualSkip 与 :4998 冷却跳过、:5620/:6324 gatewaySkipFastFail 同语义：
      // 本机没装/没启用的通道从未发起请求，不是本次请求的失败。此前漏标它，
      // 失败墙把它与真实失败平级罗列（2026-11-30 用户实测 15 条墙里 12 条是它），
      // 「内部已尝试 N 次请求」也把它算成发出去的请求。
      ctx.allAttempts.push({
        provider: adapterDisplayName,
        adapterKey: entry.key,
        success: false,
        error: `${adapterDisplayName} unavailable`,
        statusCode: 0,
        errorType: 'unavailable',
        virtualSkip: true
      });
      if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
        ctx.failedPreferredReason = `${ctx.preferredAdapter} unavailable`;
      }
      if (ctx._maybeRelaxEnvPinnedUnavailable(entry.key, '不可用')) {
        continue;
      }
      if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
        const baseContent = [`已选择模型通道不可用: ${ctx.preferredAdapter}。`, '', '建议下一步:', '  1) 运行 `khy gateway status` 查看各通道实测状态', '  2) 运行 `khy gateway model` 仅选择”可执行”模型', '  3) 若仍失败，检查登录状态或网络', `  4) 运行 \`khy gateway reconnect ${ctx.preferredAdapter}\` 强制重新连接`].join('\n');
        return {
          __cascadeReturn: true,
          value: ctx.finishResult({
            success: false,
            content: ctx._prependFailureReason(baseContent, ctx.allAttempts, 6),
            provider: 'none',
            adapter: 'none',
            preferredAdapter: ctx.preferredAdapter,
            actualAdapter: ctx.firstTriedAdapter,
            fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} unavailable`,
            attempts: ctx.allAttempts,
            errorType: 'unavailable'
          }, {
            error: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} unavailable`
          })
        };
      }
      continue;
    }
    const recentFailInfo = await ctx.inspectCachedFastFail(entry.key, adapterDisplayName);
    if (recentFailInfo) {
      ctx.allAttempts.push({
        provider: adapterDisplayName,
        adapterKey: entry.key,
        success: false,
        error: recentFailInfo.error,
        statusCode: 0,
        errorType: recentFailInfo.errorType,
        virtualSkip: true
      });
      if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
        ctx.failedPreferredReason = recentFailInfo.rawError || recentFailInfo.error;
      }
      if (ctx._maybeRelaxEnvPinnedUnavailable(entry.key, '处于失败冷却')) {
        continue;
      }
      if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
        // 限流终局 OCR 兜底:用户钉选的视觉通道正处于瞬态冷却(如 429),此刻重试无意义,
        // 但手里握着图 → 先退回本地 OCR 把图中文字读出来诚实作答,而非甩缓存的冷却消息。
        if (ctx.hasImageInput && Array.isArray(ctx.options.images) && ctx.options.images.length) {
          const _ocrRescued = ctx.tryRateLimitOcrRescue({
            images: ctx.options.images,
            prompt: ctx.prompt,
            errorType: recentFailInfo.errorType,
            finishResult: ctx.finishResult,
            allAttempts: ctx.allAttempts,
            emitStatus: ctx.emitStatus,
            env: process.env
          });
          if (_ocrRescued) {
            return {
              __cascadeReturn: true,
              value: _ocrRescued
            };
          }
        }
        return {
          __cascadeReturn: true,
          value: ctx.finishResult({
            success: false,
            content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, recentFailInfo.rawError || recentFailInfo.error, recentFailInfo.errorType, undefined, ctx.hasImageInput), ctx.allAttempts, 6),
            provider: 'none',
            adapter: 'none',
            preferredAdapter: ctx.preferredAdapter,
            actualAdapter: ctx.firstTriedAdapter,
            fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
            attempts: ctx.allAttempts,
            errorType: recentFailInfo.errorType || 'unavailable'
          }, {
            error: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`
          })
        };
      }
      continue;
    }

    // If user preferred adapter is unavailable/unstable, fail over quickly.
    // Skip anti-ban delay on non-preferred adapters during this failover window.
    const skipRateLimit = !!(ctx.preferredAdapter && ctx.failedPreferredReason && entry.key !== ctx.preferredAdapter);
    const defaultTimeoutByAdapter = {
      claude: 300000,
      codex: 180000,
      cli: 300000,
      localLLM: 120000,
      ollama: 180000
    };
    let fallbackTimeout = defaultTimeoutByAdapter[entry.key] || 60000;
    if (ctx.isSmallTask) {
      const codexSmallTaskCap = ctx._parseMs(process.env.GATEWAY_CODEX_SMALL_TASK_TIMEOUT_MS || '120000', 120000, 30000);
      const defaultGeneralSmallTaskCap = ctx._parseMs(process.env.GATEWAY_GENERAL_SMALL_TASK_TIMEOUT_MS || process.env.KHY_GENERAL_SMALL_TASK_TIMEOUT_MS || '120000', 120000, 30000);
      const claudeSmallTaskCap = ctx._parseMs(process.env.GATEWAY_CLAUDE_SMALL_TASK_TIMEOUT_MS || process.env.KHY_CLAUDE_SMALL_TASK_TIMEOUT_MS || '90000', 90000, 10000);
      const cliSmallTaskCap = ctx._parseMs(process.env.GATEWAY_CLI_SMALL_TASK_TIMEOUT_MS || String(defaultGeneralSmallTaskCap), defaultGeneralSmallTaskCap, 30000);
      const imageSmallTaskCap = ctx._parseMs(process.env.GATEWAY_IMAGE_SMALL_TASK_TIMEOUT_MS || process.env.KHY_IMAGE_SMALL_TASK_TIMEOUT_MS || '120000', 120000, 30000);
      const localLlmSmallTaskCap = ctx._parseMs(process.env.GATEWAY_LOCAL_LLM_SMALL_TASK_TIMEOUT_MS || '90000', 90000, 30000);
      const ollamaSmallTaskCap = ctx._parseMs(process.env.GATEWAY_OLLAMA_SMALL_TASK_TIMEOUT_MS || '180000', 180000, 30000);
      // 通用兜底小任务上限(I1 修复:此前是**唯一**没有 env 覆盖、且最紧的裸 30000)。
      // relay/api/gemini/glm 等通道(最常见运行路径)的小任务(prompt ≤220 字符,如交互式
      // 短问 / /goal 单轮)全落这里,模型思考 >30s 即被 adapter 超时中断——而其余分支底线全 ≥90s。
      // 门 KHY_GENERIC_SMALL_TASK_RELAX(默认开)开 → 抬到 90s 且可经 env 覆盖;门关 → 裸 30000 字节等价。
      const _relaxOff = new Set(['0', 'false', 'off', 'no']);
      const genericRelaxOn = !_relaxOff.has(String(process.env.KHY_GENERIC_SMALL_TASK_RELAX || '').trim().toLowerCase());
      const genericSmallTaskCap = genericRelaxOn ? ctx._parseMs(process.env.GATEWAY_GENERIC_SMALL_TASK_TIMEOUT_MS || '90000', 90000, 30000) : 30000;
      let fastCap = entry.key === 'localLLM' ? localLlmSmallTaskCap : entry.key === 'ollama' ? ollamaSmallTaskCap : entry.key === 'codex' ? codexSmallTaskCap : entry.key === 'claude' ? claudeSmallTaskCap : entry.key === 'cli' ? cliSmallTaskCap : genericSmallTaskCap;

      // Image + execution tasks frequently exceed the generic 30s "small task"
      // cap (e.g. model reasoning + file writes). Relax timeout to avoid false
      // adapter timeout failures in these flows.
      if (ctx.hasImageInput) {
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
    } else if (ctx.isLargeTask) {
      const largeTaskFloor = ctx._parseMs(process.env.GATEWAY_LARGE_TASK_ADAPTER_TIMEOUT_MS || process.env.KHY_AI_REQUEST_TIMEOUT_LARGE_MS || '900000', 900000, 90000);
      const steadyFloor = entry.key === 'localLLM' || entry.key === 'ollama' ? Math.max(240000, largeTaskFloor) : Math.max(90000, largeTaskFloor);
      fallbackTimeout = Math.max(fallbackTimeout, steadyFloor);
    }
    const PER_ADAPTER_TIMEOUT_MS = ctx.self._resolveAdapterTimeoutMs(entry.key, fallbackTimeout);
    const recordFailureEarly = async rawResult => {
      if (!rawResult || rawResult.success !== false) {
        return;
      }
      const sc = rawResult.statusCode || 0;
      const errType = rawResult.errorType || ctx.classifyError(sc, rawResult.error);
      await ctx._recordAdapterFailureWithAttachment(entry.key, errType, rawResult.error || 'unknown');
    };
    const recordThrownFailureEarly = async (err, abortSignal = null) => {
      if (!err) {
        return;
      }
      const sc = err.status || err.statusCode || err.response?.status || 0;
      let errorType = ctx.classifyError(sc, err.message);
      let errorMessage = err.message || 'unknown';
      if (abortSignal && abortSignal.aborted) {
        const abortReason = ctx.normalizeAbortReason(abortSignal.reason);
        // Anti-jitter: a language-mismatch abort is an INTENTIONAL internal correction
        // (the chunk gate aborted the attempt to re-issue it with a Chinese-recovery prompt),
        // NOT a channel fault. Recording it as a failure poisons the channel with a cooldown,
        // which then fast-fails the very recovery retry it is supposed to enable. Skip recording
        // entirely — the dedicated language-recovery path (resolveAttemptLanguageMismatch) owns it.
        if (/language mismatch/i.test(abortReason) || /language mismatch/i.test(String(errorMessage))) {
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
      await ctx._recordAdapterFailureWithAttachment(entry.key, errorType, errorMessage);
    };

    // API Key Pool integration: for relay/api adapters, try multiple keys
    let poolProvider = null;
    try {
      const pool = require('../apiKeyPool');
      pool.init();
      // Map adapter key to pool provider
      if (entry.key === 'relay_api' || entry.key === 'relay') {
        poolProvider = 'relay';
      } else if (entry.key === 'api') {
        // 默认模型兜底：无显式模型、无显式 pool/provider 提示、且 habit 偏好未注入（健康
        // 评估软降权/无习惯数据）时，消费用户在 model_overrides.json 为 api 适配器设定的
        // defaultModel。此前该配置仅用于 UI 列表 isDefault 标注、运行时无人消费 → 空 model
        // 解析不出 pool → 无 key 直连必「All providers failed」并污染 fast-fail 冷却缓存。
        // 调用方已显式指定 apiPoolProvider/provider 时不介入（那走池默认模型路径）。零硬
        // 编码：值全部来自用户配置文件；fail-soft：读取异常/未配置 → 保持原空 model 行为。
        if (!String(adapterOptions.model || '').trim() && !String(adapterOptions.apiPoolProvider || '').trim() && !String(adapterOptions.provider || '').trim()) {
          try {
            const curated = require('./modelCuration').getAdapterOverride('api');
            const curatedDefault = String(curated && curated.defaultModel || '').trim();
            if (curatedDefault) {
              adapterOptions.model = curatedDefault;
            }
          } catch {
            /* 配置不可用 → 保持原行为 */
          }
        }
        poolProvider = ctx._resolveApiPoolProviderForRequest(adapterOptions);
      }
      if (poolProvider) {
        // Determine pool providers to try: primary + fallbacks (if configured via GATEWAY_API_POOL_FALLBACK)
        // Format: "primary:fallback1,primary:fallback2" or "primary:fallback1,other:fallback2"
        let poolProvidersToTry = [poolProvider];
        try {
          const fallbackRaw = String(process.env.GATEWAY_API_POOL_FALLBACK || '').trim();
          if (fallbackRaw) {
            const entries = fallbackRaw.split(',').map(s => s.trim()).filter(Boolean);
            for (const fbEntry of entries) {
              const parts = fbEntry.split(':').map(s => s.trim()).filter(Boolean);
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
        // [T-049] 池级级联候选:以上「主池 + env fallback」是今日行为,逐字节保留;
        // 门控 KHY_API_POOL_CASCADE 默认开时,按池健康枚举追加可用池有序清单
        // (判据单一真源 cliFailureEnvelope.enumerateUsableApiPools,与失败信封共用,
        // 治「信封说可用、级联说没这门」的两面声明)。strict/userPinned 不让步
        // (T-005 fail-fast 语义不动);仅 api 条目享受——relay_api/relay 的 relay 池是
        // 另一类通道,不并入 api 池清单。_legacyPoolCandidateCount 是「今日行为区间」
        // 的下界:门控关时没有级联池入列,后续换池播报据此逐字节回退静默切换。
        const _poolCascadeOn = entry.key === 'api' && !ctx.strictPreferredOnly && !ctx.userPinnedAdapter && ctx._isFlagEnabled('KHY_API_POOL_CASCADE', process.env);
        const _legacyPoolCandidateCount = poolProvidersToTry.length;
        if (_poolCascadeOn) {
          for (const _cascadePool of ctx._collectApiPoolCascadeCandidates({
            pool,
            exclude: poolProvidersToTry,
            defaultModelFor: ctx._defaultModelForApiPoolProvider,
            allowCascade: true,
            env: process.env
          })) {
            poolProvidersToTry.push(_cascadePool);
          }
        }
        const _familyPoolOptions = ctx.requestContext.profileId ? {
          profileId: ctx.requestContext.profileId,
          keyRefs: ctx.profile && ctx.profile.keyRefs
        } : {};
        poolProvidersToTry = require('./familyCandidatePolicy').filterPoolProviders(poolProvidersToTry, {
          ...ctx.familyPolicyOptions,
          profile: ctx.profile
        });
        // [T-049] 真实尝试过的池有序清单:换池播报与耗尽播报只列实际撞过的池(零编造)。
        const _attemptedPoolProviders = [];
        // Try each pool provider in order (primary first, then fallbacks)
        for (let pIdx = 0; pIdx < poolProvidersToTry.length; pIdx++) {
          poolProvider = poolProvidersToTry[pIdx];
          const hasDirectFamilyCredential = Boolean(ctx.requestContext.profileId && adapterOptions.apiKey && adapterOptions.apiEndpoint);
          if (!hasDirectFamilyCredential && !pool.hasAvailableKeys(poolProvider, _familyPoolOptions)) {
            // [T-058] 无 key 跳过：留痕 + 播报（判据/门控/回退见 _tracePoolNoKeySkip 头注）；决策不变仍 continue。
            ctx._tracePoolNoKeySkip(poolProvider, {
              adapterKey: entry.key,
              adapterDisplayName,
              allAttempts: ctx.allAttempts,
              emitStatus: ctx.emitStatus
            });
            continue;
          }
          // 回退到后备 provider 时，自动切换模型为后备 provider 的默认模型
          if (pIdx > 0) {
            const fbDefaultModel = ctx._defaultModelForApiPoolProvider(poolProvider);
            // [T-056] 取不到默认模型时绝不静默复用旧 composite:旧复合串的模型段属于
            // **上一个**池,原样发到新池端点即「把不是这个池的模型发给这个池」
            // (用户实测 404 model_not_found 的病因,cc-switch 等池默认模型为「—」)。
            // 改为从该池登记数据里选一个它真实拥有的模型;一个都选不出 → 跳过该池
            // (没有已知模型的池不配承接任意模型)并如实播报,绝不静默。
            const cascadeModel = fbDefaultModel || ctx._pickModelForCascadePool(poolProvider, ctx._bareModelFromRoutingId(adapterOptions.model));
            if (!cascadeModel) {
              ctx.emitStatus(`跳过密钥池 ${poolProvider}: 无默认模型且无登记模型清单，不默认复用其它池的模型`);
              continue;
            }
            adapterOptions.model = `api:${poolProvider}:${cascadeModel}`;
            // 刷新本轮模型串:冷却按池放行与失败归因需据此识别已切到后备池,
            // 否则仍拿着主池模型串比对 → 同池判定 → 后备池被主池冷却 virtualSkip。
            ctx._currentAttemptModel = String(adapterOptions.model || '').trim();
            // [T-049] 换池播报(仅门控开的级联池;env fallback 在 legacy 区间内,
            // 不播——逐字节回退今日静默切换)。emitStatus 进 TUI 状态行;onFallback
            // 让 TUI 打「通道不可用 → 准备切换」步骤行并撤回已流出草稿。
            // [T-056] 默认模型走既有文案(逐字节不变);登记清单选出的模型用
            // 「模型 X」措辞,不冒充「默认」。
            if (pIdx >= _legacyPoolCandidateCount) {
              const _modelSeg = fbDefaultModel ? `（默认模型 ${fbDefaultModel}）` : `（模型 ${cascadeModel}）`;
              const _poolFrom = _attemptedPoolProviders[_attemptedPoolProviders.length - 1] || poolProvidersToTry[0];
              ctx.emitStatus(`密钥池不可用，切换密钥池: ${_poolFrom} → ${poolProvider}${_modelSeg}`);
              ctx.emitAdapterFallbackReset();
              if (ctx.options.onFallback) {
                try {
                  ctx.options.onFallback({
                    failedAdapter: `${adapterDisplayName} [密钥池 ${_poolFrom}]`,
                    failedError: `密钥池 ${_poolFrom} 不可用，切换到下一可用池`,
                    failedErrorType: 'pool_exhausted',
                    nextAdapter: `${adapterDisplayName} [密钥池 ${poolProvider}]`,
                    fromPool: _poolFrom,
                    nextPool: poolProvider
                  });
                } catch (fallbackErr) {
                  ctx.emitStatus(`Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`);
                }
              }
            }
          }
          _attemptedPoolProviders.push(poolProvider);
          // Pool-based multi-key retry loop
          const maxPoolRetries = Math.max(1, ctx.parseInt(process.env.GATEWAY_POOL_MAX_RETRIES || '5', 10) || 5);
          const poolStrategy = ctx.keySelector.resolveStrategy(poolProvider);
          const attemptedPoolKeyIds = new Set();
          const slots = require('../concurrencySlots');
          for (let pi = 0; pi < maxPoolRetries; pi++) {
            attemptSawVisibleOutput = false; // 每次 pool 重试重新计（适配器层声明）
            let candidates = typeof pool.listAvailableKeys === 'function' ? pool.listAvailableKeys(poolProvider) : [];
            if (candidates.length === 0) {
              // [T-058] 同类无 key 路径（进池后键冷却/占满）：同一留痕（同池去重），决策仍 break 不变。
              ctx._tracePoolNoKeySkip(poolProvider, {
                adapterKey: entry.key,
                adapterDisplayName,
                allAttempts: ctx.allAttempts,
                emitStatus: ctx.emitStatus
              });
              break;
            }
            const freshCandidates = candidates.filter(c => !attemptedPoolKeyIds.has(c.keyId));
            if (freshCandidates.length > 0) {
              candidates = freshCandidates;
            }
            const selected = ctx.keySelector.selectCandidate(candidates, {
              provider: poolProvider,
              strategy: poolStrategy
            });
            if (!selected) {
              break;
            }
            attemptedPoolKeyIds.add(selected.keyId);
            const picked = typeof pool.pickById === 'function' ? pool.pickById(poolProvider, selected.keyId) : pool.pick(poolProvider);
            if (!picked) {
              continue;
            }

            // Acquire concurrency slot
            const releaseSlot = slots.acquire(picked.keyId);
            try {
              const apiServiceProvider = entry.key === 'api' ? ctx._mapApiPoolProviderToServiceProvider(poolProvider) : null;
              const apiDefaultModel = entry.key === 'api' ? ctx._defaultModelForApiPoolProvider(poolProvider) : null;
              // fast-fail 是**跨请求**的准入闸（该适配器刚失败过就先别试），
              // 而 attempt 预算是**请求内**的重试预算。只在池内第一次尝试时读
              // fast-fail：否则 pi=0 的失败会同步写进 _adapterLastError
              // （_recordAdapterFailure 在任何 await 之前就写镜像），
              // pi=1 紧接着读到这条冷却 → virtualSkip → 池重试退化成 1 次。
              // single-key 分支早已是同型守卫（attempt === 0 ? … : null，
              // 见 5597 行），pool 分支此前漏了（GW-02）。
              const cachedFastFail = pi === 0 ? await ctx.inspectCachedFastFail(entry.key, adapterDisplayName) : null;
              if (cachedFastFail) {
                ctx.allAttempts.push({
                  provider: adapterDisplayName,
                  adapterKey: entry.key,
                  success: false,
                  error: cachedFastFail.error,
                  statusCode: 0,
                  errorType: cachedFastFail.errorType,
                  virtualSkip: true
                });
                if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
                  ctx.failedPreferredReason = cachedFastFail.rawError || cachedFastFail.error;
                }
                if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
                  return {
                    __cascadeReturn: true,
                    value: ctx.finishResult({
                      success: false,
                      content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, cachedFastFail.rawError || cachedFastFail.error, cachedFastFail.errorType, undefined, ctx.hasImageInput), ctx.allAttempts, 6),
                      provider: 'none',
                      adapter: 'none',
                      preferredAdapter: ctx.preferredAdapter,
                      actualAdapter: ctx.firstTriedAdapter,
                      fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
                      attempts: ctx.allAttempts,
                      errorType: cachedFastFail.errorType || 'unavailable'
                    }, {
                      error: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`
                    })
                  };
                }
                continue;
              }
              ctx.throwIfCancelled();
              const attemptBudgetExceeded = ctx.reserveAttemptBudget();
              if (attemptBudgetExceeded) {
                return {
                  __cascadeReturn: true,
                  value: attemptBudgetExceeded
                };
              }
              if (!skipRateLimit) {
                await ctx.self._enforceRateLimit(entry.key, {
                  onWait: (...waitArgs) => {
                    ctx._touchGatewayActivity();
                    if (typeof ctx.options.onWait === 'function') ctx.options.onWait(...waitArgs);
                  },
                  fastInteractive: ctx.fastInteractiveRateLimit,
                  attemptIndex: pi
                });
              }
              ctx.throwIfCancelled();
              const attemptAbort = ctx.createLinkedAbortController(ctx.gatewayAbort.signal);
              let idleTimeout = null;
              let firstByte = null;
              let result;
              let stopPulse = () => {};
              try {
                idleTimeout = ctx.createAdapterIdleTimeout(entry.key, PER_ADAPTER_TIMEOUT_MS, attemptAbort);
                // 首包看门狗（同 attempt 主循环那条，门控关 → null → 不挂臂）。
                firstByte = ctx.createFirstByteTimeout({
                  adapterKey: entry.key,
                  env: process.env,
                  taskScale: {
                    isLargeTask: ctx.isLargeTask,
                    isSmallTask: ctx.isSmallTask
                  },
                  attemptAbort,
                  onFire: reason => {
                    ctx._logGenerateDiagEvent('llm.first_byte_timeout', {
                      adapterKey: entry.key,
                      timeoutMs: firstByte?.timeoutMs || null,
                      isLargeTask: ctx.isLargeTask,
                      isSmallTask: ctx.isSmallTask
                    });
                    ctx.emitStatus(`⏱ ${reason} —— 中断并切换通道`);
                  }
                });
                if (firstByte) {
                  ctx._logGenerateDiagEvent('llm.first_byte_watchdog', {
                    adapterKey: entry.key,
                    timeoutMs: firstByte.timeoutMs,
                    isLargeTask: ctx.isLargeTask,
                    isSmallTask: ctx.isSmallTask
                  });
                }
                ctx.languageTracker = ctx._createKhyLanguageConsistencyTracker(entry, adapterOptions, languageRecoveryState.prompt);
                const touchActivity = () => {
                  ctx._touchGatewayActivity();
                  if (idleTimeout) {
                    idleTimeout.touch();
                  }
                };
                // Nested vision-description requests are internal work. Their generic
                // "generating response" pulse conflicts with the outer "recognizing image"
                // phase, so keep the watchdog active but suppress that user-facing pulse.
                stopPulse = ctx.options._visionDescribePass ? () => {} : ctx.startAdapterPulse(adapterDisplayName);
                const adapterPromise = ctx.self._generateWithAdapterIsolation(entry, languageRecoveryState.prompt, {
                  ...adapterOptions,
                  timeoutMs: PER_ADAPTER_TIMEOUT_MS,
                  provider: apiServiceProvider || adapterOptions.provider,
                  apiPoolProvider: poolProvider || adapterOptions.apiPoolProvider,
                  model: adapterOptions.model || apiDefaultModel || adapterOptions.model,
                  apiKey: picked.key,
                  apiEndpoint: picked.endpoint || undefined,
                  onChunk: chunk => {
                    touchActivity();
                    if (chunk && chunk.type === 'text' && chunk.text) {
                      attemptSawVisibleOutput = true;
                    }
                    if (firstByte && ctx.isFirstByteProgressChunk(chunk)) {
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
                    const cached = await ctx.inspectCachedFastFail(entry.key, adapterDisplayName);
                    if (!cached) {
                      return null;
                    }
                    return {
                      skip: true,
                      error: cached.error,
                      errorType: cached.errorType
                    };
                  },
                  afterRun: recordFailureEarly,
                  onRunError: async err => {
                    await recordThrownFailureEarly(err, attemptAbort.signal);
                  }
                });
                const _raceC = ctx._buildAdapterRaceArms(adapterPromise, idleTimeout.timeoutPromise, attemptAbort.signal, firstByte ? firstByte.timeoutPromise : null);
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
                ctx.languageChunkGate = null;
              }
              ctx.throwIfCancelled();
              if (releaseSlot) {
                releaseSlot();
              }
              if (result.attempts) {
                ctx.allAttempts.push(...result.attempts);
              }
              if (result && result.gatewaySkipFastFail) {
                ctx.releaseAttemptBudget();
                ctx.allAttempts.push({
                  provider: adapterDisplayName,
                  adapterKey: entry.key,
                  success: false,
                  error: result.error || 'adapter skipped',
                  statusCode: 0,
                  errorType: result.errorType || 'unavailable',
                  virtualSkip: true
                });
                if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
                  ctx.failedPreferredReason = result.error || 'preferred adapter skipped';
                }
                if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
                  return {
                    __cascadeReturn: true,
                    value: ctx.finishResult({
                      success: false,
                      content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, result.error || 'adapter skipped', result.errorType, undefined, ctx.hasImageInput), ctx.allAttempts, 6),
                      provider: 'none',
                      adapter: 'none',
                      preferredAdapter: ctx.preferredAdapter,
                      actualAdapter: ctx.firstTriedAdapter,
                      fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
                      attempts: ctx.allAttempts,
                      errorType: result.errorType || 'unavailable'
                    }, {
                      error: ctx.failedPreferredReason || result.error || `preferred adapter ${ctx.preferredAdapter} failed`
                    })
                  };
                }
                continue;
              }
              if (result.success) {
                ctx.emitStatus(`${adapterDisplayName} 已连接并响应`);
                pool.markSuccess(picked.keyId);
                await ctx.self._clearAdapterFailure(ctx.scopedAdapterKey(entry.key), {
                  model: ctx._currentAttemptModel
                });
                if (ctx._advDiag) {
                  ctx._advDiag.recordLatency(`adapter:${entry.key}`, Date.now() - ctx.startTime);
                }
                try {
                  require('./routeLatencyStore').record(`adapter:${entry.key}`, Date.now() - ctx.startTime);
                } catch {
                  /* 延迟遥测 fail-soft */
                }
                try {
                  await ctx.pluginChain.executeAfterResponse({
                    prompt: ctx.prompt,
                    options: ctx.options,
                    response: result,
                    adapter: entry.key
                  });
                } catch (hookErr) {
                  ctx.emitStatus(`Gateway plugin warning: ${hookErr.message || 'afterResponse failed'}`);
                }
                const canonicalProvider = result.provider || entry.key;
                const providerDisplay = picked.label ? `${canonicalProvider} [${picked.label}]` : canonicalProvider;
                const pooledResult = {
                  success: true,
                  content: result.content,
                  thinking: result.thinking || null,
                  ...require('./adapters/_reasoningExtract').reasoningResultFields(result),
                  provider: canonicalProvider,
                  providerDisplay,
                  adapter: result.adapter,
                  preferredAdapter: ctx.preferredAdapter,
                  actualAdapter: entry.key,
                  fallbackReason: ctx.preferredAdapter && entry.key !== ctx.preferredAdapter ? ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed` : null,
                  model: result.model || null,
                  tokenUsage: result.tokenUsage || null,
                  // 这三个字段必须和下方非池化成功路径(successResult)保持一致。
                  // 漏掉 toolUseBlocks 的后果不是「少点元数据」而是**功能性失效**:
                  // 模型以纯 tool_calls 应答(content 为空)是完全正常的一轮 —— 恰恰是
                  // 「我的桌面上有什么」这类需要动手的请求的标准形态。丢了工具块,上层
                  // 只看到 content:'' → 报「AI 未返回有效回复 / 可能被 max_tokens 截断」,
                  // 把用户支去调 maxTokens,而真实原因是工具调用在网关里被丢掉了。
                  // 于是只有「你好」这种纯文本问答能通,凡是要用工具的一律哑火。
                  toolUseBlocks: Array.isArray(result.toolUseBlocks) && result.toolUseBlocks.length > 0 ? result.toolUseBlocks : undefined,
                  toolCallLog: result.toolCallLog || null,
                  toolSummary: result.toolSummary || null,
                  // 同理:没有 stopReason,toolUseLoop 的 max-tokens 自动续写永不触发。
                  stopReason: result.stopReason || result.stop_reason || result.finishReason || null,
                  attempts: ctx.allAttempts
                };
                await ctx.maybeRecoverFromRefusal(pooledResult);
                return {
                  __cascadeReturn: true,
                  value: ctx.finishResult(pooledResult, {
                    response: {
                      // FIX 3 — trace/billing 元数据从恢复后的 pooledResult 取数,与实际
                      // 回复一致;未发生恢复时它逐字节等于原始值。
                      content: pooledResult.content,
                      model: pooledResult.model || result.model,
                      provider: canonicalProvider,
                      providerDisplay,
                      tokens: pooledResult.tokenUsage || null
                    }
                  })
                };
              }

              // Failed but no exception
              const sc = result.statusCode || 0;
              const resolvedErrMsg = ctx._extractResultErrorMessage(result);
              const errType = ctx._resolveResultErrorType(sc, resolvedErrMsg, result.errorType);
              const resHeaders = result.headers || null;
              // OPS-MAN-164:视觉→OCR 兜底成功时,视觉池 404 是次级噪音 → 人话化(门关/非兜底/非视觉池逐字节回退)。
              let _failStatus2589 = `${entry.adapter.getStatus().name} 失败: ${resolvedErrMsg}`;
              try {
                const _h = require('./visionPoolFailStatus').buildVisionPoolFailStatus({
                  poolName: entry.adapter.getStatus().name,
                  ocrRescued: ctx.options._ocrImageTextRead === true,
                  env: process.env
                });
                if (_h) {
                  _failStatus2589 = _h;
                }
              } catch {
                /* fail-soft → 原始诊断行 */
              }
              ctx.emitStatus(_failStatus2589);
              pool.markFailure(picked.keyId, sc, resolvedErrMsg, resHeaders);
              ctx.allAttempts.push({
                provider: entry.adapter.getStatus().name,
                adapterKey: entry.key,
                success: false,
                error: resolvedErrMsg,
                statusCode: sc,
                errorType: errType,
                // [T-056] 失败归因三件套:实际发出的模型串 + 池 + 端点。信封与
                // 确定性诊断据此点名「哪个池/端点的哪个模型」,不再说「该通道」。
                model: result.model || ctx._currentAttemptModel,
                poolProvider,
                endpoint: picked.endpoint || ''
              });
              ctx._maybeBoostRetryBudgetForNetworkJitter(errType, resolvedErrMsg, sc, entry.key);
              await ctx._recordAdapterFailureWithAttachment(entry.key, errType, resolvedErrMsg);
              if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
                ctx.failedPreferredReason = resolvedErrMsg || 'preferred adapter failed';
              }
              ctx.monitor.addCascadeAttempt(ctx.traceId, {
                adapter: entry.key,
                success: false,
                error: resolvedErrMsg,
                model: ctx.options.model
              });
              if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
                if (ctx._maybeRelaxStrictPreferredOnFailure(entry.key, errType, resolvedErrMsg)) {
                  continue;
                }
                return {
                  __cascadeReturn: true,
                  value: ctx.finishResult({
                    success: false,
                    content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, resolvedErrMsg || 'unknown error', errType, ctx.options.model), ctx.allAttempts, 6),
                    provider: 'none',
                    adapter: 'none',
                    preferredAdapter: ctx.preferredAdapter,
                    actualAdapter: ctx.firstTriedAdapter,
                    fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
                    attempts: ctx.allAttempts,
                    errorType: errType,
                    diagnostics: result.diagnostics || null
                  }, {
                    error: ctx.failedPreferredReason || resolvedErrMsg || 'preferred adapter failed'
                  })
                };
              }
              // 上游 5xx 快速切池:server_error 属「换通道比重试同通道更有价值」的错误类别 ——
              // 同池换 key 重试大概率仍 5xx,原地重试只会耗尽整体预算。break 内层 key 循环,
              // 立即推进到下一 pool provider(门控默认开,fail-soft 回退今日同池重试行为)。
              try {
                const _seScope = require('./serverErrorCooldownScope');
                if (_seScope.shouldFastSwitchPoolOnServerError(errType, process.env)) {
                  ctx.emitStatus(`切换通道: ${adapterDisplayName} 上游 5xx，跳过同池重试，立即推进下一池`);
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
              if (ctx.gatewayAbort.signal.aborted) {
                const abortReason = ctx.normalizeAbortReason(ctx.gatewayAbort.signal.reason || ctx.getAbortReason());
                if (/gateway idle timeout/i.test(abortReason)) {
                  return {
                    __cascadeReturn: true,
                    value: ctx.finishResult({
                      success: false,
                      content: `请求超时: 网关链路空闲保护触发（${abortReason}）`,
                      provider: 'none',
                      adapter: 'none',
                      attempts: ctx.allAttempts,
                      errorType: 'timeout'
                    }, {
                      error: abortReason
                    })
                  };
                }
                return {
                  __cascadeReturn: true,
                  value: ctx.finishResult(ctx.buildCancelledResult(abortReason), {
                    error: `Cancelled: ${abortReason}`
                  })
                };
              }
              ctx.emitStatus(`${entry.adapter.getStatus().name} 错误: ${err.message || '未知错误'}`);
              const sc = err.status || err.statusCode || err.response?.status || 0;
              const errHeaders = err.response?.headers || null;
              const firstByteTimeout = ctx.isFirstByteTimeoutError(err);
              const errType = firstByteTimeout ? 'first_byte_timeout' : ctx.classifyError(sc, err.message);
              pool.markFailure(picked.keyId, sc, err.message, errHeaders);
              ctx.allAttempts.push({
                provider: adapterDisplayName,
                adapterKey: entry.key,
                success: false,
                error: err.message,
                statusCode: sc,
                errorType: errType,
                // [T-056] 失败归因三件套(同上):模型串 + 池 + 端点。
                model: ctx._currentAttemptModel,
                poolProvider,
                endpoint: picked.endpoint || ''
              });
              ctx._maybeBoostRetryBudgetForNetworkJitter(errType, err.message, sc, entry.key);
              await ctx._recordAdapterFailureWithAttachment(entry.key, errType, err.message || 'unknown');
              if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
                ctx.failedPreferredReason = err.message || 'preferred adapter failed';
              }
              if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
                if (ctx._maybeRelaxStrictPreferredOnFailure(entry.key, errType, err.message)) {
                  continue;
                }
                return {
                  __cascadeReturn: true,
                  value: ctx.finishResult({
                    success: false,
                    content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, err.message, errType, ctx.options.model), ctx.allAttempts, 6),
                    provider: 'none',
                    adapter: 'none',
                    preferredAdapter: ctx.preferredAdapter,
                    actualAdapter: ctx.firstTriedAdapter,
                    fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
                    attempts: ctx.allAttempts,
                    errorType: errType,
                    diagnostics: err?.diagnostics || null
                  }, {
                    error: ctx.failedPreferredReason || err.message || 'preferred adapter failed'
                  })
                };
              }
              // B: background fast-fail — tagged background requests do not
              // rotate pool keys on overload; cascade to the next adapter.
              if (ctx.bgFastFailEnabled && (sc === 529 || errType === 'overloaded')) {
                ctx.emitStatus('后台请求遇过载: 快速失败并切换通道（不重试）');
                break;
              }
              // C: auto credential refresh — before rotating pool keys on 401/403,
              // try the adapter's optional refreshCredential() once per request.
              if ([401, 403].includes(sc)) {
                const refreshedOk = await ctx.tryCredentialRefresh(entry, adapterDisplayName);
                if (refreshedOk) {
                  continue;
                } // retry pool loop with refreshed credential
              }
              // Turn-scoped credential recovery: use errorClassifier to decide
              // whether to rotate to next pool key or break to next adapter
              let shouldRotateKey = [429, 403, 401, 529].includes(sc) || /rate.?limit|overloaded/i.test(err.message);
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
        if (!(ctx.externalAbortSignal && ctx.externalAbortSignal.aborted) && ctx.options.onFallback) {
          const nextEntry = ctx.orderedAdapters.find(a => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay'));
          // [T-049] 播报带池名:这一条 api 通道里死过哪些池(真实尝试清单,零编造)。
          // 门控 KHY_API_POOL_CASCADE 关(或 strict/userPinned/relay 条目)→ 不追加池名,
          // 播报文本与 onFallback 载荷逐字节回退今日形态(金帧对比见测试)。
          const _exhaustedPools = _poolCascadeOn ? _attemptedPoolProviders.join('、') : '';
          ctx.emitStatus(`密钥池耗尽，切换通道: ${adapterDisplayName}${_exhaustedPools ? `（已尝试密钥池: ${_exhaustedPools}）` : ''}${nextEntry ? ` → ${nextEntry.adapter.getStatus().name}` : ''}`);
          // Retract any visible draft this adapter streamed before switching.
          ctx.emitAdapterFallbackReset();
          try {
            // [T-049] 载荷键集门控关时与今日逐字节一致(failedPools 只在级联开时追加)。
            const _poolFallbackPayload = {
              failedAdapter: adapterDisplayName,
              failedError: _exhaustedPools ? `all pool keys exhausted: ${_exhaustedPools}` : 'all pool keys exhausted',
              failedErrorType: 'pool_exhausted',
              nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null
            };
            if (_poolCascadeOn) {
              _poolFallbackPayload.failedPools = _attemptedPoolProviders.slice();
            }
            ctx.options.onFallback(_poolFallbackPayload);
          } catch (fallbackErr) {
            ctx.emitStatus(`Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`);
          }
        }
        continue; // Move to next adapter in cascade
      }
    } catch {
      /* pool not available, fall through to normal flow */
    }

    // Standard single-key flow (no pool or pool not applicable)
    // Retry budget is configurable for long/large tasks.
    const baseAttempts = ctx.isLargeTask ? 3 : ctx.isSmallTask ? entry.key === 'relay_api' || entry.key === 'api' ? 2 : 1 : 2;
    const maxLanguageRecoveryRetries = Number(languageRecoveryState.maxRetries || 0);
    let maxAdapterAttempts = ctx._parsePositiveInt(ctx.options.maxAdapterAttempts || process.env.GATEWAY_ADAPTER_MAX_ATTEMPTS || String(baseAttempts), baseAttempts, 1, 8);
    let maxLoopAttempts = maxAdapterAttempts + maxLanguageRecoveryRetries;
    // 限流抬预算的本地落地:boost 可能在**本次适配器的重试循环中途**才触发
    // (第一次 429 之后),而 maxAdapterAttempts / maxLoopAttempts 在块入口已定值。
    // 只抬「总次数/总等待」不够——`attempt < maxAdapterAttempts - 1` 与循环上界
    // 仍按旧值,第一次限流后照样 break 去下一个适配器,抬起来的等待预算一个轮次
    // 都用不上。extra<=0(未抬升/门关)时两个值逐字节保持原样。
    const _applyRateLimitAdapterBoost = extra => {
      if (!(extra > 0)) {
        return;
      }
      maxAdapterAttempts = Math.min(8, maxAdapterAttempts + extra);
      maxLoopAttempts = maxAdapterAttempts + maxLanguageRecoveryRetries;
    };
    const buildLanguageMismatchStatusPrefix = (languageConsistency = null) => String(languageConsistency?.source || '').trim().toLowerCase() === 'final_response' ? '最终答复语言纠偏' : '首段语言纠偏';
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
      if (ctx._forwardedVisibleTextLen > 0) {
        try {
          ctx.forwardGatewayChunk(require('../domain/query/query/responseDebounce').buildResetChunk('language-recovery-retry'), false);
        } catch {
          /* best effort */
        }
        ctx._forwardedVisibleTextLen = 0;
      }
      languageRecoveryState.prompt = ctx._injectKhyChineseRecoveryPrompt(languageRecoveryState.prompt);
      adapterOptions.system = ctx._injectKhyChineseRecoverySystem(adapterOptions.system || ctx.options.system || '');
      ctx.emitStatus(`${adapterDisplayName} ${buildLanguageMismatchStatusPrefix(languageConsistency)}：检测=${languageConsistency.detectedLanguage}，期望=${languageConsistency.expectedLanguage}，正在追加中文指令后重试 ${attemptIndex + 2}/${maxLoopAttempts}（纠偏 ${languageRecoveryState.retriesUsed}/${languageRecoveryState.maxRetries}）`);
      return true;
    };
    for (let attempt = 0; attempt < maxLoopAttempts; attempt++) {
      let attemptLanguageMismatch = null;
      attemptSawVisibleOutput = false; // 每个 attempt 重新计（上面适配器层声明）
      const resolveAttemptLanguageMismatch = require('./aiGatewayGenerateAttempt').createResolveAttemptLanguageMismatch(() => ({
        _buildLanguageMismatchFailureMessage: ctx._buildLanguageMismatchFailureMessage,
        get _relaxRestart() {
          return ctx._relaxRestart;
        },
        set _relaxRestart(value) {
          ctx._relaxRestart = value;
        },
        adapterDisplayName,
        allAttempts: ctx.allAttempts,
        attempt,
        attemptLanguageMismatch,
        beginLanguageRecoveryRetry,
        buildLanguageMismatchStatusPrefix,
        emitAdapterFallbackReset: ctx.emitAdapterFallbackReset,
        emitStatus: ctx.emitStatus,
        entry,
        externalAbortSignal: ctx.externalAbortSignal,
        get failedPreferredReason() {
          return ctx.failedPreferredReason;
        },
        set failedPreferredReason(value) {
          ctx.failedPreferredReason = value;
        },
        options: ctx.options,
        orderedAdapters: ctx.orderedAdapters,
        preferredAdapter: ctx.preferredAdapter,
        get strictPreferredOnly() {
          return ctx.strictPreferredOnly;
        },
        set strictPreferredOnly(value) {
          ctx.strictPreferredOnly = value;
        },
        userPinnedAdapter: ctx.userPinnedAdapter
      }));
      try {
        // Fast-fail is a cross-request admission guard. Once this request has
        // started the adapter, its in-request retries are governed by the
        // attempt and delay budgets below; the failure recorded by attempt 0
        // must not virtual-skip attempt 1.
        const cachedFastFail = attempt === 0 ? await ctx.inspectCachedFastFail(entry.key, adapterDisplayName) : null;
        if (cachedFastFail) {
          ctx.allAttempts.push({
            provider: adapterDisplayName,
            adapterKey: entry.key,
            success: false,
            error: cachedFastFail.error,
            statusCode: 0,
            errorType: cachedFastFail.errorType,
            virtualSkip: true
          });
          if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
            ctx.failedPreferredReason = cachedFastFail.rawError || cachedFastFail.error;
          }
          if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
            return {
              __cascadeReturn: true,
              value: ctx.finishResult({
                success: false,
                content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, cachedFastFail.rawError || cachedFastFail.error), ctx.allAttempts, 6),
                provider: 'none',
                adapter: 'none',
                preferredAdapter: ctx.preferredAdapter,
                actualAdapter: ctx.firstTriedAdapter,
                fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
                attempts: ctx.allAttempts,
                errorType: cachedFastFail.errorType || 'unavailable'
              }, {
                error: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`
              })
            };
          }
          break;
        }
        const attemptBudgetExceeded = ctx.reserveAttemptBudget();
        if (attemptBudgetExceeded) {
          return {
            __cascadeReturn: true,
            value: attemptBudgetExceeded
          };
        }
        ctx.throwIfCancelled();
        if (attempt > 0) {
          ctx.emitStatus(`重试 ${adapterDisplayName} (${attempt + 1}/${maxLoopAttempts})`);
        }
        // Anti-ban: enforce per-adapter rate limit with jitter
        if (!skipRateLimit) {
          await ctx.self._enforceRateLimit(entry.key, {
            onWait: (...waitArgs) => {
              ctx._touchGatewayActivity();
              if (typeof ctx.options.onWait === 'function') ctx.options.onWait(...waitArgs);
            },
            fastInteractive: ctx.fastInteractiveRateLimit,
            attemptIndex: attempt
          });
        }
        ctx.throwIfCancelled();

        // Per-adapter idle-timeout: only timeout when no activity for timeout window.
        const attemptAbort = ctx.createLinkedAbortController(ctx.gatewayAbort.signal);
        let idleTimeout = null;
        let firstByte = null;
        let result;
        let stopPulse = () => {};
        try {
          idleTimeout = ctx.createAdapterIdleTimeout(entry.key, PER_ADAPTER_TIMEOUT_MS, attemptAbort);
          // 首包看门狗（对标 mcode「首个响应 300s」）：从 attempt 起手计墙钟，
          // **不被任何活动重置**（没有 touch API），只在第一个 chunk 到达时解除。
          // 门控关 → 返 null → 不挂这条 race 臂，行为与今日逐字节一致。
          firstByte = ctx.createFirstByteTimeout({
            adapterKey: entry.key,
            env: process.env,
            taskScale: {
              isLargeTask: ctx.isLargeTask,
              isSmallTask: ctx.isSmallTask
            },
            attemptAbort,
            onFire: reason => {
              ctx._logGenerateDiagEvent('llm.first_byte_timeout', {
                adapterKey: entry.key,
                timeoutMs: firstByte?.timeoutMs || null,
                isLargeTask: ctx.isLargeTask,
                isSmallTask: ctx.isSmallTask
              });
              ctx.emitStatus(`⏱ ${reason} —— 中断并切换通道`);
            }
          });
          if (firstByte) {
            ctx._logGenerateDiagEvent('llm.first_byte_watchdog', {
              adapterKey: entry.key,
              timeoutMs: firstByte.timeoutMs,
              isLargeTask: ctx.isLargeTask,
              isSmallTask: ctx.isSmallTask
            });
          }
          ctx.languageTracker = ctx._createKhyLanguageConsistencyTracker(entry, adapterOptions, languageRecoveryState.prompt);
          ctx.languageChunkGate = ctx._createCodexChineseChunkGate(entry.key, adapterDisplayName, languageRecoveryState.prompt, adapterOptions, attemptAbort, ctx.emitStatus);
          ctx._attemptAborted = false;
          const touchActivity = () => {
            ctx._touchGatewayActivity();
            if (idleTimeout) {
              idleTimeout.touch();
            }
          };
          stopPulse = ctx.startAdapterPulse(adapterDisplayName);
          const adapterPromise = ctx.self._generateWithAdapterIsolation(entry, languageRecoveryState.prompt, {
            ...adapterOptions,
            timeoutMs: PER_ADAPTER_TIMEOUT_MS,
            onChunk: chunk => {
              touchActivity();
              if (chunk && chunk.type === 'text' && chunk.text) {
                attemptSawVisibleOutput = true;
              }
              if (firstByte && ctx.isFirstByteProgressChunk(chunk)) {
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
              const cached = await ctx.inspectCachedFastFail(entry.key, adapterDisplayName);
              if (!cached) {
                return null;
              }
              return {
                skip: true,
                error: cached.error,
                errorType: cached.errorType
              };
            },
            afterRun: recordFailureEarly,
            onRunError: async err => {
              await recordThrownFailureEarly(err, attemptAbort.signal);
            }
          });
          const _raceC2 = ctx._buildAdapterRaceArms(adapterPromise, idleTimeout.timeoutPromise, attemptAbort.signal, firstByte ? firstByte.timeoutPromise : null);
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
          attemptAbort.cleanup();
          attemptLanguageMismatch = ctx.languageChunkGate?.mismatchInfo || null;
          ctx.languageChunkGate = null;
        }
        ctx.throwIfCancelled();
        if (attemptLanguageMismatch) {
          const mismatchAction = resolveAttemptLanguageMismatch();
          if (mismatchAction === 'retry') {
            ctx._forwardedVisibleTextLen = 0;
            continue;
          }
          break;
        }
        if (result.attempts) {
          ctx.allAttempts.push(...result.attempts);
        }
        if (result && result.gatewaySkipFastFail) {
          ctx.releaseAttemptBudget();
          ctx.allAttempts.push({
            provider: adapterDisplayName,
            adapterKey: entry.key,
            success: false,
            error: result.error || 'adapter skipped',
            statusCode: 0,
            errorType: result.errorType || 'unavailable',
            virtualSkip: true
          });
          if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
            ctx.failedPreferredReason = result.error || 'preferred adapter skipped';
          }
          // 机器钉选（env 直写，非用户显式钉选 userPinnedAdapter）下首选外部通道被
          // 审批闸拒绝 → strict 的「留在钉选通道内」两处分支放行，级联继续原生通道：
          // 拒绝外部委派 ≠ 拒绝任务。外部智能体适配器 poolProvider=null 恰走本
          // single-key 分支（pooled 分支只有 relay/relay/api，闸不涉）。
          if (result.errorType === 'delegation_denied') {
            ctx._delegationDeniedThisRound = true;
            if (entry.key === ctx.preferredAdapter && !ctx.userPinnedAdapter) {
              ctx._delegationDeniedOnPreferred = true;
              ctx.emitStatus(`外部智能体 ${adapterDisplayName} 委派未获批准（1 次拒绝），strict 钉选放宽：继续尝试原生通道`);
            }
          }
          if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter && !ctx._delegationDeniedOnPreferred) {
            return {
              __cascadeReturn: true,
              value: ctx.finishResult({
                success: false,
                content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, result.error || 'adapter skipped'), ctx.allAttempts, 6),
                provider: 'none',
                adapter: 'none',
                preferredAdapter: ctx.preferredAdapter,
                actualAdapter: ctx.firstTriedAdapter,
                fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
                attempts: ctx.allAttempts,
                errorType: result.errorType || 'unavailable'
              }, {
                error: ctx.failedPreferredReason || result.error || `preferred adapter ${ctx.preferredAdapter} failed`
              })
            };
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
            const {
              shouldOcrRescue
            } = require('./visionOcrFallback');
            const _imgPresent = ctx.hasImageInput && Array.isArray(adapterOptions.images) && adapterOptions.images.length > 0;
            if (shouldOcrRescue({
              result,
              hasImage: _imgPresent
            })) {
              result._visionFallback = true;
            }
          } catch {
            /* 叶子不可用则按原失败路径处理 */
          }
        }

        // Vision fallback: 适配器不支持图像时，用 OCR 提取文本辅助，然后让 cascade 继续
        if (result && result._visionFallback) {
          ctx.releaseAttemptBudget();
          ctx.allAttempts.push({
            provider: adapterDisplayName,
            adapterKey: entry.key,
            success: false,
            error: result.error || 'adapter does not support vision',
            statusCode: 0,
            errorType: 'vision_unsupported',
            virtualSkip: true
          });

          // OCR 辅助：将图像转为文本注入 prompt，使非视觉适配器也能理解图像内容
          if (!adapterOptions._ocrFallbackApplied && Array.isArray(adapterOptions.images) && adapterOptions.images.length > 0) {
            try {
              const ocrDetails = ctx.extractImageOcrDetails(adapterOptions.images, {
                maxImages: 3,
                maxChars: 1200
              });
              const ocrTexts = ocrDetails.map(d => d.text);
              if (ocrTexts.length > 0) {
                const ocrAugment = '\n\n[OCR 图像文本识别结果]\n' + ocrTexts.join('\n---\n');
                ctx.prompt = ctx.prompt + ocrAugment;
                // 低置信 OCR 追加诚实告诫(门 KHY_OCR_LOW_CONFIDENCE_CAVEAT;无低置信/门关 → 逐字节回退)。
                ctx.prompt = ctx._appendOcrLowConfidenceCaveat(ctx.prompt, ocrDetails);
                // 覆盖率诚实:超上限被丢 / 部分读不出 → 追加告诫,别让模型默认已看到全部图片。
                // totalImages 用**用户原始给的张数**（mediaCap.total）而不是封顶后的
                // adapterOptions.images.length —— 否则「封顶丢掉的图」在告诫里看不见，
                // 模型照样会以为它看到了全部附件。
                ctx.prompt = ctx._appendOcrCoverageNotice(ctx.prompt, {
                  totalImages: ctx.mediaCap ? ctx.mediaCap.total : Array.isArray(adapterOptions.images) ? adapterOptions.images.length : 0,
                  ocrTextCount: ocrTexts.length,
                  maxImages: ctx.mediaCap ? ctx.mediaCap.maxImages : 3
                });
                // 单图内文本完整性诚实:某张稠密图 OCR 全文超上限被截断 → 追加告诫,别把残缺
                // 文本当完整依据。与置信度、覆盖率两条正交。无截断/门关 → 逐字节回退。
                ctx.prompt = ctx._appendOcrTruncationNotice(ctx.prompt, ocrDetails);
                // 语言包可用性诚实:请求的 OCR 语言被本机缺包窄化 → 被丢弃语言的文字未能识别,
                // 追加告诫。与置信度、覆盖率、截断三条正交。无丢弃/门关 → 逐字节回退。
                ctx.prompt = ctx._appendOcrLanguageNotice(ctx.prompt, ocrDetails);
                // 方向自动校正诚实(纠正型轴):旋转图经 docHelper 旋正后识别成功,告知模型文本取自
                // 旋正后的图。门 KHY_OCR_AUTO_ORIENT 关 → 无 orientationCorrected 数据 → 逐字节回退。
                ctx.prompt = ctx._appendOcrOrientationNotice(ctx.prompt, ocrDetails);
                // 低分辨率自动放大诚实(第二条纠正型轴):过小图经 docHelper 放大后识别成功,告知
                // 模型文本取自放大后的图。门 KHY_OCR_UPSCALE 关 → 无 upscaledFactor 数据 → 逐字节回退。
                ctx.prompt = ctx._appendOcrResolutionNotice(ctx.prompt, ocrDetails);
                // OCR 成功路径「使用 OCR 透明告知」(无条件):上面六条告诫都是条件型,干净成功时全静默,
                // 模型据 OCR 文本作答却从不告诉用户用了 OCR。本条要求模型无感但明显地向用户披露。门关回退。
                ctx.prompt = ctx._appendOcrUsageDisclosure(ctx.prompt, {
                  count: ocrTexts.length
                });
                adapterOptions.images = []; // 清空图像，后续适配器用纯文本
                adapterOptions._ocrFallbackApplied = true;
                // 关键：adapterOptions 每个适配器都从 options 重建（见 ~4168），故必须也
                // 清掉外层 options.images，否则 break 到下一适配器又会带图重蹈 404；prompt
                // 已含 OCR 文本，下一适配器的 languageRecoveryState 会从更新后的 prompt 初始化。
                ctx.options = {
                  ...ctx.options,
                  images: undefined,
                  _ocrFallbackApplied: true,
                  _ocrImageTextRead: true,
                  _ocrImageTextCount: ocrTexts.length
                };
                // OPS-MAN-127(承 OPS-124/126):实时进度层透明告知。prep 期 Site1/Site2 的 OCR 成功
                // 都发一条 emitStatus 当场告诉用户已降级到 OCR,唯独此处 post-failure 救援网(用户实测的
                // gpt-4o keep→运行时 404→救援网路径)成功分支历史上从不 emitStatus → 实时进度层沉默。
                // 补齐一条,与 Site1/Site2 对齐。门 KHY_OCR_RESCUE_STATUS 关 → 返 null 不 emit,逐字节回退。
                try {
                  const _msg = require('./ocrRescueStatusNotice').buildOcrRescueStatus({
                    count: ocrTexts.length,
                    adapterName: adapterDisplayName,
                    env: process.env
                  });
                  if (_msg) {
                    ctx.emitStatus(_msg);
                  }
                } catch {
                  /* fail-soft:叶不可用则按历史静默 */
                }
              } else {
                ctx.emitStatus(`${adapterDisplayName} 不支持图像识别，OCR 未提取到文本，切换到视觉适配器`);
              }
            } catch (ocrErr) {
              ctx.emitStatus(`${adapterDisplayName} 不支持图像识别，OCR 辅助失败: ${ocrErr.message || 'unknown'}`);
            }
          } else {
            ctx.emitStatus(`${adapterDisplayName} 不支持图像识别，切换到视觉适配器`);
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
            const _rescueFloorOn = require('./visionOcrFallback').isRescueStripFloorEnabled(process.env);
            if (_rescueFloorOn && ctx.hasImageInput && !adapterOptions._ocrFallbackApplied && Array.isArray(adapterOptions.images) && adapterOptions.images.length > 0) {
              const _imgCount = adapterOptions.images.length;
              let _note = null;
              try {
                _note = require('./visionOcrFallback').buildVisionUnreadableNote({
                  count: _imgCount
                });
              } catch {
                /* 叶子不可用 → 试最小底线 */
              }
              if (!_note) {
                try {
                  _note = require('./visionOcrFallback').buildStrippedImageFloorNote({
                    count: _imgCount,
                    env: process.env
                  });
                } catch {
                  /* 门关等价 → 剥图无痕 */
                }
              }
              if (_note) {
                ctx.prompt = `${ctx.prompt || ''}\n\n${_note}`;
              }
              adapterOptions.images = [];
              adapterOptions._ocrFallbackApplied = true;
              ctx.options = {
                ...ctx.options,
                images: undefined,
                _ocrFallbackApplied: true
              };
              ctx.hasImageInput = false;
              ctx.emitStatus('已剥离无法识别的图片并如实告知模型(OCR 未提取到文本,且无可用视觉通道)');
            }
          } catch {
            /* 叶子不可用 → 逐字节回退历史行为(图留着,仅上方状态提示) */
          }
          break; // 跳出重试循环，让外层 cascade 继续下一个适配器
        }
        // 阶段 3：语义失败纳入熔断信号（HTTP 200 但空内容 / 错误关键词 / tool_call schema 非法）。
        // 超过同一任务 MAX_FAILOVER=2 次切换 → 直接 partial 并说明原因。
        try {
          const _fcg = require('./failoverContextGuard');
          const _sem = _fcg.detectSemanticFailure(result, {
            toolSchema: ctx.options && ctx.options.tools
          });
          if (_sem.semanticFailure) {
            ctx._semanticFailoverCount = (ctx._semanticFailoverCount || 0) + 1;
            const _semMsg = `语义失败(${_sem.reason})`;
            if (ctx._semanticFailoverCount > _fcg.MAX_FAILOVER) {
              return {
                __cascadeReturn: true,
                value: ctx.finishResult({
                  success: false,
                  content: `任务已因语义失败切换后端超过 ${_fcg.MAX_FAILOVER} 次，标记 partial: ${_semMsg}`,
                  provider: 'none',
                  adapter: 'none',
                  attempts: ctx.allAttempts,
                  errorType: 'semantic_failover_limit',
                  taskStatus: 'partial'
                }, { error: _semMsg })
              };
            }
            result = Object.assign({}, result, {
              success: false,
              error: _semMsg,
              errorType: 'semantic_failure'
            });
          }
        } catch {
          /* fail-soft: 语义守卫异常不影响既有级联 */
        }
        if (result.success) {
          const languageConsistency = ctx.languageTracker ? ctx.languageTracker.finalize(result) : null;
          if (ctx._shouldAutoRecoverCodexChineseMismatch(entry.key, languageConsistency, languageRecoveryState.prompt, adapterOptions, languageRecoveryState)) {
            const mismatchError = ctx._buildLanguageMismatchFailureMessage(languageConsistency);
            const mismatchStatusPrefix = buildLanguageMismatchStatusPrefix(languageConsistency);
            ctx.allAttempts.push({
              provider: adapterDisplayName,
              adapterKey: entry.key,
              success: false,
              error: mismatchError,
              statusCode: 0,
              errorType: 'language_mismatch'
            });
            if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
              ctx.failedPreferredReason = mismatchError;
            }
            if (beginLanguageRecoveryRetry(languageConsistency, attempt)) {
              continue;
            }
            if (ctx.strictPreferredOnly && !ctx.userPinnedAdapter && entry.key === ctx.preferredAdapter) {
              ctx.strictPreferredOnly = false;
              ctx._relaxRestart = true;
              ctx.emitStatus(`${adapterDisplayName} ${mismatchStatusPrefix}：检测=${languageConsistency.detectedLanguage}，期望=${languageConsistency.expectedLanguage}，本次请求临时放宽 strict 并启用中文兜底通道`);
            } else if (ctx.userPinnedAdapter && entry.key === ctx.preferredAdapter) {
              ctx.emitStatus(`${adapterDisplayName} ${mismatchStatusPrefix}：检测=${languageConsistency.detectedLanguage}，期望=${languageConsistency.expectedLanguage}，已钉选该渠道，按所选渠道结果处理（不切换到其它通道）`);
            } else {
              ctx.emitStatus(`${adapterDisplayName} ${mismatchStatusPrefix}：检测=${languageConsistency.detectedLanguage}，期望=${languageConsistency.expectedLanguage}，切换到下一通道继续生成`);
            }
            if (!(ctx.externalAbortSignal && ctx.externalAbortSignal.aborted) && ctx.options.onFallback) {
              const nextEntry = ctx.orderedAdapters.find(a => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay'));
              // Retract any visible draft this adapter streamed before switching.
              ctx.emitAdapterFallbackReset();
              try {
                ctx.options.onFallback({
                  failedAdapter: adapterDisplayName,
                  failedError: mismatchError,
                  failedErrorType: 'language_mismatch',
                  failedStatusCode: 0,
                  nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null
                });
              } catch (fallbackErr) {
                ctx.emitStatus(`Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`);
              }
            }
            break;
          }
          return {
            __cascadeReturn: true,
            value: require('./aiGatewayAttemptSuccess').finalizeSuccessfulAttempt({
              _advDiag: ctx._advDiag,
              adapterDisplayName,
              allAttempts: ctx.allAttempts,
              diagnostics: ctx.diagnostics,
              emitStatus: ctx.emitStatus,
              entry,
              failedPreferredReason: ctx.failedPreferredReason,
              finishResult: ctx.finishResult,
              maybeRecoverFromRefusal: ctx.maybeRecoverFromRefusal,
              options: ctx.options,
              pluginChain: ctx.pluginChain,
              preferredAdapter: ctx.preferredAdapter,
              prompt: ctx.prompt,
              result,
              scopedAdapterKey: ctx.scopedAdapterKey,
              self: ctx.self,
              startTime: ctx.startTime,
              usageTracker: ctx.usageTracker
            })
          };
        }

        // Not success but no exception — extract error info if present
        const resolvedErrMsg = ctx._extractResultErrorMessage(result);
        const errType = ctx._resolveResultErrorType(result.statusCode, resolvedErrMsg, result.errorType);
        // OPS-MAN-164:视觉→OCR 兜底成功时,视觉池 404 是次级噪音 → 人话化(门关/非兜底/非视觉池逐字节回退)。
        let _failStatus3202 = `${entry.adapter.getStatus().name} 失败: ${resolvedErrMsg}`;
        try {
          const _h = require('./visionPoolFailStatus').buildVisionPoolFailStatus({
            poolName: entry.adapter.getStatus().name,
            ocrRescued: ctx.options._ocrImageTextRead === true,
            env: process.env
          });
          if (_h) {
            _failStatus3202 = _h;
          }
        } catch {
          /* fail-soft → 原始诊断行 */
        }
        ctx.emitStatus(_failStatus3202);
        ctx.allAttempts.push({
          provider: entry.adapter.getStatus().name,
          adapterKey: entry.key,
          success: false,
          error: resolvedErrMsg,
          statusCode: result.statusCode,
          errorType: errType,
          // [T-056] 失败归因:实际发出的模型串(适配器自报的裸名优先,否则本轮路由串)。
          // api 条目无池 key 时也走这里,信封照样能点名模型(池/端点为空则只说模型)。
          model: result.model || ctx._currentAttemptModel,
          poolProvider: poolProvider || '',
          endpoint: ''
        });
        ctx._maybeBoostRetryBudgetForNetworkJitter(errType, resolvedErrMsg, result.statusCode, entry.key);
        await ctx._recordAdapterFailureWithAttachment(entry.key, errType, resolvedErrMsg, {
          stallFingerprint: result?.diagnostics?.stallFingerprint || result?.diagnostics?.progressEvidence?.stallFingerprint || ''
        });

        // A: reactive context-overflow auto-adjust (non-thrown failure path) —
        // shrink maxTokens in place and retry the same adapter once. The retry
        // skips the per-adapter loop budget (attempt--) but still counts
        // against the global attempt budget via reserveAttemptBudget, so it
        // remains bounded by retryBudgetState.maxTotalAttempts.
        if (errType === 'context_length' || result.statusCode === 413) {
          const overflowAdjust = ctx.tryContextOverflowAdjust(adapterOptions, resolvedErrMsg, attempt, maxLoopAttempts);
          // 实际探测：从错误消息中缓存真实上下文窗口
          if (overflowAdjust.tokenInfo?.limitTokens > 0) {
            ctx._cacheProbedContextWindow(String(adapterOptions.model || '').trim(), overflowAdjust.tokenInfo.limitTokens);
          }
          if (overflowAdjust.adjusted) {
            attempt--; // guarded by contextOverflowAdjusted (max 1 per request)
            continue;
          }
          if (overflowAdjust.tokenInfo) {
            // No usable window — attach parsed token info for upstream compaction.
            result.diagnostics = {
              ...(result.diagnostics || {}),
              contextOverflowTokens: overflowAdjust.tokenInfo
            };
          }
        }

        // Account-pool credential rotation: classify and route to ban or cooldown
        if (errType === 'auth' || errType === 'auth_permanent' || [401, 403].includes(result.statusCode) || /suspended|banned|locked/i.test(resolvedErrMsg)) {
          await ctx.self._handleAccountPoolAuthError(entry.key, errType, resolvedErrMsg, ctx.emitStatus);
        }
        if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
          ctx.failedPreferredReason = resolvedErrMsg || 'preferred adapter failed';
        }
        if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
          if (ctx._maybeRelaxStrictPreferredOnFailure(entry.key, errType, resolvedErrMsg)) {
            continue;
          }
          return {
            __cascadeReturn: true,
            value: ctx.finishResult({
              success: false,
              content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, resolvedErrMsg || 'unknown error', errType, ctx.options.model), ctx.allAttempts, 6),
              provider: 'none',
              adapter: 'none',
              preferredAdapter: ctx.preferredAdapter,
              actualAdapter: ctx.firstTriedAdapter,
              fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
              attempts: ctx.allAttempts,
              errorType: errType,
              diagnostics: result.diagnostics || null
            }, {
              error: ctx.failedPreferredReason || resolvedErrMsg || 'preferred adapter failed'
            })
          };
        }

        // Retry non-throwing transient failures as well.
        if (attempt < maxAdapterAttempts - 1 && ctx._isRetryableResultErrorType(errType)) {
          _applyRateLimitAdapterBoost(ctx._maybeBoostRetryBudgetForRateLimit(errType, resolvedErrMsg, result.statusCode, entry.key));
          const baseDelay = ctx._rateLimitBackoffMs(errType, attempt, errType === 'rate_limit' ? 3000 : 1200);
          const jitter = Math.random() * baseDelay * 0.5;
          const budgetExceeded = await ctx.waitWithRetryDelayBudget(baseDelay + jitter);
          if (budgetExceeded) {
            return {
              __cascadeReturn: true,
              value: budgetExceeded
            };
          }
          continue;
        }

        // Notify caller about fallback (don't silently switch)
        if (!(ctx.externalAbortSignal && ctx.externalAbortSignal.aborted) && ctx.options.onFallback) {
          const nextEntry = ctx.orderedAdapters.find(a => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay'));
          ctx.emitStatus(`切换通道: ${entry.adapter.getStatus().name}${nextEntry ? ` → ${nextEntry.adapter.getStatus().name}` : ''}`);
          try {
            ctx.options.onFallback({
              failedAdapter: entry.adapter.getStatus().name,
              failedError: resolvedErrMsg,
              failedErrorType: errType,
              failedStatusCode: result.statusCode,
              nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null
            });
          } catch (fallbackErr) {
            ctx.emitStatus(`Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`);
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
            ctx._forwardedVisibleTextLen = 0;
            continue;
          }
          break;
        }
        if (ctx.gatewayAbort.signal.aborted) {
          const abortReason = ctx.normalizeAbortReason(ctx.gatewayAbort.signal.reason || ctx.getAbortReason());
          if (/gateway idle timeout/i.test(abortReason)) {
            return {
              __cascadeReturn: true,
              value: ctx.finishResult({
                success: false,
                content: `请求超时: 网关链路空闲保护触发（${abortReason}）`,
                provider: 'none',
                adapter: 'none',
                attempts: ctx.allAttempts,
                errorType: 'timeout'
              }, {
                error: abortReason
              })
            };
          }
          return {
            __cascadeReturn: true,
            value: ctx.finishResult(ctx.buildCancelledResult(abortReason), {
              error: `Cancelled: ${abortReason}`
            })
          };
        }
        const status = err.status || err.statusCode || err.response?.status;
        const errorType = ctx.classifyError(status, err.message);
        ctx.emitStatus(`${entry.adapter.getStatus().name} 错误: ${err.message || '未知错误'}`);
        ctx.allAttempts.push({
          provider: entry.adapter.getStatus().name,
          adapterKey: entry.key,
          success: false,
          error: err.message,
          statusCode: status,
          errorType
        });
        ctx._maybeBoostRetryBudgetForNetworkJitter(errorType, err.message, status, entry.key);
        await ctx._recordAdapterFailureWithAttachment(entry.key, errorType, err.message || 'unknown', {
          stallFingerprint: err?.codexProgressFingerprint || err?.codexProgressEvidence?.stallFingerprint || ''
        });

        // A: reactive context-overflow auto-adjust (KHY_CONTEXT_OVERFLOW_AUTO_ADJUST)
        // — shrink maxTokens in place and retry the same adapter once. The retry
        // skips the per-adapter loop budget (attempt--) but still counts
        // against the global attempt budget via reserveAttemptBudget, so it
        // remains bounded by retryBudgetState.maxTotalAttempts.
        if (errorType === 'context_length' || status === 413) {
          const overflowAdjust = ctx.tryContextOverflowAdjust(adapterOptions, err.message, attempt, maxLoopAttempts);
          // 实际探测：从错误消息中缓存真实上下文窗口
          if (overflowAdjust.tokenInfo?.limitTokens > 0) {
            ctx._cacheProbedContextWindow(String(adapterOptions.model || '').trim(), overflowAdjust.tokenInfo.limitTokens);
          }
          if (overflowAdjust.adjusted) {
            attempt--; // guarded by contextOverflowAdjusted (max 1 per request)
            continue;
          }
          if (overflowAdjust.tokenInfo) {
            // No usable window — attach parsed token info for upstream compaction.
            err.diagnostics = {
              ...(err.diagnostics || {}),
              contextOverflowTokens: overflowAdjust.tokenInfo
            };
          }
        }

        // C: auto credential refresh — try the adapter's optional
        // refreshCredential() before account-pool ban/cooldown; success retries
        // the same adapter once (consumes the regular attempt budget).
        if (errorType === 'auth' || [401, 403].includes(status)) {
          const credentialRefreshedOk = await ctx.tryCredentialRefresh(entry, entry.adapter.getStatus().name);
          if (credentialRefreshedOk) {
            continue;
          }
        }

        // Account-pool credential rotation on thrown auth errors (cooldown vs ban)
        if (errorType === 'auth' || errorType === 'auth_permanent' || [401, 403].includes(status) || /suspended|banned|locked/i.test(err.message)) {
          await ctx.self._handleAccountPoolAuthError(entry.key, errorType, err.message, ctx.emitStatus);
        }
        if (ctx.preferredAdapter && entry.key === ctx.preferredAdapter && !ctx.failedPreferredReason) {
          ctx.failedPreferredReason = err.message || 'preferred adapter failed';
        }
        if (ctx.strictPreferredOnly && entry.key === ctx.preferredAdapter) {
          if (ctx._maybeRelaxStrictPreferredOnFailure(entry.key, errorType, err.message)) {
            continue;
          }
          return {
            __cascadeReturn: true,
            value: ctx.finishResult({
              success: false,
              content: ctx._prependFailureReason(ctx.buildPreferredAdapterRecoveryHint(ctx.preferredAdapter, err.message, errorType, ctx.options.model), ctx.allAttempts, 6),
              provider: 'none',
              adapter: 'none',
              preferredAdapter: ctx.preferredAdapter,
              actualAdapter: ctx.firstTriedAdapter,
              fallbackReason: ctx.failedPreferredReason || `preferred adapter ${ctx.preferredAdapter} failed`,
              attempts: ctx.allAttempts,
              errorType,
              diagnostics: err?.diagnostics || null
            }, {
              error: ctx.failedPreferredReason || err.message || 'preferred adapter failed'
            })
          };
        }

        // B: background fast-fail (KHY_BG_FAST_FAIL) — explicitly tagged
        // background requests skip same-adapter retries on overloaded/rate_limit
        // and cascade straight to the next adapter (fall through to break below).
        const _bgSkipRetry = ctx.bgFastFailEnabled && (errorType === 'overloaded' || errorType === 'rate_limit');
        if (_bgSkipRetry) {
          ctx.emitStatus('后台请求遇过载: 快速失败并切换通道（不重试）');
        }

        // 已输出不重试（对标 mcode「已开始输出可见内容则本轮直接失败不重试」）。
        // 门 KHY_GATEWAY_NO_RETRY_AFTER_OUTPUT 默认 off → 恒 skipRetry:false，
        // 下方重试口径与今日逐字节一致。门开 + 本 attempt 已吐可见文本 → 跳过
        // 同适配器重试（重试一个流到一半的 attempt 只会让用户看到两份互相矛盾的开头），
        // 直接走 break 去下一个适配器。
        const _noRetryAfterOutput = ctx._shouldFailWithoutRetry({
          sawVisibleOutput: attemptSawVisibleOutput,
          errorType,
          err,
          env: process.env
        });
        if (_noRetryAfterOutput.skipRetry) {
          ctx.emitStatus(_noRetryAfterOutput.reason);
        }

        // Auto-retry transient thrown errors within configured budget.
        if (!_bgSkipRetry && !_noRetryAfterOutput.skipRetry && attempt < maxAdapterAttempts - 1 && ctx.isRetryableError(err)) {
          _applyRateLimitAdapterBoost(ctx._maybeBoostRetryBudgetForRateLimit(errorType, err.message, status, entry.key));
          // Respect server Retry-After header if present
          const serverDelay = ctx.parseRetryAfter(err);
          const baseDelay = serverDelay || ctx._rateLimitBackoffMs(errorType, attempt, errorType === 'rate_limit' ? 3000 : 1500);
          const jitter = Math.random() * baseDelay * 0.5;
          const budgetExceeded = await ctx.waitWithRetryDelayBudget(baseDelay + jitter);
          if (budgetExceeded) {
            return {
              __cascadeReturn: true,
              value: budgetExceeded
            };
          }
          continue; // retry same adapter
        }

        // Notify caller about fallback (don't silently switch)
        if (!(ctx.externalAbortSignal && ctx.externalAbortSignal.aborted) && ctx.options.onFallback) {
          const nextEntry = ctx.orderedAdapters.find(a => a.key !== entry.key && a.enabled && (a.available || a.key === 'relay'));
          ctx.emitStatus(`切换通道: ${entry.adapter.getStatus().name}${nextEntry ? ` → ${nextEntry.adapter.getStatus().name}` : ''}`);
          try {
            ctx.options.onFallback({
              failedAdapter: entry.adapter.getStatus().name,
              failedError: err.message,
              failedErrorType: errorType,
              failedStatusCode: status,
              nextAdapter: nextEntry ? nextEntry.adapter.getStatus().name : null
            });
          } catch (fallbackErr) {
            ctx.emitStatus(`Fallback callback warning: ${fallbackErr.message || 'onFallback failed'}`);
          }
        }
        break; // non-retryable or already retried, move to next adapter
      }
    }
  }
  return {
    __cascadeReturn: false
  };
}

module.exports = { runAdapterCascade };
