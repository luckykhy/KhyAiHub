'use strict';

function createReplChunkHandler(getContext) {
  let ctx;
  return (chunk) => {
    if (!ctx) ctx = getContext();
    
        // TUI bridge: record chunk (best-effort)
        try {
          if (ctx._tuiCtrl) {
            ctx._tuiCtrl.recordChunk(chunk.type, chunk.text);
          }
        } catch {
          /* */
        }
        // 首响应静默窗口守护:任何 chunk 到达 = 模型已开始响应 → 取消未决的「还在等模型」提示。幂等。
        try {
          if (ctx._firstResponseAckScheduler) {
            ctx._firstResponseAckScheduler.markChunk();
          }
        } catch {
          /* */
        }
        // Reset spinner timer on the first received SSE event
        if (!ctx._timerResetDone) {
          ctx._timerResetDone = true;
          if (ctx.spinner && typeof ctx.spinner.resetTimer === 'function') {
            ctx.spinner.resetTimer();
          }
        }
        // Collapse execution brief on first real output
        if (
          ctx._briefRenderedLines > 0 &&
          (chunk.type === 'tool_use' ||
            chunk.type === 'text' ||
            chunk.type === 'thinking' ||
            chunk.type === 'assistant_preface')
        ) {
          try {
            ctx.renderer.collapseExecutionBrief(ctx._briefRenderedLines, ctx._briefCollapseOpts);
          } catch {
            /* */
          }
          ctx._briefRenderedLines = 0;
        }
        // Clear transient in-place status before real content
        if (
          chunk.type === 'text' ||
          chunk.type === 'thinking' ||
          chunk.type === 'tool_use' ||
          chunk.type === 'assistant_preface'
        ) {
          ctx._flushTransientStatus();
        }
        if (chunk.type === 'thinking') {
          ctx.spinner.stop();
          ctx._clearVisibleBusyPromptLine();
          ctx._busyStreaming = true;
          if (ctx._replFsm) {
            ctx._replFsm.fire('stream_start');
            ctx._replFsm.fire('stream_resume');
          }
          ctx._currentOp = 'Thinking';
          ctx.updateTitlePhase('thinking');
          if (!ctx.streamState.thinkingStarted) {
            ctx.streamState.thinkingStarted = true;
            ctx.streamState._thinkingStartAt = Date.now();
            ctx.streamState.phase = 'thinking';
            // Compose once, reuse for both the status context and the inline echo
            // (single-source text — avoids the two copies drifting apart).
            const _thinkingMsg = ctx.formatStatusMessage('解析', '约束与执行计划', '思考中');
            ctx._setStatusContext('thinking', _thinkingMsg);
            console.log('');
            console.log(ctx.c.dim(`  ${_thinkingMsg}`));
          }
          ctx.streamThinkingChunk(chunk.text, ctx.streamState, ctx.c);
        } else if (chunk.type === 'assistant_preface') {
          const prefaceText = String(chunk.text || '')
            .replace(/\s+/g, ' ')
            .trim();
          if (!prefaceText) {
            return;
          }
          if (ctx.streamState.phase === 'thinking') {
            ctx.closeThinkingStream(ctx.streamState);
            console.log('');
          }
          if (ctx.streamState.phase === 'text') {
            ctx.flushTextBuffer(ctx.streamState, ctx.c, true);
          }
          ctx._flushDeliveryGap();
          ctx.spinner.stop();
          ctx._clearVisibleBusyPromptLine();
          ctx._busyStreaming = true;
          if (ctx._replFsm) {
            ctx._replFsm.fire('stream_start');
            ctx._replFsm.fire('stream_resume');
          }
          ctx._currentOp = 'Tool preface';
          ctx._setStatusContext('tool_progress', prefaceText);
          ctx.updateTitlePhase('tool');
          ctx.renderer.printStepDetail(prefaceText);
          ctx.streamState.phase = 'tool';
          ctx.streamState._assistantPrefaceForNextTool = true;
        } else if (chunk.type === 'tool_use') {
          if (ctx.streamState.phase === 'thinking') {
            ctx.closeThinkingStream(ctx.streamState);
            console.log('');
            ctx.streamState.phase = 'tool';
            ctx.streamState._deliveryGapPending = false;
          }
          // Flush buffered text with markdown formatting before tool output.
          // Use force=true so no remainder is held — tool display follows
          // immediately and any held text would be lost.
          ctx.flushTextBuffer(ctx.streamState, ctx.c, true);
          ctx.spinner.stop();
          ctx._currentOp = 'Tool use';
          ctx.updateTitlePhase('tool', chunk.tool || 'Tool');
          if (chunk.id) {
            ctx.streamedToolNames.set(String(chunk.id), chunk.tool || 'tool');
          }
          // Always show tool_use events from adapter streaming (Codex CLI, Claude, etc.)
          {
            const toolLabel = chunk.tool || 'tool';
            // turn 级即时确认「先回应用户,再干活」:本回合首个工具即将渲染 → 先甩一句 khy 的回应,
            // 再出该工具的 preface/调用行。每回合至多一次(_turnAckEmitted 闭包变量,横跨工具循环迭代);
            // 模型已出文本(_turnAckSawText)时判空跳过。缺叶子/门控关 → line 为空 → 逐字节回退无 ack。
            if (!ctx._turnAckEmitted) {
              ctx._turnAckEmitted = true;
              let _ackLine = '';
              try {
                if (ctx._turnAckVoice && typeof ctx._turnAckVoice.computeTurnAck === 'function') {
                  _ackLine = ctx._turnAckVoice.computeTurnAck({
                    turnIndex: ctx._turnAckIndex,
                    sawText: !!ctx._turnAckSawText,
                    userText: ctx.aiInput,
                    env: process.env,
                  });
                }
              } catch {
                _ackLine = '';
              }
              if (_ackLine) {
                ctx.renderer.printStepDetail(_ackLine);
              }
            }
            ctx._setStatusContext(
              'tool_progress',
              `${ctx.mapToolToPhaseLabel(toolLabel)} 已启动，等待工具返回结果`
            );
            const inputHint = typeof chunk.input === 'string' ? chunk.input.slice(0, 80) : '';
            const preface = ctx.streamState._assistantPrefaceForNextTool
              ? ''
              : ctx._buildStreamingToolPreface(toolLabel, inputHint, ctx._nextPrefaceOcc(toolLabel));
            ctx.streamState._assistantPrefaceForNextTool = false;
            if (preface) {
              ctx.renderer.printStepDetail(preface);
            }
            ctx.renderer.printToolCallStart(toolLabel, inputHint);
            if (ctx._taskMindMap) {
              ctx._taskMindMap.markToolCall(toolLabel, { command: inputHint });
              if (ctx._taskMindMapAutoShow) {
                ctx._printTaskMindMapCompact('Mind map · tool call');
              }
            }
            ctx._featureCapabilityMap.markToolCall(toolLabel, { command: inputHint });
            if (ctx._taskMindMapAutoShow) {
              ctx._printFeatureCapabilityCompact('Feature map · tool call');
            }
          }
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'tool_result') {
          // Always show tool_result events from adapter streaming
          if (chunk.content) {
            const fullDetail = String(chunk.content).replace(/\n/g, ' ').trim();
            const brief = fullDetail.slice(0, 80);
            const toolLabel = ctx.streamedToolNames.get(String(chunk.id || '')) || 'tool';
            ctx._setStatusContext('tool_progress', `${ctx.mapToolToPhaseLabel(toolLabel)} 已返回结果`);
            // The pass/fail verdict must come from a structured success flag.
            // When the adapter stream omits it, render a neutral 'done' rather
            // than guessing success/failure by sniffing the result text.
            const hasStructuredVerdict = typeof chunk.success === 'boolean';
            const ok = hasStructuredVerdict ? chunk.success : null;
            const stepStatus = ok === null ? 'done' : ok ? 'success' : 'error';
            ctx.renderer.printStepLine(stepStatus, toolLabel, '', brief);
            if (hasStructuredVerdict) {
              const reflection = ctx._toolResultReflection(toolLabel, ok, fullDetail);
              if (reflection) {
                ctx.renderer.printStepDetail(reflection);
              }
            }
            if (ctx._taskMindMap) {
              ctx._taskMindMap.markToolResult(toolLabel, ok === true, brief);
              if (ctx._taskMindMapAutoShow) {
                ctx._printTaskMindMapCompact('Mind map · tool result');
              }
            }
            ctx._featureCapabilityMap.markToolResult(toolLabel, ok === true, brief);
            if (ctx._taskMindMapAutoShow) {
              ctx._printFeatureCapabilityCompact('Feature map · tool result');
            }
            ctx._markDeliveryGapPending();
          }
          if (chunk.id) {
            ctx.streamedToolNames.delete(String(chunk.id));
          }
          ctx._rearmResumeAck(); // 工具已返回 → 重装 resume 守护,补「工具返回 → 模型续跑」的静默窗口
        } else if (chunk.type === 'tool_complete') {
          // Rich tool completion from adapter — render file diffs
          ctx.maybeRenderWriteDiff(chunk.name, chunk.params || {}, chunk.result || {}, ctx.c);
          ctx.maybeRenderInlineDiffFromToolOutput(chunk.name, chunk.result || {}, ctx.c);
          ctx._markDeliveryGapPending();
          ctx._rearmResumeAck(); // 工具收尾(富完成)→ 重装 resume 守护;下一 model chunk 到即取消
        } else if (chunk.type === 'tool_progress') {
          ctx.spinner.stop();
          const toolName = chunk.tool || ctx.streamedToolNames.get(String(chunk.id || '')) || 'tool';
          const status = String(chunk.status || '').toLowerCase();
          const detail = String(chunk.detail || '').trim();
          ctx._setStatusContext(
            'tool_progress',
            detail || ctx.formatStatusMessage('执行', ctx.mapToolToPhaseLabel(toolName), '工具步骤推进中')
          );
          if (status.includes('fail') || status.includes('error')) {
            ctx.renderer.printStepLine('error', toolName, '', detail || '失败');
          } else if (
            status.includes('complete') ||
            status.includes('success') ||
            status === 'done'
          ) {
            ctx.renderer.printStepLine('success', toolName, '', detail || '已完成');
            if (chunk.id) {
              ctx.streamedToolNames.delete(String(chunk.id));
            }
          } else {
            ctx.renderer.printStepLine(
              'active',
              toolName,
              '',
              detail || '工具步骤已启动，等待下一条进度更新'
            );
          }
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'task_started') {
          ctx.spinner.stop();
          const taskId = String(chunk.taskId || chunk.toolUseId || 'task');
          ctx.streamedTaskStatus.set(taskId, 'running');
          const taskSummary = String(chunk.summary || '').trim() || '任务已创建，等待首条执行进度';
          ctx._setStatusContext('tool_progress', taskSummary);
          ctx.renderer.printStepLine('active', '任务开始', taskId, taskSummary);
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'task_progress') {
          ctx.spinner.stop();
          const taskId = String(chunk.taskId || chunk.toolUseId || 'task');
          const taskProgress = String(
            chunk.summary || chunk.status || '任务继续推进，等待下一条进度更新'
          ).trim();
          ctx._setStatusContext('tool_progress', taskProgress);
          ctx.renderer.printStepLine('active', '任务进度', taskId, taskProgress);
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'task_notification') {
          ctx.spinner.stop();
          const taskId = String(chunk.taskId || chunk.toolUseId || 'task');
          const status = String(chunk.status || '').toLowerCase();
          const ok = status === 'completed' || status === 'success';
          ctx.renderer.printStepLine(
            ok ? 'success' : 'error',
            '任务结束',
            taskId,
            String(chunk.summary || status || '完成').trim()
          );
          ctx.streamedTaskStatus.delete(taskId);
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'auth_status') {
          ctx.spinner.stop();
          if (chunk.error) {
            ctx.renderer.printStepLine('error', '认证', '', String(chunk.error));
          } else if (chunk.isAuthenticating) {
            const authText = String(chunk.output || '认证握手已发起，等待上游确认');
            ctx._setStatusContext('request', authText);
            ctx.renderer.printStepLine('active', '认证', '', authText);
          } else if (chunk.output) {
            ctx.emitRuntimeStatus(`认证：${String(chunk.output)}`);
          }
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'status') {
          // Bridge handshake status is handled exclusively by emitRuntimeStatus
          // (which shows it once then suppresses) — do NOT touch spinner or phase.
          const _statusText = String(chunk.text || '');
          if (!_statusText.includes('中转桥接')) {
            ctx._setStatusContext('request', _statusText);
          }
          ctx.emitRuntimeStatus(_statusText);
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'control_request') {
          ctx.spinner.stop();
          const req = chunk.request || {};
          const reqSubtype = String(req.subtype || '').trim() || 'control';
          const reqTool = String(req.tool_name || req.tool || '').trim();
          if (reqSubtype === 'can_use_tool') {
            ctx.renderer.printStepLine(
              'active',
              '权限确认',
              reqTool || 'tool',
              `请求 ${chunk.requestId || ''}`.trim()
            );
          } else {
            ctx.renderer.printStepLine(
              'active',
              '控制请求',
              reqSubtype,
              `请求 ${chunk.requestId || ''}`.trim()
            );
          }
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'notice') {
          // Bright notice from adapters — always render immediately, never defer
          ctx.spinner.stop();
          const noticeText = String(chunk.text || '');
          ctx.renderer.printStepLine('active', '注意', '', ctx.c.hex('#FFD700').bold(noticeText));
          ctx.spinner.start(ctx.spinner._phase || 'request');
          ctx.showBusyInterjectPrompt();
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'assistant_message') {
          // 用户可见的中间消息(如视觉路由说明:文本模型先说明「我无法识别图片,正在调用视觉模型」)。
          // 这是 khy 在回合中对用户说的一句话,与流式最终答复独立 → 立即渲染为一条助手消息行,
          // 不缓冲、不延后。后续视觉识别/最终答复照常经 text chunk 流出,衔接其后。
          const msgText = String(chunk.content || chunk.text || '').trim();
          // 回合内逐字节去重:同一句中间消息(如同一「正在调用 X 请稍候」/ 同一失败总结块)被工具循环
          // 多次迭代重放时,首次照常「明显告知」,后续逐字节重复的压制(治刷屏)。门关 → shouldRender 恒真
          // = 逐字节回退旧「每条都渲染」。不同模型名 / 不同失败真因 → 签名不同 → 照常全渲染。
          if (
            msgText &&
            require('./visionNoticeDedup').shouldRender(ctx._visionNoticeSeen, msgText, process.env)
          ) {
            // 先收尾进行中的思考/文本阶段,避免与中间消息交错。
            if (ctx.streamState.phase === 'thinking') {
              ctx.closeThinkingStream(ctx.streamState);
              console.log('');
              ctx.streamState.phase = 'text';
            }
            if (ctx.streamState.phase === 'text') {
              ctx.flushTextBuffer(ctx.streamState, ctx.c, true);
            }
            ctx._flushTransientStatus();
            ctx._flushDeliveryGap();
            ctx.spinner.stop();
            ctx._clearVisibleBusyPromptLine();
            console.log('');
            console.log(`  ${ctx.ICON_BOT} ${ctx.c.cyan(msgText)}`);
            console.log('');
            ctx.spinner.start(ctx.spinner._phase || 'request');
            ctx.showBusyInterjectPrompt();
          }
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'reset') {
          // Stream-reset frame (responseDebounce protocol): upstream retracted
          // the already-streamed draft (gateway language-recovery retry, tool
          // loop bare-refusal/echo retry). Drop every accumulated stream buffer
          // so the regenerated answer REPLACES the draft in dedup bookkeeping
          // instead of being appended to it (duplicate-output fix).
          const _discardedLen = (ctx._turnStreamedText || '').length;
          const _draftWasVisible = _discardedLen > 0 && ctx._streamFlushedToTerminal;
          ctx.streamState._textBuffer = '';
          ctx.streamState._streamedTextLen = 0;
          ctx.streamState.textStarted = false;
          if (ctx.streamState._streamingMd) {
            ctx.streamState._streamingMd.reset();
          }
          ctx._turnStreamedText = '';
          ctx._streamFlushedToTerminal = false;
          if (_draftWasVisible) {
            // Append-only REPL cannot erase printed text — state explicitly
            // that the draft above is void and a replacement follows.
            ctx.spinner.stop();
            console.log('');
            const _resetReasonLabel =
              {
                'language-recovery-retry': '答复语言不符',
                'bare-refusal-retry': '模板化拒答',
                'answer-echo': '答案重复回声',
                'adapter-fallback-retry': '服务通道切换',
              }[String(chunk.reason || '')] || '上游判定草稿无效';
            ctx.renderer.printStepLine(
              'active',
              '重新生成',
              _resetReasonLabel,
              `上方 ${_discardedLen} 字草稿已作废，正在重新生成替换答复，请以下方新内容为准`
            );
            ctx.spinner.start(ctx.spinner._phase || 'request');
            ctx.showBusyInterjectPrompt();
          }
          ctx._markDeliveryGapPending();
        } else if (chunk.type === 'text') {
          if (ctx.streamState.phase === 'thinking') {
            ctx.closeThinkingStream(ctx.streamState);
            console.log('');
            ctx.streamState.phase = 'text';
            ctx.spinner.setPhase('generating');
            ctx.streamState._deliveryGapPending = false;
          }
          // Close any prior tool phase so text appears on a fresh line
          if (ctx.streamState.phase === 'tool') {
            ctx.streamState.phase = 'text';
          }
          // Track output tokens approximately
          if (chunk.text) {
            // 模型已自己吐出答复文本 → 本回合首工具的 turn-ack 判空跳过(用户已被回应,不叠加)。
            ctx._turnAckSawText = true;
            // Thin delegate; byte-identical to Math.ceil(chunk.text.length / 4).
            ctx._streamTokenCount += ctx._simpleTokenEstimate(chunk.text);
            ctx.spinner.setTokens(ctx._streamTokenCount, 'output');
          }
          if (!ctx.streamState.textStarted) {
            ctx.streamState.textStarted = true;
            ctx._flushDeliveryGap();
            ctx._clearVisibleBusyPromptLine();
            ctx._busyStreaming = true;
            if (ctx._replFsm) {
              ctx._replFsm.fire('stream_start');
              ctx._replFsm.fire('stream_resume');
            }
            ctx._currentOp = 'Generating';
            ctx._setStatusContext('generating', '正在生成最终答复');
            ctx.updateTitlePhase('generating');
            ctx.spinner.stop();
          }
          // Buffer text for formatted rendering when tool call arrives
          if (chunk.text) {
            ctx.spinner.stop();
            ctx.bufferTextChunk(chunk.text, ctx.streamState);
            ctx.streamState._streamedTextLen = (ctx.streamState._streamedTextLen || 0) + chunk.text.length;
            ctx._turnStreamedText += chunk.text; // 回合级累计(跨迭代),供出口去重判定
          }
        } else if (chunk.type === 'cost') {
          ctx.streamState.cost = chunk.cost;
          if (chunk.cost?.totalTokens) {
            ctx._sessionTokens = chunk.cost.totalTokens;
          }
          // Update spinner with real token counts
          if (chunk.cost?.inputTokens) {
            ctx.spinner.setTokens(chunk.cost.inputTokens, 'input');
          }
          if (chunk.cost?.outputTokens) {
            ctx.spinner.setTokens(chunk.cost.outputTokens, 'output');
          }
        }
      
  };
}

module.exports = { createReplChunkHandler };
