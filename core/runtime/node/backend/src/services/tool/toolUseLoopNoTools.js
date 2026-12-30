"use strict";
async function runNoToolsPath(ctx) {
  if (ctx._loopFsm) {
    ctx._loopFsm.fire('no_tools', {
      iteration: ctx.iteration
    });
  }
  const _evaluateTaskClosure = () => {
    let signature = null;
    try {
      signature = ctx._responseDebounce.refusalSignature(ctx.strippedReply);
    } catch {
      /* signature unavailable: no repeat lock */
    }
    return ctx._taskClosureGate.evaluate({
      reply: ctx.strippedReply,
      executionPlan: ctx.executionPlan,
      toolCallLog: ctx.toolCallLog,
      totalToolCalls: ctx.totalToolCalls,
      actionTask: ctx.actionTask,
      uphInfoRequestActive: ctx._uphInfoRequestActive,
      circuitBrokenHandled: ctx._circuitBrokenHandled,
      softRedriveSuppressed: ctx._softRedriveSuppressed,
      // No-work replies must reach the shared arbiter even when the
      // selected harness profile disables discretionary nudges.
      nudges: ctx._harnessProfile.nudges || ctx._noWorkNoConclusion,
      echo: ctx._answerEchoFinalizing,
      signature,
      taskDescription: ctx.sanitizedUser || ctx.userMessage
    });
  };
  if (ctx._answerEchoFinalizing) {
    const _echoVerdict = _evaluateTaskClosure();
    if (_echoVerdict.action === 'close_partial') {
      ctx._taskClosurePartialNote = _echoVerdict.note || '';
      ctx._loopBreadcrumb('task-closure', {
        iteration: ctx.iteration,
        action: 'close_partial',
        reason: _echoVerdict.reason
      });
    }
  }
  if (!ctx._answerEchoFinalizing) {
    // 弱模型退化:单次 completion 里把整段答案逐字生成两遍(reply = A + A)。在此结论分支的
    // 源头折叠为一份,让下游全链(交付门 / finalText / terminalNotice / 返回 finalResponse /
    // 历史 / CLI 缓冲渲染)都只见去重后的单份。必须在 strip 之后、terminalNotice 追加之前折叠——
    // 一旦服务端把 terminalNotice 拼到 finalText 尾部,A+A 的对称就被破坏、折叠将失效。
    // 门 KHY_REPLY_DEDUP(default-on);关/非匹配 → 逐字节原样。fail-soft:异常回退未折叠文本。
    ctx.strippedReply = ctx._stripToolCalls(ctx._stripExecutionPlan(ctx.aiResult.reply));
    try {
      ctx.strippedReply = ctx._replyDedup.collapseDuplicatedReply(ctx.strippedReply, process.env);
    } catch {
      /* fail-soft */
    }
    ctx.placeholder = ctx._looksLikeProgressOnlyReply(ctx.strippedReply);

    // ── Length-truncation auto-continue (P0) ──────────────────────────────
    // stopReason 'length' means the model hit max_tokens mid-thought — the text
    // is NOT a finished answer, so it must never reach the concludeNow
    // short-circuit below (a long truncated "thinking" dump easily clears the
    // 400-char bar and would be finalized as success). The primary recovery
    // (maxTokensRecovery, earlier in the loop) may never have engaged (gate off
    // / preconditions unmet); this bounded fallback continues once more instead
    // of returning. Skipped when that recovery already tried and gave up
    // (_lengthRecoveryExhausted) — the honest disclosure at the final return
    // handles that case. Gate KHY_LENGTH_TRUNCATION_AUTO_CONTINUE (default-on).
    if (ctx.normalizedStopReason === 'length' && ctx._lengthAutoContinueEnabled && !ctx._lengthRecoveryExhausted && !ctx._repetitionHandled && !ctx.aiResult.errorType && ctx._lengthAutoContinueUsed < ctx._LENGTH_AUTO_CONTINUE_MAX) {
      ctx._lengthAutoContinueUsed++;
      ctx._loopBreadcrumb('length-truncation-auto-continue', {
        iteration: ctx.iteration,
        attempt: ctx._lengthAutoContinueUsed,
        max: ctx._LENGTH_AUTO_CONTINUE_MAX,
        replyChars: ctx.strippedReply.length
      });
      const _lengthBaseMessage = '[System] Your previous reply was cut off by the output token limit (finish_reason=length). Continue EXACTLY from where you stopped — do not repeat text you already produced and do not restart the answer.';

      // ── [DESIGN-ARCH-191] L2/L3 at the truncation continuation ──────────
      // The block above is BLIND: every truncation gets the same re-prompt.
      // Running out of tokens has two causes needing opposite responses, so
      // the judge runs here (aiResult is in scope) and both tiers are
      // additive — with either gate off this leaves _lengthBaseMessage intact.
      let _lengthMessage = _lengthBaseMessage;
      let _cotVerdict = null;
      if (ctx._cotArbiter && ctx._cotL2Cfg && ctx._cotL2Cfg.enabled) {
        try {
          _cotVerdict = ctx._cotArbiter.judgeTruncation({
            thinking: ctx.aiResult.thinking,
            reply: ctx.aiResult.reply,
            thinkingBlocks: ctx.aiResult.thinkingBlocks
          }, ctx._cotL2Cfg);
          // Hand the verdict to L1 through the signal it already reads. A
          // derailed trace must NOT get the budget step-up that plain
          // truncation earns (see cotArbiter.nextTier).
          if (_cotVerdict.verdict === 'derailed' && ctx._cotL1Cfg && ctx._cotL1Cfg.enabled) {
            for (let _i = ctx._cotL1History.length - 1; _i >= 0; _i--) {
              if (ctx._cotL1History[_i].stopReason === 'length') {
                ctx._cotL1History[_i].derailed = true;
                break;
              }
            }
          }
        } catch {
          _cotVerdict = null;
        }
      }
      if (ctx._cotArbiter && ctx._cotL3Cfg) {
        try {
          const _provider3 = ctx.effectiveChatOpts.provider || ctx.effectiveChatOpts.adapter || 'anthropic';
          const _built = ctx._cotArbiter.buildContinuation({
            base: _lengthBaseMessage,
            provider: _provider3,
            verdict: _cotVerdict,
            cfgL3: ctx._cotL3Cfg
          });
          _lengthMessage = _built.message;
          if (_built.applied) {
            ctx._loopBreadcrumb('cot-l3-nudge', {
              iteration: ctx.iteration,
              provider: _provider3,
              nudge: _built.nudge
            });
          }
        } catch {
          /* L3 is best-effort: fall back to the untouched base message */
        }
      }
      if (_cotVerdict) {
        ctx._loopBreadcrumb('cot-l2-truncation-verdict', {
          iteration: ctx.iteration,
          verdict: _cotVerdict.verdict,
          reason: _cotVerdict.reason
        });
      }
      ctx.currentMessage = _lengthMessage;
      ctx.lastActivityTime = Date.now();
      return {
        __loopControl: "continue"
      };
    }

    // Substantive-reply short-circuit: a long, non-placeholder answer is a
    // complete delivery on its own. Skip the soft "are you really done?"
    // delivery nudges (choiceResponse / earlyEndTurn / deliveryConclusion /
    // completeness-coverage) so the loop concludes in one place instead of
    // spending extra model turns — which left the TUI spinner showing
    // "思考中…" beneath an already-finished answer. The hard verification gate
    // (file edits, above) and the coding build-verify nudge are correctness
    // gates and are intentionally NOT bypassed here. Threshold is generous
    // (>= 400 non-whitespace chars) so short test/edge replies are unaffected.
    // Thinking/reasoning note: the 400-char bar intentionally measures
    // strippedReply only. Native thinking models carry reasoning in the
    // separate aiResult.thinkingBlocks channel (never merged into reply), so
    // the count here is already substantive prose. Some text-protocol local
    // models may inline <think> in reply, but stripping a possibly-unclosed
    // <think> heuristically is fragile (risks eating real prose) — keep the
    // byte-identical behavior; the length gate above already prevents a
    // truncated thinking dump from concluding via this shortcut.
    // Unfulfilled-intent guard: a reply that ENDS with a promise to act
    // ("让我访问这些页面…") is not a finished answer regardless of length — deny
    // the >=400-char short-circuit while the bounded nudge budget lasts.
    const _unfulfilledTail = ctx.endsWithUnfulfilledIntent(ctx.strippedReply);
    ctx.concludeNow = ctx._uphInfoRequestActive || ctx._circuitBrokenHandled ||
    // post-breaker tools-free turn: take its text as final, never re-nudge (绕圈子 guard)
    !ctx.placeholder && ctx.strippedReply.replace(/\s/g, '').length >= 400 && !(_unfulfilledTail && ctx._unfulfilledIntentNudges < ctx._UNFULFILLED_INTENT_NUDGE_MAX) && !ctx._noWorkNoConclusion;
    if (ctx.concludeNow) {
      ctx._loopBreadcrumb('conclude-now-shortcircuit', {
        iteration: ctx.iteration,
        replyChars: ctx.strippedReply.replace(/\s/g, '').length,
        totalToolCalls: ctx.totalToolCalls
      });
    }

    // ── Unfulfilled-intent nudge (fake-completion fix) ──────────────────
    // The reply ends with a promise ("让我访问…" / "Let me fetch…") but this
    // turn issued zero tool calls. Push the model to either actually issue
    // the tool call it promised, or give the final answer directly. Bounded
    // (max 2 per session) to prevent nudge loops; once the budget is spent
    // the loop concludes via the original logic, and the final-text honest
    // disclosure below tells the user what was promised but never executed.
    if (!ctx.concludeNow && !ctx._uphInfoRequestActive && !ctx._circuitBrokenHandled && _unfulfilledTail && ctx._unfulfilledIntentNudges < ctx._UNFULFILLED_INTENT_NUDGE_MAX) {
      ctx._unfulfilledIntentNudges++;
      ctx._loopBreadcrumb('nudge-continue', {
        iteration: ctx.iteration,
        nudge: 'unfulfilledIntent',
        round: ctx._unfulfilledIntentNudges,
        replyChars: ctx.strippedReply.length
      });
      if (ctx.onNoToolCall) {
        ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
          placeholder: ctx.placeholder,
          actionTask: ctx.actionTask,
          unfulfilledIntent: true,
          autoContinued: true
        });
      }
      ctx.currentMessage = '[SYSTEM] 你的回复以「让我…/我将…/Let me…」这类承诺语句结尾，但本轮没有发出任何工具调用——承诺不等于执行。请立即二选一：\n' + '1. 现在就发出相应的工具调用（如 WebFetch 抓取网页、WebSearch 检索等），真正完成你刚才所说的操作，拿到结果后再回答用户；\n' + '2. 如果其实不需要更多操作，就直接基于已有信息给出完整的最终答案。\n' + '禁止再以「让我…/我将…」等承诺语句结束回复。';
      return {
        __loopControl: "continue"
      };
    }

    // 软/目标交付门抑制判决(重复输出 Flavor A + 弱模型非流式路径):一个 substantive 答案本轮已实际
    // 交付给用户(流式 flush=_sawStreamedText,或非流式一次性打印=本轮零工具调用)时,7 个软「你真的
    // 做完了吗」交付门 **以及** goalStopGate 都不该再驱动一次完整生成——那正是屏幕出现多遍同一答案
    // 的直接成因。据此给那 7 个软门各加 `&& !_softRedriveSuppressed`,goalStopGate 的 redrive 分支同样加
    // 此抑制(见下文)。硬纠错门(errorCoverage 等)不在此抑制(由回声断路器兜底)。旧实现只看
    // _sawStreamedText,非流式适配器恒 false → 恒不抑制,故这里补传 delivered(流式或零工具调用
    // 即已交付)。门关(KHY_SUPPRESS_SOFT_REDRIVE)→ 恒 false → `&& true` → 逐字节回退。fail-soft。
    // Record this turn's delivered substantive answer for the cross-iteration echo
    // breaker even when NOTHING streamed. Non-streaming adapters print the final
    // answer once as finalResponse, so their answers never entered _streamedAnswerFps
    // (which is only pushed on a live stream flush above) — the breaker then had no
    // prior fingerprint to compare a re-driven duplicate against. toolCalls.length===0
    // here confirms this is a final answer (not a pre-tool preamble). Fail-soft.
    try {
      if (!ctx._sawStreamedText && ctx.toolCalls.length === 0 && ctx._answerEchoGuard.isEnabled(process.env) && ctx._answerEchoGuard.isSubstantive(ctx.aiResult.reply)) {
        const _delFp = ctx._answerEchoGuard.normalize(ctx.aiResult.reply);
        if (_delFp && !ctx._streamedAnswerFps.includes(_delFp)) {
          ctx._streamedAnswerFps.push(_delFp);
        }
      }
    } catch {
      /* fail-soft: echo bookkeeping never blocks delivery */
    }

    // 短停自动续写(默认关·截断缓解):弱模型在自然 stop(非 length)处中途断句早停时,可选地追加
    // 一次「接着上文继续把话说完」。与 maxTokensRecovery(管 length 真截断)stopReason 互斥;续写产
    // 新文本、不触发回声断路。单次封顶(_shortStopContinuationUsed)。门关 → 整段跳过,忠实渲染早停。
    if (!ctx.concludeNow && !ctx._shortStopContinuationUsed) {
      try {
        if (ctx._shortStopContinuation.shouldContinue({
          reply: ctx.strippedReply,
          stopReason: ctx.aiResult.stopReason,
          alreadyUsed: ctx._shortStopContinuationUsed
        }, process.env)) {
          ctx._shortStopContinuationUsed = true;
          ctx.currentMessage = ctx._shortStopContinuation.buildContinuationMessage();
          return {
            __loopControl: "continue"
          };
        }
      } catch {
        /* fail-soft:续写缓解绝不反噬主循环 */
      }
    }

    // ── 智能体纪律兜底:「说了却没做就收场」跟进回核 ([修复智能体纪律]) ──────
    // 本会话直接证据:khy 读对了文件、定位对了行号,却幻觉「你的指令被截断了」拒绝编辑,
    // 做一半编个理由收场。既有守卫(toolLoopDetector 机械重复 / roundAdvanceAssessor 逐轮观测 /
    // resultGuard 收尾静默截断)都照不到这类**零工具调用的中途放弃**。这里在收尾分支最顶端一次性
    // 回核:动作任务 + 本轮零工具调用 + 非实质交付时,若回复命中「虚构阻碍」或「空头承诺」,强制
    // 再推一轮要它真的发起工具调用(或用具体工具证据证明阻碍真实)。**刻意不看 _harnessProfile.nudges**
    // ——最弱档 nudges 恰为 false,而正是它最需要这条纪律(对标自驱收尾保障「本守卫不看模型档」)。
    // 一次性 + fail-soft + 门控 byte-revert。放在 errorCoverage 之前(最根本:先确保它真动了手)。
    if (ctx._followThroughEnabled && !ctx._followThroughNudgeUsed && ctx.actionTask) {
      let _ft = null;
      try {
        _ft = ctx.assessFollowThrough({
          reply: ctx.strippedReply,
          toolCallCount: ctx.toolCalls.length,
          // === 0 in this branch
          isActionTask: ctx.actionTask,
          substantiveDelivery: ctx.concludeNow
        }, process.env);
      } catch {
        /* fail-soft:回核出错绝不阻断交付 */
      }
      if (_ft && _ft.shouldNudge) {
        ctx._followThroughNudgeUsed = true;
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'followThrough',
          pattern: _ft.pattern
        });
        const _ftMsg = ctx.buildFollowThroughNudge(_ft.pattern);
        if (_ftMsg) {
          ctx.currentMessage = _ftMsg;
          return {
            __loopControl: "continue"
          };
        }
      }
    }

    // ── 先枚举再修复:错误覆盖回核(确定性兜底)──────────────────────
    // 模型自认完工。用收尾前抽好的错误信号回核:日志里点名的每条错误,有没有哪条
    // 在最终回复(及已落地修改文件名 / 工具入参)里**完全没被提及**。有 → 一次性
    // 精确点名补全提示,让模型补漏修(对应「防遗漏」的代码兜底)。零假阳性:只对带
    // 锚点的强信号回核。一次性 + fail-soft。放在意图回核之前(二者正交、各自一次性)。
    if (ctx._errorEnumEnabled && ctx._harnessProfile.nudges && !ctx._errorCoverageNudgeUsed && ctx._errorSignals.length) {
      let _ecov = null;
      try {
        const _extraCovered = [[...ctx._allModifiedFiles].join(' '), ctx.toolCallLog.map(t => {
          try {
            return `${t.tool || t.name || ''} ${JSON.stringify(t.params || {})}`;
          } catch {
            return String(t.tool || t.name || '');
          }
        }).join(' ')].join(' ').slice(0, 4000);
        _ecov = ctx.assessErrorCoverage({
          reply: ctx.strippedReply,
          signals: ctx._errorSignals,
          extraCoveredText: _extraCovered
        });
      } catch {
        /* fail-soft：回核出错绝不阻断交付 */
      }
      if (_ecov && _ecov.shouldNudge) {
        ctx._errorCoverageNudgeUsed = true;
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'errorCoverage',
          missing: _ecov.missing.length,
          checked: _ecov.checked
        });
        const _ecMsg = ctx.buildErrorCoverageNudge(_ecov.missing);
        if (_ecMsg) {
          ctx.currentMessage = _ecMsg;
          return {
            __loopControl: "continue"
          };
        }
      }
    }

    // ── 意图接住回核（[答得没接住意图]）─────────────────────────────
    // 模型自认完工（本轮无新工具调用）。用收尾前抽好的高精度锚点回核：用户逐字
    // 点名的诉求里有没有哪个在最终回复（及已落地的修改文件名 / 工具入参）里
    // **完全没被提及**。有 → 一次性精确点名补全提示，让模型补缺口（而非笼统
    // 「再检查一遍」）。放在收尾分支顶端、不挂 concludeNow / totalToolCalls 门：
    // 长回答与纯文本回答恰是既有粗粒度覆盖守卫照不到的盲区。一次性 + 零假阳性
    // 锚点 → 不唠叨。fail-soft：回核出错绝不阻断交付。
    // 硬纠错门（与 errorCoverage 同源）：刻意不加 `&& !_softRedriveSuppressed`——
    // shouldSuppressSoftRedrive 对「已交付的实质正文回答」为真，而这类回答正是本回核
    // 的目标；若在此抑制则功能对其设计对象静默失效。防重复由 _intentCoverageNudgeUsed
    // 一次性 + 目标门 + 指纹熔断兜底。
    if (ctx._intentCoverageEnabled && ctx._harnessProfile.nudges && !ctx._intentCoverageNudgeUsed) {
      let _cov = null;
      try {
        const _extraCovered = [[...ctx._allModifiedFiles].join(' '), ctx.toolCallLog.map(t => {
          try {
            return `${t.tool || t.name || ''} ${JSON.stringify(t.params || {})}`;
          } catch {
            return String(t.tool || t.name || '');
          }
        }).join(' ')].join(' ').slice(0, 4000);
        _cov = ctx.assessIntentCoverage({
          reply: ctx.strippedReply,
          rawMessage: ctx.originalUserMessage,
          anchors: ctx._intentFrame.detailAnchors,
          tailDetails: ctx._intentFrame.tailDetails,
          extraCoveredText: _extraCovered,
          pathRedosGuard: ctx._intentPathRedosGuard
        });
      } catch {
        /* fail-soft：回核出错绝不阻断交付 */
      }
      if (_cov && _cov.shouldNudge) {
        ctx._intentCoverageNudgeUsed = true;
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'intentCoverage',
          missing: _cov.missing.length,
          checked: _cov.checked
        });
        const _icMsg = ctx.buildIntentCoverageNudge(_cov.missing);
        if (_icMsg) {
          ctx.currentMessage = _icMsg;
          return {
            __loopControl: "continue"
          };
        }
      }
    }

    // ── A1 主动协助：无工具长回答缺总结 → 主动补一轮 [被动响应→主动协助+被动兜底] ──
    // 痛点：concludeNow 对 >= 400 字的无工具回答短路了所有收尾 nudge，而既有 closure/
    // summary 守卫又全 gated 在 totalToolCalls>0，于是「长篇但没收尾结论」的纯文本回答
    // 被原样交付。这里在定稿前主动检测：缺结论就推一轮（禁用工具）让模型补一句总结。
    // 一次性（_summaryAssistUsed<=1）；补不出再由下方 finalText 处服务端兜底。
    if (ctx.totalToolCalls === 0 && ctx._summaryAssistUsed < 1 && !ctx._forceNoToolsNext && !ctx._softRedriveSuppressed) {
      let _summaryVerdict = null;
      try {
        _summaryVerdict = ctx._activeAssist.classifySummary({
          text: ctx.strippedReply,
          hadToolCalls: false,
          isInfoRequest: ctx._uphInfoRequestActive,
          alreadyAssisted: ctx._summaryAssistUsed > 0
        });
      } catch {
        /* fail-soft：判定出错绝不阻断交付 */
      }
      if (_summaryVerdict && _summaryVerdict.assist) {
        ctx._summaryAssistUsed += 1;
        ctx._forceNoToolsNext = true; // 复用 forced-summary 管线：下一轮禁用工具，只要收尾
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'summaryAssist',
          replyChars: ctx.strippedReply.replace(/\s/g, '').length
        });
        if (ctx.onNoToolCall) {
          ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
            summaryAssist: true,
            autoContinued: true
          });
        }
        ctx.currentMessage = ctx._activeAssist.buildSummaryDirective();
        return {
          __loopControl: "continue"
        };
      }
    }

    // ── 自驱收尾保障 ([DESIGN-ARCH-050]，与模型档无关) ───────────────
    // 用户痛点：不用提示词推它，有时它就不出结果。根因——既有「你没真正交付」类 nudge 全挂在
    // _harnessProfile.nudges 后面，强模型档默认关闭；于是模型回一句进度前言就收尾，把过程当结果。
    // 本守卫不看模型档：确实干了活（totalToolCalls>0）却只回进度/空壳时，强制再推一轮要最终结果。
    // 一次性，且让位给 concludeNow（实质长回复不打扰）。
    // ── 工具原文回贴检测（「只有过程没有总结」根因之一）──────────────────
    // 模型把工具结果（如 dir 目录清单）原样回贴当「结果」，既没归纳也没结论 →
    // 对用户等同「没总结」。echo 是强信号，独立于 concludeNow 的「长回复即收尾」
    // 短路（一段原样回贴的清单可能超过 400 字符，但它不是实质总结），但仍尊重
    // info-request / 断路器收尾这两条 concludeNow 子条件。
    const _echoesToolOutput = ctx.totalToolCalls > 0 && (ctx._looksLikeToolOutputEcho(ctx.strippedReply, ctx.toolCallLog) || ctx._replyIsUnsynthesizedListing(ctx.strippedReply));
    // 有界计数（KHY_CLOSURE_GUARD_MAX，默认 2）+ 同回复签名死循环 break：工具执行后模型
    // 连续只回过渡语（如「补到 5 条，继续往下整理。」）时持续再推，旧一次性守卫用尽
    // 即失守、回合带着半截回复直接结束；同一句过渡语原样重复则停止再推交还用户。
    const _closureMax = ctx._envIntOr(process.env.KHY_CLOSURE_GUARD_MAX, 2);
    const _closureEligible = ctx._closureGuardCount < _closureMax && ctx.totalToolCalls > 0 && ctx._capMatrix.isEnabledAt(ctx.CAP_SEAMS.EMPTY_TOOLCALLS, 'deliverableClosure', ctx._capCtx()) && !ctx._uphInfoRequestActive && !ctx._circuitBrokenHandled && !ctx._softRedriveSuppressed && (!ctx.concludeNow || _echoesToolOutput);
    if (_closureEligible) {
      try {
        const _closureSig = ctx._responseDebounce.refusalSignature(ctx.strippedReply);
        const _closureSameAsLast = ctx._lastClosureSig !== null && _closureSig && _closureSig === ctx._lastClosureSig;
        const projectCoherence = require('../projectCoherence');
        const closure = _closureSameAsLast ? {
          shouldForce: false
        } : projectCoherence.evaluateClosure({
          reply: ctx.strippedReply,
          pendingToolCalls: 0,
          totalToolCalls: ctx.totalToolCalls,
          used: false,
          // 有界计数已在 _closureEligible 把关，叶子内不再一次性拦截
          echoOfToolOutput: _echoesToolOutput,
          userMessage: ctx.sanitizedUser || ctx.userMessage
        });
        if (closure.shouldForce) {
          ctx._closureGuardCount += 1;
          ctx._lastClosureSig = _closureSig || ctx._lastClosureSig;
          // 数据已在手里、只是没归纳——下一轮必须直接写总结，禁止再跑工具回贴。
          ctx._forceNoToolsNext = true;
          ctx._loopBreadcrumb('nudge-continue', {
            iteration: ctx.iteration,
            nudge: _echoesToolOutput ? 'summaryEcho' : 'deliverableClosure',
            round: ctx._closureGuardCount,
            replyChars: ctx.strippedReply.length
          });
          if (ctx.onNoToolCall) {
            ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
              placeholder: ctx.placeholder,
              actionTask: ctx.actionTask,
              deliverableClosure: true,
              autoContinued: true
            });
          }
          ctx.currentMessage = closure.message;
          return {
            __loopControl: "continue"
          };
        }
      } catch {
        /* closure guard best-effort — never block delivery on its own errors */
      }
    }

    // ── 自驱启动/续作保障 ([DESIGN-ARCH-050] 镜像，与模型档无关，有界+死循环 break) ──
    // 用户原话痛点：「也不要总是半截话我推了动一下否则直接不动」。模型回一句计划前言
    // （"我先看看桌面有什么…" / "…让我用图像识别查看内容"）却没调任何工具就收尾，用户被迫反复手敲「继续」。
    // 旧实现两处不足：① 一次性（_kickoffGuardUsed），触发一次后再卡壳就彻底沉默；
    // ② 仅在 totalToolCalls===0 触发——「干了一半又回前言」的续作缺口无人兜底（closure 守卫也一次性，用尽即失守）。
    // 现改为**有界计数**（KHY_SELF_KICKOFF_MAX，默认 3）+ **同前言签名死循环 break**：
    // 既能在「没开始」和「干了一半又卡」两处持续自驱，又绝不对同一句前言无限重推（防燃 Token）。
    const _kickoffMax = ctx._envIntOr(process.env.KHY_SELF_KICKOFF_MAX, 3);
    if (!ctx.concludeNow && ctx._kickoffGuardCount < _kickoffMax && ctx.placeholder && ctx.actionTask && !ctx._uphInfoRequestActive && !ctx._looksLikeChoiceResponse(ctx.strippedReply) && !ctx._looksLikeCannedRefusal(ctx.strippedReply) && ctx._capMatrix.isEnabledAt(ctx.CAP_SEAMS.EMPTY_TOOLCALLS, 'selfKickoff', ctx._capCtx())) {
      const _kickoffSig = ctx._responseDebounce.refusalSignature(ctx.strippedReply);
      // 同一句前言原样重复 → 模型真卡死在这句话上，停止自推、交还用户，避免无意义死循环。
      const _sameAsLast = ctx._lastKickoffSig !== null && _kickoffSig && _kickoffSig === ctx._lastKickoffSig;
      if (!_sameAsLast) {
        try {
          const projectCoherence = require('../projectCoherence');
          const kickoff = projectCoherence.evaluateKickoff({
            reply: ctx.strippedReply,
            pendingToolCalls: 0,
            totalToolCalls: ctx.totalToolCalls,
            allowAfterWork: true,
            // 「干了一半又回前言」也续推（用户「不要半截话」诉求），closure 用尽后由此兜底
            userMessage: ctx.sanitizedUser || ctx.userMessage
          });
          if (kickoff.shouldForce) {
            ctx._kickoffGuardCount += 1;
            ctx._lastKickoffSig = _kickoffSig || ctx._lastKickoffSig;
            ctx._loopBreadcrumb('nudge-continue', {
              iteration: ctx.iteration,
              nudge: 'selfKickoff',
              round: ctx._kickoffGuardCount,
              replyChars: ctx.strippedReply.length
            });
            if (ctx.onNoToolCall) {
              ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
                placeholder: ctx.placeholder,
                actionTask: ctx.actionTask,
                kickoff: true,
                autoContinued: true
              });
            }
            ctx.currentMessage = kickoff.message;
            return {
              __loopControl: "continue"
            };
          }
        } catch {
          /* kickoff guard best-effort — never block delivery on its own errors */
        }
      }
    }

    // Shared closure arbitration keeps its original natural-path position;
    // echo uses the same gate above but can never redrive.
    const _tcVerdict = _evaluateTaskClosure();
    if (_tcVerdict.action === 'redrive') {
      ctx._loopBreadcrumb('nudge-continue', {
        iteration: ctx.iteration,
        nudge: 'taskClosureRedrive',
        reason: _tcVerdict.reason,
        round: _tcVerdict.redrives
      });
      if (ctx.onNoToolCall) {
        ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
          taskClosureRedrive: true,
          autoContinued: true
        });
      }
      ctx.currentMessage = _tcVerdict.message;
      return {
        __loopControl: "continue"
      };
    }
    if (_tcVerdict.action === 'close_partial') {
      ctx._taskClosurePartialNote = _tcVerdict.note || '';
      ctx._loopBreadcrumb('task-closure', {
        iteration: ctx.iteration,
        action: 'close_partial',
        reason: _tcVerdict.reason
      });
    }

    // Nudge 1: 模型列选项而非执行 (一次性)
    if (ctx._harnessProfile.nudges && !ctx.concludeNow && !ctx.noToolNudgeUsed && ctx._looksLikeChoiceResponse(ctx.strippedReply) && ctx.actionTask && !ctx._softRedriveSuppressed) {
      ctx.noToolNudgeUsed = true;
      ctx._loopBreadcrumb('nudge-continue', {
        iteration: ctx.iteration,
        nudge: 'choiceResponse',
        replyChars: ctx.strippedReply.length
      });
      if (ctx.onNoToolCall) {
        ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
          placeholder: false,
          actionTask: ctx.actionTask,
          choiceResponse: true,
          autoContinued: true
        });
      }
      ctx.currentMessage = ctx._buildChoiceResponseNudge(ctx.userMessage);
      return {
        __loopControl: "continue"
      };
    }

    // Nudge 2: 回复过短且无结论 + 用户请求需要行动 (一次性)
    // 仅在"未执行任何工具"时挑战过短回复——若工具已执行，交付完整性由下方
    // (!placeholder && totalToolCalls > 0) 块处理，简短的收尾确认应被接受。
    if (ctx._harnessProfile.nudges && !ctx.concludeNow && !ctx.noToolNudgeUsed && ctx.actionTask && ctx.totalToolCalls === 0 && !ctx._softRedriveSuppressed) {
      const replyClean = ctx.strippedReply.replace(/\s/g, '');
      const hasConclusion = ctx._looksConcluded(ctx.strippedReply);
      // 200 字门槛只为「别打扰实质回答」；零工具回合没有实质回答可打扰，
      // 故 _noWorkNoConclusion 时不受该门槛限制（否则长道歉既短路 concludeNow
      // 又通不过本 nudge，两处一起放过它）。
      if ((replyClean.length < 200 || ctx._noWorkNoConclusion) && !hasConclusion) {
        ctx.noToolNudgeUsed = true;
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'earlyEndTurn',
          replyChars: replyClean.length
        });
        if (ctx.onNoToolCall) {
          ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
            placeholder: ctx.placeholder,
            actionTask: ctx.actionTask,
            earlyEndTurnChallenge: true,
            autoContinued: true
          });
        }
        ctx.currentMessage = '[SYSTEM: Your reply is too short and may not have completed the task. Check the original request — if there are remaining steps, call tools now; if truly done, give a complete result summary.]\n\nOriginal request: ' + (ctx.sanitizedUser || ctx.userMessage);
        return {
          __loopControl: "continue"
        };
      }
    }

    // Nudge 3: 工具失败后模型短回复放弃，既不换方法也不解释失败 (一次性)
    // 问题 #4/#5: 一种方法失败后既不总结失败原因、也不尝试其他方法。
    // 触发条件——本轮有失败的工具调用、模型本轮未再调工具、回复又短且未承认失败。
    // 推一次系统消息，要求它要么换方法重试、要么明确告知用户失败原因+已尝试的方法。
    if (ctx._harnessProfile.nudges && !ctx.concludeNow && !ctx._failureRecoveryNudgeUsed) {
      // 同 P7 口径:经 toolCallTally 认失败(result.success === false 也算),
      // 旧式只看 entry.success 漏掉绝大多数落点 → 失败恢复 nudge 永不触发。
      const _failedCalls = require('./loop/toolCallTally').tallyToolCallLog(ctx.toolCallLog).failed;
      if (_failedCalls.length > 0) {
        const _replyClean = ctx.strippedReply.replace(/\s/g, '');
        const _acknowledgesFailure = /(失败|无法|未能|错误|不存在|没找到|没有.*权限|not found|enoent|failed|error|cannot|unable|permission|denied)/i.test(ctx.strippedReply);
        if (_replyClean.length < 200 && !_acknowledgesFailure) {
          ctx._failureRecoveryNudgeUsed = true;
          const _lastFail = _failedCalls[_failedCalls.length - 1];
          const _failTool = _lastFail.tool || _lastFail.name || 'unknown';
          const _failReason = String(_lastFail.error || _lastFail.output || '未知错误').slice(0, 200);
          ctx._loopBreadcrumb('nudge-continue', {
            iteration: ctx.iteration,
            nudge: 'failureRecovery',
            failedCount: _failedCalls.length
          });
          if (ctx.onNoToolCall) {
            ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
              placeholder: ctx.placeholder,
              actionTask: ctx.actionTask,
              failureRecovery: true,
              autoContinued: true
            });
          }
          ctx.currentMessage = `[SYSTEM] 上一步操作失败：\`${_failTool}\` — ${_failReason}\n` + `不要就此停止。请按顺序选择：\n` + `1. 先简要说明这次失败的原因（是什么导致的）；\n` + `2. 然后尝试用其他方法/工具达成同一目标（换命令、换路径、换检索方式、拆小步骤等）；\n` + `3. 只有在确实尝试过且无法完成时，才明确告诉用户失败原因和你已尝试过的方法，并给出可行建议。`;
          return {
            __loopControl: "continue"
          };
        }
      }
    }

    // Nudge 4: 伪成功拒绝 (一次性) — 问题 #3 根因。
    // 模型本轮已通过工具**成功取回**了实质内容（如 WebSearch/WebFetch 抓到新闻），
    // 却回了一句套话拒绝（「我无法给到相关内容」）。这是自相矛盾：数据已在手里。
    // 推一次系统消息，命令它基于已取回的真实结果直接作答，不得拒绝。
    // 仅当「有成功且带数据的工具调用」且「回复是套话拒绝」时触发，避免误伤诚实失败叙述。
    if (ctx._harnessProfile.nudges && !ctx._pseudoRefusalNudgeUsed && ctx._looksLikeCannedRefusal(ctx.strippedReply)) {
      const _succeededWithData = ctx.toolCallLog.some(t => {
        if (!t || t.success !== true) {
          return false;
        }
        const out = t.output != null ? t.output : t.content != null ? t.content : t.result;
        const s = typeof out === 'string' ? out : out != null ? (() => {
          try {
            return JSON.stringify(out);
          } catch {
            return String(out);
          }
        })() : '';
        return s && s.replace(/\s/g, '').length >= 20;
      });
      if (_succeededWithData) {
        ctx._pseudoRefusalNudgeUsed = true;
        // 抗拼接：丢弃这句已流出的套话拒绝废稿，重试的真实回答将替换而非追加其后。
        ctx._emitStreamReset('pseudo-refusal-retry');
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'pseudoRefusal',
          replyChars: ctx.strippedReply.length
        });
        if (ctx.onNoToolCall) {
          ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
            placeholder: ctx.placeholder,
            actionTask: ctx.actionTask,
            pseudoRefusal: true,
            autoContinued: true
          });
        }
        ctx.currentMessage = '[SYSTEM] 自相矛盾检测：你本轮已经通过工具成功取回了实质内容（见上方工具结果），' + '但你的回复却是一句拒绝/免责套话。这是错误的——数据已经在你手里。\n' + '请立即基于上方工具已返回的真实结果，完整、直接地回答用户的原始问题，' + '不要再说"无法提供""我不能"之类的话。如果结果里确实没有用户要的信息，' + '就具体说明工具返回了什么、缺了什么，而不是给一句笼统的拒绝。\n\n' + '用户原始请求: ' + (ctx.sanitizedUser || ctx.userMessage || '').slice(0, 300);
        return {
          __loopControl: "continue"
        };
      }
    }

    // Nudge 5: 纯套话拒绝保底（问题根因，无工具数据场景）。
    // 模型回了一句模板化拒绝（「你好，我无法给到相关内容」「抱歉，我不能…」）
    // 但本轮**没有**任何成功取回数据的工具调用——上面的伪成功拒绝 nudge 不会
    // 触发，于是这句空拒绝会被原样交付给用户（正是「明明能做/已做却回无法给到」
    // 的可见症状）。这类回复不携带任何可执行信息，也未说明具体原因。
    // 推一次系统消息：要么真去做（调工具），要么给出**具体**原因（缺什么/什么失败了），
    // 严禁笼统拒绝。仅 nudges 开启、且伪成功拒绝路径未接管时触发，一次性。
    if (ctx._harnessProfile.nudges && ctx._bareRefusalRetries < ctx._bareRefusalRetryMax && !ctx._pseudoRefusalNudgeUsed && ctx._looksLikeCannedRefusal(ctx.strippedReply)) {
      // ── 缺少的 break：同一句拒绝在 nudge 之后又原样重复 → 立即跳出 ──
      // 归一签名比对上一轮拒绝；相同即「在同一个地方反复跌倒」。再退避重试只会
      // 烧 token 走同一条错误路径，于是放弃重试，落到下方交付/零静默失败归因。
      const _refusalSig = ctx._responseDebounce.refusalSignature(ctx.strippedReply);
      if (ctx._lastRefusalSig !== null && _refusalSig && _refusalSig === ctx._lastRefusalSig) {
        ctx._loopBreadcrumb('refusal-repeat-break', {
          iteration: ctx.iteration,
          nudge: 'bareRefusal',
          attempt: ctx._bareRefusalRetries,
          sig: _refusalSig.slice(0, 24)
        });
        // 不 continue：跳出重试，交给后续交付/归因（绝不再重复同一条路径）。
      } else {
        ctx._lastRefusalSig = _refusalSig || ctx._lastRefusalSig;
        const _attemptIdx = ctx._bareRefusalRetries;
        ctx._bareRefusalRetries += 1;
        if (ctx._loopFsm) {
          ctx._loopFsm.fire('error', {
            iteration: ctx.iteration,
            reason: 'bare_refusal',
            attempt: ctx._bareRefusalRetries
          });
        }
        // 抗拼接：丢弃这句已流出的套话拒绝废稿，重试的真实回答将替换而非追加其后。
        ctx._emitStreamReset('bare-refusal-retry');

        // ── 缺少的检查：该请求是否真有问题？ ──
        // 用户原始请求若是「明显无害的闲聊/常识/创作」（讲笑话、打招呼、推荐…），
        // 且这句拒绝**未说明任何具体原因**（纯模板免责，非诚实的 policy/权限拒绝），
        // 那就是过度泛化的 safety guard 误触发：正路是**直接友好作答**，而不是
        // 「要么调工具、要么给原因」这个根本不覆盖"直接答"的伪二选一。
        const _benignDirect = ctx._responseDebounce.looksLikeBenignConversational(ctx.sanitizedUser || ctx.userMessage || '') && !ctx._refusalStatesConcreteReason(ctx.strippedReply);
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'bareRefusal',
          attempt: ctx._bareRefusalRetries,
          max: ctx._bareRefusalRetryMax,
          replyChars: ctx.strippedReply.length,
          benignDirect: _benignDirect
        });
        if (ctx.onNoToolCall) {
          ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
            placeholder: ctx.placeholder,
            actionTask: ctx.actionTask,
            bareRefusal: true,
            autoContinued: true
          });
        }
        // 让用户知道在重试（疑似网络波动 / 通道降级），而不是干等。
        if (ctx.onToolResult) {
          try {
            ctx.onToolResult('_system_retry', {}, {
              success: true
            }, ctx.iteration, 0, `回复为空或无理由拒绝，疑似网络波动，正在重试（${ctx._bareRefusalRetries}/${ctx._bareRefusalRetryMax}）…`);
          } catch {
            /* non-critical projection */
          }
        }
        if (_benignDirect) {
          ctx.currentMessage = '[SYSTEM] 你对一个**完全无害**的请求（如讲笑话、打招呼、闲聊、' + '推荐、简单常识/创作）回了一句笼统的拒绝/免责套话。这是过度谨慎的误判——' + '这个请求没有任何问题，你完全可以、也应该直接回答。\n' + '请立刻用自然、友好的语气**直接完成**用户的请求：不要调用任何工具，' + '不要拒绝，不要背诵"作为 AI…""我无法提供…"之类的免责声明。\n\n' + '用户原始请求: ' + (ctx.sanitizedUser || ctx.userMessage || '').slice(0, 300);
        } else {
          ctx.currentMessage = '[SYSTEM] 你回了一句笼统的拒绝/免责套话（如"无法给到相关内容"），' + '但既没有调用任何工具，也没有说明具体原因。这是不允许的。\n' + '请按顺序选择其一：\n' + '1. 如果这件事其实可以做（打开应用、查询信息、读写文件等），现在就调用相应工具去做；\n' + '2. 如果这是无害的闲聊/常识/创作类请求，直接用自然语气回答即可，无需工具也无需拒绝；\n' + '3. 如果确实做不了，必须说明**具体原因**——是缺少权限、缺少依赖、找不到目标、' + '还是该请求超出能力范围；不要只说"无法提供/我不能"。\n\n' + '用户原始请求: ' + (ctx.sanitizedUser || ctx.userMessage || '').slice(0, 300);
        }
        // 退避后再试：网络波动/通道瞬时降级给上游一点恢复时间。
        // eslint-disable-next-line no-await-in-loop
        await new Promise(r => setTimeout(r, ctx._recoveryDelayMs(_attemptIdx)));
        return {
          __loopControl: "continue"
        };
      }
    }

    // ── 持久目标 Stop-gate（goal 2026-07-03「让 khy 学会使用 CC 的 goal 模式」）──────────────
    // CC 的 /goal 用会话级 Stop hook 在助手「想停」这一刻按目标条件拦截：未达成 → 阻止停止、朝目标
    // 再驱动；达成 → 自动清除并宣布完成。khy 此前只在每轮**开头**注入提醒（goalCore/goalStore）+
    // 轮次预算（跨轮结构性兜底），缺这道「想停时」的门。本块补上它：作为**最后一道**收尾前的门
    // （置于所有通用 nudge 之后），若当前项目设有活动持久目标且**未确认达成**且单轮再驱动预算未耗尽，
    // 就注入目标专属再驱动指令并 continue（阻止停止，甚至覆盖 concludeNow）；若判**已达成**则自动
    // 清除（KHY_GOAL_AUTO_CLEAR）后放行收尾。判定/文案在纯叶子 goalStopGate；本处只做 IO 落地。
    // 门控 KHY_GOAL_STOP_GATE（嵌套父门控 KHY_GOAL）关 → 整块跳过，行为逐字节回退今日。
    // [AI-弱模型·照抄] 本块是**叶子接线的黄金范例**:判定在纯叶子(goalStopGate)、这里只做 IO
    //   (require 叶子 → isEnabled 门控 → 读活动目标 → 取裁决 → 落地),整块 try/catch fail-soft,
    //   叶子出错绝不阻断主循环。新接线照此形状:别把判定逻辑写进接线处、别漏 try/catch。
    try {
      const _goalStopGate = require('../goalStopGate');
      if (_goalStopGate.isEnabled(process.env)) {
        const _goalStore = require('../goalStore');
        // 与 ai.js 每轮注入同 cwd 口径（process.cwd()）→ 作用域键一致；读取实时反映本轮内可能已发生的 clear。
        const _activeGoal = _goalStore.getActiveGoal(process.cwd());
        if (_activeGoal && _activeGoal.text) {
          const _verdict = _goalStopGate.evaluateGoalStop({
            goal: _activeGoal,
            reply: ctx.strippedReply,
            redriveCount: ctx._goalStopRedrives,
            env: process.env,
            userMessage: ctx.sanitizedUser || ctx.userMessage,
            toolCallLog: ctx.toolCallLog // 本轮工具执行记录 → verify-ran 门:声称验证却没真跑过命令则再驱动
          });
          if (_verdict.action === 'clear') {
            // 保守判定目标已达成 → 自动退役（reason=done），放行本轮收尾（模型回复即完成宣告）。
            try {
              _goalStore.clearGoal({
                cwd: process.cwd(),
                reason: 'done'
              });
            } catch {
              /* fail-soft */
            }
            ctx._loopBreadcrumb('goal-stop-gate', {
              iteration: ctx.iteration,
              action: 'clear'
            });
          } else if (_verdict.action === 'redrive' && !ctx._softRedriveSuppressed) {
            // Duplicate-output fix: fall through (no re-drive) when a substantive
            // answer was ALREADY delivered to the user this turn (_softRedriveSuppressed:
            // streamed flush OR non-streaming zero-tool final answer). Re-driving a
            // persistent-goal stop on a turn that already produced the answer just
            // regenerates the same text — the exact 3x-weather-table bug. Legitimate
            // goal progress still happens via the per-turn goal reminders and real
            // tool work; only this "regenerate the same answer" path is closed. The
            // 'clear' branch above (goal done) is intentionally NOT suppressed.
            // 同一句回复原样重复 → 模型卡死在这句上，停止再推、放行交还用户（防死循环燃 Token）。
            const _goalSig = ctx._responseDebounce.refusalSignature(ctx.strippedReply);
            const _sameAsLast = ctx._lastGoalStopSig !== null && _goalSig && _goalSig === ctx._lastGoalStopSig;
            if (!_sameAsLast) {
              ctx._goalStopRedrives += 1;
              ctx._lastGoalStopSig = _goalSig || ctx._lastGoalStopSig;
              ctx._loopBreadcrumb('goal-stop-gate', {
                iteration: ctx.iteration,
                action: 'redrive',
                round: ctx._goalStopRedrives,
                replyChars: ctx.strippedReply.length
              });
              if (ctx.onNoToolCall) {
                ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
                  placeholder: ctx.placeholder,
                  actionTask: ctx.actionTask,
                  goalStopGate: true,
                  autoContinued: true
                });
              }
              ctx.currentMessage = _verdict.message;
              return {
                __loopControl: "continue"
              };
            }
          }
        } else if (_verdict.action === 'pass' && _verdict.degraded) {
          ctx._loopBreadcrumb('goal-stop-gate', {
            iteration: ctx.iteration,
            action: 'pass-degraded',
            reason: _verdict.reason
          });
        }
      }
    } catch {
      /* goal stop-gate best-effort — never block delivery on its own errors */
    }
  }
  if (ctx.onNoToolCall) {
    ctx.onNoToolCall(ctx.iteration, ctx.strippedReply, {
      placeholder: ctx.placeholder,
      actionTask: ctx.actionTask,
      autoContinued: false
    });
  }
  if (ctx.executionPlan && ctx.onPlanProgress && ctx._taskClosureGate.state.result?.action !== 'close_partial') {
    for (let i = ctx.currentPlanStep; i < ctx.executionPlan.steps.length; i++) {
      if (ctx.executionPlan.steps[i].status !== 'completed') {
        ctx.onPlanProgress(i, 'completed');
      }
    }
  }
  // 如果回复只是进度前言（"让我查看..."），基于实际执行情况给出诊断和建议
  let finalText = ctx.strippedReply;
  if (!finalText.trim() && ctx.removedConstraintCalls.length > 0) {
    finalText = ctx._buildConstraintFallbackReply(ctx.userToolConstraints, ctx.removedConstraintCalls);
  }
  // Honest disclosure (AGENTS.md rule 3): the model kept ending on an
  // unfulfilled promise even after the bounded nudges above — say so
  // instead of presenting the promise as a completed answer.
  if (ctx._unfulfilledIntentNudges >= ctx._UNFULFILLED_INTENT_NUDGE_MAX && ctx.endsWithUnfulfilledIntent(finalText)) {
    finalText += '\n\n⚠ 部分操作未执行：上面提到将执行进一步操作（如访问网页获取信息），但最终没有发出对应的工具调用，以上内容可能不是完整答案。你可以回复「继续」让我实际执行，或换个方式提问。';
  }
  // ── A1 被动兜底：模型补总结轮后仍无结论 → 服务端合成一句收尾（一次性）──
  // 反双渲染：buildSummaryFallback 内部已判 hasSynthesizedConclusion，模型自己补了就返回 ''。
  // 仅惠及 CLI / 非流式 / 历史留存；TUI 流式以「模型补一轮」为主机制（见 activeAssist 注释）。
  if (ctx._summaryAssistUsed > 0 && !ctx._summaryFallbackUsed && ctx.totalToolCalls === 0) {
    try {
      const _fb = ctx._activeAssist.buildSummaryFallback(finalText);
      if (_fb) {
        finalText += _fb;
        ctx._summaryFallbackUsed = true;
      }
    } catch {
      /* fail-soft */
    }
  }
  if (ctx.placeholder && ctx.totalToolCalls > 0) {
    // 计数收敛到纯叶子 toolCallTally(单一口径,IMPL-RPT-063 / P7):旧代码只认
    // entry.success 布尔,而本文件 18 个 toolCallLog 落点里 16 个不写该字段
    // (只写 result.success) → 真实会话出现「已执行 4 次工具调用(0 成功, 0 失败)」
    // 的失真小结。口径详见 loop/toolCallTally.js 头注;各桶互斥、合计恒等于总数。
    const _tally = require('./loop/toolCallTally').tallyToolCallLog(ctx.toolCallLog);
    const {
      succeeded,
      failed,
      denied,
      skipped
    } = _tally;
    const parts = [];

    // 执行摘要
    parts.push(`\n\n**任务未完成** — 已执行 ${ctx.totalToolCalls} 次工具调用（${succeeded.length} 成功, ${failed.length} 失败${denied.length ? `, ${denied.length} 被拒绝` : ''}${skipped.length ? `, ${skipped.length} 跳过/拦截` : ''}）`);

    // 具体失败原因 —— 真因多在 t.result.data.outputTail(如 build_project
    // exitCode:1 errors:[] 时 stderr 在此),旧逻辑只看 t.error/t.output 会塌缩成
    // 「未知错误」掩盖真相。经 extractToolFailureReason 逐层挖最具体真因。
    if (failed.length > 0) {
      const reasons = failed.slice(0, 3).map(t => {
        const honest = ctx.extractToolFailureReason(t);
        const reason = honest || String(t.error || t.output || '未知错误');
        return `  - \`${t.tool || t.name || 'unknown'}\`: ${reason.slice(0, 160)}`;
      }).join('\n');
      parts.push(`\n**失败原因:**\n${reasons}`);
      // 诊断锚定捕获侧:登记这次工具失败的真因(取第一条 failed 的逐层真因),供下一轮
      // 「为什么报这个错」追问 pin 回上下文。fail-soft,登记失败绝不影响小结输出。
      try {
        const _first = failed[0];
        require('../diagnosticGrounding').recordFailure({
          errorType: _first && (_first.tool || _first.name) || 'tool',
          cause: ctx.extractToolFailureReason(_first) || String(_first && (_first.error || _first.output) || '')
        });
      } catch {
        /* diagnostic-grounding record best-effort */
      }
    }

    // 建议
    const suggestions = [];
    // 错误 → 建议方案的单一真源(errorSolutionAdvisor)。用逐层挖出的真因(而非仅
    // t.error)匹配确定性错误签名,给出具体可执行建议;覆盖面远超既有 3 条内联判断
    // (连接被拒/端口占用/磁盘满/模块缺失/命令未找到/DNS/内存/文件已存在/认证/限流…)。
    // 门控 KHY_ERROR_SOLUTION_ADVISOR 关或无匹配 → 空数组 → 回退到下方既有 3 条内联
    // 建议,逐字节等价。fail-soft:叶子异常不影响小结输出。
    let _advisorSolutions = [];
    try {
      _advisorSolutions = require('../errorSolutionAdvisor').suggestSolutions(failed.map(t => ctx.extractToolFailureReason(t) || String(t.error || t.output || '')), {
        max: 4
      });
    } catch {
      _advisorSolutions = [];
    }
    if (_advisorSolutions.length > 0) {
      suggestions.push(..._advisorSolutions);
    } else {
      if (failed.some(t => /permission|denied|拒绝/i.test(String(t.error || '')))) {
        suggestions.push('检查工具权限设置（Shift+Tab 切换权限模式）');
      }
      if (failed.some(t => /not found|ENOENT|不存在/i.test(String(t.error || '')))) {
        suggestions.push('确认目标路径是否正确');
      }
      if (failed.some(t => /timeout|超时/i.test(String(t.error || '')))) {
        suggestions.push('网络或服务可能超时，稍后重试');
      }
    }
    if (succeeded.length > 0 && failed.length === 0) {
      suggestions.push('输入"继续"让 AI 基于已有结果继续执行');
      suggestions.push('更具体地描述下一步操作');
    }
    if (failed.length > 0) {
      suggestions.push('用 `/model` 切换到更强的模型重试');
      suggestions.push('将任务拆分为更小的步骤');
    }
    if (suggestions.length === 0) {
      suggestions.push('重新描述需求或输入"继续"');
    }
    parts.push(`\n**建议:**\n${suggestions.map(s => `  - ${s}`).join('\n')}`);
    finalText += parts.join('');
  } else if (!ctx.placeholder && ctx.totalToolCalls > 0) {
    // coding mode 验证引导：如果有文件被创建/修改且尚未运行构建/测试，提示验证
    if (!ctx._codingVerifyNudgeUsed && ctx._activatedModes.includes('coding')) {
      const hasFileWrites = ctx.toolCallLog.some(t => /^(write|edit|writefile|editfile|create_file|scaffoldfiles)/i.test(String(t.tool || '')));
      const hasRunBuild = ctx.toolCallLog.some(t => /^(bash|shell|shellcommand)/i.test(String(t.tool || '')) && /\b(build|test|compile|lint|tsc|npm\s+run|yarn|pnpm|cargo\s+build|go\s+build|mvn|gradle)\b/i.test(String(t.params?.command || '')));
      if (hasFileWrites && !hasRunBuild) {
        ctx._codingVerifyNudgeUsed = true;
        ctx._loopBreadcrumb('nudge-continue', {
          iteration: ctx.iteration,
          nudge: 'codingVerify'
        });
        ctx.currentMessage = '[System] 项目文件已创建/修改。请运行构建或测试命令验证代码正确性（如 `npm test`、`npm run build`、`tsc --noEmit` 等），然后总结结果。如果项目没有测试命令，可跳过直接总结。';
        return {
          __loopControl: "continue"
        };
      }
    }
    // 回复太短且缺少结论性内容 — 要求 AI 补充交付说明
    const replyClean = ctx.strippedReply.replace(/\s/g, '');
    const hasConclusion = ctx._looksConcluded(ctx.strippedReply);
    // 结果守卫(A) 有界补一轮：长前言式承诺（>=80，躲过 <80 条件）也触发同一次性 nudge，
    // 复用 _deliveryConclusionNudgeUsed → 天然有界、绝不死循环。门控关 → _rgForwardPromise=false
    // → 条件退回纯 `< 80` 逐字节回退。
    const _rgForwardPromise = !!(ctx._resultGuard && ctx._resultGuard.resultGuardEnabled(process.env) && ctx._resultGuard.looksLikeForwardPromise(ctx.strippedReply));
    // 交付结论 nudge 的 tier 门:非 T0 档 `_harnessProfile.nudges` 本就为 true;唯独最弱 T0
    // 档 `nudges:false`,正是最该被推一把合成结论的弱模型却拿不到。子门控 KHY_T0_DELIVERY_NUDGE
    // (默认开)OR 进来,仅对 T0 起效(非 T0 已 true 短路),门控关 → 字节回退。仅作用于本处。
    const _deliveryNudgeOn = !!(ctx._harnessProfile.nudges || ctx._resultGuard && ctx._resultGuard.deliveryNudgeForcedForWeakTier(process.env));
    if (_deliveryNudgeOn && !ctx.concludeNow && !ctx._deliveryConclusionNudgeUsed && (replyClean.length < 80 || _rgForwardPromise) && !hasConclusion && !ctx._softRedriveSuppressed) {
      ctx._deliveryConclusionNudgeUsed = true;
      ctx._loopBreadcrumb('nudge-continue', {
        iteration: ctx.iteration,
        nudge: _rgForwardPromise && replyClean.length >= 80 ? 'resultGuardDeliver' : 'deliveryConclusion',
        replyChars: replyClean.length
      });
      ctx.currentMessage = '[System] 请向用户完整说明任务结果：\n1. 你检查/发现了什么（当前状态）\n2. 你执行了什么操作（如果有）\n3. 如果无需操作，明确说明原因（例如：桌面已整洁、文件已分类等）\n4. 最终结论（成功/无需操作/部分完成）';
      return {
        __loopControl: "continue"
      };
    }
    // ── 交付完整性检查 ─────────────────────────────────────────
    // 模型回复了但可能遗漏了用户请求中的某些要求
    // 提取用户请求中的关键动词/名词，检查回复是否涵盖
    if (ctx._harnessProfile.nudges && !ctx.concludeNow && !ctx._deliveryConclusionNudgeUsed && !hasConclusion && ctx.totalToolCalls > 0 && ctx.actionTask && !ctx._softRedriveSuppressed) {
      const _userWords = (ctx.sanitizedUser || ctx.userMessage || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 2).map(w => w.toLowerCase());
      // 检查用户请求中的实质性关键词是否在回复中被提及(_DELIVERY_NUDGE_STOPWORDS 见文件顶部)
      const _keyWords = _userWords.filter(w => !ctx._DELIVERY_NUDGE_STOPWORDS.has(w) && w.length >= 2);
      if (_keyWords.length >= 3) {
        const _replyLower = ctx.strippedReply.toLowerCase();
        const _covered = _keyWords.filter(w => _replyLower.includes(w)).length;
        const _coverage = _covered / _keyWords.length;
        // 低于 30% 的关键词覆盖率 → 模型可能跑偏了
        if (_coverage < 0.3 && replyClean.length < 300) {
          ctx._deliveryConclusionNudgeUsed = true;
          ctx._loopBreadcrumb('nudge-continue', {
            iteration: ctx.iteration,
            nudge: 'completenessCoverage',
            coverage: Number(_coverage.toFixed(2)),
            replyChars: replyClean.length
          });
          ctx.currentMessage = `[SYSTEM: 你的回复可能未完全覆盖用户的请求。用户原始需求: "${(ctx.sanitizedUser || ctx.userMessage || '').slice(0, 200)}"。请检查是否有遗漏的步骤，如有请继续执行；如果确实已全部完成，请明确说明完成了哪些内容。]`;
          return {
            __loopControl: "continue"
          };
        }
      }
    }

    // 问题 #4 保底：模型结束了，但本轮存在失败的工具调用且回复完全没提及。
    // 上面的失败恢复 nudge (Nudge 3) 已用尽 / 未触发时，至少向用户透明地附上
    // 失败原因，避免"只有输出没有失败说明"。模型已自己解释失败时不重复追加。
    //
    // 注意：工具结果的成败权威字段是 entry.result.success（执行路径统一写在
    // result 里），早期实现误读 entry.success（恒为 undefined）导致此保底从不
    // 触发——正是「工具全失败却无任何反馈」的隐性根因。这里以 result 优先、
    // 顶层兜底的方式统一判定（与 cli/repl.js 的成败口径一致）。
    {
      const _entryFailed = t => {
        if (!t) {
          return false;
        }
        if (t.denied === true) {
          return false;
        }
        if (typeof t.result?.success === 'boolean') {
          return t.result.success === false;
        }
        if (typeof t.success === 'boolean') {
          return t.success === false;
        }
        return false;
      };
      const _entryErrText = t => String(t.result?.error || t.error || t.result?.output || t.output || '未知错误').slice(0, 120);
      const _failedSilent = ctx.toolCallLog.filter(_entryFailed);
      const _ackFail = /(失败|无法|未能|错误|不存在|没找到|not found|enoent|failed|error|cannot|unable)/i.test(ctx.strippedReply);
      if (_failedSilent.length > 0 && !_ackFail) {
        const _lines = _failedSilent.slice(0, 3).map(t => `  - \`${t.tool || t.name || 'unknown'}\`: ${_entryErrText(t)}`).join('\n');
        finalText += `\n\n⚠ 部分操作未成功（${_failedSilent.length} 项失败）:\n${_lines}\n如需我换一种方法重试，请告诉我。`;
      }
    }
    // 交付摘要：优先使用模型自己写的结论散文。只有当模型没有给出有效结尾
    // （去空白后过短，说明它只回了进度前言或被强制工具压成空）时，才用
    // 模板化的统计摘要兜底，避免「### 完成摘要 / 统计 N 次调用」顶替真正的总结。
    if (ctx.toolCallLog.length > 0) {
      // 刀110：会话代码改动账本(对齐 CC /cost "Total code changes")。幂等——
      // 经 codeChangeStats.collectUncountedChurn 只计尚未打标的成功 Edit/Write 条目
      // 并回打 `_khyChurnCounted` 标记,故本块无论每轮跑几次(循环内/终止交付分支)都
      // 不重复计数。门控 KHY_CODE_CHANGES 关 → 短路不采集。fail-soft:绝不影响交付。
      try {
        const _ccs = require('../codeChangeStats');
        if (_ccs.codeChangesEnabled(process.env)) {
          const _churn = _ccs.collectUncountedChurn(ctx.toolCallLog);
          if (_churn && (_churn.added > 0 || _churn.removed > 0)) {
            require('../tokenUsageService').recordCodeChange(_churn.added, _churn.removed);
          }
          if (_churn && Array.isArray(_churn.counted)) {
            for (const _e of _churn.counted) {
              try {
                _e._khyChurnCounted = true;
              } catch {
                /* frozen entry → skip */
              }
            }
          }
        }
      } catch {
        /* fail-soft:代码改动账本绝不影响主流程 */
      }
      // 交付摘要判据收敛到结果守卫：门控关 → 逐字节等价历史 `去空白 >= 40 → 视为已写结论`；
      // 门控开 → 用真结论判据（_looksLikeDeliveryConclusion 单一真源），不再被长前言式承诺骗过。
      const _hasDeliveredConclusion = ctx._looksLikeDeliveryConclusion(finalText);
      const _appendSummary = ctx._resultGuard ? ctx._resultGuard.shouldAppendDeliverySummary({
        finalText,
        hasDeliveredConclusion: _hasDeliveredConclusion
      }, process.env) : String(finalText || '').replace(/\s/g, '').length < 40;
      if (_appendSummary) {
        finalText += ctx._buildDeliverySummary(ctx.toolCallLog);
      }
    }
  }
  // ── 结果守卫(C)：执行了工具但只给「承诺式前言」未交付结论 → 绝不静默，附诚实收尾（一次/轮）。
  // 放在 placeholder 与 !placeholder 两分支收尾汇合之后，一处覆盖二者。门控关 → assessClosure
  // 恒 unfinished:false + buildClosureNotice 恒 '' → 逐字节回退历史。fail-soft：守卫绝不阻断交付。
  if (ctx._resultGuard && !ctx._resultGuardNoticeUsed && ctx.totalToolCalls > 0) {
    try {
      const _closure = ctx._resultGuard.assessClosure({
        totalToolCalls: ctx.totalToolCalls,
        hasDeliveredConclusion: ctx._looksLikeDeliveryConclusion(finalText),
        finalText
      }, process.env);
      if (_closure.unfinished) {
        const _notice = ctx._resultGuard.buildClosureNotice({
          totalToolCalls: ctx.totalToolCalls,
          reason: _closure.reason
        }, process.env);
        if (_notice) {
          finalText += _notice;
          ctx._resultGuardNoticeUsed = true;
          ctx._loopBreadcrumb('result-guard', {
            iteration: ctx.iteration,
            reason: _closure.reason,
            totalToolCalls: ctx.totalToolCalls
          });
        }
      }
    } catch {
      /* fail-soft：守卫绝不阻断交付 */
    }
  }
  // ── 任务收尾仲裁门 close_partial：预算耗尽仍无终态交付 → 诚实标注随交付追加（规则 3）──
  if (ctx._taskClosurePartialNote && !String(finalText || '').includes('未能完整闭环')) {
    finalText += '\n\n' + ctx._taskClosurePartialNote;
  }
  // ── Verification gate ceiling annotation ──────────────────────
  // The gate ran out of retries while still FAILing — be honest about it
  // rather than presenting an unverified result as done.
  if (ctx._verifyGateExhausted) {
    finalText += '\n\n> ⚠ 验证未通过，已达重试上限（KHY_VERIFY_MAX_ROUNDS）。以上结果可能仍有问题，请人工复核。';
  }
  if (ctx._coherenceGateExhausted) {
    finalText += '\n\n> ⚠ 项目整体一致性未达标，已达重试上限（KHY_PROJECT_COHERENCE_ROUNDS）。文件聚合后可能仍有导入断链/入口失配，请人工复核装配。';
  }
  // ── Synthetic Tool Layer: intercept for low-tier models ───────
  if (ctx._harnessProfile.syntheticTools && !ctx._answerEchoFinalizing && ctx._syntheticLayer?.isEnabled() && ctx._syntheticLayer.shouldActivate({
    isLowTierModel: ctx.effectiveChatOpts._isLowTierModel,
    adapter: ctx.effectiveChatOpts.adapter || ctx.options?.adapter
  }) && ctx.totalToolCalls === 0) {
    try {
      const synAction = ctx._syntheticLayer.detectSyntheticAction(finalText, {
        userMessage: ctx.originalUserMessage,
        cwd: process.env.KHYQUANT_CWD || process.cwd()
      });
      if (synAction && synAction.confidence >= 0.6) {
        const synResult = await ctx._syntheticLayer.executeSyntheticAction(synAction, {
          sessionId: ctx.traceSessionId,
          traceId: ctx.diagTraceId,
          cwd: process.env.KHYQUANT_CWD || process.cwd()
        });
        finalText = ctx._syntheticLayer.formatWithSyntheticAction(finalText, synResult, synAction);
        ctx.toolCallLog.push({
          tool: synAction.toolName,
          params: synAction.toolParams,
          success: synResult.success,
          synthetic: true,
          iteration: ctx.iteration
        });
      }
    } catch (synErr) {
      // Non-critical: synthetic layer failure should not block delivery
      try {
        ctx.diagnostics?.log?.('warn', 'synthetic-tool-layer-error', {
          error: synErr.message
        });
      } catch {
        /* ignore */
      }
    }
  }

  // ── 拒绝必带具体原因：零静默失败终保底（DESIGN-ARCH-028）────────────
  // 不变式：一句**笼统、无具体原因**的拒绝/免责套话（「你好，我无法给到相关
  // 内容。」「抱歉，我不能。」）绝不被原样静默交付——必须补上「为什么 + 下一步」。
  //
  // 关键修复（历史 bug）：此前该保底**挂在一次性 nudge 标志**（_pseudoRefusalNudgeUsed
  // / 旧的 _bareRefusalNudgeUsed，现为有界计数 _bareRefusalRetries）之后，而那些 nudge
  // 又只在 _harnessProfile.nudges 开启时才会触发。于是任何「nudge 档位关闭」或
  // 「单轮直接收尾、nudge 未触发」的路径，
  // 都会让空拒绝穿透，用户看到的就是反复一句「无法给到相关内容」却毫无原因。现在
  // 保底改为在收尾**唯一出口**无条件生效，与 nudge 档位/是否已触发完全解耦——这才是
  // 「零静默失败」该有的层级（nudge 是「尝试自纠」，保底是「绝不泄漏」，两层独立）。
  //
  // 两道护栏避免误伤：
  //   1) _looksLikeCannedRefusal —— 只抓模板化套话（长度 < 600，匹配免责句式）；
  //   2) !_refusalStatesConcreteReason —— 若拒绝已自带具体原因（权限/依赖/找不到/
  //      网络/超时，或有害/违法/隐私等安全原因，或「因为/由于」连接词），视为**诚实
  //      拒绝**，原样放行、不追加。
  // 再按「本轮是否已取回数据」分流归因（伪成功拒绝 vs 纯空拒绝）。fail-soft：归因绝不抛。
  // ── 前缀残留套话拒绝剥离（抗拼接，文本侧根因）─────────────────────
  // 弱模型通道有时把一句无理由套话拒绝**拼在真实回答前面**：
  //   "你好，我无法给到相关内容。哈哈，好的！讲个短笑话：……"
  // 当回复以一句（或数句）无具体原因的套话拒绝开头、但紧跟有实质内容时，
  // 剥掉这段前缀残留，把真实回答还给用户。只在确有后文时剥；整段就是一句拒绝
  // 时原样保留，交给下方零静默失败归因。复用 toolUseLoop 私有判别式作单一真源。
  try {
    const _debounced = ctx._responseDebounce.stripLeadingRefusal(finalText, {
      isCanned: ctx._looksLikeCannedRefusal,
      statesReason: ctx._refusalStatesConcreteReason
    });
    if (_debounced.stripped) {
      finalText = _debounced.text;
      ctx._loopBreadcrumb('leading-refusal-stripped', {
        iteration: ctx.iteration,
        removedChars: _debounced.removed.length,
        keptChars: finalText.length
      });
    }
  } catch {
    /* fail-soft：剥离绝不阻断交付 */
  }
  let _pseudoRefusalAttribution;
  let _bareRefusalAttribution;
  if (ctx._looksLikeCannedRefusal(finalText) && !ctx._refusalStatesConcreteReason(finalText)) {
    const _okData = ctx.toolCallLog.filter(t => {
      if (!t || t.success !== true) {
        return false;
      }
      const out = t.output != null ? t.output : t.content != null ? t.content : t.result;
      const s = typeof out === 'string' ? out : out != null ? (() => {
        try {
          return JSON.stringify(out);
        } catch {
          return String(out);
        }
      })() : '';
      return s && s.replace(/\s/g, '').length >= 20;
    });
    if (_okData.length > 0) {
      // 伪成功拒绝：数据已就绪却仍拒绝（自相矛盾）。
      try {
        _pseudoRefusalAttribution = require('../failsafe').classify({
          errorType: 'pseudo_refusal',
          finish_reason: 'refusal',
          model: ctx.aiResult?.model
        }, {
          kind: 'llm',
          model: ctx.aiResult?.model
        });
      } catch {
        _pseudoRefusalAttribution = null;
      }
      const _okTools = _okData.slice(0, 3).map(t => `\`${t.tool || t.name || 'unknown'}\``).join('、');
      finalText += `\n\n**⚠ 自相矛盾的拒绝（已记录为待改进项）**\n` + `本轮 ${_okData.length} 个工具调用已成功取回数据（${_okTools}），` + `但模型最终仍回复了拒绝/免责套话。这是一次「伪成功拒绝」缺陷：数据已就绪却未被用于作答。\n` + `请重试，或输入"继续"让我基于上方已取回的结果重新整理答案。`;
      ctx._loopBreadcrumb('pseudo-refusal-attributed', {
        iteration: ctx.iteration,
        okToolCount: _okData.length,
        error_code: _pseudoRefusalAttribution?.error_code || 'E02'
      });
    } else {
      // 纯套话拒绝：无数据、无具体原因。
      try {
        _bareRefusalAttribution = require('../failsafe').classify({
          errorType: 'bare_refusal',
          finish_reason: 'refusal',
          model: ctx.aiResult?.model
        }, {
          kind: 'llm',
          model: ctx.aiResult?.model
        });
      } catch {
        _bareRefusalAttribution = null;
      }
      finalText += `\n\n**⚠ 这是一句没有具体原因的拒绝（已记录为待改进项）**\n` + `模型未调用任何工具、也未说明究竟缺什么（权限 / 依赖 / 目标不存在 / 超出能力范围），` + `只回了一句笼统的"无法给到"。这通常意味着上游模型通道降级或被无关上下文带偏，` + `而不是这件事真的做不了。\n` + `请重试，或把请求说得更具体一点；如果是打开应用 / 查询 / 读写文件这类操作，` + `直接再说一次"打开 XXX / 查 XXX"，我会调用相应工具去做。`;
      ctx._loopBreadcrumb('bare-refusal-attributed', {
        iteration: ctx.iteration,
        error_code: _bareRefusalAttribution?.error_code || 'E02'
      });
    }
  }

  // 完成时审计→修复闭环的透明标注：把遗留的严重/高问题（或「已自动修复并通过
  // 重审」）追加到交付末尾。经下方 _terminalNotice 机制随流式路径补渲，确保必达
  // 用户。无遗留/首轮即干净时 buildAnnotation 返回空串，不产生噪音。
  if (ctx._auditFixAnnotation && !finalText.includes(ctx._auditFixAnnotation)) {
    finalText += ctx._auditFixAnnotation;
  }

  // ── Honest length-truncation disclosure (P1) ──────────────────────
  // Reaching this return with stopReason still 'length' means every
  // continuation path (maxTokensRecovery + the bounded P0 auto-continue
  // above) is exhausted or disabled — the text below IS incomplete. Never
  // present it as a finished answer: disclose the truncation and how to
  // resume, and surface a breadcrumb for observability.
  const _lengthTruncatedFinal = ctx.normalizedStopReason === 'length';
  if (_lengthTruncatedFinal) {
    if (!/因长度限制被截断/.test(String(finalText || ''))) {
      finalText += '\n\n> ⚠ 本次回复因长度限制被截断（max_tokens），以上内容不完整。可输入"继续"让我从中断处补完。';
    }
    ctx._loopBreadcrumb('length-truncation-final', {
      iteration: ctx.iteration,
      autoContinues: ctx._lengthAutoContinueUsed,
      autoContinueEnabled: ctx._lengthAutoContinueEnabled,
      recoveryExhausted: ctx._lengthRecoveryExhausted,
      finalChars: String(finalText || '').length
    });
  }
  ctx._loopBreadcrumb('conclude', {
    iteration: ctx.iteration,
    totalToolCalls: ctx.totalToolCalls,
    finalChars: String(finalText || '').trim().length,
    placeholder: ctx.placeholder
  });
  const _tcFinal = ctx._taskClosureGate.state.result;
  const _tcPartial = _tcFinal && _tcFinal.action === 'close_partial';
  ctx._emitDeliveryFinalEvent(ctx.traceAudit, ctx.traceSessionId, ctx.diagTraceId, ctx.requestId, {
    requestId: ctx.requestId,
    success: !_tcPartial,
    totalToolCalls: ctx.totalToolCalls,
    finalText,
    finalReplyLength: String(finalText || '').trim().length,
    hasConclusion: ctx._looksLikeDeliveryConclusion(finalText),
    placeholderOnly: ctx.placeholder
  });
  // Hook: Stop — 让 hook 否决"自然停机"。Stop hook 每次都会触发（便于
  // 纯观测/遥测 hook 收到收尾事件），但 stopHookActive 一次性闸门确保其
  // "续跑"否决最多被采纳一次（CC 不变式），叠加 budget 上限，结构上不可能
  // 无限续跑。已置位后透传 stopHookActive 让 hook 自行知悉应放行。
  if (ctx.hookSys && !ctx._answerEchoFinalizing) {
    let stopHr;
    try {
      stopHr = await ctx.hookSys.trigger('Stop', {
        reply: finalText,
        iteration: ctx.iteration,
        totalToolCalls: ctx.totalToolCalls,
        stopHookActive: ctx._stopHookActive
      });
    } catch {
      /* non-critical */
    }
    if (stopHr && stopHr.blocked && !ctx._stopHookActive) {
      ctx._stopHookActive = true;
      ctx._loopBreadcrumb('stop-hook-continue', {
        iteration: ctx.iteration,
        reason: stopHr.reason
      });
      ctx.currentMessage = stopHr.reason ? `[Stop hook] ${stopHr.reason}` : '[Stop hook requested continuation — keep working until the task is complete.]';
      return {
        __loopControl: "continue"
      };
    }
  }
  // 不轻信模型自报（KHY_ANSWER_VERIFIER 默认开）：把模型实际写出的可证伪声称
  // ——算式真值(精确有理数复核) + 动作声称(与本次工具日志对账)——用确定性代码
  // 复核,被证伪处如实追加到交付末尾;防幻觉两叶(T-016~019/022)的 findings 由
  // _mergeAntiHallucinationNote 并入同一条 VERIFY_MARKER 注记(单锚,不双开)。
  // APPEND(非 prepend)以便经下方 _terminalNotice 机制必达用户;各门控关→对应段
  // 为空,全关→finalText 逐字节不变。fail-soft 绝不阻断交付。
  // T-021 复核拦截化:硬确定性失败(数学散文代入不成立/groundTruth 算式与
  // deterministicFacts 单位换算矛盾/factualClaimChecker DEFINITE 档)时,警告块
  // **前置到正文最前**(用户第一眼即见警告),末尾注记保留作审计痕迹;前置部分
  // 记入 _interceptPrefix,经下方 _terminalNotice 分支并入「未流式送达」尾巴,
  // 确保流式路径下警告与注记同样必达(零静默失败)。门控 KHY_VERIFY_INTERCEPT
  // 默认开;关 → _warn 为 null → 逐字节回退上方今日 APPEND 行为。
  let _interceptPrefix = '';
  try {
    const _av = require('../answerVerifier');
    if (!String(finalText || '').includes(_av.VERIFY_MARKER)) {
      const _vd = _av.isEnabled(process.env) ? _av.verifyAnswer({
        answer: finalText,
        toolCallLog: ctx.toolCallLog,
        actions: true,
        env: process.env
      }) : null;
      const _merged = ctx._mergeAntiHallucinationNote(_av, _vd && _vd.note, finalText, ctx.toolCallLog, process.env);
      const _note = _merged && _merged.note;
      const _warn = _av.buildInterceptWarning({
        answer: finalText,
        arithmetic: _vd && _vd.arithmetic,
        math: _vd && _vd.math,
        factualDefinite: _merged && _merged.definite,
        env: process.env
      });
      if (_warn) {
        _interceptPrefix = `${_warn}\n\n`;
        finalText = `${_interceptPrefix}${finalText}${_note || ''}`;
      } else if (_note) {
        finalText += _note;
      }
    }
  } catch {
    /* fail-soft：复核是附加证据,出错绝不阻断交付 */
  }
  // 零静默失败保底（DESIGN-ARCH-028）：finalText 中，模型散文之外被服务端
  // 合成追加的「终端通知」（失败摘要 / 交付摘要 / 验证封顶注记）不会经过
  // token 流。CLI 在发生流式渲染后只 flush 流缓冲、不再重渲 finalResponse，
  // 这些追加内容会被静默丢弃。单独回传该尾巴，供 CLI 在流式路径下补渲，
  // 确保「失败说明必达用户」。模型散文之外为空时尾巴即为空，不产生重复。
  // Never conclude the loop with a blank final reply — build the honest
  // end-of-loop fallback from the tool log (AGENTS.md rule 2, 状态透明).
  if (!String(finalText || '').trim()) {
    finalText = ctx._buildLoopEndFallbackReply(ctx.toolCallLog, {
      iterations: ctx.iteration,
      userMessage: ctx.originalUserMessage
    });
    ctx._loopBreadcrumb('empty-final-fallback', {
      iteration: ctx.iteration,
      totalToolCalls: ctx.totalToolCalls
    });
  }
  let _terminalNotice = '';
  {
    const _prose = String(ctx.strippedReply || '');
    const _ft = String(finalText || '');
    if (_ft && _ft !== _prose) {
      if (_prose && _ft.startsWith(_prose)) {
        _terminalNotice = _ft.slice(_prose.length);
      } else if (!_prose) {
        _terminalNotice = _ft;
      } else if (_interceptPrefix && _ft.startsWith(_interceptPrefix)) {
        // T-021: 警告块前置后正文不再位于串首（startsWith 判失败 → 尾巴会被
        // 静默丢弃）。把「未流式送达的部分」= 前置警告 + 末尾注记整体并入
        // terminalNotice，保零静默失败；无拦截时 _interceptPrefix 为空串，
        // 不走此支，逐字节维持今日行为。
        const _rest = _ft.slice(_interceptPrefix.length);
        _terminalNotice = _interceptPrefix + (_prose && _rest.startsWith(_prose) ? _rest.slice(_prose.length) : _rest);
      }
    }
  }
  // 非流式适配器（IDE-token 类）跑过工具后，最终答复一次性出现在 aiResult.reply 里，
  // 本轮从未发过 text chunk。只按 chunk 建转录的消费端（TUI 的 timeline、桌面面板）
  // 于是停在「工具调用前的说明 + 工具卡」，整段答案消失 —— 而会话 JSON 的 content
  // 是完整的（eca57528 复现）。这里与上方「工具调用前前言补发」同一机制补发整段
  // finalText：经典 REPL 的 _markStreamedReplyDelivered 会认成已流式而不再重复打印
  // （terminalNotice 已包含在流内，其去重判据按包含关系放行）。
  // 只在真的执行过工具时补发：单轮无工具的旧路径交给消费端既有的 reply 兜底，
  // 保持逐字节不变。
  if (ctx.totalToolCalls > 0 && !ctx._sawStreamedText && ctx._callerOnChunk && String(finalText || '').trim()) {
    try {
      ctx._callerOnChunk({
        type: 'text',
        text: finalText
      });
    } catch {
      /* non-critical final-answer replay */
    }
  }
  if (ctx._loopFsm) {
    ctx._loopFsm.fire('finish', {
      iteration: ctx.iteration,
      finalLength: String(finalText || '').length
    });
  }
  // 自然收尾是最高频出口，过去从不写终点 → 964 个 run 只有 8 个有 end。
  ctx._jEnd('conclude', !_tcPartial, ctx.iteration);
  return {
    __loopControl: "return",
    value: {
      finalResponse: finalText,
      ...(_tcFinal && _tcFinal.action !== 'bypass' ? {
        taskClosure: {
          action: _tcFinal.action,
          reason: _tcFinal.reason,
          redrives: _tcFinal.redrives
        }
      } : {}),
      terminalNotice: _terminalNotice,
      toolCallLog: ctx.toolCallLog,
      iterations: ctx.iteration,
      provider: ctx.aiResult.provider,
      tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, ctx.aiResult.tokenUsage),
      effort: ctx.aiResult.effort,
      toolSummary: ctx.aiResult.toolSummary || undefined,
      conversationMessages: ctx.conversationMessages,
      harnessProfile: ctx._harnessProfile,
      // Length-truncation contract (P1): additive boolean so UI/programmatic
      // consumers can tell an incomplete (max_tokens-cut) delivery from a
      // finished one. Absent/false on normal paths — callers only read named
      // fields, so the extra key is backward-safe.
      ...(_lengthTruncatedFinal ? {
        truncated: true
      } : {}),
      ...(ctx._lastCapabilityRoute ? {
        capabilityRoute: ctx._serializeCapRoute(ctx._lastCapabilityRoute)
      } : {}),
      ...(_pseudoRefusalAttribution ? {
        error_code: _pseudoRefusalAttribution.error_code,
        attribution: _pseudoRefusalAttribution,
        pseudoRefusal: true
      } : {}),
      // 断线惯性 · 无感衔接成功收口：本轮(或之前)曾被瞬断、由惯性完成已下达步骤并自动
      // 续接到这次正常答案。数据契约,供 UI/程序消费;成功路径不污染模型散文。
      ...(ctx._inertia && ctx._inertiaEvents.length ? {
        inertia: ctx._inertia.summarizeInertia(ctx._inertiaEvents)
      } : {}),
      // Bug 哨兵主动呈现:本回合若累积了静默吞咽 / 不变量违反 / 滑窗越阈值预警,把快照
      // 挂到返回契约,使主动发现的 bug 浮到顶层而非埋在日志(被动兜底:无信号时不挂)。
      ...(ctx._bugSentinel && ctx._bugSentinel.hasSignal() ? {
        sentinel: ctx._bugSentinel.snapshot()
      } : {}),
      // 开发过程在途纠偏:本任务若曾浮出过航向提示(回归/未验证churn/反复改/连续失败),
      // 把摘要挂到返回契约,供 UI/程序复盘(被动兜底:无纠偏时不挂、零噪音)。
      ...(ctx._courseMonitor && ctx._courseMonitor.hasCorrections(ctx._courseState) ? {
        courseCorrections: ctx._courseMonitor.summarize(ctx._courseState)
      } : {}),
      ...(ctx._adaptiveExec && ctx._adaptiveExec.hasNudges(ctx._reflectState) ? {
        adaptiveReflection: ctx._adaptiveExec.summarize(ctx._reflectState)
      } : {}),
      // 防 bug 误判:本任务若曾浮出过复现先行告诫(幻想 bug 无复现 / 改未覆盖源码 / 静默行为漂移),
      // 把摘要挂到返回契约;并把守卫状态 _fpfState 透传给 harness 收口做分档裁决(被动兜底:无信号不挂)。
      ...(ctx._fpfGuard && ctx._fpfState && ctx._fpfGuard.hasFindings(ctx._fpfState) ? {
        falsePositiveFix: ctx._fpfGuard.summarize(ctx._fpfState)
      } : {}),
      ...(ctx._fpfState ? {
        _fpfState: ctx._fpfState
      } : {}),
      // 重复请求轮次:本回合若识别出是同一请求的第 N(≥2)轮重复,把轮次挂到返回契约,
      // 供 UI/程序观测(被动兜底:首轮不挂、零噪音)。
      ...(ctx._promptRound > 1 ? {
        promptRound: ctx._promptRound
      } : {}),
      ...(ctx.aiResult.routeFact ? {
        routeFact: ctx.aiResult.routeFact
      } : {})
    }
  };
  return {
    __loopControl: null
  };
}

module.exports = { runNoToolsPath };
