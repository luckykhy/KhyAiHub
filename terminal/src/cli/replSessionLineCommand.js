"use strict";
async function runLineCommand(ctx) {
  ctx._featureCapabilityMap.markCommandParsed(ctx.parsed);
  const result = await ctx.route(ctx.parsed);
  ctx._featureCapabilityMap.markRouteResult(result);
  // Command paths always produce visible output; mark for zero-silence guard.
  if (result !== false && !(result && result.aiForward)) {
    ctx._turnHadVisibleOutput = true;
  }

  // Restore stdin/readline after route handlers that may use inquirer internally.
  // Inquirer creates its own readline and may pause stdin, leaving our rl deaf.
  ctx.recoverReadlineInput();

  // Claude Code style: /clear clears screen + conversation history.
  // /new 与 /reset 语义同为「清空当前会话上下文」(见斜杠面板描述),一并在此处理:
  // 清历史 + 清熔断器(误锁自愈) + 重绘。
  if (ctx.parsed.command === 'clear' || ctx.parsed.command === 'new' || ctx.parsed.command === 'reset') {
    try {
      ctx.ai().clearHistory();
    } catch {}
    if (ctx._queryEngine) {
      try {
        ctx._queryEngine.clearHistory();
      } catch {}
    }
    ctx._resetGatewayBreakerOnSessionClear();
    // Reprint startup header after a hard screen reset.
    // Avoid router-level + frame-level double clear artifacts.
    try {
      ctx.leaveInputPromptFrame();
    } catch {}
    try {
      if (process.stdout.isTTY) {
        ctx.readline.cursorTo(process.stdout, 0, 0);
        ctx.readline.clearScreenDown(process.stdout);
      } else {
        console.clear();
      }
    } catch {
      console.clear();
    }
    ctx.resetStartupHeaderRendered();
    try {
      ctx.renderStartupHeader(true);
    } catch {}
  }
  if (result === 'exit') {
    const savedMeta = ctx.ai().saveConversation();
    ctx.saveHistory(ctx.history);
    ctx.setTerminalTitle(''); // restore terminal title
    console.log('');
    console.log(ctx.c.cyan(`  ${ctx.MASCOT_MINI} `) + ctx.c.dim(ctx.getRandomFarewell()));
    ctx.printResumeRecoveryHints(savedMeta);
    console.log('');
    ctx._uninstallBusyPromptConsolePatch();
    ctx._intentionalExit = true;
    process.exit(0);
  }
  if (result === 'menu') {
    ctx._promptMode = 'command';
    let menuResult;
    do {
      menuResult = await ctx.menu().runMenuLoop();
      await ctx.executeMenuResult(menuResult);
    } while (menuResult !== null);
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  if (result === 'ai-status') {
    ctx._promptMode = 'command';
    await ctx.ai().handleAiStatus();
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  if (result === 'ai-config') {
    ctx._promptMode = 'command';
    await ctx.ai().handleAiConfig();
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  if (result === 'ai-on' || result === 'ai-off') {
    ctx._promptMode = 'command';
    // AI is always on — no manual toggle needed
    ctx.printInfo('AI 对话已默认开启，无需手动切换');
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }
  if (result === true) {
    ctx._promptMode = 'command';
    // Command was handled — track it
    if (ctx.parsed && ctx.parsed.command) {
      ctx.userProfile().trackCommand(ctx.parsed.command);
    }

    // Record command sequence for pattern learning
    if (ctx.parsed && ctx.parsed.command) {
      ctx._recentCommands.push(ctx.trimmed);
      if (ctx._recentCommands.length > ctx.PATTERN_WINDOW) {
        ctx._recentCommands.shift();
      }

      // Record workflow step for habit optimization
      try {
        const {
          recordWorkflowStep,
          recordInteraction: recordHabit
        } = require('../../../core/runtime/node/backend/src/services/usageHabitService');
        recordHabit(ctx.trimmed);
        if (ctx._recentCommands.length >= 2) {
          recordWorkflowStep(ctx._recentCommands.slice(-2));
        }
      } catch {
        /* best effort */
      }

      // Check for patterns when we have enough commands
      if (ctx._recentCommands.length >= 2) {
        try {
          const {
            recordCommandSequence
          } = require('../../../core/runtime/node/backend/src/services/skillLearningService');
          const suggestion = recordCommandSequence(ctx._recentCommands.slice(-3));
          if (suggestion && suggestion.suggest) {
            console.log('');
            console.log(ctx.c.hex('#FFC107')(`  Detected repeated operation pattern (${suggestion.count} times):`));
            console.log(ctx.c.dim(`     ${suggestion.sequence.join(' → ')}`));
            console.log(ctx.c.dim(`     输入 skill learn workflow "${suggestion.sequence.join(' → ')}" 自动化`));
            console.log('');
          }
        } catch {
          /* pattern learning is best-effort */
        }
      }
    }
    ctx.rl.prompt();
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // result.aiForward → a command generated a prompt for AI
  const aiInput = result && result.aiForward ? result.aiForward : ctx.trimmed;

  // Natural-language model switch (TUI parity): a plain prose line like
  // 「切换模型到 deepseek」/「switch model to deepseek」 is intercepted BEFORE the
  // AI turn — it opens the SAME /model catalog filtered to that vendor (each
  // provider/official = a distinct choice), or switches directly when the named
  // model uniquely matches. Via the pure leaf nlModelSwitchResolver (zero IO,
  // deterministic, three-gate zero-false-positive). Only genuine prose is
  // considered (never a command-generated aiForward). Never throws; gated
  // KHY_NL_MODEL_SWITCH (default on) → off / non-match / require-fail falls
  // through to the AI turn byte-for-byte.
  if (!(result && result.aiForward)) {
    try {
      const nl = require('./nlModelSwitchResolver');
      const hit = nl.resolve(ctx.trimmed, process.env);
      if (hit) {
        await require('./handlers/gateway').handleModelSwitchByVendor({
          vendor: hit.vendor,
          modelHint: hit.model
        });
        ctx._turnHadVisibleOutput = true;
        ctx._busy = false;
        if (ctx._replFsm) {
          ctx._replFsm.fire('done');
        }
        ctx.recoverReadlineInput();
        ctx.rl.prompt();
        return {
          __replReturn: true,
          value: undefined
        };
      }
    } catch {
      /* best-effort; fall through to the AI turn */
    }
  }

  // Unrecognized command → auto-route to AI (always on)
  ctx._promptMode = 'ai';

  // result === false or aiForward → send to AI
  let streamState = {
    phase: 'idle',
    thinkingStarted: false,
    textStarted: false,
    thinkingLineOpen: false,
    thinkingCol: 0,
    _textBuffer: '',
    _streamedTextLen: 0,
    _deliveryGapPending: false
  };

  // turn 级即时确认「先回应用户,再干活」的 turn 级状态。**闭包变量而非 streamState 字段**:
  // streamState 在工具循环每次迭代(chatFn :7064)整体重建,若放进 streamState 会被每轮清空 →
  // ack 每次迭代重放。闭包变量落在本「用户回合」作用域,横跨所有迭代只判一次(_turnAckEmitted)。
  let _turnAckEmitted = false; // 本回合是否已注入过 ack(每回合至多一次)
  let _turnAckSawText = false; // 本回合模型是否已自出文本(已回应 → 不叠加)
  const _turnAckIndex = ctx._replTurnAckSeq++; // 轮换序号(治单调,跨回合递增)
  // 回合内「用户可见中间消息」逐字节去重集(KHY_VISION_NOTICE_DEDUP;/goal「减少心灵噪音」)。
  // **闭包变量而非 streamState 字段**(同 _turnAckEmitted):streamState 每次工具迭代整体重建,
  // 放进去会被清空 → 去重失效;落在本「用户回合」作用域,横跨所有迭代累积 → 同一句话一回合只渲染一次。
  const _visionNoticeSeen = new Set();

  // G1/G2: 初始化 LineBuffer + AdaptiveChunker
  // Streaming Markdown: wrap render callback through MarkdownStreamState
  // so blocks are committed at structural boundaries, not arbitrary chunk edges.
  streamState._streamingMd = ctx._createStreamingMdState();
  streamState._lineBuffer = new ctx.LineBuffer();
  streamState._chunker = new ctx.AdaptiveChunker(streamState._lineBuffer, text => {
    if (streamState._streamingMd) {
      streamState._streamingMd.feed(text);
      if (text && text.trim()) {
        ctx._streamFlushedToTerminal = true;
      }
    } else {
      const trimmed = text.trim();
      if (ctx.trimmed) {
        ctx._renderTextBlock(ctx.trimmed);
        ctx._streamFlushedToTerminal = true;
      }
    }
  });

  // Update terminal title with user's topic immediately
  ctx.updateTitleFromConversation(aiInput);

  // Merge any queued /btw hints into the input(经纯叶子单一真源拼接格式;无提示 → 逐字节不变)。
  let finalAiInput = aiInput;
  if (ctx._btwQueue.count() > 0) {
    finalAiInput = ctx._btwNote.mergeHints(aiInput, ctx._btwQueue.drainAll());
  }

  // ── Resolve @path file mentions ──
  // 单一真源 cli/atMentionInject.resolveAtMentions(TUI 与本 REPL 共用,避免两套正则/敏感清单漂移)。
  // 本处仅负责把它返回的 reads/blocked 渲染成 REPL 既有的 Read 行 / Security 提示。
  try {
    const {
      resolveAtMentions
    } = require('./atMentionInject');
    const at = resolveAtMentions(finalAiInput, {
      cwd: process.env.KHYQUANT_CWD || process.cwd()
    });
    for (const b of at.blocked) {
      ctx.printInfo(`Security: blocked reading sensitive file via @mention: ${String(b).toLowerCase()}`);
    }
    if (at.reads.length > 0) {
      const renderer = require('./aiRenderer');
      for (const r of at.reads) {
        renderer.printStepLine('success', 'Read', r.kind === 'dir' ? r.relPath + '/' : r.relPath, r.sizeInfo);
      }
    }
    finalAiInput = at.text;
  } catch {
    /* @mention resolution is best-effort */
  }

  // Detect inline image paths (file:///...png, /path/to/img.jpg, etc.)
  // If found, extract image and send via vision API instead of text-only chat.
  let _inlineImageOpts = null;
  try {
    const _imgIntent = ctx.extractInlineImageIntent(finalAiInput, ctx.buildImageSceneHint(finalAiInput, ctx.history));
    if (_imgIntent) {
      const imageService = require('../../../core/runtime/node/backend/src/services/imageService');
      const image = imageService.readImageFromFile(_imgIntent.filePath);
      _inlineImageOpts = {
        images: [{
          base64: image.base64,
          mimeType: image.mimeType
        }]
      };
      finalAiInput = _imgIntent.prompt || '请分析这张图片的内容';
      const renderer = require('./aiRenderer');
      renderer.printStepLine('success', 'Read', _imgIntent.filePath, `${image.format.toUpperCase()}, ${ctx._formatImageSize(image.sizeBytes)}`);
      imageService.printImagePreview(image);
    }
  } catch (imgErr) {
    ctx.printInfo(`图片读取失败: ${imgErr.message}，将作为文本发送`);
  }

  // ── T-050 模块一:本轮紧急信号(单一汇总点)────────────────────────────
  // 三源合一:/fast 无参(一次性,此处消费即清零) | 会话级 /fast on | 关键词软推断
  // (busyInputClassifiers 单一真源,带"不急"类否定保护)。算好的布尔随本 turn 的
  // chatOpts 下发,由 aiChatCore 置到网关 hint 上(autoSelectModel 直读)——不经过
  // generateMethod,也不动 fallback 顺序。
  let _turnUrgency = false;
  try {
    _turnUrgency = ctx._fastThisTurn === true || ctx._fastMode === true || ctx._bicClassifiers.detectUrgencyKeywords(aiInput) === true;
  } catch {
    /* 分类器缺失 → 无紧急信号,逐字节回退今日行为 */
  }
  ctx._fastThisTurn = false;
  // 本 turn 所有 generate 趟共用的 opts(工具循环/harness/cooperative 都走它):
  // urgency 让 auto 选最快可用通道;onSelection 收 auto 本轮选择播报(模块三)。
  const _turnChatOpts = {
    ...(_inlineImageOpts || {}),
    urgency: _turnUrgency,
    onSelection: ctx._handleAutoSelectionNotice
  };

  // Detect file paths in input (drag-and-drop support)
  // Strips quotes, resolves paths. Supports files, directories, and archives.
  try {
    const fileExts = /\.(txt|js|jsx|ts|tsx|mjs|cjs|py|json|csv|md|log|yaml|yml|toml|html|css|scss|less|vue|sql|sh|bat|ps1|xml|ini|cfg|conf|java|go|rs|c|cpp|h|hpp|rb|php|swift|kt|dart|r|lua|pl|ex|exs|zig|proto|graphql)$/i;
    const archiveExts = /\.(zip|tar|tar\.gz|tgz|gz|bz2|xz)$/i;
    // Strip outer quotes, normalize path separators for Windows
    const stripped = ctx.path.normalize(finalAiInput.replace(/^['"`]+|['"`]+$/g, '').replace(/\\ /g, ' '));
    let pathCandidate;
    if (/^[A-Za-z]:[\\/]/.test(stripped)) {
      // Windows drive-letter path — match greedily up to known extension
      const extMatch = stripped.match(/^(.+?\.(?:txt|js|jsx|ts|tsx|mjs|cjs|py|json|csv|md|log|yaml|yml|toml|html|css|scss|less|vue|sql|sh|bat|ps1|xml|ini|cfg|conf|java|go|rs|c|cpp|h|hpp|rb|php|swift|kt|dart|r|lua|pl|ex|exs|zig|proto|graphql|zip|tar\.gz|tgz|tar|gz|bz2|xz|gguf|safetensors))\b/i);
      pathCandidate = extMatch ? extMatch[1] : stripped.split(/\s+/)[0];
    } else {
      // Try greedy extension match first (handles paths with spaces escaped by shell)
      const extMatch = stripped.match(/^(.+?\.(?:txt|js|jsx|ts|tsx|mjs|cjs|py|json|csv|md|log|yaml|yml|toml|html|css|scss|less|vue|sql|sh|bat|ps1|xml|ini|cfg|conf|java|go|rs|c|cpp|h|hpp|rb|php|swift|kt|dart|r|lua|pl|ex|exs|zig|proto|graphql|zip|tar\.gz|tgz|tar|gz|bz2|xz|gguf|safetensors))\b/i);
      pathCandidate = extMatch ? extMatch[1] : stripped.split(/\s+/)[0];
    }
    // WSL: convert Windows paths (C:\Users\...) to /mnt/c/Users/...
    if (/^[A-Za-z]:[\\/]/.test(pathCandidate) && process.platform === 'linux') {
      const drive = pathCandidate[0].toLowerCase();
      if (ctx.fs.existsSync(`/mnt/${drive}`) || ctx.fs.existsSync('/mnt/c')) {
        pathCandidate = `/mnt/${drive}/${pathCandidate.slice(3).replace(/\\/g, '/')}`;
      }
    }
    const BLOCKED_NAMES = ['.env', '.pem', '.key', '.crt', '.pfx', '.p12', 'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa', 'credentials', 'secret', 'token', '.admin_initial_password', '.htpasswd', 'shadow', '.netrc', '.pgpass'];
    const BLOCKED_EXTS = ['.pem', '.key', '.crt', '.pfx', '.p12', '.jks', '.keystore'];
    const resolvedPath = ctx.path.isAbsolute(pathCandidate) ? pathCandidate : ctx.path.resolve(process.env.KHYQUANT_CWD || process.cwd(), pathCandidate);
    const basename = ctx.path.basename(resolvedPath).toLowerCase();
    const ext = ctx.path.extname(resolvedPath).toLowerCase();
    const isBlocked = BLOCKED_NAMES.some(b => basename === b || basename.startsWith(b + '.') || basename.endsWith(b)) || BLOCKED_EXTS.includes(ext);
    if (isBlocked) {
      ctx.printInfo(`Security: blocked reading sensitive file: ${basename}`);
    } else if ((() => {
      // Model path detection: ZIP/dir/.gguf that looks like a model file
      try {
        const {
          looksLikeModelPath
        } = require('../../../core/runtime/node/backend/src/services/modelImportService');
        return looksLikeModelPath(resolvedPath);
      } catch {
        return false;
      }
    })()) {
      // Detected model file — ask user before importing
      const stat = ctx.fs.existsSync(resolvedPath) ? ctx.fs.statSync(resolvedPath) : null;
      const sizeStr = stat ? `${(stat.size / 1024 / 1024).toFixed(0)} MB` : '';
      const isDir = stat && stat.isDirectory();
      const typeStr = isDir ? '模型目录' : /\.gguf$/i.test(resolvedPath) ? 'GGUF 模型' : '模型压缩包';
      ctx.printInfo(`检测到${typeStr}: ${ctx.path.basename(resolvedPath)}${sizeStr ? ` (${sizeStr})` : ''}`);
      const answer = await new Promise(res => {
        ctx.rl.question(ctx.c.yellow('  是否导入并加载该模型? [Y/n] '), ans => res(ans.trim()));
      });
      if (!answer || /^y(es)?$/i.test(answer)) {
        ctx.printInfo(ctx.formatStatusMessage('导入', '模型', resolvedPath));
        try {
          const modelImport = require('../../../core/runtime/node/backend/src/services/modelImportService');
          const result = await modelImport.importModel(resolvedPath);
          if (result.success) {
            ctx.printSuccess(`模型导入成功: ${result.model || result.modelPath || ''}`);
            if (result.steps) {
              result.steps.forEach(s => ctx.printInfo(`  ${s}`));
            }
            // Auto-reload localLLMService
            try {
              const llm = require('../../../core/runtime/node/backend/src/services/localLLMService');
              if (llm.dispose) {
                llm.dispose();
              }
              if (llm.ensureLoaded) {
                await llm.ensureLoaded();
              }
              ctx.printSuccess('本地模型已重新加载');
            } catch (loadErr) {
              ctx.printWarn(`模型加载失败: ${loadErr.message}`);
            }
          } else {
            ctx.printError(`模型导入失败: ${result.error}`);
          }
        } catch (impErr) {
          ctx.printError(`导入出错: ${impErr.message}`);
        }
        ctx._turnHadVisibleOutput = true;
        ctx._busy = false;
        if (ctx._replFsm) {
          ctx._replFsm.fire('done');
        }
        ctx.rl.prompt();
        return {
          __replReturn: true,
          value: undefined
        };
      } else {
        ctx.printInfo('已跳过模型导入，作为普通文件处理');
        // Fall through to normal file/archive handling below
      }
    } else if (archiveExts.test(pathCandidate) && ctx.fs.existsSync(resolvedPath) && ctx.fs.statSync(resolvedPath).isFile()) {
      const stat = ctx.fs.statSync(resolvedPath);
      const sizeInfo = `${(stat.size / 1024).toFixed(1)} KB`;
      ctx.printInfo(`检测到压缩文件: ${ctx.path.basename(resolvedPath)} (${sizeInfo})`);
      const followUp = finalAiInput.slice(pathCandidate.length).trim();
      finalAiInput = `[压缩文件: ${ctx.path.basename(resolvedPath)}] (${sizeInfo})\n路径: ${resolvedPath}\n\n${followUp || '请帮我解压这个文件'}`;
    } else if (fileExts.test(pathCandidate) && ctx.fs.existsSync(resolvedPath) && ctx.fs.statSync(resolvedPath).isFile()) {
      const stat = ctx.fs.statSync(resolvedPath);
      const maxSize = 100 * 1024;
      const content = ctx.fs.readFileSync(resolvedPath, 'utf-8').slice(0, maxSize);
      const sizeInfo = stat.size > maxSize ? `截取前 100KB / 总 ${(stat.size / 1024).toFixed(0)}KB` : `${(stat.size / 1024).toFixed(1)} KB`;
      ctx.printInfo(`已读取文件: ${ctx.path.basename(resolvedPath)} (${sizeInfo})`);
      const followUp = finalAiInput.slice(pathCandidate.length).trim();
      const prompt = followUp || '请分析这个文件的内容';
      finalAiInput = `[文件内容: ${ctx.path.basename(resolvedPath)}]\n\`\`\`\n${content}\n\`\`\`\n\n${prompt}`;
    } else if (ctx.fs.existsSync(resolvedPath) && ctx.fs.statSync(resolvedPath).isDirectory()) {
      // Directory drag-and-drop: list project structure
      const tree = ctx._buildDirTree(resolvedPath, {
        maxDepth: 3,
        maxFiles: 80
      });
      ctx.printInfo(`已读取目录结构: ${ctx.path.basename(resolvedPath)} (${tree.fileCount} 个文件)`);
      const followUp = finalAiInput.slice(pathCandidate.length).trim();
      finalAiInput = `[项目结构: ${ctx.path.basename(resolvedPath)}]\n${tree.text}\n\n${followUp || '请分析这个项目的结构'}`;
    } else if (
    // 认得出格式、但既不是可当文本读的格式也不是压缩包：pdf / docx / xlsx / pptx /
    // mp4 …。此前这条链到目录分支就结束，这些文件落空 —— 路径静默留在消息里当
    // 纯文本，用户看不到任何「这是一份 pdf」的信号。这里如实报出格式与大小，
    // 并说明内容未解析（路径仍在消息里，模型可以自己用工具读）。
    ctx.fs.existsSync(resolvedPath) && ctx.fs.statSync(resolvedPath).isFile() && ctx.attachmentFormat.attachmentFormat(resolvedPath) !== 'file') {
      const stat = ctx.fs.statSync(resolvedPath);
      ctx.printInfo(`已识别 ${ctx.attachmentFormat.formatChipText({
        name: resolvedPath,
        size: stat.size
      })}（内容未解析，路径已随消息发送）`);
    }
  } catch {
    /* file detection is best-effort, ignore errors */
  }

  // Expand any residual [Pasted text #N] tags into actual pasted content.
  // This handles cases where paste tags survive into the AI input due to
  // timing races (e.g., busy-queue consuming the tag before _pendingPaste
  // expansion, or non-bracketed-paste terminals on Windows).
  finalAiInput = ctx._expandPasteTags(finalAiInput);

  // Inject any queued `!` shell-escape output as leading context for this turn.
  // Drained once here (the single common assembly point for the AI turn) so
  // the model sees `!dir` output the user just ran.
  const _shellEscapeCtx = ctx._drainShellEscapeContext();
  if (_shellEscapeCtx) {
    finalAiInput = `${_shellEscapeCtx}\n\n${finalAiInput}`;
  }

  // Check for multi-agent trigger
  return {
    __replReturn: false,
    state: {
      aiInput: aiInput,
      streamState: streamState,
      _turnAckEmitted: _turnAckEmitted,
      _turnAckSawText: _turnAckSawText,
      _turnAckIndex: _turnAckIndex,
      _visionNoticeSeen: _visionNoticeSeen,
      finalAiInput: finalAiInput,
      _inlineImageOpts: _inlineImageOpts,
      _turnChatOpts: _turnChatOpts
    }
  };
}

module.exports = { runLineCommand };
