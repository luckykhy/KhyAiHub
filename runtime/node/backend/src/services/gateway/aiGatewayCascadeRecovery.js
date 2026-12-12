"use strict";
async function recoverCascadeNetwork(ctx) {
  // ── 瞬态网络抖动整轮自愈 ────────────────────────────────────────────────
  // 级联穷尽全部适配器后,若真实尝试均非「硬确定性失败」且至少一次属网络抖动类
  // (ECONNRESET / socket hang up / 502 / 503 / 504 / 超时等),退避等待后清除相关
  // 通道的瞬态冷却并重跑整轮级联,给网络恢复「几轮」机会,而非一轮耗尽直接甩
  // 「所有 AI 通道均不可用」墙。受轮次上限(cascadeJitterRetryRounds)、墙钟硬死线
  // (KHY_GATEWAY_HARD_TIMEOUT)与级联总次数封顶(_gatewayHardDeadline)约束,杜绝病态 churn。
  // [181] 二期(消费点二):环境级(跨通道网络不可达)命中时不跑 jitter 轮,直接交「等待网络恢复」。
  if (ctx.cascadeJitterRetryRounds > 0 && ctx._cascadeJitterRound < ctx.cascadeJitterRetryRounds && !ctx.gatewayAbort.signal.aborted && !ctx._isEnvOutageActive(ctx._envGuard, ctx.allAttempts) // [181] 二期:环境级前置(回滚面见 _envGuard.policyOn)
  ) {
    const _realFailures = ctx.allAttempts.filter(a => a && !a.virtualSkip);
    const _anyJitter = _realFailures.some(a => ctx._isNetworkJitterLikeFailure(String(a.errorType || ''), a.error || '', Number(a.statusCode || 0)));
    const _allRetryable = _realFailures.length > 0 && _realFailures.every(a => !ctx._isHardDeterministicAttempt(a));
    if (_anyJitter && _allRetryable) {
      ctx._cascadeJitterRound += 1;
      const waitMs = Math.round(Math.min(12000, 1000 * Math.pow(2, ctx._cascadeJitterRound - 1)) + Math.random() * 500);
      await new Promise(r => setTimeout(r, waitMs));
      // 清除本轮真实失败通道的冷却缓存,让下一轮获得真实尝试而非 virtual-skip。
      // 仅清真实失败者;本轮 virtual-skip 的通道(冷却来自更早请求)继续由冷却自愈
      // ticker / fast-fail probe 放行,避免越权清除确定性的冷却状态。
      const _clearedKeys = new Set();
      for (const a of _realFailures) {
        if (a.adapterKey && !_clearedKeys.has(a.adapterKey)) {
          _clearedKeys.add(a.adapterKey);
          try {
            await ctx.self._clearAdapterFailure(ctx.scopedAdapterKey(a.adapterKey));
          } catch {
            /* fail-soft */
          }
        }
      }
      ctx.emitStatus(`检测到网络抖动(${_realFailures.length} 个通道失败)，第 ${ctx._cascadeJitterRound}/${ctx.cascadeJitterRetryRounds} 轮整轮自愈重试（等待 ${waitMs}ms，已清除 ${_clearedKeys.size} 个通道的瞬态冷却）`);
      // 重置级联与预算计数后从头重跑本轮(轮次上限 + 硬死线约束总量)。
      ctx.retryBudgetState.totalAdapterAttempts = 0;
      ctx.retryBudgetState.totalRetryDelayMs = 0;
      ctx._triedAdapters = new Set();
      ctx._resetEnvOutagePass(ctx._envGuard, ctx.allAttempts); // [181] 二期:新一轮重置证据窗口(防上轮证据误判)
      ctx._adapterIdx = 0;
      return true;
    }
  }

  // ── 断网自动续传:等待网络恢复后自动重跑级联 ──────────────────────────────
  // 整轮自愈轮次用尽(或已关闭)后,若失败集合仍属「可恢复网络类」(至少一条抖动信号、
  // 无硬确定性失败),不立即甩墙,而是进入「等待网络恢复」状态:周期性轻探失败通道,
  // 一旦探活成功即清除瞬态冷却并从头重跑级联。受 KHY_GATEWAY_NETWORK_RESUME_MAX_MS
  // 与既有墙钟硬死线双约束;用户 abort 立即退出;每次探活视为网关活动(续命 idle
  // 看门狗),状态行持续上报「动作+目标+进度」。仅前台用户请求且重试预算 >1 参与。
  if (ctx._networkResumeEnabled && ctx._resumeCyclesUsed < ctx._resumeCycleMax && ctx.requestSource === 'foreground' && ctx.retryBudgetState.baseMaxTotalAttempts > 1 && !ctx.gatewayAbort.signal.aborted) {
    const _realFailures = ctx.allAttempts.filter(a => a && !a.virtualSkip);
    const _anyJitter = _realFailures.some(a => ctx._isNetworkJitterLikeFailure(String(a.errorType || ''), a.error || '', Number(a.statusCode || 0)));
    const _allRetryable = _realFailures.length > 0 && _realFailures.every(a => !ctx._isHardDeterministicAttempt(a));
    if (_anyJitter && _allRetryable) {
      ctx._resumeCyclesUsed += 1;
      const _probeCandidate = _realFailures.find(a => ctx._isNetworkJitterLikeFailure(String(a.errorType || ''), a.error || '', Number(a.statusCode || 0)));
      const _probeKeys = _probeCandidate && _probeCandidate.adapterKey ? [_probeCandidate.adapterKey] : _realFailures.map(a => a.adapterKey).filter(Boolean);
      if (ctx._resumeWaitStartedAt === 0) {
        ctx._resumeWaitStartedAt = Date.now();
      }
      const _resumeStart = ctx._resumeWaitStartedAt;
      while (!ctx.gatewayAbort.signal.aborted) {
        const _elapsed = Date.now() - _resumeStart;
        if (_elapsed >= ctx._networkResumeMaxMs) {
          break;
        }
        if (ctx._gatewayHardDeadline && ctx._gatewayHardDeadline.exceeded(Date.now())) {
          break;
        }
        ctx._touchGatewayActivity();
        const _remainingSec = Math.max(0, Math.floor((ctx._networkResumeMaxMs - _elapsed) / 1000));
        ctx.emitStatus(`网络中断: 等待网络恢复后自动重试（已等待 ${Math.floor(_elapsed / 1000)}s，剩余上限 ${_remainingSec}s）`);
        let _recovered = false;
        for (const _pk of _probeKeys) {
          try {
            const _pr = await ctx.self.testAdapter(_pk, {
              quick: true,
              timeoutMs: ctx._networkResumeProbeTimeoutMs
            });
            if (ctx.self._isHealthyProbeResult(_pr)) {
              _recovered = true;
              break;
            }
          } catch {
            /* probe error → keep waiting */
          }
        }
        if (_recovered) {
          ctx.emitStatus('网络已恢复，正在自动重试全部通道');
          ctx._logGenerateDiagEvent('llm.network_resume_recovered', {
            waitedMs: Date.now() - _resumeStart,
            recoveredVia: _probeKeys.join(',')
          });
          for (const a of _realFailures) {
            if (a.adapterKey) {
              try {
                await ctx.self._clearAdapterFailure(ctx.scopedAdapterKey(a.adapterKey));
              } catch {
                /* fail-soft */
              }
            }
          }
          ctx.retryBudgetState.totalAdapterAttempts = 0;
          ctx.retryBudgetState.totalRetryDelayMs = 0;
          ctx._triedAdapters = new Set();
          ctx._resetEnvOutagePass(ctx._envGuard, ctx.allAttempts); // [181] 二期:探活成功,重置证据窗口,允许诚实重试
          ctx._adapterIdx = 0;
          ctx._resumeRecovered = true;
          return true;
        }
        await new Promise(resolve => {
          const t = setTimeout(resolve, ctx._networkResumePollMs);
          if (t.unref) {
            t.unref();
          }
          ctx.gatewayAbort.signal.addEventListener('abort', () => {
            clearTimeout(t);
            resolve();
          }, {
            once: true
          });
        });
      }
      const _waitedSec = Math.floor((Date.now() - _resumeStart) / 1000);
      if (_waitedSec >= 1) {
        ctx._resumeNote = `已等待网络恢复 ${_waitedSec}s 仍不可用，本次请求放弃。可修复网络/代理后说「继续」自动重试。\n\n`;
      }
    }
  }
  return false;
}

module.exports = { recoverCascadeNetwork };
