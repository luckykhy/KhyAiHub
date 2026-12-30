"use strict";
async function runLinePreflight(ctx) {
  ctx._setLiveHudWorkingMode();
  // TUI bridge: record input submission (best-effort)
  try {
    if (ctx._tuiCtrl) {
      ctx._tuiCtrl.recordInputSubmit(ctx.line);
    }
  } catch {
    /* */
  }
  // Clean up slash picker if still rendered (safety net)
  if (ctx._slashPickerActive || ctx._slashRenderedLines > 0) {
    ctx._clearSlashPicker();
    ctx._slashPickerActive = false;
  }
  // Clean up @ file picker if still rendered (safety net)
  if (ctx._atPickerActive || ctx._atRenderedLines > 0) {
    ctx._clearAtPicker();
    ctx._atPickerActive = false;
  }
  // When input frame is active the cursor sits inside a 3-line decoration
  // (top rule → prompt → bottom rule + footer).  readline's built-in echo
  // prints the entered text at the prompt line and then moves the cursor
  // down into the decoration area.  If we only clearLine at the current
  // position, the original echo remains visible above → duplicate input.
  //
  // Fix: when the frame was rendered, move cursor to the prompt line first,
  // wipe everything from there downward (kills both the echo ghost AND the
  // decoration remnants), then reprint a clean "> {input}" line.
  const isInternalLine = typeof ctx.line === 'string' && ctx.line.startsWith(ctx.INTERNAL_LINE_PREFIX);
  const lineBody = isInternalLine ? ctx.line.slice(ctx.INTERNAL_LINE_PREFIX.length) : ctx.line;
  const shouldEchoInternalLine = isInternalLine && /^\/[^\n\r]*$/.test(String(lineBody || ''));
  let echoLineBody;
  if (!isInternalLine || shouldEchoInternalLine) {
    echoLineBody = lineBody;
  } else if (isInternalLine && lineBody) {
    // Show a single-line summary of pasted/batched content instead of blank
    const flat = String(lineBody).replace(/\n/g, ' ').trim();
    echoLineBody = flat.length > 120 ? flat.slice(0, 117) + '...' : flat;
  } else {
    echoLineBody = '';
  }
  if (process.stdout.isTTY && ctx._frameRendered) {
    try {
      // Calculate how many visual rows the input + bottom decoration occupy.
      // After Enter, readline moves cursor past the prompt line. We need to
      // jump back up over prompt rows and also clear the frame's top rule,
      // so assistant output is never visually enclosed by the input frame.
      const inputRows = ctx._inputVisualRows();
      const linesUp = Math.max(2, inputRows + 1);
      const echoLine = `${ctx._getPlainPrompt()}${echoLineBody}`;
      process.stdout.write(`\x1b[${linesUp}A\x1b[1G\x1b[J${echoLine}\n`);
      ctx._noteSpinnerLineDirty();
    } catch {
      /* ignore */
    }
    ctx._frameRendered = false;
  } else if (process.stdout.isTTY) {
    try {
      process.stdout.write('\x1b[2K\x1b[1G'); // clear line + cursor to col 1
      ctx._noteSpinnerLineDirty();
    } catch {
      /* ignore */
    }
  }
  ctx._busyPromptVisible = false;
  ctx.line = isInternalLine ? ctx.line.slice(ctx.INTERNAL_LINE_PREFIX.length) : ctx.line;

  // Guard against nested inquirer prompts from external handlers (e.g. gateway/model).
  // Without this, Enter/leftover input can leak into the main REPL line handler.
  const _externalInquirerActive = ctx.global.__KHY_INQUIRER_ACTIVE__ === true;
  if (!isInternalLine && (ctx._inquirerActive || _externalInquirerActive)) {
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // ── Suppress ghost line events during _ttyWrite bracketed paste capture ──
  // When _ttyWrite intercepts \x1b[200~ and starts capturing, readline still
  // emits line events for each \n in the paste.  These lines are fragments
  // that must NOT be executed or queued — _ttyWrite's _finishPasteCapture
  // will handle the full paste once the end marker arrives.
  if ((ctx._pasteCapturing || ctx._burstActive) && !isInternalLine) {
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // ── Bracketed paste detection ──
  if (!isInternalLine) {
    const pasteState = ctx._consumeBracketedPaste(ctx.line);
    if (pasteState.state === 'capturing') {
      return {
        __replReturn: true,
        value: undefined
      };
    }
    if (pasteState.state === 'completed') {
      if (!pasteState.text) {
        ctx.rl.prompt();
        return {
          __replReturn: true,
          value: undefined
        };
      }
      // Unified: store pending + inject tag (or show directly if short)
      ctx._storePendingPaste(pasteState.text, null, '', true);
      return {
        __replReturn: true,
        value: undefined
      };
    }
    ctx.line = pasteState.text; // cleaned text for normal processing
  }
  const trimmed = (isInternalLine ? lineBody : ctx.line).trim();

  // ── Flush pending paste: merge with any supplement the user typed ──
  // Same flow for busy and non-busy: user can add context, then Enter to send.
  if (ctx._pendingPaste !== null && !isInternalLine) {
    // Strip the [Pasted text ...] tag from readline's line to get only the supplement
    const supplement = trimmed.replace(ctx.PASTE_TAG_RE, '').trim();
    if (!supplement) {
      // Empty submit — auto-committed newlines from paste often arrive as
      // ghost Enter events.  Suppress any empty submit within 600ms of
      // _storePendingPaste setting the pending state.
      const msSincePaste = Date.now() - ctx._pendingPasteSetAt;
      if (msSincePaste < 600) {
        // Ghost Enter from paste tail — suppress silently, re-inject tag
        try {
          ctx.rl.write(null, {
            ctrl: true,
            name: 'u'
          });
          if (ctx._pendingPasteTag) {
            ctx.rl.write(ctx._pendingPasteTag);
          }
        } catch {
          /* ignore */
        }
        if (ctx._busy) {
          ctx.showBusyInterjectPrompt();
        } else {
          ctx.rl.prompt();
        }
        return {
          __replReturn: true,
          value: undefined
        };
      }
      // User deliberately pressed Enter on empty tag — show hint once,
      // then on second press flush.
      if (ctx._pendingPasteSkipNextEmptySubmit) {
        ctx._pendingPasteSkipNextEmptySubmit = false;
        const now = Date.now();
        if (now - ctx._pendingPasteHintedAt > 1200) {
          if (ctx._busy) {
            ctx.printInfo('已折叠粘贴素材：按回车发送（排队），或补充意图后回车');
          } else {
            ctx.printInfo('已折叠粘贴素材：按回车发送，或继续补充意图后回车');
          }
          ctx._pendingPasteHintedAt = now;
        }
        try {
          ctx.rl.write(null, {
            ctrl: true,
            name: 'u'
          });
          if (ctx._pendingPasteTag) {
            ctx.rl.write(ctx._pendingPasteTag);
          } else {
            ctx._pendingPasteTag = ctx._injectPasteIntoLine(ctx._pendingPaste, ctx.rl) || '';
          }
        } catch {
          /* ignore */
        }
        if (ctx._busy) {
          ctx.showBusyInterjectPrompt();
        } else {
          ctx.rl.prompt();
        }
        return {
          __replReturn: true,
          value: undefined
        };
      }
    }
    const paste = ctx._pendingPaste;
    ctx._pendingPaste = null;
    ctx._pendingPasteTag = '';
    ctx._pendingPasteSkipNextEmptySubmit = false;
    ctx._pendingPasteHintedAt = 0;
    ctx._pendingPasteSetAt = 0;
    // Wrap paste in markers so downstream (e.g. complexity assessment) can
    // distinguish pasted context from the user's actual instruction.
    const wrappedPaste = `<pasted-content>\n${paste}\n</pasted-content>`;
    const finalText = supplement ? wrappedPaste + '\n' + supplement : wrappedPaste;
    ctx.rl.emit('line', `${ctx.INTERNAL_LINE_PREFIX}${finalText}`);
    return {
      __replReturn: true,
      value: undefined
    };
  }
  if (!isInternalLine && ctx.isArrowEscapeLine(ctx.line)) {
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // ── `!` shell escape — run a shell command now, feed output into context.
  // Handled before slash/batch/AI dispatch so `!dir` never reaches the model
  // as a prompt. Single leading `!` + a command; bare `!` shows usage.
  if (!isInternalLine && trimmed.startsWith('!') && trimmed.length > 1) {
    const shellCmd = trimmed.slice(1).trim();
    if (!shellCmd) {
      ctx.printInfo('用法: !<shell 命令>  例如 !dir / !git status —— 直接运行并把输出带进对话上下文');
      ctx.rl.prompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
    if (ctx._busy) {
      // Report which provider is mid-request and what command got deferred.
      ctx.printInfo(`! shell 转义暂不可用：${ctx.ai().getActiveProvider() || 'AI'} 请求执行中，「${shellCmd}」未运行。可先 Ctrl-C 中断或等本轮结束后再试。`);
      ctx.showBusyInterjectPrompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
    ctx.leaveInputPromptFrame();
    try {
      ctx._enqueueShellEscapeContext(await ctx._runShellEscape(shellCmd));
    } catch (err) {
      ctx.printError(`shell 转义执行失败: ${err && err.message ? err.message : err}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Merge rapid multi-line paste into a single request before execution.
  // Also merge when busy — pasted content should not be sent line-by-line.
  if (!isInternalLine && !trimmed.startsWith('/') && ctx._shouldBatchInputLine(ctx.line)) {
    ctx._scheduleInputBatch(ctx.line, ctx.rl);
    return {
      __replReturn: true,
      value: undefined
    };
  }
  if (!trimmed) {
    if (ctx._busy) {
      const now = Date.now();
      if (now - ctx._lastBusyEnterHintAt > 1200) {
        console.log(ctx.c.dim(`  ↳ AI 请求执行中（${ctx.ai().getActiveProvider() || 'AI'}）：输入内容后回车可排队，/i <内容> 可优先处理`));
        ctx._lastBusyEnterHintAt = now;
      }
      ctx.showBusyInterjectPrompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
    // Empty line: check if clipboard has image data (user may have tried to
    // right-click paste an image but got nothing because clipboard only has
    // image/png without text/plain — common on Linux with screenshot tools
    // and image viewers like eog).
    try {
      const imageService = require('../../../core/runtime/node/backend/src/services/imageService');
      if (imageService.isClipboardImageAvailable()) {
        const renderer = require('./aiRenderer');
        console.log(ctx.c.cyan('  i 检测到剪贴板中有图片数据'));
        console.log(ctx.c.dim('    输入分析提示后回车，或直接回车使用默认提示'));
        console.log(ctx.c.dim('    示例: 分析这张图片 / describe this image'));
        ctx.rl.setPrompt(ctx.c.cyan('  图片提示❯ '));
        ctx.rl.prompt();
        // One-shot handler: next line input triggers clipboard image analysis
        const _onceImagePrompt = async imgLine => {
          ctx.rl.removeListener('line', _onceImagePrompt);
          const imgPrompt = String(imgLine || '').trim() || '请分析这张图片的内容';
          let _imgAck = null; // 声明于 try 前,使 finally 可见(承 holder-before-try 教训)
          try {
            const readStart = Date.now();
            const image = imageService.readImageFromClipboard();
            renderer.printToolCallResult('Clipboard', 'clipboard', 'success', `${image.format.toUpperCase()}, ${ctx._formatImageSize(image.sizeBytes)}`, Date.now() - readStart);
            imageService.printImagePreview(image);
            ctx._busy = true;
            if (ctx._replFsm) {
              ctx._replFsm.fire('input_start');
              ctx._replFsm.fire('submit');
            }
            ctx._startBusyPromptKeepalive();
            _imgAck = ctx._armImageAck(); // 图片非流式 await 前武装首响应守护
            const aiResult = await ctx.ai().chat(ctx.buildContextualImagePrompt(imgPrompt, ctx.buildImageSceneHint('clipboard paste image', ctx.history)), {
              images: [{
                base64: image.base64,
                mimeType: image.mimeType
              }],
              deferSideEffects: true
            });
            if (aiResult.reply) {
              if (aiResult.errorType) {
                ctx._renderAiErrorCompact(aiResult.reply, aiResult.failureEnvelope || null);
                ctx.printInfo('提示: 可用 /model 切换到支持视觉的模型后重试');
              } else {
                renderer.printStepLine('success', 'AI 图片分析', aiResult.provider || 'vision');
                ctx.printLines(renderer.renderAiResponse(aiResult.reply), '  ');
              }
            } else {
              ctx.printInfo('AI 未返回分析结果');
            }
            console.log('');
          } catch (e) {
            // 刀107:图像粘贴 chat() 子流的 abort 兜底,补记中断标记(承刀106,收敛 ESC 面剩余子流)。
            // ESC/Ctrl+C → 网关 AbortError(name==='AbortError'/code==='ABORT_ERR')冒泡到此本地
            // catch;chat() 已跳过结尾 assistant push → 悬空 user 无标记。仅 abort 记,真图片处理
            // 错误不误记「用户已中断」;partial 在此作用域不可达 → 仅记标记。门控/竞态守卫由
            // ai.recordInterruption 内部保证(关→no-op 逐字节回退)。fail-soft 不影响下方错误呈现。
            try {
              if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR')) {
                ctx.ai().recordInterruption('');
              }
            } catch {
              /* best effort */
            }
            ctx.printError(`图片处理失败: ${e.message}`);
          } finally {
            try {
              if (_imgAck) {
                _imgAck.disarm();
              }
            } catch {
              /* 守护解除失败不影响主流程 */
            }
            ctx._busy = false;
            if (ctx._replFsm) {
              ctx._replFsm.fire('done');
            }
          }
          ctx.rl.setPrompt(ctx._getPlainPrompt());
          ctx.rl.prompt();
        };
        ctx.rl.on('line', _onceImagePrompt);
        return {
          __replReturn: true,
          value: undefined
        };
      }
    } catch {
      /* clipboard check failed, ignore */
    }
    // Empty submit while idle cancels the pending input — observable cancel.
    if (ctx._replFsm) {
      ctx._replFsm.fire('input_start');
      ctx._replFsm.fire('cancel_input', {
        reason: 'empty_line'
      });
    }
    // Empty line: just re-prompt without re-rendering decorations
    ctx._setLiveHudTypingMode();
    ctx.rl.setPrompt(ctx._getPlainPrompt());
    ctx._origPrompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  if (!ctx._busy && /^\/(?:err|error|last-error)$/i.test(trimmed)) {
    ctx._printLastAiError();
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Non-empty input: clear frame so decorations re-render after processing
  if (!ctx._busy) {
    ctx.leaveInputPromptFrame();
  }

  // Busy-safe slash menu: show commands without interactive dropdown, keep stream stable.
  if (ctx._busy && trimmed === '/') {
    const now = Date.now();
    if (now - ctx._lastBusyEnterHintAt > 1200) {
      ctx.showBusySlashMenu();
      ctx._lastBusyEnterHintAt = now;
    }
    ctx.showBusyInterjectPrompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Bare "/" — picker handles it in real-time via _ttyWrite. If user somehow
  // presses Enter on bare "/", just re-prompt.
  if (trimmed === '/' && !isInternalLine) {
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Slash command dispatch — handles picker selections (internal lines) and
  // directly typed commands like "/plan", "/model", etc.
  //
  // flag-slash 带参路由修复（门控 KHY_FLAG_SLASH_ARG_FIX，默认开）：**只含 flag、无 route**
  // 的开关型 slash 命令若带参输入（`/thinking on`、`/plan on`），会被下方 `!/^\/\w+\s/` 守卫
  // 排除出拦截器 → 落到 :5294 通用路由 → route() 返 false → 误当 AI 消息转发（用户痛点
  // 「这命令不对那个部队的」）。对齐 TUI（App.js:851 handleFlag 先读 parsed.flag）：带参
  // flag-only 命令按**命令 token**进入本拦截器、复用同一 flag switch（开关型忽略参数，
  // 与裸命令行为一致）。**只放行 flag-only**：带 route 的命令（/model gpt-4）仍走通用路由
  // 以保留其参数。门控关 → `_flagArgEntry` 恒 null → 逐字节回退今日守卫。
  let _flagArgEntry = null;
  {
    const _off = ['0', 'false', 'off', 'no', 'disable', 'disabled'];
    const _fixOn = !_off.includes(String(process.env.KHY_FLAG_SLASH_ARG_FIX || '').trim().toLowerCase());
    if (_fixOn && trimmed.startsWith('/') && /^\/\w+\s+\S/.test(trimmed)) {
      const _tok = '/' + trimmed.slice(1).split(/\s+/)[0].toLowerCase();
      const _cand = ctx._getSlashCommands().find(sc => sc && typeof sc.cmd === 'string' && sc.cmd.toLowerCase() === _tok);
      if (_cand && _cand.flag && !_cand.route && new Set(['thinking', 'plan']).has(_cand.flag)) {
        _flagArgEntry = _cand;
      }
    }
  }
  // 用户自建技能(~/.khy/skills)命令识别——无论是否带参、命令名长短,只要 token 命中
  // 一个已发现的技能斜杠命令(带 _skillDir)即进入统一派发。门控 KHY_USER_SKILL_MENU 关时
  // listUserSkillCommands 返 [] → _getSlashCommands 不含 _skillDir 项 → _skillEntry 恒 null,
  // 逐字节回退今日行为(技能命令落到通用路由/AI 消息)。
  let _skillEntry = null;
  let _skillArgText = '';
  if (trimmed.startsWith('/') && trimmed.length > 1) {
    const _stok = '/' + trimmed.slice(1).split(/\s+/)[0];
    const _scand = ctx._getSlashCommands().find(sc => sc && sc._skillDir && sc.cmd === _stok);
    if (_scand) {
      _skillEntry = _scand;
      _skillArgText = trimmed.slice(trimmed.indexOf(_stok) + _stok.length).trim();
    }
  }
  // Claude Code 自定义斜杠命令(~/.claude/commands)识别——与技能同构:token 命中一个带
  // _commandFile 的已发现 CC 命令即进入统一派发。门控 KHY_CC_COMMAND_BRIDGE 关时
  // listCcCommands 返 [] → _getSlashCommands 不含 _commandFile 项 → _ccEntry 恒 null,
  // 逐字节回退今日行为(命令落到通用路由/AI 消息)。
  let _ccEntry = null;
  let _ccArgText = '';
  if (!_skillEntry && trimmed.startsWith('/') && trimmed.length > 1) {
    const _ctok = '/' + trimmed.slice(1).split(/\s+/)[0];
    const _ccand = ctx._getSlashCommands().find(sc => sc && sc._commandFile && sc.cmd === _ctok);
    if (_ccand) {
      _ccEntry = _ccand;
      _ccArgText = trimmed.slice(trimmed.indexOf(_ctok) + _ctok.length).trim();
    }
  }
  if (_flagArgEntry || _skillEntry || _ccEntry || trimmed.startsWith('/') && trimmed.length > 1 && trimmed.length <= 16 && !/^\/\w+\s/.test(trimmed)) {
    const _slashResult = await require('./replSessionSlash').runSlashCommandPath({
      INTERNAL_LINE_PREFIX: ctx.INTERNAL_LINE_PREFIX,
      MASCOT_MINI: ctx.MASCOT_MINI,
      VERSION: ctx.VERSION,
      __dirname: ctx.__dirname,
      _armImageAck: ctx._armImageAck,
      _ccArgText,
      _ccEntry,
      _compactPhaseRenderer: ctx._compactPhaseRenderer,
      get _fastMode() {
        return ctx._fastMode;
      },
      set _fastMode(value) {
        ctx._fastMode = value;
      },
      _flagArgEntry,
      _formatImageSize: ctx._formatImageSize,
      _getSlashCommands: ctx._getSlashCommands,
      _handleTasksCommand: ctx._handleTasksCommand,
      _makeCompactSpinner: ctx._makeCompactSpinner,
      _printFoldedStatusDetails: ctx._printFoldedStatusDetails,
      _renderTaskMindMap: ctx._renderTaskMindMap,
      _replFsm: ctx._replFsm,
      _sessionStart: ctx._sessionStart,
      _skillArgText,
      _skillEntry,
      _startBusyPromptKeepalive: ctx._startBusyPromptKeepalive,
      _tk0: ctx._tk0,
      _tk1: ctx._tk1,
      _toggleLocalMode: ctx._toggleLocalMode,
      _uninstallBusyPromptConsolePatch: ctx._uninstallBusyPromptConsolePatch,
      get _vimHandler() {
        return ctx._vimHandler;
      },
      set _vimHandler(value) {
        ctx._vimHandler = value;
      },
      ai: ctx.ai,
      buildContextualImagePrompt: ctx.buildContextualImagePrompt,
      buildCwdPrompt: ctx.buildCwdPrompt,
      buildImageSceneHint: ctx.buildImageSceneHint,
      c: ctx.c,
      formatStatusMessage: ctx.formatStatusMessage,
      fs: ctx.fs,
      getRandomFarewell: ctx.getRandomFarewell,
      history: ctx.history,
      inqPrompt: ctx.inqPrompt,
      os: ctx.os,
      parseInput: ctx.parseInput,
      path: ctx.path,
      printError: ctx.printError,
      printInfo: ctx.printInfo,
      printLines: ctx.printLines,
      printResumeRecoveryHints: ctx.printResumeRecoveryHints,
      printSuccess: ctx.printSuccess,
      printWarn: ctx.printWarn,
      recoverReadlineInput: ctx.recoverReadlineInput,
      rl: ctx.rl,
      route: ctx.route,
      safeReadJsonSync: ctx.safeReadJsonSync,
      saveHistory: ctx.saveHistory,
      setImmediate,
      setTerminalTitle: ctx.setTerminalTitle,
      trimmed,
      vimInput: ctx.vimInput,
      vimSettings: ctx.vimSettings
    });
    if (_slashResult.__replReturn) return {
      __replReturn: true,
      value: _slashResult.value
    };
  }

  // `#` quick-add memory (Claude Code aligned): a line beginning with `#`
  // appends the remainder to an instruction file (khy.md) so it persists into
  // every future turn's system prompt. `#g <note>` targets the global file.
  if (/^#/.test(trimmed)) {
    const body = trimmed.replace(/^#+/, '').trim();
    let scope = 'project';
    let note = body;
    const gm = body.match(/^(g|global)\s+(.*)$/i);
    if (gm) {
      scope = 'global';
      note = gm[2].trim();
    }
    if (!note) {
      console.log(ctx.c.dim('  用法: # <要记住的内容>   （#g <内容> 写入全局 khy.md）'));
      ctx.rl.prompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
    try {
      const instr = require('../../../core/runtime/node/backend/src/services/instructionFileService');
      const res = instr.appendQuickMemory(note, {
        scope
      });
      if (res.success) {
        console.log(ctx.c.hex('#7EE787')(`  ✓ 已记住（${scope === 'global' ? '全局' : '项目'}）: ${res.file}${res.created ? ' (新建)' : ''}`));
        if (res.warning) {
          console.log(ctx.c.yellow(`  ⚠ ${res.warning}`));
        }
      } else {
        console.log(ctx.c.hex('#D77757')(`  记忆未写入: ${res.error}`));
      }
      // If the model has queued proactive khy.md/agent.md writes, nudge (once,
      // non-blocking) toward the review command. Best-effort.
      try {
        const cnt = require('../../../core/runtime/node/backend/src/services/instructionReviewStore').count();
        if (cnt > 0) {
          console.log(ctx.c.dim(`  （有 ${cnt} 条待审核的指令写入，/instructions 查看）`));
        }
      } catch {
        /* review store optional */
      }
    } catch (e) {
      console.log(ctx.c.hex('#D77757')(`  记忆写入异常: ${e.message}`));
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /btw — queue hint without interrupting current AI work
  if (trimmed === '/btw' || trimmed.startsWith('/btw ')) {
    const hint = trimmed.slice(4).trim();
    if (ctx._btwQueue.enqueue(hint)) {
      console.log(ctx.c.dim(`  已排队补充提示（当前队列 ${ctx._btwQueue.count()} 条）`));
    } else {
      console.log(ctx.c.dim('  用法: /btw <提示内容>'));
      console.log(ctx.c.dim('  AI 工作期间可排队补充提示，不会打断当前请求'));
      console.log(ctx.c.dim(`  当前队列: ${ctx._btwQueue.count()} 条提示`));
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /s! 或 /steer! — 紧急方向修正：抢占当前在飞模型回合、保留循环上下文、注入修正后原地续跑。
  // 必须显式处理：_classifyBusyInput 的前缀正则要求 /s|/steer 后接空白，"/s!" 不匹配，故不能依赖分类器。
  // 须排在普通 /steer|/s 分支之前（否则 startsWith('/s ') 永远拦不到带 ! 的形式，但前缀不同仍需先判）。
  if (trimmed.startsWith('/s!') || trimmed.startsWith('/steer!')) {
    const hint = trimmed.replace(/^\/(?:steer|s)!\s*/, '').trim();
    if (!hint) {
      console.log(ctx.c.hex('#FF8C42')('  用法: /s! <修正内容> 或 /steer! <修正内容>'));
      console.log(ctx.c.dim('  紧急方向修正：抢占当前模型回合、保留已完成进度、注入修正后原地续跑'));
      console.log(ctx.c.dim('  对比 /s（被动·下一轮注入）与 /i（破坏·取消重跑丢上下文）'));
    } else if (!ctx._busy) {
      ctx.printInfo('/s! 仅在 AI 工作中可用，当前空闲请直接输入');
    } else {
      ctx._steerQueue.push(hint); // 先入队（同步，先于 cancel，杜绝竞态）
      ctx._urgentSteerPending = true; // 再置抢占信号，供工具循环 consumeUrgentSteer pull-clear
      const cancelled = ctx._requestRelayCancel('Urgent steer — preempt current turn');
      const preview = ctx._summarizeQueuedInputForDisplay(hint, 40);
      console.log(ctx.c.hex('#FF8C42')(`  ⟳ 紧急方向修正: "${preview}"`));
      console.log(ctx.c.dim(cancelled ? '    └ 已抢占当前回合，保留进度，注入修正后原地续跑（≈几秒落地）' : '    └ 当前无在飞模型请求可抢占，将于下一轮决策前注入'));
    }
    ctx.showBusyInterjectPrompt();
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /steer 或 /s — 方向修正，注入到当前工具循环
  if (trimmed === '/steer' || trimmed.startsWith('/steer ') || trimmed.startsWith('/s ') && trimmed.length > 3 && !/^\/s(?:kin|ession|earch|can|ecurity|ub|kill|erver)/.test(trimmed)) {
    const hint = trimmed.replace(/^\/(?:steer|s)\s*/, '').trim();
    if (!hint) {
      console.log(ctx.c.hex('#D77757')('  用法: /steer <修正内容> 或 /s <修正内容>'));
      console.log(ctx.c.dim('  在 AI 工作中注入方向修正（如"别用那个库"、"改成 TS"）'));
      console.log(ctx.c.dim(`  当前 steer 队列: ${ctx._steerQueue.length} 条`));
    } else if (!ctx._busy) {
      ctx.printInfo('/steer 仅在 AI 工作中可用，当前空闲请直接输入');
    } else {
      ctx._steerQueue.push(hint);
      const preview = ctx._summarizeQueuedInputForDisplay(hint, 40);
      console.log(ctx.c.hex('#D77757')(`  ⟳ 已注入方向修正: "${preview}"`));
      console.log(ctx.c.dim(`    └ ${ctx._describeSteerLanding()}`));
    }
    ctx.showBusyInterjectPrompt();
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /study on|off|status — direct typed study mode commands (no password)
  if (/^\/study(?:\s|$)/i.test(trimmed)) {
    try {
      const aiMod = ctx.ai();
      const studyState = aiMod.isStudyMode ? aiMod.isStudyMode() : false;
      const args = trimmed.slice(6).trim(); // after "/study"
      const actionMatch = /^(on|off|status)/i.exec(args);
      const action = actionMatch ? actionMatch[1].toLowerCase() : 'status';
      if (action === 'status') {
        ctx.printInfo(`学习模式当前状态: ${studyState ? ctx.c.green('开启') : ctx.c.dim('关闭')}`);
      } else if (action === 'on') {
        if (studyState) {
          ctx.printInfo('学习模式已处于激活状态');
        } else {
          // Study mode is no longer password-gated — enable directly.
          aiMod.enableStudyMode && aiMod.enableStudyMode();
          console.log('');
          ctx.printSuccess('学习模式已开启！');
          console.log(ctx.c.dim('  现在你可以向 AI 提问关于本项目的一切'));
          console.log(ctx.c.dim('  建议先运行 knowledge self 查看当前能力边界与学习路径'));
          console.log('');
        }
      } else if (action === 'off') {
        if (!studyState) {
          ctx.printInfo('学习模式已处于关闭状态');
        } else {
          aiMod.disableStudyMode && aiMod.disableStudyMode();
          ctx.printSuccess('学习模式已关闭');
        }
      }
    } catch (e) {
      ctx.printError(`学习模式操作失败: ${e.message}`);
    }
    ctx.recoverReadlineInput();
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /vim — toggle vim mode
  if (trimmed === '/vim') {
    const c = ctx.chalk();
    if (ctx._vimHandler && ctx._vimHandler.isActive()) {
      ctx._vimHandler.disable();
      ctx._vimHandler = null;
      ctx.vimSettings().setEditorMode('normal');
      console.log(ctx.c.green('  Vim 模式已关闭'));
    } else {
      if (!ctx._vimHandler) {
        ctx._vimHandler = ctx.vimInput().createVimInputHandler(ctx.rl, {
          enabled: true,
          prompt: ctx.buildCwdPrompt()
        });
      } else {
        ctx._vimHandler.enable();
      }
      ctx.vimSettings().setEditorMode('vim');
      console.log(ctx.c.green('  Vim 模式已开启 — Esc 进入 NORMAL，i 进入 INSERT'));
    }
    if (!ctx._vimHandler || !ctx._vimHandler.isActive()) {
      ctx.rl.prompt();
    }
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /voice — toggle voice mode
  if (trimmed === '/voice') {
    const c = ctx.chalk();
    try {
      const voiceService = require('../../../core/runtime/node/backend/src/services/voiceService');
      const settings = voiceService.getVoiceSettings();
      if (settings.enabled) {
        voiceService.setVoiceEnabled(false);
        voiceService.stopSpeaking();
        console.log(ctx.c.green('  语音模式已关闭'));
      } else {
        const caps = voiceService.getCapabilities();
        voiceService.setVoiceEnabled(true);
        console.log(ctx.c.green('  语音模式已开启'));
        console.log(ctx.c.dim(`    TTS: ${caps.tts || 'none'} | STT: ${caps.stt || 'none'}`));
        if (!caps.tts) {
          console.log(ctx.c.yellow('    未检测到 TTS 提供方，请安装 espeak 或 edge-tts。'));
        }
        if (!caps.stt) {
          console.log(ctx.c.yellow('    未检测到 STT 提供方，请安装 sox 或 whisper。'));
        }
      }
    } catch (err) {
      console.log(ctx.c.red(`  语音服务异常: ${err.message}`));
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /desktop — toggle desktop-control gate (mouse/keyboard/window automation).
  // Maps to KHY_DESKTOP_CONTROL, read fresh by safetyGate on every action.
  if (trimmed === '/desktop' || trimmed.startsWith('/desktop ')) {
    const c = ctx.chalk();
    const arg = trimmed.slice('/desktop'.length).trim().toLowerCase();
    const VALID = {
      on: 'on',
      ask: 'ask',
      strict: 'strict',
      off: 'off',
      1: 'on',
      0: 'off',
      enable: 'on',
      disable: 'off'
    };
    const cur = (() => {
      const raw = String(process.env.KHY_DESKTOP_CONTROL || '').trim().toLowerCase();
      return VALID[raw] || 'off';
    })();
    if (!arg || arg === 'status') {
      let caps = null;
      try {
        caps = require('../../../core/runtime/node/backend/src/services/desktopControl/index').create().capabilities();
      } catch {
        /* optional */
      }
      console.log(ctx.c.cyan(`  桌面操控当前模式: ${cur}`));
      console.log(ctx.c.dim('    off=全拒(默认安全) | ask=每会话审批一次 | strict=每步审批 | on=无人值守自主'));
      if (caps && caps.summary) {
        console.log(ctx.c.dim(`    眼(截屏):${caps.summary.canSee ? '✓' : '✗'} 手(鼠标键盘):${caps.summary.canActuate ? '✓' : '✗'} 感知(元素):${caps.summary.canPerceive ? '✓' : '✗'}`));
      }
      console.log(ctx.c.dim('    切换: /desktop on | /desktop ask | /desktop strict | /desktop off'));
      ctx.rl.prompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
    const next = VALID[arg];
    if (!next) {
      console.log(ctx.c.yellow(`  未知模式「${arg}」。可用: on / ask / strict / off`));
      ctx.rl.prompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
    process.env.KHY_DESKTOP_CONTROL = next;
    if (next === 'off') {
      console.log(ctx.c.green('  桌面操控已关闭（鼠标/键盘/窗口自动化被拒绝）'));
    } else {
      const note = next === 'on' ? '无人值守自主' : next === 'ask' ? '每会话审批一次' : '每步审批';
      console.log(ctx.c.green(`  桌面操控已开启 [${next}] — ${note}`));
      console.log(ctx.c.dim('    现在可用自然语言操控，例如「关闭火狐窗口」「激活 VS Code」「打开 example.com」'));
      console.log(ctx.c.yellow('    ⚠ 这是高危能力（接管真实鼠标/键盘）。完成后建议 /desktop off 关闭。'));
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /local — toggle local mode (force Tier 1 + Tier 2, skip AI model)
  if (trimmed === '/local' || trimmed === '本地模式') {
    ctx._toggleLocalMode();
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /fast — T-050 模块一紧急入口。无参 = 本轮紧急(一次性);/fast on|off = 会话级
  // (显式关闭才停)。旧形态是无参 toggle 且 _fastMode 无任何消费者;新语义保留
  // _fastMode 作会话级标志,新增 _fastThisTurn 作一次性标志(下一轮开头消费并清零)。
  // 为什么不新增命令名:/fast 已注册在 commandSchema 且无同名冲突,语义重定义比
  // 新增别名对用户更省(输入提示/菜单都不用动)。
  if (trimmed === '/fast' || /^\/fast\s+(on|off)$/i.test(trimmed)) {
    const _fastCmd = ctx._parseFastCommand(trimmed) || {
      kind: 'turn',
      value: null
    };
    if (_fastCmd.kind === 'session') {
      ctx._fastMode = _fastCmd.value === true;
      ctx.printSuccess(`紧急选路已${ctx._fastMode ? '开启' : '关闭'}（auto 模式按实测延迟选最快可用通道）`);
    } else {
      ctx._fastThisTurn = true;
      ctx.printSuccess('本轮紧急：auto 将按实测延迟选最快可用通道（/fast off 关闭会话级）');
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /compact — compact conversation（键入孪生：门控开 → compactOrchestrator 单一编排器，
  // 与 router/菜单同实现；门控关 + 裸 /compact → 逐字节回退今日 '对话已压缩'）
  if (trimmed === '/compact' || trimmed.startsWith('/compact ')) {
    const _crAlign = require('./compactResultSummary');
    const _align = _crAlign.compactTwinAlignEnabled(process.env);
    const _isBare = trimmed === '/compact';
    // 门控关 + 带参数形式('/compact <文本>')→ 落回今日路由(此 if 不处理,继续后续匹配)。
    // 门控开 → 裸 /compact 或 /compact <文本> 皆在此处理并镜像 router。
    if (_isBare || _align) {
      if (!_align) {
        ctx.printInfo(ctx.formatStatusMessage('压缩', '会话上下文', `${(ctx.ai().getConversation ? ctx.ai().getConversation() : []).length} 条消息`));
        // 门控关(仅裸 /compact 到此)→ 逐字节回退今日 '对话已压缩'。
        try {
          ctx.ai().compactConversation && ctx.ai().compactConversation();
          ctx.printSuccess('对话已压缩');
        } catch (e) {
          ctx.printError(`会话压缩失败: ${e.message}`);
        }
      } else {
        // 门控开 → 镜像 router:提取自由文本聚焦指令 + compactOrchestrator 编排。
        ctx._busy = true;
        if (ctx._replFsm) {
          ctx._replFsm.fire('input_start');
          ctx._replFsm.fire('submit');
        }
        ctx._startBusyPromptKeepalive();
        const spinner = ctx._makeCompactSpinner();
        const renderPhase = ctx._compactPhaseRenderer(spinner);
        try {
          const _instr = _isBare ? '' : trimmed.slice('/compact'.length).trim();
          let _opts = {
            mode: 'auto'
          };
          try {
            _opts = require('./compactInstructions').buildCompactOptions({
              args: _instr ? [_instr] : []
            }, process.env);
          } catch (_) {/* 压缩选项构建失败时使用默认值 */}
          const {
            compactSession
          } = require('./compactOrchestrator');
          await compactSession(_opts, {
            onPhase: evt => {
              if (evt.stage === 'done') {
                spinner.stop();
              } else {
                renderPhase(evt);
              }
            }
          });
        } catch (e) {
          spinner.stop();
          ctx.printError(`会话压缩失败：${e.message}；上下文未改动，可重试或运行 khy gateway status 检查网关`);
        } finally {
          ctx._busy = false;
          if (ctx._replFsm) {
            ctx._replFsm.fire('done');
          }
        }
      }
      ctx.rl.prompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
  }
  if (trimmed === '/folded') {
    const shown = ctx._printFoldedStatusDetails();
    if (!shown) {
      ctx.printInfo('暂无折叠状态明细');
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /context — show context window usage
  if (trimmed === '/context') {
    try {
      const hud = require('./hudRenderer');
      const s = hud.getState();
      const pct = s.contextWindow.limit > 0 ? Math.round(s.contextWindow.used / s.contextWindow.limit * 100) : 0;
      const c = ctx.chalk();
      // 刀102:键入 /context 孪生对齐它最近的姊妹——菜单 /context 路径(repl.js:3936 selected.flag==='context')。
      // 同一命令概念在同一交互中文面有两条实现:菜单路径早已走 computeContextStats SSOT + 中文健康分级
      // (健康/偏高/接近上限)印 已使用/剩余/会话令牌/请求次数,而**键入** /context 孪生却塌缩成 已使用/会话令牌
      // 两行(自写内联 round、漏 剩余/健康分级/请求次数)= 呈现侧未接的 half-wired 孤儿(承刀101 router-path
      // vs interactive-twin drift 家族)。复用同源 SSOT,渲染留壳,字段/中文措辞/百分比口径与菜单孪生逐字对齐
      // (故门控开时用 stats.percentUsed=min(100,round) 与菜单一致;门控关时回退原内联 pct 保逐字节回退)。
      // 门控 KHY_CONTEXT_PANEL_DETAIL 关 → _stats=null → 逐字节回退刀102前两行。
      let _stats = null;
      try {
        const {
          computeContextStats
        } = require('../../../core/runtime/node/backend/src/services/domain/session/context/ctxWindowStats.js');
        const {
          contextPanelDetailEnabled
        } = require('./contextPanelDetail');
        if (contextPanelDetailEnabled(process.env)) {
          _stats = computeContextStats({
            used: s.contextWindow.used,
            limit: s.contextWindow.limit,
            sessionInput: s.sessionTokens.input,
            sessionOutput: s.sessionTokens.output,
            requestCount: s.requestCount,
            // 刀103:透传 model 供身份详情行(键入孪生此前从不传 → stats.model 恒 '')。
            model: s.lastModel
          }, process.env);
        }
      } catch {
        /* fail-soft:富行失败绝不影响基础两行 */
      }
      const _statusZh = _stats ? ' ' + (_stats.status === 'critical' ? ctx.c.red('接近上限') : _stats.status === 'warning' ? ctx.c.yellow('偏高') : ctx.c.green('健康')) : '';
      const _pctShown = _stats ? _stats.percentUsed : pct;
      console.log(ctx.c.bold('\n  上下文窗口'));
      console.log(`    已使用: ${ctx._tk1(s.contextWindow.used)} / ${ctx._tk0(s.contextWindow.limit)} 令牌 (${_pctShown}%)${_statusZh}`);
      if (_stats) {
        console.log(`    剩余: ${ctx._tk1(_stats.remaining)} 令牌`);
      }
      console.log(`    会话令牌: ↑${ctx._tk1(s.sessionTokens.input)} ↓${ctx._tk1(s.sessionTokens.output)}`);
      if (_stats) {
        console.log(`    请求次数: ${_stats.requestCount}`);
      }
      // 刀103:补 router 详情行里两条交互中文孪生共漏的 模型 + 上限来源(同源纯叶子·不含 Requests)。
      // 门控关时 _stats=null,for-of 不进,逐字节回退刀102/103前。
      if (_stats) {
        try {
          for (const _l of require('./contextPanelDetail').buildContextIdentityLines(_stats, process.env)) {
            console.log(`    ${ctx.c.dim(_l)}`);
          }
        } catch (_) {
          /* fail-soft:略过身份行 */
        }
      }
      // Thread4:per-category 上下文分解网格(与菜单孪生同源,对齐 CC /context 分类可视化)。
      // 门控 KHY_CONTEXT_BREAKDOWN 关 / 无数据 → [] → 逐字节回退(不追加网格)。
      try {
        const {
          analyzeContextBreakdown,
          renderContextBreakdownLines
        } = require('../../../core/runtime/node/backend/src/services/domain/session/context/contextBreakdown.js');
        const {
          estimateTokens
        } = require('../../../core/runtime/node/backend/src/services/textHeuristics');
        const _sections = [];
        try {
          const {
            getToolDefinitions
          } = require('../../../core/runtime/node/backend/src/services/toolCalling');
          const _defs = getToolDefinitions();
          if (Array.isArray(_defs) && _defs.length > 0) {
            _sections.push({
              name: 'System tools',
              text: JSON.stringify(_defs)
            });
          }
        } catch (_) {
          /* 注册表不可用则该类别省略 */
        }
        const _bd = analyzeContextBreakdown({
          contextWindow: s.contextWindow.limit,
          sections: _sections,
          estimateTokens
        }, process.env);
        const _bdLines = renderContextBreakdownLines(_bd, {
          model: s.lastModel,
          width: 10,
          height: 10
        }, process.env);
        if (_bdLines.length > 0) {
          console.log('');
          for (const _l of _bdLines) {
            console.log(`    ${ctx.c.dim(_l)}`);
          }
        }
        if (_bd) {
          try {
            const {
              analyzeContextSuggestions,
              renderContextSuggestionLines
            } = require('../../../core/runtime/node/backend/src/services/domain/session/context/contextSuggestions.js');
            let _tct = null;
            try {
              const {
                analyzeMessageBreakdown
              } = require('../../../core/runtime/node/backend/src/services/domain/session/context/messageBreakdown.js');
              const _mb = analyzeMessageBreakdown({
                messages: ctx.ai().getConversation ? ctx.ai().getConversation() : [],
                estimateTokens
              }, process.env);
              if (_mb && _mb.toolCallsByType && _mb.toolCallsByType.length > 0) {
                _tct = _mb.toolCallsByType;
              }
            } catch (_) {
              /* honest-NA */
            }
            const _sug = analyzeContextSuggestions({
              percentage: _bd.percentage,
              contextWindow: _bd.contextWindow,
              categories: _bd.categories,
              toolCallsByType: _tct
            }, process.env);
            const _sugLines = renderContextSuggestionLines(_sug, {}, process.env);
            if (_sugLines.length > 0) {
              console.log('');
              for (const _l of _sugLines) {
                console.log(`    ${ctx.c.dim(_l)}`);
              }
            }
          } catch (_) {
            /* fail-soft:略过建议 */
          }
        }
      } catch (_) {
        /* fail-soft:略过分解网格 */
      }
      console.log('');
    } catch (e) {
      ctx.printError(`上下文窗口读取失败: ${e.message}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /diff — show git diff
  if (trimmed === '/diff') {
    try {
      const {
        execFileSync
      } = require('child_process');
      // --no-index 在有差异时退出码为 1(execFileSync 抛),diff 文本在 e.stdout,须捕获。
      const runGit = args => {
        try {
          return {
            stdout: execFileSync('git', args, {
              encoding: 'utf-8',
              timeout: 8000,
              maxBuffer: 1 << 24
            })
          };
        } catch (e) {
          return {
            stdout: e && e.stdout ? String(e.stdout) : ''
          };
        }
      };
      const diff = require('./gitDiffCollect').collectWorkingTreeDiff(runGit, process.env).trim();
      if (diff) {
        // 文件级概览首屏(KHY_DIFF_OVERVIEW 默认开,与 /diff slash 入口同一口径):
        // 全量红绿之前先给「动了哪些文件、各 ±几行」;门控关 → 不加行,逐字节回退。
        const _collect = require('./gitDiffCollect');
        if (_collect.diffOverviewEnabled(process.env)) {
          const _ov = _collect.formatDiffOverview(_collect.summarizeDiffFiles(diff));
          for (const _line of _ov) {
            console.log(ctx.c.dim(_line));
          }
          console.log('');
        }
        // 统一 diff 按行首着色:新增绿、删除红、头部/上下文 dim(见上方 flag==='diff' 同款说明)。
        console.log(require('./diffRenderer').renderDiff(diff));
      } else {
        ctx.printInfo('当前没有未提交变更');
      }
    } catch (e) {
      ctx.printError(`Git 差异读取失败: ${e.message}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /status — show current status
  if (trimmed === '/status') {
    try {
      const hud = require('./hudRenderer');
      hud.refreshGit();
      const s = hud.getState();
      const c = ctx.chalk();
      // 刀101:交互式 /status 孪生对齐 router 路径(刀94)——补 CC status.tsx 点名的 Model + Account
      // 及 git ahead/behind。router case 'status'(router.js:1700)已走 statusPanelExtras 叶子,此交互
      // 孪生却只印 分支/上下文窗口/请求次数三行(漏 Model/Account/ahead-behind)= 呈现侧未接的 half-wired
      // 孤儿。复用同一 statusPanelExtras 叶子(模型友好名走 formatModelLabel SSOT 由此壳注入),渲染留壳;
      // 门控 KHY_STATUS_PANEL_DETAIL 关 → 三片全空 → 逐字节回退刀101前三行。
      let extras = {
        model: null,
        account: null,
        gitSuffix: ''
      };
      try {
        const {
          buildStatusPanelExtras
        } = require('./statusPanelExtras');
        const {
          formatModelLabel
        } = require('./ccModelName');
        extras = buildStatusPanelExtras(s, {
          formatModelLabel
        }, process.env);
      } catch {
        /* fail-soft:额外三片失败绝不影响主 /status */
      }
      console.log(ctx.c.bold('\n  状态'));
      if (extras.model) {
        console.log(`    模型: ${extras.model}`);
      }
      if (extras.account) {
        console.log(`    账户: ${extras.account}`);
      }
      if (s.git.branch) {
        console.log(`    分支: ${s.git.branch}${s.git.dirty ? ` (${s.git.dirtyCount} 处变更)` : ''}${extras.gitSuffix}`);
      }
      console.log(`    上下文窗口: ${Math.round(s.contextWindow.used / 1000)}k/${Math.round(s.contextWindow.limit / 1000)}k`);
      console.log(`    请求次数: ${s.requestCount}`);
      console.log('');
    } catch (e) {
      ctx.printError(`状态读取失败: ${e.message}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /mind — inspect AI task mind-map state
  const mindMatch = trimmed.match(/^\/mind(?:\s+(show|status|on|off|reset))?$/i);
  if (mindMatch) {
    const action = String(mindMatch[1] || 'show').toLowerCase();
    if (action === 'on') {
      ctx._taskMindMapAutoShow = true;
      ctx.printSuccess('已开启认知双图自动展示');
    } else if (action === 'off') {
      ctx._taskMindMapAutoShow = false;
      ctx.printSuccess('已关闭认知双图自动展示');
    } else if (action === 'reset') {
      ctx._resetCognitionMapsToStartNode();
      ctx.printSuccess('认知双图已重置到起点');
    } else {
      ctx._renderTaskMindMap('manual');
      ctx.printInfo(`自动展示: ${ctx._taskMindMapAutoShow ? '开启' : '关闭'}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  const intentMatch = trimmed.match(/^\/intent(?:\s+(show|status|on|off))?$/i);
  if (intentMatch) {
    const action = String(intentMatch[1] || 'show').toLowerCase();
    if (action === 'on') {
      ctx._intentAssuranceDebugEnabled = true;
      process.env.KHY_INTENT_ASSURANCE_DEBUG = 'true';
      const persisted = ctx._persistBooleanKhySetting(ctx.INTENT_ASSURANCE_DEBUG_SETTING_KEY, true);
      ctx.printSuccess('已开启意图保护调试显示');
      if (!persisted) {
        ctx.printWarn('意图保护调试已开启，但保存设置失败');
      }
    } else if (action === 'off') {
      ctx._intentAssuranceDebugEnabled = false;
      process.env.KHY_INTENT_ASSURANCE_DEBUG = 'false';
      const persisted = ctx._persistBooleanKhySetting(ctx.INTENT_ASSURANCE_DEBUG_SETTING_KEY, false);
      ctx.printSuccess('已关闭意图保护调试显示');
      if (!persisted) {
        ctx.printWarn('意图保护调试已关闭，但保存设置失败');
      }
    } else {
      ctx._printIntentAssuranceDebugSnapshot(ctx._lastIntentAssuranceDebug, 'manual');
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /stats — show session statistics
  if (trimmed === '/stats') {
    try {
      const hud = require('./hudRenderer');
      const s = hud.getState();
      const c = ctx.chalk();
      const elapsed = ((Date.now() - ctx._sessionStart) / 1000 / 60).toFixed(1);
      console.log(ctx.c.bold('\n  会话统计'));
      console.log(`    时长: ${elapsed} 分钟`);
      console.log(`    请求次数: ${s.requestCount}`);
      console.log(`    令牌用量: ↑${ctx._tk1(s.sessionTokens.input)} ↓${ctx._tk1(s.sessionTokens.output)}`);
      console.log(`    工具调用: ${s.toolHistory.length} 次`);
      // 刀104:补 router /stats(router.js:1679)已呈现、两交互中文孪生共漏的对话构成
      // (消息按角色分布)——走 ai.getConversationStats() live 数据,fail-soft。
      try {
        const _cs = ctx.ai().getConversationStats && ctx.ai().getConversationStats();
        for (const _l of require('./statsConversationLines').buildConversationCompositionLines(_cs, process.env)) {
          console.log(`    ${_l}`);
        }
      } catch (_) {
        /* fail-soft:略过对话构成行 */
      }
      console.log('');
    } catch (e) {
      ctx.printError(`会话统计读取失败: ${e.message}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /env — environment info
  if (trimmed === '/env') {
    const c = ctx.chalk();
    console.log(ctx.c.bold('\n  环境信息'));
    // 刀109:键入 /env 孪生对齐菜单孪生超集(承刀103/104 change-both-twins)。门控关 →
    // 逐字节回退今日 5 行(平台/Node/工作目录/Shell/版本)。门控开 → 复用 envInfoLines SSOT
    // 叶子(补 终端 + Git 分支,与菜单孪生逐字段一致)。
    const _envLeaf = (() => {
      try {
        return require('./envInfoLines');
      } catch {
        return null;
      }
    })();
    if (_envLeaf && _envLeaf.envInfoAlignEnabled(process.env)) {
      let _branch = '';
      try {
        _branch = require('child_process').execSync('git rev-parse --abbrev-ref HEAD', {
          encoding: 'utf-8',
          timeout: 2000
        }).trim();
      } catch (_) {
        /* not a git repo */
      }
      for (const _l of _envLeaf.buildEnvInfoLines({
        platform: process.platform,
        arch: process.arch,
        nodeVersion: process.version,
        cwd: process.cwd(),
        shell: process.env.SHELL,
        term: process.env.TERM,
        version: ctx.VERSION,
        gitBranch: _branch
      })) {
        console.log(_l);
      }
    } else {
      console.log(`    平台: ${process.platform} ${process.arch}`);
      console.log(`    Node: ${process.version}`);
      console.log(`    工作目录: ${process.cwd()}`);
      console.log(`    Shell: ${process.env.SHELL || 'N/A'}`);
      console.log(`    版本: ${ctx.VERSION}`);
    }
    console.log('');
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /tasks — task runtime inspect & control
  const tasksCmdMatch = trimmed.match(/^\/tasks(?:\s+([\s\S]+))?$/i);
  if (tasksCmdMatch) {
    await ctx._handleTasksCommand(tasksCmdMatch[1] || '');
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /worktree <enter|exit|list|status> — manual isolated git-worktree control.
  // Subcommands carry args (a space), so they land here rather than the bare
  // exact-match slash path; both reuse repl/worktreeCommand and keep
  // _atCurrentDir aligned with the KHYQUANT_CWD + chdir switch.
  const worktreeCmdMatch = trimmed.match(/^\/worktree(?:\s+([\s\S]+))?$/i);
  if (worktreeCmdMatch) {
    try {
      const {
        runWorktreeCommand
      } = require('./repl/worktreeCommand');
      await runWorktreeCommand(worktreeCmdMatch[1] || '', {
        onCwdChange: t => {
          ctx._atCurrentDir = t;
        }
      });
    } catch (e) {
      ctx.printError(`/worktree 执行失败: ${e.message}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // /max, /high, /medium, /low — effort level switching
  const effortMatch = trimmed.match(/^\/(max|high|medium|low)$/);
  if (effortMatch) {
    const level = effortMatch[1];
    if (ctx.ai().setEffort(level)) {
      const presets = ctx.ai().getEffortPresets();
      const p = presets[level];
      ctx.printSuccess(`模型精度已切换: ${level} (${p.label}) — temp=${p.temperature}, maxTokens=${p.maxTokens}`);
    } else {
      ctx.printError('无效的精度级别');
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Wiring: busy/FSM side effects stay owned by this closure (T-020 B3).
  const _clipboardCommands = ctx._createClipboardCommands({
    c: ctx.c,
    printInfo: ctx.printInfo,
    printSuccess: ctx.printSuccess,
    printError: ctx.printError,
    fsmFire: evt => {
      if (ctx._replFsm) ctx._replFsm.fire(evt);
    },
    setBusy: v => {
      ctx._busy = v;
    },
    startBusyPromptKeepalive: ctx._startBusyPromptKeepalive
  });
  const {
    _handleClipboardBridgeCommand,
    _handleClipboardRelayCommand
  } = _clipboardCommands;

  // ── Clipboard image bridge commands (Windows bitmap -> file path) ────
  const clipBridgeMatch = /^(?:clipboard\s+bridge|clipboard\s+img2file|剪贴板桥接)(?:\s+(.+))?$/i.exec(trimmed);
  if (clipBridgeMatch) {
    try {
      await _handleClipboardBridgeCommand(String(clipBridgeMatch[1] || ''));
    } catch (err) {
      ctx.printError(`图片粘贴桥接操作失败: ${err.message}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // ── Clipboard relay commands ──
  const clipRelayMatch = /^(?:clipboard\s+relay|剪贴板中继|webai)(?:\s+(.+))?$/i.exec(trimmed);
  if (clipRelayMatch) {
    try {
      const clipAdapter = require('../../../core/runtime/node/backend/src/services/gateway/adapters/clipboardRelayAdapter');
      await _handleClipboardRelayCommand((clipRelayMatch[1] || '').trim().toLowerCase(), clipAdapter);
    } catch (err) {
      ctx.printError(`剪贴板中继失败: ${err.message}`);
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Image analysis — file path or clipboard paste
  const imageMatch = trimmed.match(/^(?:image|图片|img)\s+(.+?\.(png|jpg|jpeg|gif|webp))\s*(.*)/i);
  const pasteMatch = /^(?:paste|粘贴|clipboard|剪贴板)(?:\s+(.*))?$/i.exec(trimmed);
  const sceneHint = ctx.buildImageSceneHint(trimmed, ctx.history);
  const inlineImage = !imageMatch && !pasteMatch ? ctx.extractInlineImageIntent(trimmed, sceneHint) : null;

  // Bare image-recognition intent with NO attached image / path (e.g. 裸「图片识别」).
  // Deterministic guard so it does NOT fall into the agentic loop and blindly glob the
  // filesystem for images. Gated KHY_IMAGE_INTENT_GUARD (default on); off → byte fallback.
  //   clipboard-image → auto-use the clipboard image (Q1), reuse the vision/OCR path below;
  //   no-image-reply   → deterministic guidance, no model call (Q2).
  const imgAssist = !imageMatch && !pasteMatch && !inlineImage ? ctx.resolveImageRecognitionAssist(trimmed, {
    hasImages: false
  }) : null;
  if (imgAssist && imgAssist.handled && imgAssist.action === 'no-image-reply') {
    ctx.printLines(imgAssist.reply, '  ');
    console.log('');
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  const clipboardAssist = imgAssist && imgAssist.handled && imgAssist.action === 'clipboard-image' ? imgAssist : null;
  if (imageMatch || pasteMatch || inlineImage || clipboardAssist) {
    let _imgAck = null; // 声明于 try 前,使 finally 处 disarm 可见
    try {
      const imageService = require('../../../core/runtime/node/backend/src/services/imageService');
      const renderer = require('./aiRenderer');
      let image, prompt;
      if (imageMatch || inlineImage) {
        // File path mode
        const filePath = imageMatch ? imageMatch[1] : inlineImage.filePath;
        prompt = imageMatch ? ctx.buildContextualImagePrompt(imageMatch[3] || '', sceneHint) : inlineImage.prompt;
        const readStart = Date.now();
        image = imageService.readImageFromFile(filePath);
        renderer.printToolCallResult('Read', {
          path: filePath
        }, 'success', `${image.format.toUpperCase()}, ${ctx._formatImageSize(image.sizeBytes)}`, Date.now() - readStart);
      } else {
        // Clipboard paste mode (explicit /paste, or auto-picked bare「图片识别」via clipboardAssist)
        prompt = clipboardAssist ? clipboardAssist.text : ctx.buildContextualImagePrompt(pasteMatch[1] || '', ctx.buildImageSceneHint('clipboard paste image', ctx.history));
        const readStart = Date.now();
        image = imageService.readImageFromClipboard();
        renderer.printToolCallResult('Clipboard', 'clipboard', 'success', `${image.format.toUpperCase()}, ${ctx._formatImageSize(image.sizeBytes)}`, Date.now() - readStart);
      }

      // Show preview
      imageService.printImagePreview(image);

      // Send to AI with vision
      ctx._busy = true;
      if (ctx._replFsm) {
        ctx._replFsm.fire('input_start');
        ctx._replFsm.fire('submit');
      }
      ctx._startBusyPromptKeepalive();
      _imgAck = ctx._armImageAck(); // 图片非流式 await 前武装首响应守护
      const aiResult = await ctx.ai().chat(prompt, {
        images: [{
          base64: image.base64,
          mimeType: image.mimeType
        }],
        deferSideEffects: true
      });
      if (aiResult.reply) {
        if (aiResult.errorType) {
          const rendered = ctx._renderAiErrorCompact(aiResult.reply, aiResult.failureEnvelope || null);
          if (!rendered?.merged) {
            ctx.printInfo('提示: 可用 /model 切换到支持视觉的模型后重试');
          }
        } else {
          renderer.printStepLine('success', 'AI 图片分析', aiResult.provider || 'vision');
          const rendered = renderer.renderAiResponse(aiResult.reply);
          ctx.printLines(rendered, '  ');
        }
      } else {
        ctx.printInfo('AI 未返回分析结果 — 当前 AI 服务可能不支持图片分析');
      }
      console.log('');
    } catch (imgErr) {
      // 刀107:同上——图像粘贴 chat() 子流 abort 兜底,补记中断标记(仅 abort·fail-soft)。
      try {
        if (imgErr && (imgErr.name === 'AbortError' || imgErr.code === 'ABORT_ERR')) {
          ctx.ai().recordInterruption('');
        }
      } catch {
        /* best effort */
      }
      ctx.printError(`图片处理失败: ${imgErr.message}`);
    } finally {
      try {
        if (_imgAck) {
          _imgAck.disarm();
        }
      } catch {
        /* 守护解除失败不影响主流程 */
      }
      ctx._busy = false;
      if (ctx._replFsm) {
        ctx._replFsm.fire('done');
      }
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Prevent concurrent command execution
  if (ctx._busy) {
    ctx._suppressBusyInterjectPromptUntilNextInput();
    const busyMindMatch = trimmed.match(/^\/mind(?:\s+(show|status|on|off|reset))?$/i);
    if (busyMindMatch) {
      const action = String(busyMindMatch[1] || 'show').toLowerCase();
      if (action === 'on') {
        ctx._taskMindMapAutoShow = true;
        ctx.printSuccess('已开启认知双图自动展示');
      } else if (action === 'off') {
        ctx._taskMindMapAutoShow = false;
        ctx.printSuccess('已关闭认知双图自动展示');
      } else if (action === 'reset') {
        ctx._resetCognitionMapsToStartNode();
        ctx.printSuccess('认知双图已重置到起点');
      } else {
        ctx._renderTaskMindMap('live');
        ctx.printInfo(`自动展示: ${ctx._taskMindMapAutoShow ? 'on' : 'off'}`);
      }
      ctx.showBusyInterjectPrompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
    const busyIntentMatch = trimmed.match(/^\/intent(?:\s+(show|status|on|off))?$/i);
    if (busyIntentMatch) {
      const action = String(busyIntentMatch[1] || 'show').toLowerCase();
      if (action === 'on') {
        ctx._intentAssuranceDebugEnabled = true;
        process.env.KHY_INTENT_ASSURANCE_DEBUG = 'true';
        const persisted = ctx._persistBooleanKhySetting(ctx.INTENT_ASSURANCE_DEBUG_SETTING_KEY, true);
        ctx.printSuccess('已开启意图保护调试显示');
        if (!persisted) {
          ctx.printWarn('意图保护调试已开启，但保存设置失败');
        }
      } else if (action === 'off') {
        ctx._intentAssuranceDebugEnabled = false;
        process.env.KHY_INTENT_ASSURANCE_DEBUG = 'false';
        const persisted = ctx._persistBooleanKhySetting(ctx.INTENT_ASSURANCE_DEBUG_SETTING_KEY, false);
        ctx.printSuccess('已关闭意图保护调试显示');
        if (!persisted) {
          ctx.printWarn('意图保护调试已关闭，但保存设置失败');
        }
      } else {
        ctx._printIntentAssuranceDebugSnapshot(ctx._lastIntentAssuranceDebug, 'manual');
      }
      ctx.showBusyInterjectPrompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }

    // /interrupt (or /i) while busy: request cancellation and prioritize next input
    const interruptMatch = /^\/(?:interrupt|i)\s+([\s\S]+)$/i.exec(trimmed);
    if (interruptMatch) {
      const nextInput = interruptMatch[1].trim();
      if (!nextInput) {
        ctx.printInfo('用法: /interrupt <新输入> 或 /i <新输入>');
        return {
          __replReturn: true,
          value: undefined
        };
      }
      ctx._queuedInputs.unshift(nextInput);
      const cancelled = ctx._requestRelayCancel('Interrupted by /interrupt');
      if (cancelled) {
        console.log(ctx.c.dim('  已发送中断信号，完成后优先处理新输入'));
      } else {
        console.log(ctx.c.dim('  已记录中断请求，将在当前步骤结束后优先处理新输入'));
      }
      ctx.showBusyInterjectPrompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }

    // ── 3 模式忙碌输入分流 (queue/steer/interrupt) ──────────────
    const classified = ctx._classifyBusyInput(trimmed);
    if (classified.mode === 'steer' && ctx._isBusyInterjectionNewTopic(classified.text)) {
      // steer 命中方向词，但与当前运行话题几乎无重叠 → 判为「转向新话题」→ 降级为排队，
      // 作为独立新 turn 在收口后执行，不中途注入污染当前任务。门控关时该判定恒 false。
      console.log(ctx.c.dim('  ⤳ 检测到新话题，已改为排队（不打断当前任务）'));
      ctx._busyQueueWithMerge(trimmed);
      return {
        __replReturn: true,
        value: undefined
      };
    }
    if (classified.mode === 'steer') {
      ctx._steerQueue.push(classified.text);
      const steerPreview = ctx._summarizeQueuedInputForDisplay(classified.text, 40);
      console.log(ctx.c.hex('#D77757')(`  ⟳ 已注入方向修正: "${steerPreview}"`));
      console.log(ctx.c.dim(`    └ ${ctx._describeSteerLanding()}`));
      ctx.showBusyInterjectPrompt();
      return {
        __replReturn: true,
        value: undefined
      };
    } else if (classified.mode === 'interrupt') {
      ctx._queuedInputs.unshift(classified.text);
      const cancelled = ctx._requestRelayCancel('Interrupted by auto-detected interrupt');
      if (cancelled) {
        console.log(ctx.c.hex('#FF6B80')(`  已发送中断信号，完成后优先处理新输入`));
      } else {
        console.log(ctx.c.hex('#FF6B80')(`  已记录中断请求，将在当前步骤结束后优先处理新输入`));
      }
      ctx.showBusyInterjectPrompt();
      return {
        __replReturn: true,
        value: undefined
      };
    }
    // queue 模式：沿用 merge-aware 排队
    ctx._busyQueueWithMerge(trimmed);
    return {
      __replReturn: true,
      value: undefined
    };
  }
  let agentTreeCtrl = null;
  let _adapterStatusHandler = null;
  // 首响应静默窗口守护调度器句柄。**声明在 try 之外**(与 finally 同作用域),实体在
  // spinner.start('request') 处创建 + arm(那里 renderer / _turnAckEmitted 均在作用域内);
  // onChunk 首 chunk markChunk、finally disarm 都用它 → 三处都能看见。
  let _firstResponseAckScheduler = null;
  // Zero-silence tracking: set true by rendering paths; checked in finally.
  let _turnHadVisibleOutput = false;
  // Reply-text-printed tracking: set true ONLY when actual reply content
  // (not status/spinner/error panel) is rendered. Checked in finally as
  // an absolute last-resort to guarantee reply reaches the user.
  let _replyTextPrinted = false;
  // Relay variables: aiResult is block-scoped to try, but finally needs
  // the reply text for the absolute last-resort guard.
  let _lastAiReply = '';
  let _lastAiErrorType = '';
  ctx._busy = true;
  if (ctx._replFsm) {
    ctx._replFsm.fire('input_start');
    ctx._replFsm.fire('submit');
  }
  ctx._busyTurnText = trimmed; // 记录本 turn 话题基线，供忙碌插话的换话题判定使用
  ctx._busyHintShownAt = 0; // 重置 hint 计时，确保首次立即显示
  ctx._busyInterjectRequested = false;
  ctx._busyPromptSuppressedUntilInput = false;
  ctx._startBusyPromptKeepalive();
  ctx.showBusyInterjectPrompt();

  // Suspend vim handler during command execution (raw mode conflicts)
  if (ctx._vimHandler) {
    try {
      ctx._vimHandler.suspend();
    } catch {
      /* ignore */
    }
  }

  // Save to history
  ctx.history.push(trimmed);

  // Parse and route the command
  const parsed = ctx.parseInput(trimmed);
  if (!parsed) {
    ctx._busy = false;
    if (ctx._replFsm) {
      ctx._replFsm.fire('done', {
        reason: 'parse_failed'
      });
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  return {
    __replReturn: false,
    state: {
      trimmed: trimmed,
      agentTreeCtrl: agentTreeCtrl,
      _adapterStatusHandler: _adapterStatusHandler,
      _firstResponseAckScheduler: _firstResponseAckScheduler,
      _turnHadVisibleOutput: _turnHadVisibleOutput,
      _replyTextPrinted: _replyTextPrinted,
      _lastAiReply: _lastAiReply,
      _lastAiErrorType: _lastAiErrorType,
      parsed: parsed
    }
  };
}

module.exports = { runLinePreflight };
