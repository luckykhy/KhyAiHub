'use strict';

function createReplChatFunction(getContext) {
  let ctx;
  return async (message, opts = {}) => {
    if (!ctx) ctx = getContext();
    
          // Reset streaming state for each iteration
          ctx._busyStreaming = false;
          ctx._flushDeferredStatuses(); // 上一轮流式输出已结束，重置
          // T-050 模块三:本请求的钉选键(钉选通道被迫切换的显著提示判据)。auto/空 = 未钉选。
          const _turnPinKey = String(
            opts.preferredAdapter || process.env.GATEWAY_PREFERRED_ADAPTER || ''
          )
            .trim()
            .toLowerCase();
          ctx.streamState = {
            phase: 'idle',
            thinkingStarted: false,
            textStarted: false,
            thinkingLineOpen: false,
            thinkingCol: 0,
            _textBuffer: '',
            _streamedTextLen: 0,
            _inToolLoop: true,
          };
          // Re-create chunker/lineBuffer so tool-loop iterations also stream text incrementally
          ctx.streamState._streamingMd = ctx._createStreamingMdState();
          ctx.streamState._lineBuffer = new ctx.LineBuffer();
          ctx.streamState._chunker = new ctx.AdaptiveChunker(ctx.streamState._lineBuffer, (text) => {
            if (ctx.streamState._streamingMd) {
              ctx.streamState._streamingMd.feed(text);
              if (text && text.trim()) {
                ctx._streamFlushedToTerminal = true;
              }
            } else {
              const trimmed = text.trim();
              if (trimmed) {
                ctx._renderTextBlock(trimmed);
                ctx._streamFlushedToTerminal = true;
              }
            }
          });
          let _lastStatusLine = '';
          let _lastStatusLineAt = 0;
          let _lastStatusText = '';
          let _lastStatusTextAt = 0;
          let _liveStatusOpen = false;
          let _liveStatusKey = '';
          // Transient status: overwrite previous non-essential status line to prevent flooding
          let _onStatusTransientOpen = false; // in-place status line active
          let _lastStatusNormKey = '';
          let _lastStatusNormAt = 0;
          let _lastStatusNormCount = 0;
          const _requestStartedAt = Date.now();
          let _currentPhase = opts._isFollowUp ? 'request' : 'init';
          let _currentStatusText = opts._isFollowUp ? '基于工具结果继续执行' : '准备请求模型';
          const _statusVerbosityPref = String(process.env.KHY_STATUS_VERBOSITY || 'auto')
            .trim()
            .toLowerCase();
          let _statusVerbosity = 'normal';
          let _lowValueRepeatGate = 3;
          let _toolProgressSuccessCount = 0;
          let _suppressedLowValueStatusCount = 0;
          let _suppressedToolProgressSuccessCount = 0;
          let _suppressedExactDedupCount = 0;
          let _suppressedStartWindowCount = 0;
          const _statusEscalateOnErrorEnabled = (() => {
            const raw = String(process.env.KHY_STATUS_ESCALATE_ON_ERROR || 'true')
              .trim()
              .toLowerCase();
            return !['0', 'false', 'off', 'no'].includes(raw);
          })();
          let _statusEscalatedToDetailed = false;
          let _statusFirstAt = 0;
          const _statusStartSilentMs = (() => {
            const raw = String(process.env.KHY_STATUS_START_SILENT_MS || '2000').trim();
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isFinite(parsed)) {
              return 2000;
            }
            return Math.max(0, Math.min(10000, parsed));
          })();
          const _briefToolProgressEvery = (() => {
            const raw = String(process.env.KHY_BRIEF_TOOL_PROGRESS_EVERY || '4').trim();
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isFinite(parsed)) {
              return 4;
            }
            return Math.max(2, Math.min(12, parsed));
          })();
          const _statusBriefInputLen = (() => {
            const raw = String(process.env.KHY_STATUS_BRIEF_INPUT_LEN || '220').trim();
            const parsed = Number.parseInt(raw, 10);
            if (!Number.isFinite(parsed)) {
              return 220;
            }
            return Math.max(80, Math.min(1200, parsed));
          })();
          const _statusDedupMs = (() => {
            const raw =
              process.env.KHY_AI_STATUS_DEDUP_MS || process.env.GATEWAY_STATUS_DEDUP_MS || '1500';
            const parsed = Number.parseInt(String(raw).trim(), 10);
            if (!Number.isFinite(parsed) || parsed < 200) {
              return 1500;
            }
            return parsed;
          })();
          const _phaseTargetLabel = (phase = '', text = '') => {
            const p = String(phase || '')
              .trim()
              .toLowerCase();
            const provider = ctx.ai().getActiveProvider() || 'AI 服务';
            const detail = String(text || '');
            if (p === 'request') {
              if (/预热|本地模型|ollama/i.test(detail)) {
                return '本地模型引擎';
              }
              if (/预检|网关|gateway/i.test(detail)) {
                return 'AI 网关';
              }
              if (/adapter|通道|fallback|切换/i.test(detail)) {
                return '上游通道';
              }
              return provider;
            }
            if (p === 'tool_progress') {
              return '工具执行链路';
            }
            if (p === 'plan') {
              return '计划分解器';
            }
            if (p === 'summary') {
              return '结果整合器';
            }
            if (p === 'compacted') {
              return '上下文压缩器';
            }
            return provider;
          };
          const _buildStatusDetail = (phase = '', text = '', now = Date.now()) => {
            const stage = ctx._phaseStageLabel(phase, text);
            const progress = String(text || '等待下一条链路更新')
              .replace(/\s+/g, ' ')
              .trim();
            const elapsedSec = Math.max(0, Math.floor((now - _requestStartedAt) / 1000));
            return `阶段: ${stage} | 进度: ${progress} | 已耗时: ${elapsedSec}s`;
          };
          const _buildRichStatusLine = (phase = '', text = '', now = Date.now()) => {
            const action = ctx._phaseActionLabel(phase);
            const target = _phaseTargetLabel(phase, text);
            return `${action} | 目标: ${target} | ${_buildStatusDetail(phase, text, now)}`;
          };
          const _setStatusContext = (phase = '', text = '') => {
            if (phase) {
              _currentPhase = String(phase).trim() || _currentPhase;
            }
            const normalized = String(text || '')
              .replace(/\s+/g, ' ')
              .trim();
            if (normalized) {
              _currentStatusText = normalized;
            }
          };
          const _resolveStatusVerbosity = (taskText = '', isLargeTask = false) => {
            if (['brief', 'normal', 'detailed'].includes(_statusVerbosityPref)) {
              return _statusVerbosityPref;
            }
            const len = String(taskText || '').trim().length;
            if (isLargeTask || len >= 700) {
              return 'detailed';
            }
            if (len <= _statusBriefInputLen) {
              return 'brief';
            }
            return 'normal';
          };
          const _flushLiveStatusLine = () => {
            if (!_liveStatusOpen) {
              return;
            }
            try {
              process.stdout.write('\n');
            } catch {
              /* ignore */
            }
            _liveStatusOpen = false;
            _liveStatusKey = '';
            ctx._tstatus.active = false;
          };
          const _printSuppressedStatusSummary = () => {
            // Only show the folded-status summary in detailed mode or when
            // escalated — in brief mode this line is itself noise.
            if (!_statusEscalatedToDetailed && _statusVerbosity !== 'detailed') {
              return;
            }
            const parts = [];
            if (_suppressedStartWindowCount > 0) {
              parts.push(`启动窗口 ${_suppressedStartWindowCount} 条`);
            }
            if (_suppressedLowValueStatusCount > 0) {
              parts.push(`通道状态 ${_suppressedLowValueStatusCount} 条`);
            }
            if (_suppressedToolProgressSuccessCount > 0) {
              parts.push(`工具成功进度 ${_suppressedToolProgressSuccessCount} 条`);
            }
            if (_suppressedExactDedupCount > 0) {
              parts.push(`重复状态 ${_suppressedExactDedupCount} 条`);
            }
            if (parts.length <= 0) {
              return;
            }
            console.log(ctx.c.dim(`  · 已折叠状态：${parts.join(' · ')}`));
          };
          const _maybeEscalateToDetailed = (phase, text, status = null) => {
            if (!_statusEscalateOnErrorEnabled) {
              return;
            }
            if (_statusVerbosity === 'detailed') {
              return;
            }
            if (!ctx._isFailureSignalStatus(phase, text, status)) {
              return;
            }
            _statusVerbosity = 'detailed';
            ctx._currentStatusVerbosity = 'detailed'; // Sync REPL-level tracker
            _lowValueRepeatGate = 1;
            _statusFirstAt = 0;
            if (!_statusEscalatedToDetailed) {
              _statusEscalatedToDetailed = true;
              _flushLiveStatusLine();
              console.log(ctx.c.dim('  · 检测到失败信号：本次请求已自动切换为详细状态'));
            }
          };

          // In-chat role auto-detection (DESIGN-ARCH-059 #3). On the interactive
          // CLI path only (this loop never runs in the multi-tenant daemon), spot
          // "你现在是X / 扮演X / act as X" (or "退出角色") in the user's message and
          // adopt/clear the ephemeral role BEFORE the turn — the role store is an
          // in-process singleton, so makeSystemPrompt() picks it up this same turn
          // via getRoleSection. Transparent: print a one-line notice. KHY_ROLE_AUTODETECT=0 off.
          if (process.env.KHY_ROLE_AUTODETECT !== '0') {
            try {
              const _roleSvc = require('../../../core/runtime/node/backend/src/services/roleService');
              const _intent = _roleSvc.detectRoleIntent(message);
              if (_intent.action === 'set' || _intent.action === 'clear') {
                const _r = require('./handlers/role').runRole({
                  role: _intent.role,
                  action: _intent.action,
                });
                if (_r && _r.notice) {
                  const _already =
                    _intent.action === 'set' &&
                    _r.success &&
                    _r.title &&
                    _roleSvc.getActiveRole() &&
                    _roleSvc.getActiveRole().title === _r.title;
                  // Always surface set/clear; a redundant re-set still prints once.
                  console.log(ctx.c.hex('#9C7BE0')(`  ${_r.success ? _r.notice : _r.error}`));
                  void _already;
                }
              }
            } catch {
              /* role auto-detect is best-effort; never block the turn */
            }
          }

          // Claude Code: just spinner, no "Requesting AI" text line
          ctx.spinner.start(opts._isFollowUp ? 'generating' : 'request');

          let result;
          try {
            const { startWatchdog, WATCHDOG_TIMEOUT_MS } = require('../../../core/runtime/node/backend/src/services/resourceGuard');
            const isLargeTask = (() => {
              const text = String(message || '');
              return (
                text.length >= 700 ||
                /大型任务|大任务|完整实现|全量|全流程|端到端|deep|exhaustive|full implementation|end-to-end/i.test(
                  text
                )
              );
            })();
            _statusVerbosity = _resolveStatusVerbosity(message, isLargeTask);
            ctx._currentStatusVerbosity = _statusVerbosity; // Expose to REPL-level utils
            _lowValueRepeatGate =
              _statusVerbosity === 'brief' ? 6 : _statusVerbosity === 'detailed' ? 1 : 3;
            _statusFirstAt = Date.now();
            const largeTaskMinTimeoutMs =
              ctx.parseInt(String(process.env.KHY_AI_REQUEST_TIMEOUT_LARGE_MS || '900000'), 10) ||
              900000;
            const timeoutMs = Math.max(
              isLargeTask ? Math.max(300000, largeTaskMinTimeoutMs) : 300000, // large tasks get wider budget
              Number(process.env.KHY_AI_REQUEST_TIMEOUT_MS || WATCHDOG_TIMEOUT_MS)
            );
            let wd = null;
            wd = startWatchdog('ai-chat', timeoutMs, () => {
              ctx.spinner.stop();
              const timeoutTarget = _phaseTargetLabel(_currentPhase, _currentStatusText);
              const timeoutStage = ctx._phaseStageLabel(_currentPhase, _currentStatusText);
              const timeoutProgress = String(_currentStatusText || '等待模型或工具反馈')
                .replace(/\s+/g, ' ')
                .trim();
              ctx.renderer.printStepLine(
                'error',
                '链路空闲超时',
                timeoutTarget,
                `阶段: ${timeoutStage} | 最近进度: ${timeoutProgress} | 空闲窗口: ${Math.round(timeoutMs / 1000)}s`
              );
            });
            // Auto-checkpoint before AI turn (30s cooldown)
            let _turnCheckpointId;
            try {
              const _ckCwd = process.env.KHYQUANT_CWD || process.cwd();
              const _ckSvc = require('../../../core/runtime/node/backend/src/services/domain/workspace/workspace/checkpointService.js');
              if (!ctx._lastCheckpointAt || Date.now() - ctx._lastCheckpointAt > 30000) {
                const _ck = _ckSvc.saveCheckpoint(_ckCwd, {
                  message: 'auto: AI 对话前',
                  mode: 'auto',
                });
                // 记下本回合实拍的检查点 id,随 user 消息盖戳(让逐回合回溯精确恢复到此刻代码)。
                // 仅在真拍了快照时盖戳;cooldown 跳过 → 留空,回溯诚实退回最近检查点。
                _turnCheckpointId = _ck && _ck.id;
                ctx._lastCheckpointAt = Date.now();
              }
            } catch {
              /* non-critical */
            }

            try {
              result = await ctx.ai().chat(message, {
                ...opts,
                turnCheckpointId: _turnCheckpointId,
                intentAssuranceDebug: ctx._intentAssuranceDebugEnabled,
                disableNaturalToolLoop: ctx.loopManaged,
                deferSideEffects: true,
                onChunk: (chunk) => {
                  if (wd) {
                    wd.touch();
                  }
                  // Clear in-place transient status when real content arrives
                  if (
                    chunk &&
                    (chunk.type === 'text' ||
                      chunk.type === 'thinking' ||
                      chunk.type === 'tool_use' ||
                      chunk.type === 'assistant_preface')
                  ) {
                    if (_onStatusTransientOpen && process.stdout.isTTY) {
                      process.stdout.write('\r\x1b[K');
                    }
                    _onStatusTransientOpen = false;
                    ctx._tstatus.active = false;
                    ctx._flushTransientStatus(); // also clear emitRuntimeStatus transient
                  }
                  return ctx.onChunk(chunk);
                },
                onControlRequest: (...args) => {
                  if (wd) {
                    wd.touch();
                  }
                  const handler = opts.onControlRequest || ctx.handleControlRequest;
                  return handler(...args);
                },
                onStatus: (status) => {
                  if (wd) {
                    wd.touch();
                  }
                  // TUI bridge: record status (best-effort)
                  try {
                    if (ctx._tuiCtrl) {
                      ctx._tuiCtrl.recordStatus(status.phase, status.detail || status.text);
                    }
                  } catch {
                    /* */
                  }
                  if (status.phase === 'compacting') {
                    // 压缩过程显示（规则 2.6，缺口补齐）：主聊天路径的压缩事件此前
                    // 不带 message → 落到下方空文本守卫被静默丢弃。改为**真进度条**：
                    // 阶段标签/百分比地板走 cli/compactionDisplay 单一真源（与 TUI
                    // 同源），条画法走 progressiveProgress.renderBar。'compacted'
                    // 分支（下方）负责收尾。
                    const _disp = require('./compactionDisplay');
                    ctx.spinner.stop();
                    ctx.spinner.start(
                      ctx.c.magenta(`✻ `) + _disp.buildCompactionLine(status, { now: Date.now })
                    );
                    return;
                  }
                  if (status.phase === 'compacted') {
                    _flushLiveStatusLine();
                    ctx.spinner.stop();
                    console.log(
                      `\n${ctx.c.hex('#D77757')('✻')} ${ctx.c.bold('对话已压缩')} ${ctx.c.dim('(ctrl+o 查看历史)')}`
                    );
                    ctx.spinner.start('request');
                    ctx.showBusyInterjectPrompt();
                    return;
                  }
                  const phase = String(status && status.phase ? status.phase : '').trim();
                  if (phase === 'intent_assurance_debug') {
                    try {
                      const snapshot = ctx._buildIntentAssuranceDebugSnapshot(status);
                      if (snapshot) {
                        ctx._lastIntentAssuranceDebug = snapshot;
                        _flushLiveStatusLine();
                        ctx.spinner.stop();
                        ctx._printIntentAssuranceDebugSnapshot(snapshot, 'live');
                        ctx.spinner.start('request');
                        ctx.showBusyInterjectPrompt();
                      }
                    } catch {
                      /* non-critical */
                    }
                    return;
                  }
                  // Execution brief panel — render immediately before any streaming
                  if (phase === 'execution_brief') {
                    // small 任务 + 轻量对话不显示执行简报
                    if (ctx._isSmallTask || String(status.scale || '') === 'small') {
                      return;
                    }
                    // Collapse init-phase lines before showing brief
                    ctx._initTracker.collapse(ctx.c.dim('  · 初始化完成'));
                    try {
                      const briefResult =
                        ctx.renderer.printExecutionBrief({
                          request: status.request,
                          scale: status.scale,
                          analysis: status.analysis,
                          steps: status.steps,
                          files: status.files,
                          decomposed: status.decomposed,
                          subtaskCount: status.subtaskCount,
                        }) || {};
                      ctx._briefRenderedLines = briefResult.lineCount || 0;
                      ctx._briefCollapseOpts = {
                        scale: status.scale,
                        fileCount: (status.files || []).length,
                        briefText: briefResult.plainText || '',
                      };
                    } catch {
                      /* non-critical */
                    }
                    return;
                  }
                  let text = String(status && status.message ? status.message : '')
                    .replace(/\s+/g, ' ')
                    .trim();
                  if (!text) {
                    return;
                  }
                  // T-050 模块三:换模型升级统一 step line(带新模型名)。既有文案是裸
                  // emitStatus 文本(无步骤行),这里认三种既有措辞归一成一步;不命中 →
                  // null,走下方原分类。门控 KHY_AUTO_SWITCH_NOTICE 关 → 恒 null,字节回退。
                  try {
                    const { matchModelSwitchStatus } = require('../../../core/runtime/node/backend/src/services/gateway/aiGatewayModelMethods');
                    const _modelSwitch = matchModelSwitchStatus(status);
                    if (_modelSwitch) {
                      ctx.renderer.printStepLine(
                        'active',
                        '模型切换',
                        _phaseTargetLabel('request', text),
                        _buildStatusDetail('request', _modelSwitch)
                      );
                      return;
                    }
                  } catch {
                    /* 模型切换归一 best-effort */
                  }
                  _setStatusContext(phase || _currentPhase, text);
                  // 记忆召回「过程态」([DESIGN-MEM-008])：让 spinner **本身**改文案继续转
                  // —— 不停 spinner、不落持久行 ⇒ 用户看到「正在回忆相关记忆…」的进行时。
                  // `stage==='done'` 是**终止符**，必须把文案切回常规，否则 spinner 会永久
                  // 停在过程态（同族教训：compacting 必须配 compacted）。
                  if (phase === 'memory-recall') {
                    try {
                      ctx.spinner.setPhase(status.stage === 'done' ? 'request' : 'memory-recall');
                    } catch {
                      /* spinner 可选：_plainTerminalUi 下 start/stop 已被替换成 no-op */
                    }
                    return;
                  }
                  if (phase === 'done') {
                    ctx._markDeliveryGapPending();
                    return;
                  }
                  // Defer non-critical statuses while AI is streaming text/thinking
                  // to avoid breaking the continuous output flow.
                  // Plan is allowed through (it should precede text); if it arrives
                  // mid-stream, flush buffered text first so plan appears on its own line.
                  if (ctx._busyStreaming && phase !== 'error' && phase !== 'compacted') {
                    if (phase === 'plan') {
                      // Flush any in-progress streamed text so plan appears cleanly
                      try {
                        ctx.flushTextBuffer(ctx.streamState, ctx.c, true);
                      } catch {}
                    } else {
                      // Non-plan, non-error: suppress entirely during streaming
                      ctx._deferredStatuses.push({ phase, text, status });
                      return;
                    }
                  }
                  // Init-phase diagnostics: suppress in brief mode, track via
                  // InitPhaseTracker in detailed mode (for later folding).
                  if (phase === 'init') {
                    // 记忆操作告知（[DESIGN-MEM-008]）：通用分支会把它塞进 _initTracker，随后被
                    // collapse 折叠掉 ⇒ 用户看不到。故按 **kind 字段**分流到持久行（禁用 '🧠'
                    // 文案前缀判据）。此处内联而非调下方 _printOnStatusTerminal：后者是 const，
                    // 定义在本函数更后面，提前调用会踩 TDZ。
                    if (status.kind === 'memory-notice') {
                      if (_onStatusTransientOpen && process.stdout.isTTY) {
                        process.stdout.write('\r\x1b[K');
                        _onStatusTransientOpen = false;
                        ctx._tstatus.active = false;
                      }
                      ctx._flushTransientStatus();
                      ctx.spinner.stop();
                      ctx.renderer.printStepLine('done', '记忆', '', text);
                      ctx.spinner.start('request');
                      ctx.showBusyInterjectPrompt();
                      return;
                    }
                    if (_statusVerbosity === 'brief') {
                      _suppressedLowValueStatusCount += 1;
                      ctx._recordFoldedStatus('init-brief', phase, text);
                    } else {
                      ctx.spinner.stop();
                      ctx._initTracker.addLine(ctx.c.dim(`  · ${text}`));
                      ctx.spinner.start('request');
                      ctx.showBusyInterjectPrompt();
                    }
                    return;
                  }
                  if (phase === 'request') {
                    if (/^建议下一步[:：]/.test(text)) {
                      return;
                    }
                    if (/真实失败原因|建议下一步|失败原因[:：]\s*真实失败原因/.test(text)) {
                      text = ctx.compactGatewayStatusText(text, { maxLen: 200 });
                    }
                  }
                  _maybeEscalateToDetailed(phase, text, status);
                  const now = Date.now();
                  ctx._markDeliveryGapPending();
                  if (
                    _statusVerbosity === 'brief' &&
                    _statusStartSilentMs > 0 &&
                    _statusFirstAt > 0 &&
                    now - _statusFirstAt < _statusStartSilentMs &&
                    !ctx._shouldBypassStartSilent(phase, text, status)
                  ) {
                    _suppressedStartWindowCount += 1;
                    ctx._recordFoldedStatus('start-window', phase, text);
                    return;
                  }
                  const normKey = ctx._normalizeStatusDedupKey(phase, text);
                  const normBurstWindowMs = Math.max(1200, _statusDedupMs * 2);
                  if (
                    normKey &&
                    _lastStatusNormKey &&
                    normKey === _lastStatusNormKey &&
                    now - _lastStatusNormAt < normBurstWindowMs
                  ) {
                    _lastStatusNormAt = now;
                    _lastStatusNormCount += 1;
                    if (ctx._isLowValueGatewayStatus(phase, text)) {
                      if (
                        _lowValueRepeatGate > 1 &&
                        _lastStatusNormCount % _lowValueRepeatGate !== 0
                      ) {
                        _suppressedLowValueStatusCount += 1;
                        ctx._recordFoldedStatus('low-value-repeat', phase, text);
                        return;
                      }
                      text = `${text}（同类状态 ×${_lastStatusNormCount}）`;
                    }
                  } else {
                    _lastStatusNormKey = normKey;
                    _lastStatusNormAt = now;
                    _lastStatusNormCount = 1;
                  }
                  const sig = `${phase}:${text}`;
                  if (sig === _lastStatusLine && now - _lastStatusLineAt < _statusDedupMs) {
                    _suppressedExactDedupCount += 1;
                    ctx._recordFoldedStatus('exact-dedup', phase, text);
                    return;
                  }
                  if (text === _lastStatusText && now - _lastStatusTextAt < _statusDedupMs) {
                    _suppressedExactDedupCount += 1;
                    ctx._recordFoldedStatus('exact-dedup', phase, text);
                    return;
                  }
                  _lastStatusLine = sig;
                  _lastStatusLineAt = now;
                  _lastStatusText = text;
                  _lastStatusTextAt = now;
                  if (ctx._isDynamicProgressStatus(phase, text)) {
                    ctx.spinner.stop();
                    const liveKey = ctx._normalizeProgressKey(phase, text);
                    const liveLine = _buildRichStatusLine(phase, text, now);
                    if (!_liveStatusOpen || _liveStatusKey !== liveKey) {
                      if (_liveStatusOpen) {
                        _flushLiveStatusLine();
                      }
                      ctx._clearVisibleBusyPromptLine();
                      try {
                        process.stdout.write(ctx.c.dim(`  · ${liveLine}`));
                      } catch {
                        console.log(ctx.c.dim(`  · ${liveLine}`));
                      }
                      _liveStatusOpen = true;
                      _liveStatusKey = liveKey;
                    } else {
                      try {
                        process.stdout.write(`\r\x1b[K${ctx.c.dim(`  · ${liveLine}`)}`);
                      } catch {
                        /* ignore */
                      }
                    }
                    ctx._tstatus.active = true; // Block keepalive/prompt
                    // Do NOT restart spinner here — it would fight with the
                    // live-status line for the same terminal row, causing
                    // duplicate/stacking lines on screen.
                    return;
                  }
                  _flushLiveStatusLine();
                  ctx.spinner.stop();

                  // Tool progress from ai.chat() natural tool loop — show with step indicators
                  if (phase === 'tool_progress') {
                    const toolName = status.toolName || '';
                    const toolLabel = toolName ? ctx.mapToolToPhaseLabel(toolName) : '工具步骤';
                    // Prefer the shared live-activity target ("正在 … 里搜索 \"x\"") so the
                    // REPL names the real event, matching the TUI. Falls back to the
                    // bare tool name, then the generic phase target.
                    let _liveTarget = '';
                    try {
                      _liveTarget = toolName
                        ? ctx._deriveLiveActivity({
                            status: 'tool_progress',
                            runningTool: { name: toolName, input: status.toolArg },
                          }) || ''
                        : '';
                    } catch {
                      _liveTarget = '';
                    }
                    const toolTarget = _liveTarget || toolName || _phaseTargetLabel(phase, text);
                    const toolDetail = _buildStatusDetail(phase, text, now);
                    const success = status.success;
                    if (_statusVerbosity === 'brief' && success === true) {
                      _toolProgressSuccessCount += 1;
                      if (_toolProgressSuccessCount % _briefToolProgressEvery !== 0) {
                        _suppressedToolProgressSuccessCount += 1;
                        ctx._recordFoldedStatus('tool-progress-brief', phase, text);
                        ctx.spinner.start('request');
                        ctx.showBusyInterjectPrompt();
                        return;
                      }
                      text = `${text}（进度摘要 ×${_toolProgressSuccessCount}）`;
                    }
                    if (success === true) {
                      ctx.renderer.printStepLine('success', toolLabel, toolTarget, toolDetail);
                    } else if (success === false) {
                      ctx.renderer.printStepLine('error', toolLabel, toolTarget, toolDetail);
                    } else {
                      ctx.renderer.printStepLine('active', toolLabel, toolTarget, toolDetail);
                    }
                    ctx.spinner.start('request');
                    ctx.showBusyInterjectPrompt();
                    return;
                  }

                  if (phase === 'plan') {
                    if (_statusVerbosity !== 'brief') {
                      ctx.renderer.printStepLine(
                        'active',
                        '执行计划',
                        _phaseTargetLabel(phase, text),
                        _buildStatusDetail(phase, text, now)
                      );
                    }
                    ctx.spinner.start('request');
                    ctx.showBusyInterjectPrompt();
                    return;
                  }

                  if (phase === 'summary') {
                    if (_statusVerbosity !== 'brief') {
                      ctx.renderer.printStepLine(
                        'done',
                        '交付总结',
                        _phaseTargetLabel(phase, text),
                        _buildStatusDetail(phase, text, now)
                      );
                    }
                    ctx.spinner.start('request');
                    ctx.showBusyInterjectPrompt();
                    return;
                  }

                  // Classify onStatus messages for rich display.
                  // Transient status lines (adapter switching, probing, retries, general)
                  // overwrite the previous transient line to prevent flooding when the
                  // gateway cascade retries many adapters.
                  const _lower = text.toLowerCase();
                  const richTarget = _phaseTargetLabel(phase, text);
                  const richDetail = _buildStatusDetail(phase, text, now);
                  // Helper: write in-place transient line (no newline, no spinner)
                  const _writeOnStatusTransient = (txt) => {
                    if (!process.stdout.isTTY) {
                      return;
                    }
                    ctx.spinner.stop();
                    ctx._clearVisibleBusyPromptLine();
                    process.stdout.write(`\r\x1b[K${ctx.c.dim(`  · ${txt}`)}`);
                    _onStatusTransientOpen = true;
                    ctx._tstatus.active = true; // Block keepalive/prompt
                  };
                  // Helper: print permanent status line
                  const _printOnStatusTerminal = (st, lbl, tgt, dtl) => {
                    if (_onStatusTransientOpen && process.stdout.isTTY) {
                      process.stdout.write('\r\x1b[K');
                      _onStatusTransientOpen = false;
                      ctx._tstatus.active = false;
                    }
                    ctx._flushTransientStatus();
                    ctx.spinner.stop();
                    ctx.renderer.printStepLine(st, lbl, tgt, dtl);
                    ctx.spinner.start('request');
                    ctx.showBusyInterjectPrompt();
                  };

                  if (_lower.includes('重试') || _lower.includes('retry')) {
                    _printOnStatusTerminal('error', '请求重试', richTarget, richDetail);
                  } else if (_lower.includes('responded') || _lower.includes('已连接')) {
                    _printOnStatusTerminal('done', '模型已连接', richTarget, richDetail);
                  } else if (ctx._isFailureMetricOnlyStatus(text)) {
                    if (_statusVerbosity !== 'brief') {
                      _writeOnStatusTransient(_buildRichStatusLine(phase, text, now));
                    } else {
                      _suppressedLowValueStatusCount += 1;
                      ctx._recordFoldedStatus('brief-metrics', phase, text);
                    }
                  } else if (
                    _lower.includes('failed') ||
                    _lower.includes('error') ||
                    _lower.includes('异常') ||
                    _lower.includes('失败')
                  ) {
                    _printOnStatusTerminal('error', '请求异常', richTarget, richDetail);
                  } else if (
                    _lower.includes('尝试通道') ||
                    _lower.includes('switching') ||
                    _lower.includes('首选通道')
                  ) {
                    if (_statusVerbosity !== 'brief') {
                      _writeOnStatusTransient(_buildRichStatusLine(phase, text, now));
                    } else {
                      _suppressedLowValueStatusCount += 1;
                      ctx._recordFoldedStatus('brief-adapter', phase, text);
                    }
                  } else {
                    if (_statusVerbosity !== 'brief') {
                      _writeOnStatusTransient(_buildRichStatusLine(phase, text, now));
                    } else {
                      _suppressedLowValueStatusCount += 1;
                      ctx._recordFoldedStatus('brief-generic', phase, text);
                    }
                  }
                  // For transient writes, do NOT restart spinner or repaint
                  // prompt — the in-place line will be overwritten naturally.
                  if (!_onStatusTransientOpen) {
                    // Terminal status already restarted spinner+prompt
                  }
                },
                onWait: (adapterKey, waitMs) => {
                  if (wd) {
                    wd.touch();
                  }
                  try {
                    _flushLiveStatusLine();
                    ctx.spinner.stop();
                    const sec = Math.max(0, Number(waitMs || 0) / 1000);
                    const waitText = `限流等待 ${sec.toFixed(1)}s，结束后继续请求`;
                    _setStatusContext('request', waitText);
                    ctx.renderer.printStepLine(
                      'active',
                      '频率限制',
                      adapterKey || _phaseTargetLabel('request', waitText),
                      `API 限制了请求频率，等待 ${sec.toFixed(1)}s 后自动恢复`
                    );
                    ctx.spinner.start('request');
                    ctx.showBusyInterjectPrompt();
                  } catch {
                    /* best effort */
                  }
                },
                onFallback: (info) => {
                  if (wd) {
                    wd.touch();
                  }
                  // T-050 模块三:同池换 key = 静默(降噪音;只记 debug 日志)。retryWithBackoff
                  // 在门控开时改送 {type:'key_rotation'|'last_attempt',…} 对象载荷,这里按类型
                  // 分流:key 轮换不上步骤行。门控 KHY_AUTO_SWITCH_NOTICE 关 → 载荷仍是 2 参旧
                  // 形态,本分支恒不命中,既有播报逐字节回退今日。
                  if (info && typeof info === 'object' && info.type) {
                    if (info.type === 'key_rotation' || info.type === 'last_attempt') {
                      try {
                        console.error(
                          '[gateway] 密钥轮换/重试耗尽(静默):',
                          String((info.error && info.error.message) || info.kind || '').slice(0, 160)
                        );
                      } catch {
                        /* best effort */
                      }
                      return;
                    }
                  }
                  _maybeEscalateToDetailed(
                    'fallback',
                    info && info.failedError ? info.failedError : '',
                    { success: false }
                  );
                  _flushLiveStatusLine();
                  ctx.spinner.stop();
                  // Clear text buffer accumulated from the failed adapter to
                  // prevent duplicate content when the next adapter streams
                  // the same reply.
                  ctx.streamState._textBuffer = '';
                  ctx.streamState._streamedTextLen = 0;
                  ctx.streamState.textStarted = false;
                  if (ctx.streamState._streamingMd) {
                    ctx.streamState._streamingMd.reset();
                  }
                  // Turn-level accumulators must be dropped too: leaving the
                  // failed adapter's text in _turnStreamedText makes the exit
                  // dedup treat the next adapter's reply as "already streamed"
                  // (or vice versa), producing duplicate/suppressed output.
                  ctx._turnStreamedText = '';
                  ctx._streamFlushedToTerminal = false;
                  const statusCode = info.failedStatusCode ? ` (${info.failedStatusCode})` : '';
                  const fallbackText = `${info.failedError || '上游返回失败'}${statusCode}，准备切换到下一个通道`;
                  _setStatusContext('request', fallbackText);
                  ctx.renderer.printStepLine(
                    'error',
                    '通道不可用',
                    info.failedAdapter || _phaseTargetLabel('request', fallbackText),
                    _buildStatusDetail('request', fallbackText)
                  );
                  if (info.nextAdapter) {
                    const switchText = `准备切换到 ${info.nextAdapter}`;
                    _setStatusContext('request', switchText);
                    ctx.renderer.printStepLine(
                      'active',
                      '切换备用通道',
                      info.nextAdapter,
                      _buildStatusDetail('request', switchText)
                    );
                  }
                  // T-050 模块三:钉选通道被迫切换 = 显著提示。钉选判定在这做(比对失败
                  // 通道与本请求的 pin),不经 generateMethod;门控关 → 判据恒 null。
                  try {
                    const { buildPinnedSwitchNotice } = require('../../../core/runtime/node/backend/src/services/gateway/aiGatewayModelMethods');
                    const pinNotice = buildPinnedSwitchNotice({
                      failedAdapter: info.failedAdapter,
                      nextAdapter: info.nextAdapter,
                      pinKey: _turnPinKey,
                      statuses: require('../../../core/runtime/node/backend/src/services/gateway/aiGateway').getStatus(),
                    });
                    if (pinNotice) {
                      ctx.renderer.printStepLine(
                        'error',
                        pinNotice.title,
                        pinNotice.target,
                        pinNotice.detail
                      );
                    }
                  } catch {
                    /* 钉选特例 best-effort */
                  }
                  ctx.spinner.start('request');
                  ctx.showBusyInterjectPrompt();
                },
              });
            } finally {
              wd.done();
            }
          } catch (wdErr) {
            ctx.spinner.stop();
            if (ctx.tracker.isActive) {
              ctx.tracker.complete();
            }
            throw wdErr;
          }

          ctx.spinner.stop();
          _flushLiveStatusLine();

          if (ctx.streamState.phase === 'thinking') {
            ctx.closeThinkingStream(ctx.streamState);
            console.log('');
          }

          // Flush any remaining buffered text so the complete response is
          // rendered before summary/status lines appear.
          ctx.flushTextBuffer(ctx.streamState, ctx.c, true);

          // Update context usage for auto-compact display
          if (result && result.tokenUsage) {
            try {
              const hud = require('./hudRenderer');
              // 占用率喂入值 = 未缓存输入 + 读/写缓存段(对齐 CC context.ts
              // totalInputTokens = input + cache_creation + cache_read;命中缓存的
              // token 仍占据上下文窗口,只是计费更便宜。门控关 → 仅 inputTokens 字节回退)。
              const inputTokens =
                result.tokenUsage.inputTokens || result.tokenUsage.promptTokens || 0;
              if (inputTokens > 0) {
                const limit = hud.getContextLimit(result.model || '');
                const { contextResidentTokensOr } = require('./contextResidentTokens');
                hud.setContextUsage(
                  contextResidentTokensOr(result.tokenUsage, inputTokens, process.env),
                  limit
                );
              }
              hud.updateTokens(result.tokenUsage);
              // Forward model/adapter/cost to HUD status bar
              const modelName = result.model || '';
              const adapterName = result.adapter || result.provider || result.actualAdapter || '';
              let turnCostUSD = 0;
              let turnCostState = '';
              try {
                const tokenSvc = require('../../../core/runtime/node/backend/src/services/tokenUsageService');
                const mp = require('../../../core/runtime/node/backend/src/services/modelPricing');
                const detail = mp.estimateCostDetailed(
                  inputTokens,
                  result.tokenUsage.outputTokens || 0,
                  modelName || adapterName
                );
                turnCostState = detail.state;
                turnCostUSD = detail.costUSD == null ? 0 : detail.costUSD;
                if (detail.costUSD == null && (detail.state === 'flat' || detail.state === 'assumed')) {
                  turnCostUSD = tokenSvc.estimateCost(
                    inputTokens,
                    result.tokenUsage.outputTokens || 0,
                    modelName || adapterName
                  );
                }
              } catch {
                /* cost estimation not critical */
              }
              hud.updateModelInfo(modelName, adapterName, turnCostUSD, turnCostState);
            } catch {
              /* best-effort */
            }
            // 刀114:缓存命中率警告(对齐 CC cacheWarning.ts 每回合一次性 system 警告,
            // 及 TUI useQueryBridge 孪生)。命中率跌破阈值(默认 80%,KHY_CACHE_THRESHOLD)
            // → 打一行 dim 通知并带 vs 上回合趋势箭头;首观只播种不警告;无缓存数据
            // (usage 无 read/write 段)→ null 不动 state。经典 REPL 此前从不接此判定
            // (仅 TUI 有)—— TUI-vs-经典 REPL drift 家族(承刀105/106):同一「背后逻辑」
            // TUI 已接、经典面缺席。display-only 绝不回灌模型/碰权限/预算;门控
            // KHY_CACHE_WARNING 关 / 任何错误 → no-op(不打印本行,逐字节回退刀114前)。
            try {
              const cacheWarn = require('./cacheWarning');
              const cw = cacheWarn.cacheWarningFor(
                { usage: result.tokenUsage, lastHitRate: ctx._lastCacheHitRate },
                process.env
              );
              if (cw) {
                ctx._lastCacheHitRate = cw.hitRate;
                if (cw.text) {
                  console.log(ctx.c.dim(`  ${cw.text}`));
                  // 命中率低时才归因(承 promptPrefixShape 叶子,此前零消费者):把「为什么没
                  // 命中」从数字变成可定位。attribution 无低命中警告时属噪音,故只在此追加一行。
                  // display-only;门控 KHY_CACHE_PREFIX_SHAPE 关 / 无 shape / 首观 / 前缀未变
                  // → pa 为 null 或 pa.text 为 null → 不打印(逐字节回退)。
                  try {
                    const pa = cacheWarn.prefixAttributionFor(
                      { curShape: result.prefixShape, prevShape: ctx._lastPrefixShape },
                      process.env
                    );
                    if (pa && pa.text) {
                      console.log(ctx.c.dim(`  ↳ ${pa.text}`));
                    }
                  } catch {
                    /* 归因是装饰性,绝不打断 */
                  }
                }
              }
              // 无论是否警告,都刷新前缀基线供下一轮趋势对比;无 shape → 保持不动(逐字节回退)。
              if (result.prefixShape) {
                ctx._lastPrefixShape = result.prefixShape;
              }
              // 会话累计命中率(承 KHY_CACHE_SESSION_AGGREGATE)。比单轮稳:把整会话
              // hit/miss 累加。仅 ≥2 轮才显示(单轮时会话=单轮,无额外信息)。门控关 /
              // 任何错误 → null,不累计不打印(逐字节回退到只显示单轮)。display-only。
              const agg = cacheWarn.sessionAggregateFor(
                { usage: result.tokenUsage, session: ctx._sessionCache },
                process.env
              );
              if (agg) {
                ctx._sessionCache = agg.session;
                if (agg.text) {
                  console.log(ctx.c.dim(`  ${agg.text}`));
                }
              }
            } catch {
              /* cache warning is cosmetic; never disrupt a turn */
            }
            // 会话花费阈值一次性警告(对齐 CC CostThresholdDialog 的背后逻辑:累计
            // 会话 API 花费首次越过阈值 —— CC 硬编码 $5 —— 时提醒一次)。经典 REPL 与
            // TUI 此前皆无此判定(不同于缓存警告的 TUI-only drift,本项两面同缺),故
            // 两面一并接线以免制造新 drift。display-only:仅打一行 dim 通知,一次性由
            // _costThresholdWarned 守(对齐 hasShownCostDialog),绝不阻断/回灌模型/碰
            // 预算/权限。门控 KHY_COST_THRESHOLD_WARNING 关 / 任何错误 → no-op
            // (不打印本行,逐字节回退本刀前)。花费取 tokenUsageService 累计会话真值。
            try {
              const costWarn = require('./costThresholdWarning');
              const tokenSvc = require('../../../core/runtime/node/backend/src/services/tokenUsageService');
              const sessionCostUSD = tokenSvc.getSessionCost().costUSD;
              const cw = costWarn.costThresholdFor(
                { sessionCostUSD, alreadyWarned: ctx._costThresholdWarned },
                process.env
              );
              if (cw && cw.text) {
                ctx._costThresholdWarned = true;
                console.log(ctx.c.dim(`  ${cw.text}`));
              }
            } catch {
              /* cost warning is cosmetic; never disrupt a turn */
            }
          }

          // Print completion summary with stats (provider, elapsed, tokens)
          if (result && result.content) {
            const elapsed =
              result.elapsed || result.elapsedMs || Date.now() - (result._startTime || Date.now());
            const elapsedSec =
              typeof elapsed === 'number' && elapsed > 0 ? (elapsed / 1000).toFixed(1) : null;
            const provider = result.provider || result.adapter || result.actualAdapter || '';
            const model = result.model || '';
            const tokens = result.tokenUsage;
            const parts = [];
            if (provider) {
              parts.push(provider);
            }
            if (model && model !== provider) {
              parts.push(model);
            }
            if (elapsedSec) {
              parts.push(
                require('./ccFormat').ccFormatDurationOr(elapsed, `${elapsedSec}s`, process.env)
              );
            }
            if (tokens) {
              const inT = tokens.inputTokens || tokens.promptTokens || 0;
              const outT = tokens.outputTokens || tokens.completionTokens || 0;
              if (inT || outT) {
                const fmt = (n) => ctx._tkSpin(n);
                parts.push(`↑${fmt(inT)} ↓${fmt(outT)}`);
              }
            }
            // Enhanced transparency: per-turn cost + model + cascade
            try {
              const turnData = {
                inputTokens: tokens?.inputTokens || tokens?.promptTokens || 0,
                outputTokens: tokens?.outputTokens || tokens?.completionTokens || 0,
                cacheReadTokens: tokens?.cacheReadTokens || 0,
                model: model || '',
                adapter: provider || '',
                durationMs: typeof elapsed === 'number' ? elapsed : 0,
              };
              // Estimate cost
              try {
                const tokenSvc = require('../../../core/runtime/node/backend/src/services/tokenUsageService');
                const mp = require('../../../core/runtime/node/backend/src/services/modelPricing');
                const detail = mp.estimateCostDetailed(
                  turnData.inputTokens,
                  turnData.outputTokens,
                  model || provider
                );
                turnData.costState = detail.state;
                if (detail.costUSD != null) {
                  turnData.costUSD = detail.costUSD;
                } else if (detail.state === 'flat' || detail.state === 'assumed') {
                  // Rough display-only fallback; formatTurnCost marks it ~粗价.
                  turnData.costUSD = tokenSvc.estimateCost(
                    turnData.inputTokens,
                    turnData.outputTokens,
                    model || provider
                  );
                }
              } catch {
                /* no cost estimation available */
              }

              ctx.renderer.printTurnCost(turnData);

              // Cascade transparency (if multiple adapters were tried)
              if (result.cascade && Array.isArray(result.cascade) && result.cascade.length > 1) {
                ctx.renderer.printCascadeSteps(result.cascade);
              }

              // Quota warning check
              try {
                const tokenSvc = require('../../../core/runtime/node/backend/src/services/tokenUsageService');
                const quota = tokenSvc.getRemainingQuota();
                ctx.renderer.printQuotaWarning(quota);
              } catch {
                /* ignore */
              }
            } catch {
              /* transparency is best-effort */
            }

            if (parts.length > 0 && !ctx.renderer.printTurnCost) {
              // Fallback if transparency not available
              console.log(ctx.c.dim(`  ${parts.join(' · ')}`));
            }
          }
          _printSuppressedStatusSummary();
          return result;
        
  };
}

module.exports = { createReplChatFunction };
