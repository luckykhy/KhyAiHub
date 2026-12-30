'use strict';

function createRoutedCommand(getContext) {
  let ctx;
  return async (text) => {
    if (!ctx) ctx = getContext();
    
      const { parseInput, route } = require('../../router');
      const parsed = parseInput(text.trim());
      if (!parsed) {
        return;
      }

      // /clear · /new · /reset 对齐 CC:清后端历史 + 复位网关熔断 + 清可见 transcript +
      // 清屏 + 归零上下文占用。三者语义相同(REPL repl.js 一并处理:/new「新建会话(清空当前
      // 上下文)」·/reset「重置会话(同 /new)」)。此前 TUI 只 /clear 有特判且只清了可见
      // transcript 与屏幕,后端模型上下文(ai._messages)与已跳闸的网关熔断都残留 → 用户眼中
      // 「完全失效」(AI 仍记得全部对话);而 /new·/reset 连特判都没有,直接被当普通文本转发给
      // AI(比 /clear 更糟:零动作)。全 best-effort try/catch,任何一步失败都不影响清屏/transcript。
      if (parsed.command === 'clear' || parsed.command === 'new' || parsed.command === 'reset') {
        try {
          require('../../ai').clearHistory();
        } catch {
          /* 清后端历史 best-effort */
        }
        try {
          require('../../sessionClear').resetGatewayBreakerOnSessionClear(process.env);
        } catch {
          /* 复位熔断 best-effort */
        }
        try {
          ctx.query.resetContext();
        } catch {
          /* 归零页脚上下文占用 best-effort */
        }
        ctx.query.setMessages([]);
        const app0 = ctx.inkRuntime.getApp();
        try {
          if (app0 && typeof app0.clear === 'function') {
            app0.clear();
          }
        } catch {
          /* ignore */
        }
        return;
      }

      // /compact — 手动压缩后立即回写页脚上下文占用（对齐上方 /clear 的「命令路径
      // 显式刷新页脚」范式）。contextTokens 只由每轮 tokenUsage 更新，压缩没有新一轮
      // → % 会停在压缩前旧值。route() 内的编排器负责压缩本体与经典 HUD；这里压缩完成
      // 后用压缩后消息重估 token 数，经 updateContextTokens 把页脚 % 立即拉到压缩后
      // 水平，下一轮 API 报数自然校准。best-effort：估算/回显失败不影响压缩结果本身。
      if (parsed.command === 'compact') {
        // 收集式执行:压缩编排器的 console 输出同样会被 ink 的 patchConsole 放大成
        // 「一行一帧」然后滚出备用缓冲区(与下方通用路径同一病灶),故走同一条收集
        // 管线落成 notice。压缩本体与返回值语义不变。
        await ctx._runRoutedCaptured(route, parsed, ctx.query);
        try {
          const runtime = require('../../../../../core/runtime/node/backend/src/services/khyUpgradeRuntime');
          const est = require('../../ai')
            .getConversation()
            .reduce((s, m) => s + runtime.estimateTokens(m && m.content ? m.content : ''), 0);
          ctx.query.updateContextTokens(est);
        } catch {
          /* 页脚回显 best-effort */
        }
        return;
      }

      // State-toggle flag commands (/thinking, /vim, /plan, /effort-*, …) are
      // handled in-process. route() returns false for most of them and would
      // otherwise forward the command to the AI as plain text.
      if (parsed.flag && ctx.handleFlag(parsed.flag)) {
        return;
      }

      // /rewind · /undo(无参)→ 打开原生 RewindPicker,与双 Esc 键流一致(共用
      // openRewindPicker → performRewind 管线)。此前无参 /rewind 落到 route()→handleRollback
      // 只在瞬态区打印一个纯文本回溯点列表(退化体验),而双 Esc 却给富交互原生选择器 —
      // 同一功能两套体验。带参形式(/rewind <n> 按序号直接回溯)仍走 route() 保留原语义。
      if (
        (parsed.command === 'rewind' || parsed.command === 'undo') &&
        (!parsed.args || parsed.args.length === 0) &&
        !parsed.subCommand
      ) {
        try {
          ctx.openRewindPicker();
        } catch {
          /* 打不开选择器则安全静默;不误发给 AI */
        }
        return;
      }

      // /model (and /gateway model) — drive the native ModelPicker instead of the
      // inquirer-backed handler, which cannot share ink's managed input. We do NOT
      // release the live region here; the picker renders inside it.
      if (
        parsed.command === 'gateway' &&
        (parsed.subCommand === 'model' || (parsed.args && parsed.args[0] === 'model'))
      ) {
        await ctx.openModelPicker();
        return;
      }

      // /khyos (and /os) — open the native KHY OS kernel terminal overlay. The
      // view boots a KhyOsRunner and owns input until the user presses Esc. We do
      // NOT release the live region; the terminal renders inside it.
      if (parsed.command === 'khyos' || parsed.command === 'os') {
        ctx.setKhyosOpen(true);
        return;
      }

      // /topology (and /forest) 默认视图 — 原生挂 TopologyPanel 只读覆盖层(会话拓扑
      // 「森林」)。子命令(digest/synthesize/putInsight/putMemory/help)仍走下面的
      // route() → handlers/topology(打印表/做综合),只把无参的「看一眼这张网」截到
      // 原生面板,避免 route() 清屏路径把纯打印输出覆盖掉。算法/数据全经共享 SSOT
      // (sessionForestService.listForest → sessionTopology),面板只着色。fail-soft:
      // 取数异常 → 不拦截,落到 route() 文本树。
      if (
        (parsed.command === 'topology' || parsed.command === 'forest') &&
        !parsed.subCommand &&
        !(parsed.args && parsed.args.length)
      ) {
        try {
          const forestSvc = require('../../../../../core/runtime/node/backend/src/services/domain/session/session/sessionForestService');
          const topoLeaf = require('../../sessionTopology');
          const { forest } = forestSvc.listForest({});
          const currentId = forestSvc.getCurrentSessionId();
          const degraded = !topoLeaf.topologyEnabled(process.env);
          ctx.setTopologyView({ forest, currentId, degraded });
          return;
        } catch {
          /* fall through to the text-tree handler */
        }
      }

      // Auth commands (/login /register /passwd /user) use the native FormFlow
      // overlay instead of router.js's inquirer prompts; the form renders in-place.
      if (
        parsed.command === 'login' ||
        parsed.command === 'register' ||
        parsed.command === 'passwd' ||
        parsed.command === 'user'
      ) {
        // /user [rename] <名> → 把已给的新账号名透传给表单(有则跳过询问直接提交)。
        const _userPreset =
          parsed.command === 'user'
            ? parsed.args && parsed.args[0] === 'rename'
              ? parsed.args[1]
              : parsed.args && parsed.args[0]
            : undefined;
        await ctx.runAuthForm(parsed.command, _userPreset);
        return;
      }

      // /apikey (gateway config) — native overlays for the common paths (add key /
      // proxy). Advanced sub-trees route to a classic-mode notice from inside.
      if (
        parsed.command === 'gateway' &&
        (parsed.subCommand === 'config' || (parsed.args && parsed.args[0] === 'config'))
      ) {
        await ctx.runApiKeyConfig();
        return;
      }

      // Native async/interactive classic-REPL commands (parity, goal 2026-06-28
      // 「我只要使用 tui」): /worktree (隔离工作区·async), /review (代码审查·清屏区+
      // 原生确认), /rollback (检查点选择器). These do real local work in the classic
      // REPL; run them natively here instead of forwarding the literal command to the
      // AI or telling the user to drop to classic mode. Gated KHY_TUI_NATIVE_COMMANDS
      // (default on) → off falls through to the legacy silent-forward path.
      try {
        const reports = require('../tuiCommandReports');
        const c = parsed.command;
        if (reports.isEnabled() && (c === 'worktree' || c === 'review' || c === 'rollback')) {
          if (c === 'rollback') {
            ctx.openRollbackPicker();
            return;
          }
          if (c === 'worktree') {
            const argStr = Array.isArray(parsed.args) ? parsed.args.join(' ') : '';
            const lines = await reports.runWorktreeNative(argStr, {});
            ctx.query.setMessages((m) => [
              ...m,
              { role: 'notice', content: lines.join('\n'), timestamp: Date.now() },
            ]);
            return;
          }
          // /review — handleReview prints via console.log and collects its single
          // auto-fix confirm through the native uiPrompt/FormFlow bridge (because
          // KHY_INK_TUI_ACTIVE=1). Run it in a cleared transient region exactly like
          // the route() handlers below so the output is not clipped by the topic bar.
          const reviewApp = ctx.inkRuntime.getApp();
          ctx.setInputActive(false);
          try {
            ctx.topicBar.suspend();
          } catch {
            /* best effort */
          }
          // 右栏同理:交互子命令 clear() 后独占整屏,槽位里的看板必须先擦掉,
          // 否则原生 prompt 上会挂着一块过时的板子。finally 里 resume()。
          try {
            ctx.sidebarRail.suspend();
          } catch {
            /* best effort */
          }
          // 沉降等待必须 > ink 的 34ms 节流窗口,否则 clear() 与迟到的 trailing 渲染
          // 竞态 → 输入框 chrome 残影(与下方 route() 分支同一原因,同一真源)。
          await new Promise((r) => setTimeout(r, ctx._suspendSettleMs()));
          try {
            if (reviewApp && typeof reviewApp.clear === 'function') {
              reviewApp.clear();
            }
          } catch {
            /* ignore */
          }
          try {
            const { handleReview } = require('../../handlers/review');
            await handleReview({});
          } catch (err) {
            ctx.query.setMessages((m) => [
              ...m,
              {
                role: 'error',
                content: `代码审查失败: ${err && err.message ? err.message : String(err)}`,
                timestamp: Date.now(),
              },
            ]);
          } finally {
            ctx.setInputActive(true);
            try {
              ctx.topicBar.resume();
            } catch {
              /* best effort */
            }
            try {
              ctx.sidebarRail.resume();
            } catch {
              /* best effort */
            }
          }
          return;
        }
      } catch {
        /* best-effort; fall through to existing dispatch */
      }

      // Native non-interactive commands (classic-REPL parity): /scan /hardware
      // /checkpoint /intent /study /mind do real local work in the classic REPL but
      // were silently forwarded to the AI here. Run them via the SAME services the
      // REPL calls (cli/tui/tuiCommandReports) and render the report into the
      // transcript. Gated KHY_TUI_NATIVE_COMMANDS (default on) → off falls through.
      try {
        const { dispatchNativeCommand } = require('../tuiCommandReports');
        const native = dispatchNativeCommand(parsed, {
          cwd: process.env.KHYQUANT_CWD || process.cwd(),
        });
        if (native.handled) {
          const content = (native.lines || []).join('\n') || '(无输出)';
          ctx.query.setMessages((m) => [...m, { role: 'notice', content, timestamp: Date.now() }]);
          return;
        }
      } catch {
        /* best-effort; fall through to existing dispatch */
      }

      // Remaining inquirer-driven handlers cannot yet share ink's managed input.
      // Intercept them with a clear notice instead of letting inquirer fight ink
      // for stdin and force the whole TUI to exit (the "/model quits KHY" class).
      const unsupported = ctx.tuiUnsupportedReason(parsed);
      if (unsupported) {
        ctx.query.setMessages((m) => [
          ...m,
          {
            role: 'notice',
            content: `「${unsupported}」暂不支持于全屏界面：请退出后运行 KHY_PLAIN=1 khy 执行此命令。`,
            timestamp: Date.now(),
          },
        ]);
        return;
      }

      // ── 命令执行：收集式（默认）或让出终端（门控关时逐字节回退）─────────────
      // 收集式是 2026-10-10 的修法（用户报「/ 命令除了 /model 都是一闪即过」）：
      // 原来的让出终端路径（setInputActive(false) + suspend + app.clear() +
      // handler 直接往终端打）有两条取死路 —— ① ink 的 patchConsole 每拦一次
      // console.log 就重画整帧（writeToStdout → log.clear + 写行 +
      // restoreLastOutput），一行输出花掉约 5 个屏幕行，/help 百行输出 ≈300 行
      // 瞬间滚光；② 命令收尾那一帧以换行收尾，屏幕整体上滚 2 行把输出顶出视口，
      // 而 TUI 跑在备用缓冲区（KHY_ALT_SCREEN 显式开启时）里，滚出去即永久消失。
      // /model 从来不受影响：它走原生 ModelPicker 覆盖层，从不往终端打。
      // 收集式把命令输出收成一条 role:'notice' 落进 transcript —— 与
      // tuiCommandReports.dispatchNativeCommand（/cost、/usage、/stats、/scan…）
      // 同一范式，在会话里可滚可翻、不随帧重画消失。
      const _captureOn = ctx.commandOutputSink.captureEnabled(process.env);
      if (!_captureOn) {
        const app = ctx.inkRuntime.getApp();
        ctx.setInputActive(false);
        // Hand the interactive sub-command a clean full-screen scroll region: drop
        // the pinned topic bar (块3) so its reserved row 1 / DECSTBM does not clip
        // inquirer-style prompts. Restored in finally.
        try {
          ctx.topicBar.suspend();
        } catch {
          /* best effort */
        }
        // 右栏同理:交互子命令 clear() 后独占整屏,槽位里的看板必须先擦掉,
        // 否则原生 prompt 上会挂着一块过时的板子。finally 里 resume()。
        try {
          ctx.sidebarRail.suspend();
        } catch {
          /* best effort */
        }
        // Let React flush the suspended (empty live UI) frame before clearing, so
        // the handler starts from a clean transient region. 等待时长必须**超过 ink 自身的
        // 节流窗口**(maxFps 30 → 34ms,leading+trailing):历史硬编码的 16ms 短于该窗口,
        // 「空 live 区」那帧常仍挂在 trailing 队列 → clear() 擦除并 log.sync 了**旧**帧行数后,
        // 迟到的 trailing onRender 又把刚擦掉的输入框 chrome 画回来 =「输入框残影」。
        // 取值走 perfTunables 单一真源(KHY_TUI_SUSPEND_SETTLE_MS 可调);fail-soft 回退 16ms。
        await new Promise((r) => setTimeout(r, ctx._suspendSettleMs()));
        try {
          if (app && typeof app.clear === 'function') {
            app.clear();
          }
        } catch {
          /* ignore */
        }
      }

      let result;
      try {
        result = await ctx._runRoutedCaptured(route, parsed, ctx.query);
      } catch (err) {
        ctx.query.setMessages((m) => [
          ...m,
          { role: 'error', content: err.message, timestamp: Date.now() },
        ]);
      } finally {
        if (!_captureOn) {
          ctx.setInputActive(true);
          try {
            ctx.topicBar.resume();
          } catch {
            /* best effort */
          }
          try {
            ctx.sidebarRail.resume();
          } catch {
            /* best effort */
          }
        }
      }

      if (result === 'exit') {
        ctx.exit();
        return;
      }
      // /logout：登录态已切回「未登录」→ 让 banner 在下次渲染时重新读取 cliAuth.checkSession()
      // 拿到回退值（OS 用户名），不再冻结在旧用户名上。
      if (parsed.command === 'logout') {
        try {
          ctx._bannerElementRef.current = null;
        } catch {
          /* ref 未就绪时忽略 */
        }
      }
      // 命令跑完(可能是 /goal set/clear)→ 立即刷新页脚目标指示器,不等 30s 心跳。
      try {
        ctx.refreshGoalActive();
      } catch {
        /* footer indicator refresh is best-effort */
      }
      // /resume(= history resume)恢复了后端 ai._messages,但 route() 只返 true 无消息载荷 →
      // 复用启动 --resume 的同款机制(App.js:378-384)把已恢复的对话重放进可见 transcript,
      // 否则用户看到空屏而 AI 却"记得"全部对话(与旧 /clear 缺口同类的 UI↔后端不同步)。
      // bare-resume 返 {aiForward} 走下方分支自然回填,故仅在 result===true(完整恢复)时重放。
      if (
        result === true &&
        (parsed.command === 'resume' ||
          (parsed.command === 'history' && parsed.subCommand === 'resume'))
      ) {
        try {
          const restored = ctx.buildResumedTranscript(require('../../ai').getConversation());
          if (restored.length > 0) {
            ctx.query.setMessages(() => restored);
          }
        } catch {
          /* 可见重放 best-effort;模型上下文已在 ai._messages */
        }
      }
      // route() declined (unknown command / explicit AI forward) → send to AI.
      if (result === false || (result && result.aiForward)) {
        const aiInput = result && result.aiForward ? result.aiForward : text;
        const submitOpts = { permissionMode: ctx.permissionMode, forceLocal: ctx.localMode, autoRedPass: ctx.autoRedPass };
        // RedPass 模式 + 有检查点 → 自动恢复破甲
        if (ctx.permissionMode === 'RedPass') {
          try {
            const redpassCheckpoint = require('../../../../../core/runtime/node/backend/src/services/domain/security/redpass/redpassCheckpoint');
            if (redpassCheckpoint.hasCheckpoint()) {
              submitOpts.redpassResume = true;
            }
          } catch {
            /* ignore */
          }
        }
        // bypass 模式 + autoRedPass → 传递标记
        if (ctx.permissionMode === 'bypass') {
          submitOpts.autoRedPass = ctx.autoRedPass;
        }
        ctx.query.submit(aiInput, submitOpts);
      }
    
  };
}

module.exports = { createRoutedCommand };
