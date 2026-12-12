"use strict";
async function runAllFailedPath(ctx) {
  const allWebLookupFailed = ctx._allWebRound;
  if (allWebLookupFailed) {
    ctx.consecutiveWebLookupFailureIterations++;
    ctx.consecutiveFailureIterations = 0;
    const keepSearching = ctx.consecutiveWebLookupFailureIterations < ctx.MAX_WEB_LOOKUP_FAILURES;
    const guidance = keepSearching ? 'Web lookup failed in this round. Try one alternative query formulation (more specific keywords) and avoid repeating the same query.' : 'Web lookup keeps failing. Stop calling web tools and continue with a best-effort answer from local/context knowledge. Explicitly mark uncertainty for time-sensitive claims.';
    // 轮级指令(含本轮每个信号的成因与替代路径)由叶子单源裁定;叶子缺失 → 原样。
    const _roundSignals = ctx.toolResults.map(tr => tr?.result?.failureSignal).filter(s => s && s.kind);
    const _directive = ctx._fsl ? ctx._fsl.buildRoundDirective({
      attemptsUsed: ctx.consecutiveWebLookupFailureIterations,
      maxAttempts: ctx.MAX_WEB_LOOKUP_FAILURES,
      signalCount: _roundSignals.length
    }) : '';
    if (_directive) {
      // 追加而非替换:此处 currentMessage 已累积本轮的多段提示(续接信号/结果反思/
      // 搜索收敛指令…),旧写法 `currentMessage = _buildToolResultMessage(...).text + …`
      // 会把它们整段丢弃。
      ctx.currentMessage += '\n\n' + _directive;
      // 原生模型只吃结构化 blocks(aiChatCore 在 blocks 存在时忽略 currentMessage 正文),
      // 必须同步镜像一份——否则这段强制兜底决策对原生模型完全不可见。
      if (Array.isArray(ctx._turn.structuredBlocks)) {
        ctx._turn.structuredBlocks.push({
          type: 'text',
          text: _directive
        });
      }
      // 逐引擎成因与替代路径回灌(信号存在时;纯失败无信号 → 沿用既有概括文案)。
      if (_roundSignals.length) {
        const _inline = _roundSignals.map(s => ctx._fsl.renderSignal(s)).filter(Boolean).join('\n\n');
        if (_inline) {
          ctx.currentMessage += '\n\n' + _inline;
          if (Array.isArray(ctx._turn.structuredBlocks)) {
            ctx._turn.structuredBlocks.push({
              type: 'text',
              text: _inline
            });
          }
        }
      }
      ctx._loopBreadcrumb('web-no-usable-data', {
        iteration: ctx.iteration,
        consecutive: ctx.consecutiveWebLookupFailureIterations,
        signals: _roundSignals.length,
        allFailed: ctx.allFailed
      });
    } else {
      ctx.currentMessage = ctx._buildToolResultMessage(ctx.toolResults).text + '\n\n[SYSTEM: ' + guidance + ']';
    }
    ctx.currentMessage = ctx._injectSteerIfPresent(ctx.currentMessage, ctx.getSteerMessages);
    return {
      __loopControl: "continue"
    };
  }
  ctx.consecutiveFailureIterations++;
  ctx.consecutiveWebLookupFailureIterations = 0;

  // ── Capacity Checkpoint 3: Error Escalation ──────────────────
  // On repeated failures, consider resetting context or replanning.
  try {
    const _capacityFlow3 = require('../capacityFlow');
    let _estimateTokensFn3;
    try {
      _estimateTokensFn3 = require('../tokenUsageService').estimateTokens;
    } catch {
      /* fallback */
    }
    if (typeof _estimateTokensFn3 !== 'function') {
      _estimateTokensFn3 = text => ctx._simpleTokenEstimate(text || '');
    }
    // Per-message memo (see sites above); fail-soft to the original inline reduce.
    let _usedTokens3;
    try {
      _usedTokens3 = require('../messageTokenTally').sumMessageTokens(ctx.conversationMessages, _estimateTokensFn3, process.env);
    } catch {
      _usedTokens3 = ctx.conversationMessages.reduce((sum, m) => sum + _estimateTokensFn3(typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '')), 0);
    }
    const _contextWindow3 = ctx.effectiveChatOpts?.contextWindowTokens || require('../../constants/contextWindowDefaults').resolveFallbackWindow(process.env);
    const _recentErrors = ctx.toolResults.map(tr => tr?.result?.error).filter(Boolean);
    const errCheck = _capacityFlow3.errorEscalationCheckpoint({
      consecutiveErrors: ctx.consecutiveFailureIterations,
      recentErrors: _recentErrors,
      usedTokens: _usedTokens3,
      contextWindow: _contextWindow3
    });
    if (errCheck.decision === _capacityFlow3.CapacityDecision.VerifyReplan) {
      // Save canonical state snapshot before resetting context for replan
      try {
        const _canonicalState = require('../canonicalState');
        const snapshot = _canonicalState.buildSnapshot({
          messages: ctx.conversationMessages,
          toolCallLog: ctx.toolCallLog,
          model: ctx.effectiveChatOpts?.model,
          workspace: ctx.effectiveChatOpts?.cwd || process.cwd()
        });
        _canonicalState.save(snapshot);
        // Inject snapshot as replan context so the model knows prior state
        const replanPrompt = _canonicalState.formatAsPrompt(snapshot);
        ctx.currentMessage += `\n\n${replanPrompt}`;
      } catch {
        /* canonical state is best-effort */
      }
      ctx.conversationMessages = _capacityFlow3.applyDecision(errCheck.decision, ctx.conversationMessages, {
        estimateTokens: _estimateTokensFn3,
        contextWindow: _contextWindow3
      });
    }
    // Drive coherence state from error escalation checkpoint
    try {
      const {
        getCoherenceState
      } = require('../coherenceState');
      const csm3 = getCoherenceState();
      csm3.transition(errCheck);
      if (errCheck.decision !== _capacityFlow3.CapacityDecision.None) {
        csm3.completeOperation();
      }
    } catch {
      /* coherence tracking is optional */
    }
  } catch {
    /* best-effort */
  }

  // Classify failures for targeted guidance
  const errors = ctx.toolResults.map(tr => {
    const err = tr?.result?.error;
    if (!err) {
      return '';
    }
    if (typeof err === 'string') {
      return err.toLowerCase();
    }
    if (typeof err === 'object') {
      const text = [err.code, err.message, err.hint].filter(Boolean).join(' ');
      return text.toLowerCase();
    }
    return String(err).toLowerCase();
  });
  const hasPermDenied = errors.some(e => e.includes('denied') || e.includes('permission'));
  const hasUnknownTool = errors.some(e => e.includes('unknown tool'));
  const hasNetwork = errors.some(e => e.includes('network') || e.includes('timeout') || e.includes('404') || e.includes('econnrefused'));
  const hasLoopDetected = errors.some(e => e.includes('loopdetector') || e.includes('loop detected'));
  if (ctx.consecutiveFailureIterations >= ctx.MAX_CONSECUTIVE_FAILURES) {
    // ── 面对未知:放弃前先主动探索一次(提升对未知的鲁棒性)────────────
    // 在「诚实放弃」之前,先判断这串失败是不是撞上了知识盲区(未知工具/陌生
    // 概念/无法归类的错误)。若是,且探索预算未耗尽,就注入一条「先去查清事实」
    // 的指令(列真实工具 / web 检索 / 探查环境),让下一轮带着事实重试,而不是
    // 直接把球踢给用户。有界(_unknownProbesUsed 上限),探索仍失败才回到下面的
    // 放弃链 —— 主动想办法一次,绝不无谓纠缠。
    if (ctx._envFlagEnabled(process.env.KHY_UNKNOWN_EXPLORATION, true)) {
      try {
        const _ue = require('../unknownExploration');
        const _gap = _ue.detectKnowledgeGap({
          errors,
          hasUnknownTool,
          hasNetwork,
          consecutiveFailures: ctx.consecutiveFailureIterations
        });
        let _availableTools = [];
        try {
          const _toolsRegistry = require('../../tools');
          _availableTools = Array.from(_toolsRegistry.getAll().values()).map(t => ({
            name: t && t.name,
            description: t && t.description
          }));
        } catch (e) {
          ctx._tripwire(e, 'loop.unknownProbe.toolList'); /* 降级为无清单,planProbe 仍可走 web/env */
        }
        const _probe = _ue.planProbe(_gap, {
          availableTools: _availableTools,
          probesUsed: ctx._unknownProbesUsed
        });
        if (_probe) {
          ctx._unknownProbesUsed += 1;
          ctx._loopBreadcrumb('nudge-continue', {
            iteration: ctx.iteration,
            nudge: 'unknownExploration',
            action: _probe.action,
            gapType: _gap.gapType
          });
          ctx.consecutiveFailureIterations = 0; // 给这次主动探索一个干净的重试窗口
          ctx.currentMessage = ctx._buildToolResultMessage(ctx.toolResults).text + '\n\n' + _probe.directive;
          ctx.currentMessage = ctx._injectSteerIfPresent(ctx.currentMessage, ctx.getSteerMessages);
          return {
            __loopControl: "continue"
          };
        }
      } catch (e) {
        ctx._tripwire(e, 'loop.unknownExploration'); /* 探索尽力而为;失败则继续走原放弃链 */
      }
    }

    // Build context-aware guidance instead of blanket "STOP"
    const hints = [];
    if (hasPermDenied) {
      hints.push('Some tools were denied by the user — skip those tools or ask the user to approve.');
    }
    if (hasUnknownTool) {
      hints.push('Some tool names were not recognized — check available tools and use correct names.');
    }
    if (hasNetwork) {
      hints.push('Network requests are failing — the environment may be offline or restricted. Use local knowledge instead.');
    }
    if (hasLoopDetected) {
      hints.push('Loop detection triggered — change your approach completely.');
    }
    const guidance = hints.length > 0 ? hints.join(' ') : 'Multiple approaches have failed.';
    ctx.currentMessage = ctx._buildToolResultMessage(ctx.toolResults).text + '\n\n[SYSTEM: Tool calls have failed for ' + ctx.consecutiveFailureIterations + ' consecutive iterations. ' + guidance + ' 请坦诚告知用户你目前的能力限制，说明已完成的部分和无法完成的部分，并给出可行的替代建议。不要假装能做到实际做不到的事。]';
    ctx.currentMessage = ctx._injectSteerIfPresent(ctx.currentMessage, ctx.getSteerMessages);
    const summaryResult = await ctx.chat(ctx.currentMessage, {
      ...ctx.effectiveChatOpts,
      _isFollowUp: true
    });
    if (summaryResult && summaryResult.tokenUsage) {
      ctx._accumUsage(ctx._usageTotals, summaryResult.tokenUsage);
    }
    const summaryText = summaryResult?.reply || 'Tool calls failed repeatedly.';
    return {
      __loopControl: "return",
      value: ctx._finalExit('consecutive-failure', false, {
        finalResponse: ctx._stripToolCalls(ctx._stripExecutionPlan(summaryText)),
        toolCallLog: ctx.toolCallLog,
        iterations: ctx.iteration,
        provider: summaryResult?.provider || ctx.lastResult?.provider,
        tokenUsage: ctx._cumulativeUsage(ctx._usageTotals, summaryResult?.tokenUsage),
        consecutiveFailureBailout: true,
        conversationMessages: ctx.conversationMessages,
        executedCallKeys: ctx.executedCallKeys
      })
    };
  }
  return {
    __loopControl: null
  };
}

module.exports = { runAllFailedPath };
