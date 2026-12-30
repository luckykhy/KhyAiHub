"use strict";
async function runInlineToolPath(ctx) {
  ctx._loopBreadcrumb('tool-exec-batching', {
    iteration: ctx.iteration,
    calls: ctx.toolCalls.length
  });
  // ── Order-preserving batched execution (s02) ──
  // Replaces the old "all-parallel-then-all-sequential" split (which reordered
  // tool calls relative to how the model emitted them) with contiguous
  // concurrency-safe batching, mirroring CC's partitionToolCalls. Runs of
  // concurrency-safe calls become one parallel batch; each unsafe call is
  // isolated into its own serial batch. Batch order follows the original call
  // order, so a serial call (e.g. `rm`) always executes between the safe calls
  // that precede and follow it: [readA, readB, rm, readC] →
  // [parallel(A,B), serial(rm), parallel(C)].
  //
  // Concurrency-safety is resolved through the registry with name-variant
  // expansion (resolveConcurrencySafe), so shell/bash aliases recover their
  // content-aware verdict (bash "ls" → safe, bash "rm" → unsafe) that a bare
  // registry.get('shell_command') would miss.
  let toolRegistry;
  try {
    toolRegistry = require('../../tools');
  } catch {
    toolRegistry = null;
  }
  const {
    partitionIntoBatches
  } = require('./toolExecutionEngine');
  const _execBatches = partitionIntoBatches(ctx.toolCalls, toolRegistry, ctx.effectiveChatOpts?.cwd);

  // Halt flag: circuit-breaker / interrupt / session-abort stop all remaining batches.
  let _haltBatches = false;
  for (const _batch of _execBatches) {
    // Interrupt / session-abort between batches stops all remaining tool work.
    if (_haltBatches) {
      break;
    }
    if (ctx.interruptSignal && ctx.interruptSignal.interrupted) {
      break;
    }
    if (ctx.parentAbort && ctx.parentAbort.signal.aborted) {
      break;
    }

    // Reuse the existing parallel/sequential execution bodies unchanged by
    // feeding them this batch's calls. A single-element parallel batch falls
    // through to the sequential body (one safe call), which is correct.
    const parallelCalls = _batch.parallel ? _batch.calls.slice() : [];
    const sequentialCalls = _batch.parallel ? [] : _batch.calls.slice();

    // Execute parallel calls via toolCalling.executeTool (includes permission system)
    if (parallelCalls.length >= 2) {
      if (ctx.onParallelBatch) {
        ctx.onParallelBatch(parallelCalls, ctx.iteration);
      }
      const toolCalling = require('./toolCalling');
      const _executeOneParallel = async call => {
        ctx.totalToolCalls++;
        if (!call._toolUseId) {
          call._toolUseId = `loop_${Math.random().toString(36).slice(2, 10)}`;
        }
        if (ctx.onToolCall) {
          const _callCtx = ctx._onToolCallOnce(call.name, call.params, ctx.iteration, call._toolUseId || null);
          if (_callCtx && typeof _callCtx === 'object') {
            call._traceContext = {
              ...(call._traceContext || {}),
              ..._callCtx
            };
          }
        }

        // Hook: PreToolUse — allow hooks to block or modify params
        if (ctx.hookSys) {
          try {
            const hr = await ctx.hookSys.trigger('PreToolUse', {
              toolName: call.name,
              params: call.params,
              iteration: ctx.iteration,
              _fileReadHashes: ctx.fileReadHashes,
              tier: ctx._harnessProfile && ctx._harnessProfile.tier,
              modelId: ctx.chatOpts && ctx.chatOpts.model || ctx.options && ctx.options.model || process.env.GATEWAY_PREFERRED_MODEL || ''
            });
            if (hr.blocked) {
              // Soft guards flag the block as approvable → offer a single user
              // approval instead of a hard failure. Approval stamps EXEC_APPROVED
              // so Stage 7 does not re-prompt; denial / no channel keeps the block.
              let _released = false;
              if (hr.approvable && typeof ctx.onControlRequest === 'function') {
                try {
                  const {
                    requestGuardApproval
                  } = require('../guardApproval');
                  const verdict = await requestGuardApproval({
                    toolName: call.name,
                    params: call.params,
                    reason: hr.reason,
                    source: hr.source,
                    onControlRequest: ctx.onControlRequest
                  });
                  if (verdict.allowed) {
                    call.params = verdict.params;
                    _released = true;
                  }
                } catch {
                  /* fall through to block */
                }
              }
              if (!_released) {
                const result = {
                  success: false,
                  error: `[Hook] ${hr.reason || 'Blocked by PreToolUse hook'}`
                };
                if (ctx.onToolResult) {
                  ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
                }
                return {
                  tool: call.name,
                  params: call.params,
                  result,
                  elapsed: 0,
                  _toolUseId: call._toolUseId || null
                };
              }
            }
            if (hr.context?.params) {
              call.params = hr.context.params;
            }
            // Idempotency stamp: PreToolUse already ran (and passed) here, so
            // executeTool's PreToolUse hard bottom skips re-running the same hooks
            // for this loop-driven call. Callers that bypass this loop carry no
            // stamp and therefore still get hooks run inside executeTool.
            try {
              const {
                HOOKS_EVALUATED
              } = require('../execApproval');
              // Stamp is intentionally ENUMERABLE: executeTool normalizes params
              // via a `{...params}` spread, which copies enumerable own symbols
              // but drops non-enumerable ones — so the idempotency marker must be
              // enumerable to survive into the funnel's alreadyHooked check.
              if (HOOKS_EVALUATED && call.params && typeof call.params === 'object') {
                call.params[HOOKS_EVALUATED] = true;
              }
            } catch {
              /* execApproval optional */
            }
          } catch {
            /* hook failure should not block tool execution */
          }
        }

        // Cross-turn repeat guard: BEFORE the in-turn detector. If this call
        // byte-matches one that already succeeded in recent conversation turns,
        // steer the model to answer from the existing result (or switch approach)
        // instead of silently re-running it and salvage-dumping again. Fail-soft.
        try {
          const _ctr = ctx.crossTurnRepeatDecision(call, ctx._recentToolSigs, ctx._crossTurnSteer, process.env);
          if (_ctr.steer) {
            const result = {
              success: false,
              _crossTurnSteer: true,
              _loopDetected: true,
              error: _ctr.message,
              _displayHint: _ctr.displayHint
            };
            if (ctx.onToolResult) {
              ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
            }
            return {
              tool: call.name,
              params: call.params,
              result,
              elapsed: 0,
              _toolUseId: call._toolUseId || null
            };
          }
        } catch {
          /* cross-turn guard is best-effort; never block execution */
        }

        // Loop detection: check before executing
        if (ctx.loopDetector) {
          const detection = ctx.loopDetector.check(call.name, call.params);
          if (detection.stuck && (detection.level === 'circuit_breaker' || detection.level === 'critical')) {
            if (detection.level === 'circuit_breaker') {
              ctx._circuitBroken = true;
            } // force a tools-free closing turn after this batch
            const result = {
              success: false,
              error: `[LoopDetector:${detection.detector}] ${detection.message}\n\n[STOP] 你已经多次尝试相同的操作且没有进展。不要再重试。请直接用已有信息回答用户问题，或坦诚告知无法完成。`,
              _loopDetected: true
            };
            if (ctx.onToolResult) {
              ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
            }
            return {
              tool: call.name,
              params: call.params,
              result,
              elapsed: 0,
              _toolUseId: call._toolUseId || null
            };
          }
          if (detection.level === 'warning' && detection.message) {
            // Attach warning to result so it appears in tool result message
            call._loopWarning = detection.message;
          }
        }

        // Dedup: skip tool calls already executed with identical params (success or failure)
        // ToolCallGuardrail（借鉴 Hermes Agent）: 区分 idempotent/mutating 分级响应
        //
        // Read-only tools exemption (对标 DeepSeek-TUI/Hermes):
        //   - read_file, grep, glob, ls, search, quote, data_fetch 等只读工具
        //     在文件内容发生变化后允许重新执行（read-after-write 合法场景）
        //   - 阈值: 只读工具允许 3 次相同调用 (vs mutating 工具 1 次)
        // DEDUP_READ_ONLY_TOOLS 为模块常量(见文件顶部 Constants 区),避免每调用重建。
        const isReadOnlyTool = ctx.DEDUP_READ_ONLY_TOOLS.has(call.name);
        const isObservationCall = ctx._isObservationCall(call);
        // Web/search tools are read-only but, unlike a read-after-write file read,
        // an identical repeated query returns identical results and only burns the
        // budget. Flag them so the repeat tolerance below can be tightened without
        // affecting file reads.
        let _isSearchToolName = false;
        try {
          _isSearchToolName = require('./toolLoopDetector')._isSearchTool(call.name);
        } catch {
          /* best effort */
        }
        const dedupKey = JSON.stringify({
          t: call.name,
          p: ctx._executionParams(call.params)
        });
        const prevExec = ctx.executedCallKeys.get(dedupKey);
        if (prevExec && isObservationCall && !ctx._isFailedToolResult(prevExec.result)) {
          // 历史观察结果只作证据，不应阻止下一轮重新测量。
          ctx.executedCallKeys.delete(dedupKey);
        }
        if (prevExec) {
          // Read-only tools: check if file content changed since last execution
          if (isReadOnlyTool) {
            const filePath = call.params?.file_path || call.params?.path || call.params?.filePath;
            if (filePath) {
              const currentHash = ctx._fileContentHash(filePath);
              const prevHash = ctx.fileReadHashes.get(filePath);
              if (currentHash && prevHash && currentHash !== prevHash) {
                // File content changed — allow re-execution (read-after-write)
                ctx.executedCallKeys.delete(dedupKey);
                // Fall through to execute
              }
            }
          }
        }
        // Re-check after possible exemption
        const prevExecFinal = ctx.executedCallKeys.get(dedupKey);
        if (prevExecFinal) {
          prevExecFinal.count++;

          // Read-only tools tolerate up to 3 identical calls (read-after-write is
          // legitimate). Web/search tools are the exception: an identical repeated
          // query returns identical results, so cap them at 1 -> dedup from the 2nd
          // identical call. Genuine pagination/drill-down changes params and takes a
          // different dedupKey, so it is unaffected by this cap.
          const _readOnlyRepeatLimit = _isSearchToolName ? 1 : 3;
          if (ctx._isFailedToolResult(prevExecFinal.result)) {
            // Failed results are retryable: drop the stale failure record and let
            // the call re-execute. LoopDetector (checked above) still circuit-breaks
            // a genuinely stuck retry loop, so this cannot spin forever.
            ctx.executedCallKeys.delete(dedupKey);
          } else if (isReadOnlyTool && prevExecFinal.count <= _readOnlyRepeatLimit) {
            // Allow re-execution — don't dedup yet
          } else {
            // Guardrail 分级判定
            let guardrailResult;
            try {
              const {
                toolCallGuardrail
              } = require('./toolGuards');
              guardrailResult = toolCallGuardrail(call.name, call.params, prevExecFinal.resultHash);
            } catch {
              guardrailResult = {
                level: 'allow'
              };
            }
            if (guardrailResult.level === 'critical') {
              // 变更工具重复执行且结果相同 → 阻止
              const result = {
                success: false,
                error: `[ToolCallGuardrail:critical] ${guardrailResult.reason}`,
                _loopDetected: true,
                _deduped: true
              };
              if (ctx.onToolResult) {
                ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
              }
              return {
                tool: call.name,
                params: call.params,
                result,
                elapsed: 0,
                _toolUseId: call._toolUseId || null
              };
            }
            const result = {
              ...prevExecFinal.result,
              _deduped: true,
              _dedupNote: `This exact call was already executed (attempt #${prevExecFinal.count}). Use the previous result.`
            };
            // Warning 级别：注入提示但不阻止
            if (guardrailResult.level === 'warning' && guardrailResult.injectedHint) {
              result._guardrailWarning = guardrailResult.injectedHint;
            }
            if (ctx.onToolResult) {
              ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
            }
            return {
              tool: call.name,
              params: call.params,
              result,
              elapsed: 0,
              _toolUseId: call._toolUseId || null
            };
          }
        }

        // Shell intent dedup: detect same-intent commands with different syntax
        // e.g. "ls ~/Desktop" vs "ls /c/Users/xxx/Desktop" → same intent "ls:desktop"
        // Path intent dedup: detect same-path access across FS tools (LS, read_file, etc.)
        // e.g. LS({path:"~/Desktop"}) vs LS({path:"/c/Users/xxx/Desktop"}) → same path "desktop"
        if (!prevExec || isObservationCall) {
          try {
            const {
              extractShellIntent,
              _isShellTool,
              extractPathIntent,
              _isFsTool,
              extractSearchIntent,
              _isSearchTool
            } = require('./toolLoopDetector');
            let intentKey = null;
            if (_isShellTool(call.name)) {
              const intent = extractShellIntent(call.params?.command || call.params?.cmd);
              if (intent) {
                intentKey = `__intent__:shell:${intent}`;
              }
            } else if (_isFsTool(call.name)) {
              // Mutating FS tools (edit_file, write_file, …): the fspath
              // intent key is path-only and too coarse — two different
              // edits to the same file would collide.  Skip intent dedup
              // for them; the exact-key dedup handles genuine duplicates.
              if (isObservationCall) {
                const pathIntent = extractPathIntent(call.name, call.params);
                if (pathIntent) {
                  intentKey = `__intent__:fspath:${pathIntent}`;
                }
              }
            } else if (_isSearchTool(call.name)) {
              // Semantically-similar web searches with DIFFERENT query strings escape
              // the exact-key dedup; collapse them by keyword-set so the model can't
              // burn the budget re-asking the same question three different ways.
              const searchIntent = extractSearchIntent(call.params);
              if (searchIntent) {
                intentKey = `__intent__:search:${searchIntent}`;
              }
            }
            if (intentKey) {
              // Intent-repeat block threshold. Shell/FS-path intents keep the
              // original tolerance (block on the 3rd same-intent attempt) so a
              // legitimate retry with corrected syntax/path is not punished. Search
              // intent is tightened to block on the 2nd same-intent attempt: a
              // reformulated same-question web search carries no new info and wastes
              // budget, while real pagination/drill-down changes the keyword set and
              // therefore yields a different intent key.
              const _blockThreshold = intentKey.startsWith('__intent__:search:') ? 1 : 2;
              const prevIntent = ctx.executedCallKeys.get(intentKey);
              if (isObservationCall && prevIntent && !ctx._isFailedToolResult(prevIntent.result)) {
                ctx.executedCallKeys.delete(intentKey);
              }
              const currentIntent = ctx.executedCallKeys.get(intentKey);
              if (!isObservationCall && currentIntent && currentIntent.count >= _blockThreshold && !ctx._isFailedToolResult(currentIntent.result)) {
                const result = {
                  ...currentIntent.result,
                  _deduped: true,
                  _dedupNote: `Same target "${intentKey}" already attempted ${currentIntent.count} times with different tools/syntax.\n[STOP] 不要再重试。请直接用已有信息回答用户，或告知无法完成并建议替代方案。`,
                  _loopDetected: true
                };
                if (ctx.onToolResult) {
                  ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
                }
                return {
                  tool: call.name,
                  params: call.params,
                  result,
                  elapsed: 0,
                  _toolUseId: call._toolUseId || null
                };
              }
              if (prevIntent) {
                prevIntent.count++;
              } else {
                ctx.executedCallKeys.set(intentKey, {
                  result: null,
                  count: 1
                });
              }
            }
          } catch {
            /* best effort */
          }
        }
        if (ctx.loopDetector) {
          ctx.loopDetector.recordCall(call.name, call.params);
        }

        // Proactive platform command rewriting (parallel path)
        if (ctx._matchesShellDispatchName(call.name) && call.params?.command) {
          const rewritten = ctx._proactivePlatformRewrite(call.params.command);
          if (rewritten !== call.params.command) {
            call.params = {
              ...call.params,
              command: rewritten,
              _originalCommand: call.params.command
            };
          }
        }

        // Shell command safety check (parallel path)
        if (ctx._matchesShellDispatchName(call.name) && call.params?.command) {
          const safety = ctx.analyzeCommand(call.params.command);
          if (!safety.safe) {
            const result = {
              success: false,
              error: `[ShellSafety] Command blocked (${safety.maxSeverity}): ${safety.risks.filter(r => r.severity === 'critical').map(r => r.detail).join('; ')}`
            };
            if (ctx.onToolResult) {
              ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
            }
            return {
              tool: call.name,
              params: call.params,
              result,
              elapsed: 0,
              _toolUseId: call._toolUseId || null
            };
          }
          // Exec approval check (multi-level permission)
          if (ctx._execApproval) {
            const approval = ctx._execApproval.checkCommand(call.params.command);
            const verdict = await ctx._resolveExecApproval(call, approval, ctx.onControlRequest, ctx.parentAbort.signal,
            // Human-time: the approval wait is not loop idle (105 P-04).
            () => {
              ctx.lastActivityTime = Date.now();
            });
            if (verdict === 'deny') {
              const result = {
                success: false,
                denied: true,
                error: `[ExecApproval] ${approval.reason} (risk: ${approval.risk})`
              };
              if (ctx.onToolResult) {
                ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
              }
              return {
                tool: call.name,
                params: call.params,
                result,
                elapsed: 0,
                _toolUseId: call._toolUseId || null
              };
            }
          }
        }
        const start = Date.now();
        const diagSpanId = ctx.diagnostics.emitToolCall(call.name, call.params, {
          traceId: ctx.diagTraceId,
          requestId: ctx.requestId
        });
        if (ctx.traceAudit) {
          try {
            ctx.traceAudit.logEvent('agent.tool.call', {
              requestId: ctx.requestId,
              toolName: call.name,
              params: call.params,
              iteration: ctx.iteration,
              parallel: true
            }, {
              sessionId: ctx.traceSessionId,
              traceId: ctx.diagTraceId,
              requestId: ctx.requestId,
              source: 'tool-loop',
              visibility: 'summary'
            });
          } catch {
            /* non-critical */
          }
        }
        const writeCtx = ctx._captureWriteFileDiffContext(call);
        let result;

        // Phase 7: Check streaming executor cache before executing
        // 用循环自己持有的执行器：适配器不一定把 _streamingExecutor 回传，
        // 回传缺失时这里会静默退化成「再执行一遍」。
        const _seExec = ctx._streamingExec || ctx.aiResult?._streamingExecutor;
        if (_seExec) {
          const cached = _seExec.getResultById(call._toolUseId) || _seExec.getResultByHash(call.name, call.params);
          if (cached) {
            result = cached.output || cached;
            if (result && typeof result === 'object') {
              result._preExecuted = true;
            }
          }
        }
        if (!result) {
          // interruptBehavior consumption: tools declaring 'block' receive a
          // derived signal that withholds a user interrupt until the tool
          // finishes, bounded by KHY_TOOL_INTERRUPT_BLOCK_MAX_MS. 'cancel'
          // (default) / gate off → raw parent signal passthrough (verbatim
          // legacy cancel path, byte-identical).
          const _ibPlan = ctx._buildToolInterruptPlan(call.name, ctx._toolAbortSig);
          try {
            result = await toolCalling.executeTool(call.name, ctx._executionParams(call.params), {
              sessionId: ctx.traceSessionId,
              callId: call._collaborationCallId || call.id || call.callId,
              ...ctx.options?.collaborationTraceContext,
              traceId: ctx.diagTraceId,
              requestId: ctx.requestId,
              // 按回合原子回滚：把本回合的 turnId 下发到每个工具的 traceContext，
              // 写工具据此把 pre-edit 快照归入当前 turn（无 turn → 优雅降级）。
              turnId: ctx._turnId,
              onControlRequest: ctx.onControlRequest,
              // 工具执行中的进度事件（如 ComputerUse 每步迭代）→ 透传给宿主 onIteration
              onProgress: payload => {
                if (typeof ctx.onIteration !== 'function') {
                  return;
                }
                try {
                  ctx.onIteration(ctx.iteration, payload);
                } catch {
                  /* 进度回调不得中断执行 */
                }
              },
              // ESC / 用户中断 → 取消在途工具(门控 KHY_TOOL_ABORT_SIGNAL,关 → null,byte-identical)。
              abortSignal: _ibPlan.signal,
              // Original human NL intent for the deterministic intent arbiter
              // ([DESIGN-ARCH-041]). Model-free / network-free 防误触 pre-route; only
              // consulted when KHY_INTENT_ARBITER=on (default off → unused field,
              // byte-identical). Always the ORIGINAL user message, never system nudges.
              intentText: ctx.originalUserMessage,
              // Thread the executing model so the metaConstraint capability floor
              // ([DESIGN-ARCH-034]) can allocate locks against THIS model's tier.
              model: ctx.effectiveChatOpts?.model || ctx.options?.model || process.env.GATEWAY_PREFERRED_MODEL || '',
              // Authenticated user (when the loop carries identity) so tools like
              // image_generate can honor per-user preferences; undefined = global.
              userId: ctx.options?.userId,
              // P0.3: pass a capped parent-conversation snapshot only for agent-spawn calls.
              ...ctx._agentParentConversation(call.name, ctx.conversationMessages),
              ...(call._traceContext || {})
            });
          } catch (err) {
            const {
              ToolError
            } = require('./toolError');
            const te = ToolError.isToolError(err) ? err : ToolError.fromGenericError(err);
            result = {
              ...te.toStructuredResult(),
              _aiContext: te.toAIContext()
            };
          }
          _ibPlan.cleanup();
          // Honest CN notice when the bounded block-wait expired → forced cancel.
          if (_ibPlan.timedOut()) {
            result = ctx._annotateInterruptTimeout(result, call.name, _ibPlan.maxMs);
          }
        }
        result = await ctx._recoverOpenAppAfterShellFailure(call, result, ctx.userMessage, toolCalling, {
          sessionId: ctx.traceSessionId,
          traceId: ctx.diagTraceId,
          requestId: ctx.requestId
        });
        result = await ctx._recoverWebSearchAfterShellFailure(call, result, ctx.userMessage, toolCalling, {
          sessionId: ctx.traceSessionId,
          traceId: ctx.diagTraceId,
          requestId: ctx.requestId
        });
        // Platform hint: inject corrective hint when commands fail due to wrong-OS syntax
        if (result && !result.success && /^(shell_command|shellcommand|shellCommand|bash|powershell|cmd|pwsh|execute_command)$/i.test(call.name)) {
          const _cmdStr = String(call.params?.command || call.params?.cmd || '');
          if (process.platform === 'win32') {
            const _winHint = ctx._getWindowsCommandHint(_cmdStr);
            if (_winHint) {
              result.error = (result.error || '') + '\n[Windows Hint] ' + _winHint;
            }
          } else {
            const _linuxHint = ctx._getLinuxCommandHint(_cmdStr);
            if (_linuxHint) {
              result.error = (result.error || '') + '\n[Linux Hint] ' + _linuxHint;
            }
          }
        }
        ctx.diagnostics.emitToolResult(diagSpanId, result, result?.error ? result.error : null, {
          traceId: ctx.diagTraceId,
          requestId: ctx.requestId
        });
        if (ctx.traceAudit) {
          try {
            ctx.traceAudit.logEvent('agent.tool.result', {
              requestId: ctx.requestId,
              toolName: call.name,
              success: !!result?.success,
              denied: !!result?.denied,
              error: result?.error || null,
              iteration: ctx.iteration,
              parallel: true
            }, {
              sessionId: ctx.traceSessionId,
              traceId: ctx.diagTraceId,
              requestId: ctx.requestId,
              source: 'tool-loop',
              visibility: 'summary'
            });
          } catch {
            /* non-critical */
          }
        }
        // Track ALL executed calls for dedup (not just failures)
        const _resultStr = typeof result === 'string' ? result : JSON.stringify(result || '');
        let _rHash = 0;
        const _rS = _resultStr.slice(0, 4096);
        for (let _ri = 0; _ri < _rS.length; _ri++) {
          _rHash = (_rHash << 5) - _rHash + _rS.charCodeAt(_ri) | 0;
        }
        ctx.executedCallKeys.set(dedupKey, {
          result,
          count: 1,
          resultHash: _rHash.toString(36)
        });
        // Update shell/path intent key with execution result
        try {
          const {
            extractShellIntent,
            _isShellTool,
            extractPathIntent,
            _isFsTool,
            extractSearchIntent,
            _isSearchTool
          } = require('./toolLoopDetector');
          let _intentKey = null;
          if (_isShellTool(call.name)) {
            const _si = extractShellIntent(call.params?.command || call.params?.cmd);
            if (_si) {
              _intentKey = `__intent__:shell:${_si}`;
            }
          } else if (_isFsTool(call.name)) {
            const _pi = extractPathIntent(call.name, call.params);
            if (_pi) {
              _intentKey = `__intent__:fspath:${_pi}`;
            }
          } else if (_isSearchTool(call.name)) {
            const _se = extractSearchIntent(call.params);
            if (_se) {
              _intentKey = `__intent__:search:${_se}`;
            }
          }
          if (_intentKey) {
            const _prev = ctx.executedCallKeys.get(_intentKey);
            if (_prev) {
              _prev.result = result;
            } else {
              ctx.executedCallKeys.set(_intentKey, {
                result,
                count: 1
              });
            }
          }
        } catch {
          /* best effort */
        }
        // ToolCallGuardrail: 记录执行结果（供后续 critical 判定）
        try {
          const {
            toolCallGuardrailRecordResult
          } = require('./toolGuards');
          toolCallGuardrailRecordResult(call.name, call.params, _resultStr.slice(0, 4096));
        } catch {
          /* ignore */
        }

        // Content-fingerprint: cache hash after successful read_file
        if (/^(read_file|readFile)$/i.test(call.name) && result?.success) {
          const fp = call.params?.path || call.params?.file_path;
          if (fp) {
            try {
              const abs = ctx.path.resolve(process.env.KHYQUANT_CWD || process.cwd(), fp);
              const hash = ctx._fileContentHash(abs);
              if (hash) {
                try {
                  const st = ctx.fs.statSync(abs);
                  ctx.fileReadHashes.set(abs, {
                    hash,
                    mtime: st.mtimeMs,
                    size: st.size
                  });
                } catch {
                  ctx.fileReadHashes.set(abs, {
                    hash,
                    mtime: null,
                    size: null
                  });
                }
              }
            } catch {
              /* best-effort */
            }
          }
        }
        if (ctx.loopDetector) {
          ctx.loopDetector.recordOutcome(call.name, call.params, result);
        }
        if (writeCtx && result && typeof result === 'object') {
          // Read AFTER content back from disk (tool-agnostic; covers multiedit /
          // notebook / deletion). 防呆: failure → null, write already succeeded.
          result._khyWriteDiff = ctx._finalizeWriteDiff(writeCtx);
        }
        // DESIGN-ARCH-048: record this tool turn into the full-fidelity replay
        // ledger (recording-side SSOT for deterministic replay). 防呆①: best-effort
        // after result exists; never mutates result/model-visible content nor throws.
        try {
          require('../domain/trajectory/trajectoryReplay/replayLedger').recordToolTurn({
            sessionId: ctx.traceSessionId,
            name: call.name,
            params: call.params,
            result,
            writeDiff: result && typeof result === 'object' ? result._khyWriteDiff : null
          });
        } catch {
          /* ledger is best-effort evidence; never break the hot path */
        }
        const elapsed = Date.now() - start;

        // Hook: PostToolUse — allow hooks to transform result
        if (ctx.hookSys) {
          try {
            const postHr = await ctx.hookSys.trigger('PostToolUse', {
              toolName: call.name,
              params: call.params,
              result,
              elapsed,
              _fileReadHashes: ctx.fileReadHashes
            });
            if (postHr.context?.result) {
              result = postHr.context.result;
            }
            if (postHr.context?.preventContinuation) {
              ctx._hookStopRequested = true;
              ctx._hookStopReason = postHr.context.stopReason || postHr.reason || '';
            }
          } catch {
            /* non-critical */
          }
        }
        if (ctx.onToolResult) {
          ctx.onToolResult(call.name, call.params, result, ctx.iteration, elapsed, call._toolUseId || null);
        }
        return {
          tool: call.name,
          params: call.params,
          result,
          elapsed,
          _loopWarning: call._loopWarning,
          _toolUseId: call._toolUseId || null
        };
      };

      // GAP 3: Bounded parallelism — cap concurrent tool executions at 8
      const MAX_PARALLEL_TOOLS = 8;
      let settled;
      try {
        const {
          runWithConcurrency
        } = require('../concurrencyLimiter');
        const concurrencyResult = await runWithConcurrency({
          tasks: parallelCalls.map(call => () => _executeOneParallel(call)),
          limit: MAX_PARALLEL_TOOLS,
          errorMode: 'continue'
        });
        settled = concurrencyResult.results.map(r => ({
          status: 'fulfilled',
          value: r
        }));
      } catch {
        // Fallback: unbounded if concurrencyLimiter unavailable
        settled = await Promise.allSettled(parallelCalls.map(call => _executeOneParallel(call)));
      }
      for (const s of settled) {
        if (s.status === 'fulfilled') {
          ctx.toolResults.push(s.value);
          ctx.toolCallLog.push({
            iteration: ctx.iteration,
            ...s.value
          });
          // G1: Inject LSP diagnostics from parallel tool results
          if (s.value.result?._lspDiagnostics) {
            ctx._turn.pushLspDiagnostics(s.value.result._lspDiagnostics);
          }
          // Plan progress for parallel calls
          if (ctx.executionPlan && ctx.onPlanProgress) {
            const stepIdx = ctx._matchToolCallToStep(s.value.tool, s.value.params, ctx.executionPlan, ctx.currentPlanStep);
            if (stepIdx >= 0) {
              const status = s.value.result && s.value.result.success ? 'completed' : 'error';
              ctx.onPlanProgress(stepIdx, status);
              ctx.executionPlan.steps[stepIdx].status = status;
              if (status === 'completed' && stepIdx >= ctx.currentPlanStep) {
                ctx.currentPlanStep = stepIdx + 1;
              }
            }
          }
          if (s.value.result && s.value.result.denied) {
            const _df = ctx._handleDenyFallback(s.value.tool, s.value.params, s.value.result);
            if (_df.stop) {
              return {
                __loopControl: "return",
                value: ctx._finalExit('deny-fallback-stop', false, {
                  finalResponse: ctx._stripToolCalls(ctx.aiResult.reply) + `\n\n${_df.message != null ? _df.message : ctx.chalk.yellow('⚠ Tool execution denied by user, stopping.')}`,
                  toolCallLog: ctx.toolCallLog,
                  iterations: ctx.iteration,
                  provider: ctx.aiResult.provider,
                  stopped: true
                })
              };
            }
            // _df.stop === false: 引导已注入 hint, 不 return, 继续循环让模型换方法。
          }
        } else {
          const entry = {
            tool: 'unknown',
            params: {},
            result: {
              success: false,
              error: s.reason?.message || 'Promise rejected'
            },
            elapsed: 0
          };
          ctx.toolResults.push(entry);
          ctx.toolCallLog.push({
            iteration: ctx.iteration,
            ...entry
          });
        }
      }
    } else if (parallelCalls.length === 1) {
      // A single concurrency-safe call in a parallel batch: run it through the
      // sequential body (no benefit to the parallel scheduler for one call).
      sequentialCalls.unshift(...parallelCalls);
    }

    // Execute sequential calls (this batch's serial calls, in order)
    ctx._loopBreadcrumb('tool-exec-sequential', {
      iteration: ctx.iteration,
      calls: sequentialCalls.length
    });
    for (const call of sequentialCalls) {
      // D9: Chunk-level interrupt — check between sequential tool calls
      // This allows interrupting a long chain of tool executions without
      // waiting for the entire iteration to complete
      if (ctx.interruptSignal && ctx.interruptSignal.interrupted) {
        break; // Exit tool execution early; interrupt is handled at iteration top
      }
      if (ctx.parentAbort && ctx.parentAbort.signal.aborted) {
        break; // Session-level cancellation
      }
      ctx.totalToolCalls++;

      // Skip legacy commands — they are handled by the existing REPL pipeline
      if (call.legacy) {
        ctx.toolResults.push({
          tool: '_legacy_cmd',
          params: call.params,
          result: {
            success: true,
            note: 'Executed via legacy command pipeline'
          }
        });
        ctx.toolCallLog.push({
          iteration: ctx.iteration,
          tool: '_legacy_cmd',
          params: call.params,
          result: {
            success: true
          },
          elapsed: 0
        });
        continue;
      }
      if (!call._toolUseId) {
        call._toolUseId = `loop_${Math.random().toString(36).slice(2, 10)}`;
      }
      if (ctx.onToolCall) {
        const _callCtx = ctx._onToolCallOnce(call.name, call.params, ctx.iteration, call._toolUseId || null);
        if (_callCtx && typeof _callCtx === 'object') {
          call._traceContext = {
            ...(call._traceContext || {}),
            ..._callCtx
          };
        }
      }

      // Content-fingerprint staleness check before edit
      if (/^(editFile|edit_file|edit)$/i.test(call.name)) {
        const fp = call.params?.file_path || call.params?.filePath || call.params?.path;
        if (fp) {
          try {
            const abs = ctx.path.resolve(process.env.KHYQUANT_CWD || process.cwd(), fp);
            const cachedEntry = ctx.fileReadHashes.get(abs);
            if (cachedEntry) {
              const currentHash = ctx._fileContentHash(abs);
              if (currentHash && currentHash !== cachedEntry.hash) {
                if (!call.params) {
                  call.params = {};
                }
                call.params._staleWarning = 'File changed since last read. Content may not match — consider re-reading first.';
                ctx.fileReadHashes.delete(abs);
              }
            }
          } catch {
            /* best-effort */
          }
        }
      }

      // Hook: PreToolUse — allow hooks to block or modify params (sequential path)
      if (ctx.hookSys) {
        try {
          const hr = await ctx.hookSys.trigger('PreToolUse', {
            toolName: call.name,
            params: call.params,
            iteration: ctx.iteration,
            _fileReadHashes: ctx.fileReadHashes,
            tier: ctx._harnessProfile && ctx._harnessProfile.tier,
            modelId: ctx.chatOpts && ctx.chatOpts.model || ctx.options && ctx.options.model || process.env.GATEWAY_PREFERRED_MODEL || ''
          });
          if (hr.blocked) {
            // Soft guards flag the block as approvable → offer a single user
            // approval instead of a hard failure. Approval stamps EXEC_APPROVED
            // so Stage 7 does not re-prompt; denial / no channel keeps the block.
            let _released = false;
            if (hr.approvable && typeof ctx.onControlRequest === 'function') {
              try {
                const {
                  requestGuardApproval
                } = require('../guardApproval');
                const verdict = await requestGuardApproval({
                  toolName: call.name,
                  params: call.params,
                  reason: hr.reason,
                  source: hr.source,
                  onControlRequest: ctx.onControlRequest
                });
                if (verdict.allowed) {
                  call.params = verdict.params;
                  _released = true;
                }
              } catch {
                /* fall through to block */
              }
            }
            if (!_released) {
              const result = {
                success: false,
                error: `[Hook] ${hr.reason || 'Blocked by PreToolUse hook'}`
              };
              if (ctx.onToolResult) {
                ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
              }
              ctx.toolResults.push({
                tool: call.name,
                params: call.params,
                result,
                elapsed: 0,
                _toolUseId: call._toolUseId || null
              });
              ctx.toolCallLog.push({
                iteration: ctx.iteration,
                tool: call.name,
                params: call.params,
                result,
                elapsed: 0
              });
              continue;
            }
          }
          if (hr.context?.params) {
            call.params = hr.context.params;
          }
          // Idempotency stamp (sequential path) — see parallel path above.
          try {
            const {
              HOOKS_EVALUATED
            } = require('../execApproval');
            // Stamp is intentionally ENUMERABLE so it survives executeTool's
            // `{...params}` normalization spread into the alreadyHooked check.
            if (HOOKS_EVALUATED && call.params && typeof call.params === 'object') {
              call.params[HOOKS_EVALUATED] = true;
            }
          } catch {
            /* execApproval optional */
          }
        } catch {
          /* hook failure should not block tool execution */
        }
      }

      // Cross-turn repeat guard (sequential path) — see parallel path above for
      // the rationale. Steer the model to answer-from-context / switch approach
      // rather than silently re-running a call that already succeeded earlier.
      try {
        const _ctr = ctx.crossTurnRepeatDecision(call, ctx._recentToolSigs, ctx._crossTurnSteer, process.env);
        if (_ctr.steer) {
          const result = {
            success: false,
            _crossTurnSteer: true,
            _loopDetected: true,
            error: _ctr.message,
            _displayHint: _ctr.displayHint
          };
          if (ctx.onToolResult) {
            ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
          }
          ctx.toolResults.push({
            tool: call.name,
            params: call.params,
            result,
            elapsed: 0,
            _toolUseId: call._toolUseId || null
          });
          ctx.toolCallLog.push({
            iteration: ctx.iteration,
            tool: call.name,
            params: call.params,
            result,
            elapsed: 0
          });
          continue;
        }
      } catch {
        /* cross-turn guard is best-effort; never block execution */
      }

      // Loop detection: check before executing
      if (ctx.loopDetector) {
        const detection = ctx.loopDetector.check(call.name, call.params);
        if (detection.stuck && (detection.level === 'circuit_breaker' || detection.level === 'critical')) {
          const result = {
            success: false,
            error: `[LoopDetector:${detection.detector}] ${detection.message}\n\n[STOP] 你已经多次尝试相同的操作且没有进展。不要再重试。请直接用已有信息回答用户问题，或坦诚告知无法完成。`,
            _loopDetected: true
          };
          if (ctx.onToolResult) {
            ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
          }
          ctx.toolResults.push({
            tool: call.name,
            params: call.params,
            result,
            elapsed: 0,
            _toolUseId: call._toolUseId || null
          });
          ctx.toolCallLog.push({
            iteration: ctx.iteration,
            tool: call.name,
            params: call.params,
            result,
            elapsed: 0
          });
          if (detection.level === 'circuit_breaker') {
            _haltBatches = true;
            ctx._circuitBroken = true;
            break;
          } // stop all remaining batches; force a tools-free closing turn
          continue;
        }
        // Warning: inject hint and tag the call for result message
        if (detection.level === 'warning' && detection.message) {
          ctx.currentMessage += `\n[LoopDetector warning: ${detection.message}]`;
          call._loopWarning = detection.message;
        }
      }

      // Dedup: skip tool calls already executed with identical params (success or failure)
      // ToolCallGuardrail（借鉴 Hermes Agent）: 区分 idempotent/mutating 分级响应
      const dedupKey = JSON.stringify({
        t: call.name,
        p: ctx._executionParams(call.params)
      });
      const isObservationCall = ctx._isObservationCall(call);
      let prevExec = ctx.executedCallKeys.get(dedupKey);
      if (prevExec && isObservationCall && !ctx._isFailedToolResult(prevExec.result)) {
        // 历史观察结果只作证据，不应阻止下一轮重新测量。
        ctx.executedCallKeys.delete(dedupKey);
        prevExec = null;
      }
      if (prevExec && ctx._isFailedToolResult(prevExec.result)) {
        // Failed results are retryable: drop the stale failure record and let the
        // call re-execute. LoopDetector (above) still bounds a stuck retry loop.
        ctx.executedCallKeys.delete(dedupKey);
      } else if (prevExec) {
        prevExec.count++;
        // Guardrail 分级判定
        let guardrailResult;
        try {
          const {
            toolCallGuardrail
          } = require('./toolGuards');
          guardrailResult = toolCallGuardrail(call.name, call.params, prevExec.resultHash);
        } catch {
          guardrailResult = {
            level: 'allow'
          };
        }
        if (guardrailResult.level === 'critical') {
          const result = {
            success: false,
            error: `[ToolCallGuardrail:critical] ${guardrailResult.reason}`,
            _loopDetected: true,
            _deduped: true
          };
          const elapsed = 0;
          if (ctx.onToolResult) {
            ctx.onToolResult(call.name, call.params, result, ctx.iteration, elapsed, call._toolUseId || null);
          }
          ctx.toolResults.push({
            tool: call.name,
            params: call.params,
            result,
            elapsed,
            _toolUseId: call._toolUseId || null
          });
          ctx.toolCallLog.push({
            iteration: ctx.iteration,
            tool: call.name,
            params: call.params,
            result,
            elapsed
          });
          continue;
        }
        const result = {
          ...prevExec.result,
          _deduped: true,
          _dedupNote: `This exact call was already executed (attempt #${prevExec.count}). Use the previous result.`
        };
        if (guardrailResult.level === 'warning' && guardrailResult.injectedHint) {
          result._guardrailWarning = guardrailResult.injectedHint;
        }
        const elapsed = 0;
        if (ctx.onToolResult) {
          ctx.onToolResult(call.name, call.params, result, ctx.iteration, elapsed, call._toolUseId || null);
        }
        ctx.toolResults.push({
          tool: call.name,
          params: call.params,
          result,
          elapsed,
          _toolUseId: call._toolUseId || null
        });
        ctx.toolCallLog.push({
          iteration: ctx.iteration,
          tool: call.name,
          params: call.params,
          result,
          elapsed
        });
        continue;
      }

      // Path/shell intent dedup (sequential path) — same logic as parallel path
      if (!prevExec || isObservationCall) {
        try {
          const {
            extractShellIntent,
            _isShellTool,
            extractPathIntent,
            _isFsTool,
            extractSearchIntent,
            _isSearchTool
          } = require('./toolLoopDetector');
          let _seqIntentKey = null;
          if (_isShellTool(call.name)) {
            const _si = extractShellIntent(call.params?.command || call.params?.cmd);
            if (_si) {
              _seqIntentKey = `__intent__:shell:${_si}`;
            }
          } else if (_isFsTool(call.name)) {
            // Mutating FS tools (edit_file, write_file, …): the fspath
            // intent key is path-only and too coarse — two different
            // edits to the same file would collide.  Skip intent dedup
            // for them; the exact-key dedup (content-sensitive) handles
            // genuine duplicates.
            if (isObservationCall) {
              const _pi = extractPathIntent(call.name, call.params);
              if (_pi) {
                _seqIntentKey = `__intent__:fspath:${_pi}`;
              }
            }
          } else if (_isSearchTool(call.name)) {
            const _se = extractSearchIntent(call.params);
            if (_se) {
              _seqIntentKey = `__intent__:search:${_se}`;
            }
          }
          if (_seqIntentKey) {
            // Same tiering as the parallel path: search intent blocks on the 2nd
            // same-intent attempt; shell/FS-path intents keep the 3rd-attempt grace.
            const _seqBlockThreshold = _seqIntentKey.startsWith('__intent__:search:') ? 1 : 2;
            const _prevI = ctx.executedCallKeys.get(_seqIntentKey);
            if (isObservationCall && _prevI && !ctx._isFailedToolResult(_prevI.result)) {
              ctx.executedCallKeys.delete(_seqIntentKey);
            }
            const _currentI = ctx.executedCallKeys.get(_seqIntentKey);
            if (!isObservationCall && _currentI && _currentI.count >= _seqBlockThreshold && !ctx._isFailedToolResult(_currentI.result)) {
              const result = {
                ..._currentI.result,
                _deduped: true,
                _dedupNote: `Same target "${_seqIntentKey}" already attempted ${_currentI.count} times.\n[STOP] 不要再重试。请直接用已有信息回答用户，或告知无法完成并建议替代方案。`,
                _loopDetected: true
              };
              const elapsed = 0;
              if (ctx.onToolResult) {
                ctx.onToolResult(call.name, call.params, result, ctx.iteration, elapsed, call._toolUseId || null);
              }
              ctx.toolResults.push({
                tool: call.name,
                params: call.params,
                result,
                elapsed,
                _toolUseId: call._toolUseId || null
              });
              ctx.toolCallLog.push({
                iteration: ctx.iteration,
                tool: call.name,
                params: call.params,
                result,
                elapsed
              });
              continue;
            }
            if (_prevI) {
              _prevI.count++;
            } else {
              ctx.executedCallKeys.set(_seqIntentKey, {
                result: null,
                count: 1
              });
            }
          }
        } catch {
          /* best effort */
        }
      }
      if (ctx.loopDetector) {
        ctx.loopDetector.recordCall(call.name, call.params);
      }

      // Proactive platform command rewriting (sequential path)
      if (ctx._matchesShellDispatchName(call.name) && call.params?.command) {
        const rewritten = ctx._proactivePlatformRewrite(call.params.command);
        if (rewritten !== call.params.command) {
          call.params = {
            ...call.params,
            command: rewritten,
            _originalCommand: call.params.command
          };
        }
      }

      // Shell command safety check (sequential path)
      if (ctx._matchesShellDispatchName(call.name) && call.params?.command) {
        const safety = ctx.analyzeCommand(call.params.command);
        if (!safety.safe) {
          const result = {
            success: false,
            error: `[ShellSafety] Command blocked (${safety.maxSeverity}): ${safety.risks.filter(r => r.severity === 'critical').map(r => r.detail).join('; ')}`
          };
          if (ctx.onToolResult) {
            ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
          }
          ctx.toolResults.push({
            tool: call.name,
            params: call.params,
            result,
            elapsed: 0,
            _toolUseId: call._toolUseId || null
          });
          ctx.toolCallLog.push({
            iteration: ctx.iteration,
            tool: call.name,
            params: call.params,
            result,
            elapsed: 0
          });
          continue;
        }
        // Exec approval check (multi-level permission)
        if (ctx._execApproval) {
          const approval = ctx._execApproval.checkCommand(call.params.command);
          const verdict = await ctx._resolveExecApproval(call, approval, ctx.onControlRequest, ctx.parentAbort.signal,
          // Human-time: the approval wait is not loop idle (105 P-04).
          () => {
            ctx.lastActivityTime = Date.now();
          });
          if (verdict === 'deny') {
            const result = {
              success: false,
              denied: true,
              error: `[ExecApproval] ${approval.reason} (risk: ${approval.risk})`
            };
            if (ctx.onToolResult) {
              ctx.onToolResult(call.name, call.params, result, ctx.iteration, 0, call._toolUseId || null);
            }
            ctx.toolResults.push({
              tool: call.name,
              params: call.params,
              result,
              elapsed: 0,
              _toolUseId: call._toolUseId || null
            });
            ctx.toolCallLog.push({
              iteration: ctx.iteration,
              tool: call.name,
              params: call.params,
              result,
              elapsed: 0
            });
            continue;
          }
        }
      }
      const start = Date.now();
      const seqDiagSpanId = ctx.diagnostics.emitToolCall(call.name, call.params, {
        traceId: ctx.diagTraceId,
        requestId: ctx.requestId
      });
      if (ctx.traceAudit) {
        try {
          ctx.traceAudit.logEvent('agent.tool.call', {
            requestId: ctx.requestId,
            toolName: call.name,
            params: call.params,
            iteration: ctx.iteration,
            parallel: false
          }, {
            sessionId: ctx.traceSessionId,
            traceId: ctx.diagTraceId,
            requestId: ctx.requestId,
            source: 'tool-loop',
            visibility: 'summary'
          });
        } catch {
          /* non-critical */
        }
      }
      const writeCtx = ctx._captureWriteFileDiffContext(call);
      let result;
      let toolCalling = null;

      // Phase 7: Check streaming executor cache before executing (sequential path)
      const _seExecSeq = ctx._streamingExec || ctx.aiResult?._streamingExecutor;
      if (_seExecSeq) {
        const cached = _seExecSeq.getResultById(call._toolUseId) || _seExecSeq.getResultByHash(call.name, call.params);
        if (cached) {
          result = cached.output || cached;
          if (result && typeof result === 'object') {
            result._preExecuted = true;
          }
        }
      }
      if (!result) {
        // interruptBehavior consumption (sequential path) — same semantics as the
        // parallel site: 'block' defers the interrupt until the tool finishes,
        // bounded by KHY_TOOL_INTERRUPT_BLOCK_MAX_MS; 'cancel' / gate off →
        // verbatim legacy passthrough.
        const _ibPlan = ctx._buildToolInterruptPlan(call.name, ctx._toolAbortSig);
        try {
          // Use toolCalling.executeTool which includes permission system
          toolCalling = require('./toolCalling');
          result = await toolCalling.executeTool(call.name, ctx._executionParams(call.params), {
            sessionId: ctx.traceSessionId,
            callId: call._collaborationCallId || call.id || call.callId,
            ...ctx.options?.collaborationTraceContext,
            traceId: ctx.diagTraceId,
            requestId: ctx.requestId,
            onControlRequest: ctx.onControlRequest,
            // ESC / 用户中断 → 取消在途工具(门控 KHY_TOOL_ABORT_SIGNAL,关 → null,byte-identical)。
            abortSignal: _ibPlan.signal,
            // Original human NL intent for the deterministic intent arbiter
            // ([DESIGN-ARCH-041]). Model-free / network-free 防误触 pre-route; only
            // consulted when KHY_INTENT_ARBITER=on (default off → unused field,
            // byte-identical). Always the ORIGINAL user message, never system nudges.
            intentText: ctx.originalUserMessage,
            // Per-user identity (when present) for preference-aware tools.
            userId: ctx.options?.userId,
            // P0.3: pass a capped parent-conversation snapshot only for agent-spawn calls.
            ...ctx._agentParentConversation(call.name, ctx.conversationMessages),
            ...(call._traceContext || {})
          });
        } catch (err) {
          // Do NOT fall back to toolRegistry.execute() — that would bypass all permission checks.
          // Wrap the error the same way the parallel path does.
          const {
            ToolError: TE
          } = require('./toolError');
          const te = TE.isToolError(err) ? err : TE.fromGenericError(err);
          result = {
            ...te.toStructuredResult(),
            _aiContext: te.toAIContext()
          };
        }
        _ibPlan.cleanup();
        // Honest CN notice when the bounded block-wait expired → forced cancel.
        if (_ibPlan.timedOut()) {
          result = ctx._annotateInterruptTimeout(result, call.name, _ibPlan.maxMs);
        }
      }
      if (!toolCalling) {
        try {
          toolCalling = require('./toolCalling');
        } catch {
          toolCalling = null;
        }
      }
      if (toolCalling) {
        result = await ctx._recoverOpenAppAfterShellFailure(call, result, ctx.userMessage, toolCalling, {
          sessionId: ctx.traceSessionId,
          traceId: ctx.diagTraceId,
          requestId: ctx.requestId
        });
        result = await ctx._recoverWebSearchAfterShellFailure(call, result, ctx.userMessage, toolCalling, {
          sessionId: ctx.traceSessionId,
          traceId: ctx.diagTraceId,
          requestId: ctx.requestId
        });
      }
      // Platform hint: inject corrective hint when commands fail due to wrong-OS syntax (sequential path)
      if (result && !result.success && /^(shell_command|shellcommand|shellCommand|bash|powershell|cmd|pwsh|execute_command)$/i.test(call.name)) {
        const _cmdStr = String(call.params?.command || call.params?.cmd || '');
        if (process.platform === 'win32') {
          const _winHint = ctx._getWindowsCommandHint(_cmdStr);
          if (_winHint) {
            result.error = (result.error || '') + '\n[Windows Hint] ' + _winHint;
          }
        } else {
          const _linuxHint = ctx._getLinuxCommandHint(_cmdStr);
          if (_linuxHint) {
            result.error = (result.error || '') + '\n[Linux Hint] ' + _linuxHint;
          }
        }
      }
      ctx.diagnostics.emitToolResult(seqDiagSpanId, result, result?.error ? result.error : null, {
        traceId: ctx.diagTraceId,
        requestId: ctx.requestId
      });
      if (ctx.traceAudit) {
        try {
          ctx.traceAudit.logEvent('agent.tool.result', {
            requestId: ctx.requestId,
            toolName: call.name,
            success: !!result?.success,
            denied: !!result?.denied,
            error: result?.error || null,
            iteration: ctx.iteration,
            parallel: false
          }, {
            sessionId: ctx.traceSessionId,
            traceId: ctx.diagTraceId,
            requestId: ctx.requestId,
            source: 'tool-loop',
            visibility: 'summary'
          });
        } catch {
          /* non-critical */
        }
      }

      // Track ALL executed calls for dedup (not just failures)
      const _resultStr2 = typeof result === 'string' ? result : JSON.stringify(result || '');
      let _rHash2 = 0;
      const _rS2 = _resultStr2.slice(0, 4096);
      for (let _ri2 = 0; _ri2 < _rS2.length; _ri2++) {
        _rHash2 = (_rHash2 << 5) - _rHash2 + _rS2.charCodeAt(_ri2) | 0;
      }
      ctx.executedCallKeys.set(dedupKey, {
        result,
        count: 1,
        resultHash: _rHash2.toString(36)
      });
      // Update shell/path intent key with execution result
      try {
        const {
          extractShellIntent,
          _isShellTool,
          extractPathIntent,
          _isFsTool,
          extractSearchIntent,
          _isSearchTool
        } = require('./toolLoopDetector');
        let _intentKey2 = null;
        if (_isShellTool(call.name)) {
          const _si2 = extractShellIntent(call.params?.command || call.params?.cmd);
          if (_si2) {
            _intentKey2 = `__intent__:shell:${_si2}`;
          }
        } else if (_isFsTool(call.name)) {
          const _pi2 = extractPathIntent(call.name, call.params);
          if (_pi2) {
            _intentKey2 = `__intent__:fspath:${_pi2}`;
          }
        } else if (_isSearchTool(call.name)) {
          const _se2 = extractSearchIntent(call.params);
          if (_se2) {
            _intentKey2 = `__intent__:search:${_se2}`;
          }
        }
        if (_intentKey2) {
          const _prev2 = ctx.executedCallKeys.get(_intentKey2);
          if (_prev2) {
            _prev2.result = result;
          } else {
            ctx.executedCallKeys.set(_intentKey2, {
              result,
              count: 1
            });
          }
        }
      } catch {
        /* best effort */
      }
      // ToolCallGuardrail: 记录执行结果（供后续 critical 判定）
      try {
        const {
          toolCallGuardrailRecordResult
        } = require('./toolGuards');
        toolCallGuardrailRecordResult(call.name, call.params, _resultStr2.slice(0, 4096));
      } catch {
        /* ignore */
      }

      // Content-fingerprint: cache hash after successful read_file
      if (/^(read_file|readFile)$/i.test(call.name) && result?.success) {
        const fp = call.params?.path || call.params?.file_path;
        if (fp) {
          try {
            const abs = ctx.path.resolve(process.env.KHYQUANT_CWD || process.cwd(), fp);
            const hash = ctx._fileContentHash(abs);
            if (hash) {
              ctx.fileReadHashes.set(abs, {
                hash,
                mtime: null,
                size: null
              });
            }
          } catch {
            /* best-effort */
          }
        }
      }
      if (ctx.loopDetector) {
        ctx.loopDetector.recordOutcome(call.name, call.params, result);
      }
      const elapsed = Date.now() - start;
      if (writeCtx && result && typeof result === 'object') {
        // Read AFTER content back from disk (tool-agnostic; covers multiedit /
        // notebook / deletion). 防呆: failure → null, write already succeeded.
        result._khyWriteDiff = ctx._finalizeWriteDiff(writeCtx);
      }
      // DESIGN-ARCH-048: record this tool turn into the full-fidelity replay
      // ledger (recording-side SSOT for deterministic replay). 防呆①: best-effort
      // after result exists; never mutates result/model-visible content nor throws.
      try {
        require('../domain/trajectory/trajectoryReplay/replayLedger').recordToolTurn({
          sessionId: ctx.traceSessionId,
          name: call.name,
          params: call.params,
          result,
          writeDiff: result && typeof result === 'object' ? result._khyWriteDiff : null
        });
      } catch {
        /* ledger is best-effort evidence; never break the hot path */
      }

      // Audit logging (non-critical)
      try {
        const {
          logToolExecution
        } = require('../../middleware/auditLog');
        logToolExecution({
          tool: call.name,
          params: call.params,
          result,
          elapsed
        });
      } catch {
        /* audit failure is non-critical */
      }

      // Hook: PostToolUse — allow hooks to transform result (sequential path)
      if (ctx.hookSys) {
        try {
          const postHr = await ctx.hookSys.trigger('PostToolUse', {
            toolName: call.name,
            params: call.params,
            result,
            elapsed,
            _fileReadHashes: ctx.fileReadHashes
          });
          if (postHr.context?.result) {
            result = postHr.context.result;
          }
          if (postHr.context?.preventContinuation) {
            ctx._hookStopRequested = true;
            ctx._hookStopReason = postHr.context.stopReason || postHr.reason || '';
          }
        } catch {
          /* non-critical */
        }
      }

      // G1: Inject LSP diagnostics as synthetic message for AI self-correction
      if (result?._lspDiagnostics) {
        ctx._turn.pushLspDiagnostics(result._lspDiagnostics);
      }
      if (ctx.onToolResult) {
        ctx.onToolResult(call.name, call.params, result, ctx.iteration, elapsed, call._toolUseId || null);
      }

      // Update plan progress if we have an execution plan
      if (ctx.executionPlan && ctx.onPlanProgress) {
        const stepIdx = ctx._matchToolCallToStep(call.name, call.params, ctx.executionPlan, ctx.currentPlanStep);
        if (stepIdx >= 0) {
          const status = result && result.success ? 'completed' : 'error';
          ctx.onPlanProgress(stepIdx, status);
          ctx.executionPlan.steps[stepIdx].status = status;
          if (status === 'completed' && stepIdx >= ctx.currentPlanStep) {
            ctx.currentPlanStep = stepIdx + 1;
            // Mark next step as in_progress
            if (ctx.currentPlanStep < ctx.executionPlan.steps.length) {
              ctx.onPlanProgress(ctx.currentPlanStep, 'in_progress');
            }
          }
        }
      }
      ctx.toolResults.push({
        tool: call.name,
        params: call.params,
        result,
        _loopWarning: call._loopWarning,
        _toolUseId: call._toolUseId || null
      });
      ctx.toolCallLog.push({
        iteration: ctx.iteration,
        tool: call.name,
        params: call.params,
        result,
        elapsed
      });

      // Update content-fingerprint after successful edit/write
      if (result?.success && /^(editFile|edit_file|edit|write_file|writeFile)$/i.test(call.name)) {
        const fp = call.params?.file_path || call.params?.filePath || call.params?.path;
        if (fp) {
          try {
            const abs = ctx.path.resolve(process.env.KHYQUANT_CWD || process.cwd(), fp);
            const hash = ctx._fileContentHash(abs);
            if (hash) {
              ctx.fileReadHashes.set(abs, {
                hash,
                mtime: null,
                size: null
              });
            }
          } catch {
            /* best-effort */
          }
        }
      }

      // Auto-verify: if write_file failed, automatically read the file to check state
      if (result && !result.success && (call.name === 'write_file' || call.name === 'writeFile') && call.params?.path) {
        try {
          const toolCalling = require('./toolCalling');
          const verifyResult = await toolCalling.executeTool('read_file', {
            path: call.params.path
          });
          if (verifyResult && verifyResult.success) {
            ctx.toolResults.push({
              tool: 'read_file',
              params: {
                path: call.params.path
              },
              result: verifyResult,
              elapsed: 0,
              _autoVerify: true
            });
            ctx.toolCallLog.push({
              iteration: ctx.iteration,
              tool: 'read_file',
              params: {
                path: call.params.path
              },
              result: verifyResult,
              elapsed: 0,
              _autoVerify: true
            });
          }
        } catch {
          /* verification is best-effort */
        }
      }

      // Auto-recovery: if editFile failed, inject guidance hint + auto-read file
      if (result && !result.success && (call.name === 'editFile' || call.name === 'edit_file' || call.name === 'edit')) {
        const errMsg = String(result.error?.message || result.error || '');
        const filePath = call.params?.file_path || call.params?.filePath || call.params?.path;
        let hint = '';
        if (errMsg.includes('not found in')) {
          hint = `Edit failed: old_string was not found in the file. The text may have changed or whitespace/indentation does not match. Use read_file to see the current content of ${filePath || 'the file'}, then retry with the exact text.`;
        } else if (/appears.*times/.test(errMsg)) {
          hint = 'Edit failed: old_string matches multiple locations. Include more surrounding context lines in old_string to make it unique, or use replace_all: true.';
        } else if (errMsg.includes('ENOENT') || errMsg.includes('File not found')) {
          hint = `Edit failed: file ${filePath || ''} does not exist. Check the path with glob, then retry.`;
        }
        if (hint) {
          result.hint = hint;
        }
        // Auto-read on "not found" to give AI fresh file content
        if (errMsg.includes('not found in') && filePath) {
          try {
            const toolCalling = require('./toolCalling');
            const vr = await toolCalling.executeTool('read_file', {
              path: filePath
            });
            if (vr && vr.success) {
              ctx.toolResults.push({
                tool: 'read_file',
                params: {
                  path: filePath
                },
                result: vr,
                elapsed: 0,
                _autoVerify: true
              });
              ctx.toolCallLog.push({
                iteration: ctx.iteration,
                tool: 'read_file',
                params: {
                  path: filePath
                },
                result: vr,
                elapsed: 0,
                _autoVerify: true
              });
            }
          } catch {
            /* best-effort */
          }
        }
      }

      // If user denied the tool, try other methods first; only stop (with an
      // honest required-permission message) once alternatives are exhausted.
      if (result && result.denied) {
        const _df = ctx._handleDenyFallback(call.name, call.params, result);
        if (_df.stop) {
          return {
            __loopControl: "return",
            value: ctx._finalExit('deny-fallback-stop', false, {
              finalResponse: ctx._stripToolCalls(ctx.aiResult.reply) + `\n\n${_df.message != null ? _df.message : ctx.chalk.yellow('⚠ Tool execution denied by user, stopping.')}`,
              toolCallLog: ctx.toolCallLog,
              iterations: ctx.iteration,
              provider: ctx.aiResult.provider,
              stopped: true
            })
          };
        }
        // _df.stop === false: 引导已注入 result.hint, 不 return, 继续循环让模型换方法。
      }
    }
  } // end for (_batch of _execBatches) — order-preserving batched execution
  return {
    __loopControl: null
  };
}

module.exports = { runInlineToolPath };
