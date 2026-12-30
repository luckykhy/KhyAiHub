"use strict";
async function bootstrapRepl(ctx) {
  // ── 清除 boot indicator（"⌛ khy 正在启动..."）────────────
  // bin/khy.js main() 在引导阶段向 stderr 输出了启动提示；
  // REPL 即将就绪，擦除该行让 banner/prompt 从干净行首开始。
  if (process.stderr.isTTY) {
    process.stderr.write('\r  \x1b[K');
  }

  // ── TUI decision + boot progress line lit up (P1-9 step 2: kill the dead screen
  //    between "ready" and the progress line) ────────────────────────────────────────
  // Where the dead screen comes from: bin/khy.js's 5-step boot ends its transient
  // progress line at `_bootPhaseLine.end()`, and only then does it
  // `require('../../core/runtime/node/backend/src/src/cli/repl')` and enter this function. If the line is re-lit at the
  // TUI branch below, everything in between (module-graph require + prewarm blocks +
  // trust-gate await + onboarding; worst case measured 5.1s) is a screen with
  // nothing moving on it. So the decision and openBootWindow both move up to the
  // FIRST thing startRepl does: lit right after the boot indicator is cleared,
  // covering every piece of pre-work inside this function. The remaining slice
  // (bin/khy.js: end() → require('../../core/runtime/node/backend/src/src/cli/repl') → entering this function) lives
  // in bin/khy.js, which this file does not own.
  //
  // Nesting with promptOutputGuard: bootPhaseLine owns "erase the transient line
  // before any output lands"; promptOutputGuard owns "buffer console output while a
  // prompt is up". Both work by wrapping console.* and each restores its own layer
  // in end()/finally, so they nest naturally inside-out (see bootPhaseLine's header).
  // Moving up only installs the outer layer earlier — the inside-out order is
  // unchanged, so the prompt gate's buffering semantics are not disturbed.
  //
  // How the curve is computed and how failures soften live in
  // bootPhaseLine.openBootWindow's docs (this file is a monolith; the rationale is
  // not repeated). phase('初始化界面') and close() timing stay with the TUI branch
  // below; classic mode (KHY_PLAIN=1 / non-TTY) opens no line and needs no teardown.
  // Which CLI forms reach startRepl({ oneShot: true, prompt }): only
  // `khy ai "问题"` (bin/khy.js:1893) and `khy ai run <model> "问题"` (:1858).
  // `khy -p "…"` never gets here at all — it is served by the printOutputFormat
  // branch at bin/khy.js:1941 and process.exit()s, and `khy ai -p` /
  // `khy ai run <m> -p` / `khy --lite "…"` take their own bare-chat exits
  // (:1873 / :1843). So one-shot here means exactly "an `ai`-family prompt",
  // and it is served by the early-return branch further down
  // (`if (options.oneShot && options.prompt)`), which prints once and returns.
  // Q1=(a): that branch is now reached under a TTY too — tuiSession below is the
  // "Ink will actually take over" predicate and it excludes one-shot, so a
  // one-shot run opens no boot line at all and never touches _bootWindow.
  // The invariant "_bootWindow is never null inside the TUI branch" survives for
  // the same reason as before: the branch's condition and the handle's condition
  // are the same expression (tuiSession), so the one place that could hand the
  // branch a null handle is the one place that also skips it.
  const _capsMod = require('./capabilities');
  const _caps = _capsMod.detectCapabilities({ env: process.env, stdout: process.stdout, stdin: process.stdin });
  const _plainTextReason = _capsMod.explainPlainTextMode({ env: process.env, stdout: process.stdout, stdin: process.stdin });
  const tuiOptOut = ctx.options.fullTui === false || !_caps.interactive;
  const tuiRequested = !tuiOptOut && (ctx.options.fullTui || _caps.interactive);
  // ── One-shot vs TUI: who owns the terminal ──
  // Q1=(a): `khy ai "问题"` under a TTY has the same contract as `khy -p "问题"` —
  // one formatted answer, then exit. The bare TTY test used to hand it to the TUI
  // branch below, which returns after startInkApp, so the one-shot branch was only
  // reachable when stdout was NOT a TTY. tuiSession folds the exclusion in once so
  // the boot frame, the boot window, the post-mount prewarm hook and the TUI branch
  // cannot disagree about who is driving.
  const oneShotPrompt = Boolean(ctx.options.oneShot && ctx.options.prompt);
  const tuiSession = tuiRequested && _caps.interactive && !oneShotPrompt;
  if (!tuiSession && !oneShotPrompt && _plainTextReason && !ctx._isMachineReadableOneShot(process.argv)) {
    try {
      process.stderr.write(`纯文本模式：${_plainTextReason}。\n`);
    } catch {
      /* stderr may be closed */
    }
  }
  // ── Ink 之前的那一帧：裸 ANSI 品牌字标 ──
  // 首帧的品牌图由 Ink 画，而 import('ink') 的求值约 1s 且压不掉（实测
  // module.enableCompileCache 无效——那是求值不是解析，见 works/data/khy/perf/README.md）。
  // 那一秒里屏幕只有一行 transient 进度，所以先把字标与 tagline 画出来。
  // 交接给 Ink 之前必须擦掉（_eraseBootFrame）：Ink 走备用屏，退出时还原主缓冲区，
  // 未擦的帧会在用户退出后冒充 prompt 留在屏幕上。
  const _bootFrameLines = (() => {
    if (!tuiSession) return 0;
    try {
      const bootFrame = require('./tui/bootFrameAnsi');
      if (!bootFrame.isEnabled(process.env)) return 0;
      const rendered = bootFrame.render({
        cols: process.stdout.columns,
        color: !process.env.NO_COLOR
      });
      process.stdout.write(rendered.text);
      return rendered.lines;
    } catch {
      return 0;
    }
  })();
  const _eraseBootFrame = () => {
    if (!_bootFrameLines) return;
    try {
      process.stdout.write(require('./tui/bootFrameAnsi').erase(_bootFrameLines));
    } catch {
      /* 终端可能已关闭 */
    }
  };
  const _bootWindow = tuiSession ? require('./bootPhaseLine').openBootWindow('加载渲染引擎', process.env) : null;

  // ── Ink TUI fast path: kick off the ESM import as early as possible ──
  // The dynamic `import('ink')` (react + react-reconciler + yoga graph) is the
  // single largest startup cost (~1.4s cold, measured). loadInk() is memoized,
  // so firing it here lets its module I/O and linking overlap the whole
  // pre-mount phase (bridge autostart, trust gate, git-init scheduling); the
  // TUI branch further down awaits the SAME promise and joins it instead of
  // starting from zero. Errors are swallowed here — the TUI branch surfaces
  // any real failure on its own await. The `.jsx` require handler is installed
  // now too (cheap; see inkRuntime.registerJsx) so the App component tree can
  // be pre-required in the background while the ink import is still in flight;
  // components only call inkRuntime.get() inside render bodies (verified), so
  // requiring them before the ink namespace resolves is safe. Gate:
  // KHY_TUI_PRELOAD (default on; '0' restores the lazy order for debugging).
  //
  // Placement: the FIRST thing startRepl does (fired the moment the boot indicator
  // is cleared, never awaited). Why not higher: bin/khy.js's 600ms bootstrap
  // `init()` runs BEFORE `require('../../core/runtime/node/backend/src/src/cli/repl')` (that require only appears
  // after init()'s await), and bin/khy.js is not owned by this file — so inside
  // replSession the top of this function is the earliest point that still has
  // `options` (and can therefore tell one-shot / fullTui reliably). Higher would
  // mean sniffing argv at module load, which makes `khy status` / `khy -p` load the
  // ink graph for nothing and leaves a transient line nobody closes on paths that
  // never reach the TUI branch — not worth it, so it stops here.
  // Ordering against the prewarm blocks below (availability probes / taste watcher /
  // git context): ink's import goes out first and the prewarm blocks' synchronous
  // requires run after it; ink's module I/O then overlaps every subsequent await
  // point (trust gate, onboarding), netting hundreds of ms.
  const tuiPlanned = process.stdout.isTTY && !ctx.options.oneShot && _caps.interactive && ctx.options.fullTui !== false && process.env.KHY_TUI_PRELOAD !== '0';
  if (tuiPlanned) {
    try {
      const inkRuntimeEarly = require('./tui/inkRuntime');
      inkRuntimeEarly.loadInk().catch(() => {});
      inkRuntimeEarly.registerJsx();
      // The App graph is deliberately NOT pre-warmed here. tui/app.js requires it
      // after committing the boot-screen frame (tui/app.js:423), so a prewarm in
      // this window paid the same ~286ms require a second time — in front of the
      // first frame instead of behind it. Measured as the `app_graph` stage;
      // see works/data/khy/perf/README.md.
    } catch {
      /* TUI branch below retries and reports */
    }
  }

  // ── Pre-warm the per-submit critical path (interactive sessions only) ──
  // Pressing Enter on the first prompt would otherwise pay for synchronous,
  // event-loop-blocking work that freezes the Ink spinner for a beat: the CLI
  // availability probes (`claude`/`codex`/`aider --version`, re-run several times
  // by the gateway preflight + getStatus + re-detect passes) and the git context
  // collection. Both are cached after their first run, so we prime those caches
  // here — off the hot path, asynchronously — during the seconds the user spends
  // typing. By submit time the first request is a cache hit with zero blocking
  // spawnSync. Best-effort and TTY-only; never blocks or fails the session.
  // ── Post-mount chunked prewarm ────────────────────────────────────────────
  // Relocation, not reduction: each require stays atomic, so toolUseLoop's
  // ~183ms freeze is still paid once — after the App is mounted instead of
  // before the first paint. The timer+immediate gap between chunks lets ink
  // commit a frame in between.
  let _prewarmQueueStarted = false;
  const _deferredPrewarmTasks = [() => require('../../../core/runtime/node/backend/src/services/toolUseLoop'), () => {
    const geo = require('../../../core/runtime/node/backend/src/services/geolocationService');
    if (typeof geo.getLocation === 'function') geo.getLocation().catch(() => {});
  }, () => require('../../../core/runtime/node/backend/src/services/tasteWatchService').startProjectTasteWatcher()];
  const _startDeferredPrewarmQueue = () => {
    if (_prewarmQueueStarted) return;
    _prewarmQueueStarted = true;
    const run = i => {
      if (i >= _deferredPrewarmTasks.length) return;
      try {
        _deferredPrewarmTasks[i]();
      } catch {/* best-effort */}
      setTimeout(() => setImmediate(() => run(i + 1)), 0);
    };
    setImmediate(() => run(0));
  };
  if (process.stdout.isTTY && !ctx.options.oneShot) {
    try {
      require('../../../core/runtime/node/backend/src/services/gateway/adapters/_commandAvailability').prewarm(['claude', 'codex', 'aider']).catch(() => {});
    } catch {
      /* availability cache is optional */
    }
    // git context is collected synchronously (execSync); defer it off the mount
    // path so it warms its own 60s cache without blocking startup.
    // 2026-10-10（[DESIGN-PERF-007]）：这段 setImmediate 在 ink 装载窗口内触发，
    // 同步 collectGitContext 冷缓存要跑 5 条 git（实测 spawnSync 自耗 524ms），
    // 把事件循环冻住——spinner 正是在这段卡的。改用同一个模块的异步孪生
    // （execAsync，同缓存同去重）：预热目的不变，事件循环不再被堵。
    setImmediate(() => {
      try {
        const gitContext = require('../../../core/runtime/node/backend/src/services/gitContextService');
        if (typeof gitContext.refreshGitContextInBackground === 'function') {
          Promise.resolve(gitContext.refreshGitContextInBackground(process.cwd())).catch(() => {});
        } else {
          gitContext.collectGitContext(process.cwd());
        }
      } catch {
        /* git context is optional */
      }
    });
    // The three synchronous prewarms (taste watcher, toolUseLoop, geolocation)
    // used to run in setImmediate, whose check phase lands before the first
    // paint. In the TUI they now wait for inkRuntime.setApp() — called right
    // after render(<App/>) returns — and are chunked by the queue above.
    // Classic REPL has no App mount, so it keeps the old off-hot-path order.
    if (tuiRequested) {
      try {
        const inkRuntime = require('./tui/inkRuntime');
        if (typeof inkRuntime.setApp === 'function') {
          inkRuntime.__khyDeferredPrewarmStart = _startDeferredPrewarmQueue;
          if (!inkRuntime.__khyPrewarmQueueHook) {
            const origSetApp = inkRuntime.setApp;
            inkRuntime.setApp = function patchedSetApp(...args) {
              const out = origSetApp.apply(this, args);
              try {
                inkRuntime.__khyDeferredPrewarmStart();
              } catch {/* best-effort */}
              return out;
            };
            inkRuntime.__khyPrewarmQueueHook = true;
          }
        } else {
          _startDeferredPrewarmQueue();
        }
      } catch {
        _startDeferredPrewarmQueue();
      }
    } else {
      _startDeferredPrewarmQueue();
    }
  }

  // ── LAN collaboration bridge: auto-start for interactive sessions (default on) ──
  // Surfaces the LAN URL + 6-digit PIN so other devices on the same network can
  // pair (see src/bridge/bridgeServer.js). Opt out with KHY_BRIDGE_AUTOSTART=0
  // (also false/no/off). Restricted to interactive TTY sessions and never the
  // one-shot prompt path, so `khy <cmd>` one-shot invocations never open a LAN
  // port. Best-effort: never blocks the REPL.
  //
  // The one-shot top banner (printStatus) is redundant with the persistent footer
  // bar (App.js FooterBar, KHY_BRIDGE_FOOTER default on) that already shows the
  // same URL / PIN / token under the input box — so we skip it by default. It is
  // still printed as a fallback when the footer is explicitly disabled, so the
  // pairing info never vanishes entirely; `khy bridge status` also prints it on demand.
  try {
    const bridgeOptOut = ['0', 'false', 'no', 'off'].includes(String(process.env.KHY_BRIDGE_AUTOSTART ?? '').trim().toLowerCase());
    if (!bridgeOptOut && process.stdout.isTTY && !ctx.options.oneShot) {
      // Deferred off the mount path: the bridgeServer require graph is sync and
      // ~0.4s cold (jsonwebtoken et al.), which used to run before the Ink
      // first frame. setImmediate moves it into the ink-import await window so
      // the LAN bridge still starts within the same startup tick loop — well
      // before any client could pair — without delaying the first paint.
      setImmediate(() => {
        try {
          const bridge = require('../../../core/runtime/node/backend/src/bridge/bridgeServer');
          bridge.startBridgeServer().then(info => {
            const footerOff = String(process.env.KHY_BRIDGE_FOOTER ?? '').trim().toLowerCase() === '0';
            if (info && info.port > 0 && footerOff) {
              bridge.printStatus();
            }
          }).catch(() => {}); // bridge is optional
        } catch {
          /* bridge is optional; a failure here must not block the session */
        }
      });
    }
  } catch {
    /* bridge is optional; a failure here must not block the session */
  }

  // ── Workspace trust: quick safety check on first launch in an untrusted folder ──
  // Aligns with Claude Code's workspace trust: BEFORE khy reads/edits/executes in a
  // brand-new directory, ask "is this a project you trust?" and only proceed once the
  // user accepts. Accepted non-home folders are persisted (with parent-dir inheritance
  // so sub-folders auto-trust); the home dir is only session-trusted (never persisted
  // whole). Runs PRE-MOUNT (covers both Ink TUI and classic REPL). TTY-only, non-one-
  // shot, gated by KHY_WORKSPACE_TRUST (default on). Decision/text live in the pure
  // leaf services/workspaceTrust.js; this shell only does the IO + exit intent. If the
  // user declines, khy exits before touching the folder. Fail-open: any internal error
  // treats the folder as trusted so the gate never wrongly blocks a legitimate session.
  if (process.stdout.isTTY && !ctx.options.oneShot) {
    try {
      const trustGate = require('./trustGate');
      // 提问期间闸住 console.*:启动版本检查(三个发布源的网络往返,落点完全不可预测)
      // 与 setImmediate 通知若插进 inquirer 的渲染区,它「回退固定行数重绘」的行计数会
      // 当场错位 —— 提问框被从中间劈开、答完后又擦掉不该擦的行(实测可复现)。
      // 暂存的通知在提问返回后、TUI 挂载前按序补发,位置不变,只是不再插进提问框。
      const promptOutputGuard = require('./promptOutputGuard');
      const decision = await promptOutputGuard.runExclusive(() => trustGate.ensureWorkspaceTrust({
        c: ctx.chalk()
      }));
      if (decision && decision.action === 'exit') {
        // The progress line is already lit at the function entry (P1-9 step 2), and
        // this path exits the process directly, so nobody reaches the TUI branch's
        // close() — tear it down first, or a "加载渲染引擎 17%" line is left behind.
        try {
          if (_bootWindow) {
            _bootWindow.close();
          }
          _eraseBootFrame();
        } catch {
          /* a teardown failure must not change the exit semantics */
        }
        process.exit(typeof decision.code === 'number' ? decision.code : 0);
      }
    } catch {
      /* trust gate is optional; an internal error must never block the session */
    }
  }

  // 拍 `workspace`：工作区的真实工作就是上面的信任闸门（不可信目录里必须先取得同意
  // 才能读写/执行）＋启动目录已确定。在**这里**上报，界面（App.js）就不必等 Ink 挂载
  // 再用 preload 追认 —— 进度曲线在「ink 装载」那段最长窗口里才是真实的。
  try {
    require('./startupBeats').beats.done('workspace');
  } catch {
    /* 节拍上报是辅助显示，绝不影响启动 */
  }

  // ── Workspace as Git repo: treat every launch directory as version-controlled ──
  // Goal: each khy working directory should be a git repo so commit / rollback /
  // management "just work". If the launch cwd is not already inside a repo, run a
  // one-time `git init` here. Heavily guarded by the pure-leaf policy
  // (workspaceGitInitPolicy) that REFUSES to init the user's HOME, the filesystem
  // root, or known system directories — a naive auto-init's worst footgun.
  //
  // Runs in ALL launch modes — interactive TTY, one-shot (`khy -p`), and non-TTY
  // pipes alike — so git-dependent operations (worktree / metadata hooks / checkpoint)
  // never hit "not a git repo" just because the session was headless. The session cwd
  // is fixed at launch (a plain `cd` by the model is ephemeral), so a single init here
  // covers the whole session in this dir and its subdirectories. Placed before the
  // one-shot chat and the interactive REPL loop, so the repo exists before any tool
  // runs. Gated by KHY_AUTO_GIT_INIT (default on; off via 0/false/no/off) plus the
  // safety policy. Best-effort: never blocks or fails the session; the notice line is
  // informational and harmless in non-TTY output.
  setImmediate(() => {
    try {
      require('../../../core/runtime/node/backend/src/services/workspaceGitInit').ensureWorkspaceRepo({
        log: line => {
          try {
            console.log(line);
          } catch {
            /* ignore */
          }
        }
      });
    } catch {
      /* workspace git-init is optional; never blocks the session */
    }
  });

  // ── Startup cleanup: prune stale persisted tasks so the task list stops growing ──
  // AI-created tasks live in the persistent large-task store; the startup task panel
  // pull-reads them all, so a batch built long ago but never finished reappears on
  // every restart. This sweep removes tasks not updated within the retention window
  // (default 7 days; KHY_TASK_CLEANUP_DAYS overrides). The "which ids" decision lives
  // in the pure leaf taskCleanupPolicy; this shell only does the IO. TTY-only,
  // non-one-shot, gated by KHY_TASK_CLEANUP (default on; off via 0/false/no/off).
  // Best-effort: never blocks or fails the session.
  if (process.stdout.isTTY && !ctx.options.oneShot) {
    setImmediate(() => {
      try {
        require('../../../core/runtime/node/backend/src/services/taskCleanupService').cleanupStaleTasks({
          log: line => {
            try {
              console.log(line);
            } catch {
              /* ignore */
            }
          }
        });
      } catch {
        /* task cleanup is optional; never blocks the session */
      }
    });
  }

  // ── Startup cleanup: reset the per-session TodoWrite checklist on a fresh session ──
  // The "task list" panel actually conflates three lifecycles: V1 TodoWrite
  // (os.tmpdir()/khy-todos.json) and the compat todoWrite (.khyquant/todo_state.json)
  // are session CHECKLISTS by intent, but persist as global/process files with no
  // session binding; the persistent large-task store above is correctly long-lived.
  // The age-based sweep only touches the persistent store, so those two legacy
  // checklists "survive every restart" — the architectural leak behind the "still
  // there after restart" symptom. On a FRESH session (the SAME boundary as the
  // ai().clearHistory() below: not a `khy resume`), clear them so TodoWrite starts
  // blank — checklist lifecycle == history lifecycle. The "which files" decision lives
  // in the pure leaf sessionChecklistResetPolicy; this shell only does the IO. TTY-only,
  // non-one-shot, non-resumed, gated by KHY_SESSION_TODO_RESET (default on; off via
  // 0/false/no/off). Best-effort: never blocks or fails the session.
  if (process.stdout.isTTY && !ctx.options.oneShot && !ctx.options.resumed) {
    setImmediate(() => {
      try {
        require('../../../core/runtime/node/backend/src/services/sessionChecklistResetService').resetSessionChecklist({
          resumed: !!ctx.options.resumed,
          log: line => {
            try {
              console.log(line);
            } catch {
              /* ignore */
            }
          }
        });
      } catch {
        /* session checklist reset is optional; never blocks the session */
      }
    });
  }

  // ── Self-heal: restore missing/corrupted runtime source files on chat/TUI startup ──
  // Goal trigger point ② "khy chat page startup". The bootstrap path already heals for
  // one-shot `khy <cmd>` invocations; this covers the interactive chat/TUI surface,
  // which mounts here (PRE-MOUNT covers both Ink TUI and classic REPL). Per-file heal
  // from the bundled encrypted pristine snapshot by SHA-256 manifest: individual lost
  // files backfilled, spot-corrupted sources (e.g. a dropped letter in a function name)
  // overwritten — NOT a whole-tree restore. Throttled by snapshot fingerprint + time
  // window so the healthy steady state is ~1ms; a fingerprint change (pip/npm update)
  // forces a re-check. Version-match + too-many-changes rails prevent mass-reverts.
  // The heal/plan/rails decisions live in services/sourceHealService (+ pure-leaf
  // sourceHealPolicy); this shell only fires it. TTY-only, non-one-shot, gated by
  // KHY_SOURCE_HEAL (default on). Best-effort: never blocks or fails the session.
  if (process.stdout.isTTY && !ctx.options.oneShot) {
    setImmediate(() => {
      try {
        require('../../../core/runtime/node/backend/src/services/sourceHealService').runStartupHeal({
          reason: 'tui-startup',
          log: line => {
            try {
              console.log(line);
            } catch {
              /* ignore */
            }
          }
        });
      } catch {
        /* self-heal is optional; never blocks the session */
      }
    });
  }

  // ── First-run onboarding: guide novices through connecting a model ──
  // Runs PRE-MOUNT so it covers BOTH the default Ink TUI and the classic readline
  // REPL (KHY_PLAIN=1). Self-gates: TTY + non-one-shot here, then the wizard
  // itself skips disabled (KHY_ONBOARDING=off), already-completed, and already-
  // configured users — so existing installs are never nagged on upgrade. The Key
  // is persisted through the same builtin-provider path as `khy gateway config`.
  // Best-effort: any failure must not block the session.
  if (process.stdout.isTTY && !ctx.options.oneShot) {
    try {
      const onboarding = require('./onboarding');
      if (onboarding.isWizardEnabled() && onboarding.needsOnboarding()) {
        // 同信任门:向导也是 inquirer 提问,期间的异步通知必须暂存(见 promptOutputGuard)。
        await require('./promptOutputGuard').runExclusive(() => onboarding.runOnboarding({
          inquirer: ctx.inquirer(),
          c: ctx.chalk()
        }));
      }
    } catch {
      /* onboarding is optional; never blocks the session */
    }
  }

  // ── TUI mode: default-on (opt out via KHY_PLAIN=1) ──
  // The Ink TUI is now the default interactive surface. The inquirer-driven
  // handlers that previously forced Ink to exit (the "/model quits KHY" bug)
  // are either ported to native overlays (/model, /login, /register, /passwd)
  // or intercepted in App.runRouted with a "use classic mode" notice, so the
  // crash class no longer reaches the user.
  //
  // 【2026-11-22 订正：此前的「not-yet-ported (e.g. /apikey, /init, /forgot,
  //   /pool import)」清单已整体陈旧，是 `appHostHelpers.js` 与本注释长期互相
  //   矛盾的源头。逐行走码 + 双反对者复核的结论：
  //   - `/init`    已移植：handlers/init.js 全部提问走 uiPrompt.promptCompat，
  //                  type 全在 SUPPORTED_TYPES 内、零 when/filter/transformer。
  //   - `/pool import` 已移植：handlers/pool.js 唯一交互走 promptCompat；
  //                  poolImporter 本身零交互。
  //   - `/apikey`  已移植：App.js 原生 askForm 拦截（非 uiPrompt 桥）。
  //   - `/forgot`  **确未移植**：routerDispatchTail.js 5 处裸 inquirer.prompt，
  //                 目前仅靠 appHostHelpers.js:210-211 的文字标签挡在 route() 外。
  //   - `/learn`   **不是 inquirer 缺口**：learn.js 全文零 inquirer.prompt。
  //   真正未接线的另有 4 族（tuiUnsupportedReason() 一条都没列）：
  //   /cloud login、/cloud register（router.js 裸 inquirer，无桥无拦截）、
  //   /onboarding trust（trustGate.js，薄壳注入真 inquirer 实例）、
  //   /onboarding full（onboarding.js 4 处，无桥无拦截且无 TTY 守卫）。
  //   权威清单见 [DESIGN-ARCH-223] §6.2；本注释不再维护清单，只留指针。】
  // The legacy readline REPL is now a degradation target, not a feature surface:
  // non-TTY is served by the one-shot contract above (stdin becomes the prompt),
  // and TTY-only opt-out remains available via KHY_PLAIN=1.
  // tuiOptOut / tuiRequested moved up to the first thing startRepl does (the
  // progress line must light before any pre-work; see the P1-9 step 2 note above).
  // tuiSession additionally excludes one-shot, so `khy ai "问题"` under a TTY falls
  // through to the one-shot early-return branch below instead of mounting Ink.
  if (tuiSession) {
    // The progress line was already lit at the function entry (see above); this
    // branch only reuses the handle. Timing is unchanged:
    // after loadInk the label switches to 初始化界面; close() before handing over to
    // Ink; the crash path closes in the catch block.
    try {
      const inkRuntime = require('./tui/inkRuntime');
      inkRuntime.registerJsx();
      await inkRuntime.loadInk();
      _bootWindow.phase('初始化界面');
      // Windows clipboard image bridge for the TUI too. The classic-mode copy
      // lives further down startRepl (after the early return below), so the TUI
      // path never reached it. Whether it starts at all is decided by the
      // service's own shouldAutoStart() (default OFF — resident powershell costs
      // ~85 MB; users who want boot-time residency set
      // KHY_CLIPBOARD_IMG2FILE_AUTO_START=true), so a single ruler governs both
      // modes. Started before mount so any stderr notice lands in scrollback
      // above the UI.
      try {
        const clipboardBridge = require('../../../core/runtime/node/backend/src/services/windowsClipboardImg2FileService');
        if (clipboardBridge.shouldAutoStart()) {
          clipboardBridge.startClipboardImg2FileBridge();
        }
      } catch {
        /* non-critical on unsupported environments */
      }
      // 启动期网关钉选预检（[DESIGN-ARCH-136] §9.5）：必须在 Ink 早返回**之前**登记，
      // 经典模式里那段自检（下方 :1086 一带）TUI 永远走不到。
      // 但**不在**这里执行：checkGatewayPreferredOnce 的 require 会把 aiGateway 整张图
      // 拉进启动的同步前缀（实测 283.6ms，见 works/data/khy/perf/README.md 的
      // gateway_precheck 段），而它的产物只是一条通知、不参与首帧。所以排进挂载后的
      // 分片队列：通知照发，首帧不再替它付钱。队列在 TUI 崩溃降级路径也会启动（见下方
      // catch 里的 _startDeferredPrewarmQueue），所以不会漏跑。
      _deferredPrewarmTasks.push(() => ctx._kickoffGatewayPinStartupCheck({
        toTui: true
      }));
      // 交棒：必须在 Ink 接管终端**之前**擦掉瞬时行并还原 console.*（bootPhaseLine 契约 ——
      // 它是瞬时行，任何别的输出落地前必须先让位）。之后由 tui/app.js 的轻量启动屏帧
      // 接续同一条百分比曲线。
      _bootWindow.close();
      _eraseBootFrame();
      const {
        startInkApp
      } = require('./tui/app.js');
      await startInkApp(ctx.options);
      return {
        __replReturn: true,
        value: undefined
      };
    } catch (err) {
      // The App never mounted, so the post-mount queue never started; keep the
      // prewarm promise on the degradation path (classic fallback below).
      _startDeferredPrewarmQueue();
      // 失败路径也要收尾，否则瞬时行会残留在屏幕上、console.* 也不会被还原。
      _bootWindow.close();
      _eraseBootFrame();
      process.stderr.write(`Ink TUI init failed: ${err.message}\n${err.stack}\n`);
      try {
        require('./tui/tuiErrorLog').logTuiError({ component: 'Ink TUI 初始化', error: err, phase: 'init' });
      } catch {
        /* log optional */
      }
      // ── 崩溃归因（RUNTIME-002 2.2「错误消息具体化」）──
      // 裸 stack 只说明「哪里抛的」，不说明「为什么 + 怎么办」：依赖被清/hydrate 中断时
      // 用户看到的是一屏 node:internal/modules/esm/resolve。这里复用 bin/khy.js _emitFatal
      // 的同一颗纯叶子（同样的门 KHY_STARTUP_FAILURE_EXPLAIN、同样的 fail-soft：叶子缺失或
      // 无法归因 → 逐字节回退今日输出）。下面的源自愈阶梯管不到这类崩溃——它只管
      // services/backend/src，node_modules 在其 _SKIP_DIRS 内，所以归因必须在此单独给。
      try {
        const explain = require('../../../core/runtime/node/backend/src/bootstrap/startupFailureExplain').explainStartupFailure(err, process.platform, process.env);
        if (explain) {
          process.stderr.write(`${explain}\n`);
        }
      } catch {
        /* 归因本身绝不加重崩溃路径 */
      }
      // ── TUI self-heal ladder (KHY_TUI_SELF_HEAL, default on) ──
      // A TUI crash no longer kills the session:
      //   1) restore terminal basics (ink may have died with raw mode on);
      //   2) force a source heal (bypasses the 24h throttle) — if the crash was
      //      caused by spot file corruption, the pristine snapshot repairs it;
      //   3) heal actually repaired files → retry startInkApp ONCE (state
      //      changed, a retry has a concrete reason to succeed);
      //   4) still broken (source bug / dev tree / no snapshot) → degrade to
      //      the classic readline REPL below instead of process.exit(1), so
      //      the user keeps a working chat surface.
      // Opt out with KHY_TUI_SELF_HEAL=0|false|off → legacy print-and-exit.
      const selfHealRaw = String(process.env.KHY_TUI_SELF_HEAL || 'true').toLowerCase();
      if (selfHealRaw === '0' || selfHealRaw === 'false' || selfHealRaw === 'off') {
        process.exit(1);
      }
      // 1) Best-effort terminal restore.
      try {
        if (process.stdin.isTTY && process.stdin.isRaw) {
          process.stdin.setRawMode(false);
        }
      } catch {
        /* best-effort */
      }
      process.stderr.write('\n');
      // 2) Crash-triggered source heal (sync; managed subtree only, fail-soft).
      let healedCount = 0;
      try {
        const healRes = require('../../../core/runtime/node/backend/src/services/sourceHealService').runStartupHeal({
          reason: 'tui-crash',
          force: true,
          log: line => {
            try {
              process.stderr.write(`${line}\n`);
            } catch {
              /* ignore */
            }
          }
        });
        healedCount = healRes && healRes.healed || 0;
      } catch {
        /* self-heal is optional; never blocks the fallback */
      }
      // 2b) Runtime ReferenceError auto-repair: if the crash is a missing useState
      //     declaration (setter used without `const [x, setX]`), inject it.
      let runtimeHealed = false;
      try {
        const tuiSelfHeal = require('../../../core/runtime/node/backend/src/services/tuiSelfHeal');
        const rh = tuiSelfHeal.tryHealTuiError(err);
        if (rh.healed) {
          runtimeHealed = true;
          process.stderr.write(`  TUI 自愈(runtime): ${rh.detail}\n`);
        }
      } catch {
        /* optional, never blocks fallback */
      }
      // 3) Retry once only when the heal actually changed files on disk.
      if (healedCount > 0 || runtimeHealed) {
        try {
          process.stderr.write(`  TUI 自愈: 已修复 ${healedCount} 个文件，重试 Ink TUI (1/1)...\n`);
          const {
            startInkApp: restartInkApp
          } = require('./tui/app.js');
          await restartInkApp(ctx.options);
          return {
            __replReturn: true,
            value: undefined
          };
        } catch (err2) {
          process.stderr.write(`Ink TUI retry failed: ${err2.message}\n`);
        }
      }
      try {
        delete process.env.KHY_INK_TUI_ACTIVE;
      } catch {
        /* ignore */
      }
      process.stderr.write(
        `全屏界面初始化失败。错误已写入 ${require('./tui/tuiErrorLog').errorLogPath()}；如需纯文本输出可设 KHY_PLAIN=1。\n`
      );
      process.exit(1);
    }
  }

  // Non-TTY (piped) mode: minimal non-interactive handler
  process.env.KHY_REPL_ACTIVE = '1';
  // Session hang watchdog for the classic interactive surface (same service the
  // Ink TUI installs; idempotent, so the TUI-crash fallback path stays safe).
  // interruptHint: this surface's own interrupt key — during a busy turn the
  // first Ctrl+C cancels the turn (busyInterruptEscalation), it does not exit.
  if (process.stdout.isTTY) {
    try {
      require('../../../core/runtime/node/backend/src/services/sessionWatchdog').installSessionWatchdog({
        env: process.env,
        logger: console,
        interruptHint: 'Ctrl+C 中断'
      });
    } catch {
      /* watchdog optional — never blocks the REPL */
    }
  }
  const runtimeMode = String(ctx.options.mode || process.env.KHY_RUNTIME_MODE || 'khyquant').toLowerCase();
  const enablePluginAutoload = ctx.options.enablePluginAutoload !== undefined ? !!ctx.options.enablePluginAutoload : String(process.env.KHY_PLUGIN_AUTOLOAD || 'true').toLowerCase() !== 'false';
  const claudeUiEnabled = ctx.options.claudeUi !== undefined ? !!ctx.options.claudeUi : String(process.env.KHY_CLAUDE_UI || 'true').toLowerCase() !== 'false';
  const showGettingStarted = ctx.options.showGettingStarted !== undefined ? !!ctx.options.showGettingStarted : String(process.env.KHY_SHOW_GETTING_STARTED || (claudeUiEnabled ? 'false' : 'true')).toLowerCase() !== 'false';
  const startupModelPickerEnabled = ctx.options.startupModelPicker !== undefined ? !!ctx.options.startupModelPicker : String(process.env.KHY_STARTUP_MODEL_PICKER || 'false').toLowerCase() === 'true';

  // Load formatters + chalk now (needed for REPL UI)
  const {
    printBanner,
    printError,
    printErrorPanel,
    printSuccess,
    printInfo,
    printWarn,
    ICON_PROMPT,
    ICON_BOT,
    MASCOT_MINI,
    getRandomFarewell,
    getClassicMonsterPetLines
  } = ctx.fmt();
  const c = ctx.chalk();
  const {
    parseInput,
    route,
    getCompletions
  } = ctx.router();
  const {
    compactAiErrorReply,
    compactGatewayStatusText
  } = require('./errorSummary');

  // Load renderer constants for inline use
  const {
    DOT_PENDING,
    DOT_INDICATOR,
    DOT_SUCCESS,
    DOT_ERROR
  } = require('./aiRenderer');
  const TREE_LAST = '└';

  // ── 非 TTY 契约（R-1 前置）：管道/CI 下，stdin 就是 prompt ──
  // 只处理「stdout 与 stdin 都不是 TTY 且没有 prompt」这一种情形；TTY 路径与 -p 路径
  // 一律不碰（判据见 decideNonTtyStdinContract）。
  // 为什么插在这里而不是更高：上方整段预检（trust gate / onboarding / 各类 prewarm /
  // boot 帧）全部以 process.stdout.isTTY 为门，非 TTY 下一个都不执行，所以插在这儿对
  // 非 TTY 是零额外成本，对 TTY 则因判据先返回而完全不执行。
  // 也刻意不插在 readline.createInterface 之后——本契约的硬要求是「绝不建 readline」，
  // 而 readline.createInterface 在下方「Setup readline」一节（本函数的经典 REPL 入口）。
  if (ctx.decideNonTtyStdinContract({
    stdoutIsTTY: !!(process.stdout && process.stdout.isTTY),
    stdinIsTTY: !!(process.stdin && process.stdin.isTTY),
    hasPrompt: !!ctx.options.prompt
  }).kind === 'read-stdin') {
    const _nonTtyTimeoutMs = ctx.resolveNonTtyStdinTimeoutMs(process.env);
    const _nonTtyMaxBytes = ctx.resolveNonTtyStdinMaxBytes(process.env);
    const _nonTtyRead = await ctx.readStdinFully(process.stdin, {
      timeoutMs: _nonTtyTimeoutMs,
      maxBytes: _nonTtyMaxBytes
    });
    const _nonTtyPrompt = String(_nonTtyRead.text || '').trim();
    if (!_nonTtyPrompt) {
      // 机器可读模式（--json / --output-format json|stream-json）的 stdout 契约是
      // 「一个字节都不许多」，连 stderr 也不行（既有不变量，见 _isMachineReadableOneShot）；
      // 那种情况下只留退出码，不写任何解释。
      const _nonTtyErrMsg = ctx._isMachineReadableOneShot(process.argv) ? '' : ctx.buildNonTtyStdinErrorMessage({
        timedOut: !!_nonTtyRead.timedOut,
        tooLarge: !!_nonTtyRead.tooLarge,
        timeoutMs: _nonTtyTimeoutMs,
        maxBytes: _nonTtyMaxBytes
      });
      if (_nonTtyErrMsg) {
        ctx.exitWithStderrMessage(1, _nonTtyErrMsg);
      } else {
        process.exitCode = 1;
        process.exit(1);
      }
      return {
        __replReturn: true,
        value: undefined
      }; // 只有 exit 被 stub 时才走到这里
    }
    // 复用下方 one-shot 分支本体：同一个 renderer、同一种退出路径（它的 return）。
    // 做法是重绑本函数的 options 参数（不动调用方传进来的对象），好让
    // `if (options.oneShot && options.prompt)` 那一行保持逐字节不变——
    // oneShotPathsNoInk.test.js 正拿它当切片锚点。
    ctx.options = {
      ...ctx.options,
      oneShot: true,
      prompt: _nonTtyPrompt
    };
  }

  // ── One-shot mode: formatted single query then return ──
  if (ctx.options.oneShot && ctx.options.prompt) {
    const renderer = require('./aiRenderer');
    const aiProvider = ctx.ai().getActiveProvider() || 'AI';
    console.log('');
    renderer.printStepLine('active', '请求 AI', aiProvider);
    let thinkingStarted = false;
    const oneShotThinkingState = {
      thinkingLineOpen: false,
      thinkingCol: 0
    };

    // ── First-response silence-window guard (firstResponseAckVoice; gate
    //    KHY_FIRST_RESPONSE_ACK) ─────────────────────────────────────────────────────
    // The interactive REPL has wired this same guard since spinner.start('request')
    // (see the isomorphic wiring in the interactive branch below), while one-shot has
    // always been a bare `await ai().chat()`: printStepLine returns immediately when
    // stdout is not a TTY (steps.js:144) and is only a static step line under a TTY —
    // so the window between "request sent" and "first chunk" (worst case measured
    // 59.8s) produces zero terminal output, leaving the user no way to tell a hang
    // from a slow model. This adds the isomorphic counterpart: arm() before chat(),
    // markChunk() when onChunk sees the first chunk, and a finally disarm() as the
    // backstop (otherwise a pending timer would hold the process for up to delay ms).
    //
    // Where emit goes (two hard boundaries):
    //   ① non-TTY only, and on stderr — stdout's text contract is not touched by a
    //      single byte; under a TTY printStepLine already prints the "请求 AI" step
    //      line, and stacking a hint on it would only cover each other up.
    //   ② `--output-format json` / `stream-json` (and a bare `--json`): NOT ONE BYTE,
    //      not even on stderr — pipe purity is asserted by tests, no exceptions.
    // Gate off / leaf missing / exception → not wired at all, a byte-for-byte return
    // to today's "zero output" behaviour.
    let _oneShotAck = null;
    try {
      if (!ctx._isMachineReadableOneShot(process.argv) && ctx._firstResponseAckVoice && typeof ctx._firstResponseAckVoice.createFirstResponseAckScheduler === 'function') {
        _oneShotAck = ctx._firstResponseAckVoice.createFirstResponseAckScheduler({
          turnIndex: 0,
          env: process.env,
          variant: 'submit',
          deps: {
            emit: line => {
              if (!line || process.stdout.isTTY) {
                return; // a TTY already has the step-line animation, do not stack
              }
              try {
                console.error(line);
              } catch {
                /* a render failure must not affect the main flow */
              }
            }
          }
        });
        _oneShotAck.arm();
      }
    } catch {
      _oneShotAck = null; // a guard failure must never affect the request itself
    }
    let result;
    try {
      result = await ctx.ai().chat(ctx.options.prompt, {
        onChunk: chunk => {
          // First chunk = the model has started talking → cancel the pending
          // "still waiting for the model" hint. Idempotent.
          if (_oneShotAck) {
            try {
              _oneShotAck.markChunk();
            } catch {
              /* ignore */
            }
          }
          if (chunk.type === 'thinking' && !thinkingStarted) {
            thinkingStarted = true;
            if (process.stdout.isTTY) {
              process.stdout.write('\x1b[1A\r\x1b[K');
            }
            renderer.printStepLine('success', '请求 AI', aiProvider);
            console.log('');
            console.log(c.yellow(`  ${ICON_BOT} 思考过程:`));
          }
          if (chunk.type === 'thinking') {
            ctx.streamThinkingChunk(chunk.text, oneShotThinkingState, c);
          } else if (chunk.type === 'assistant_message') {
            // 用户可见的中间消息(如视觉路由说明)——one-shot 下即时打印为一条助手消息行。
            const msgText = String(chunk.content || chunk.text || '').trim();
            if (msgText) {
              if (thinkingStarted && oneShotThinkingState.thinkingLineOpen) {
                ctx.closeThinkingStream(oneShotThinkingState);
              }
              console.log('');
              console.log(`  ${ICON_BOT} ${c.cyan(msgText)}`);
            }
          }
        }
      });
    } finally {
      if (_oneShotAck) {
        try {
          _oneShotAck.disarm();
        } catch {
          /* ignore */
        }
      }
    }
    if (thinkingStarted) {
      ctx.closeThinkingStream(oneShotThinkingState);
      console.log('');
    } else {
      if (process.stdout.isTTY) {
        process.stdout.write('\x1b[1A\r\x1b[K');
      }
    }
    if (result.reply) {
      const meta = [result.elapsed ? require('./ccFormat').ccFormatDurationOr(result.elapsed, `${(result.elapsed / 1000).toFixed(1)}s`, process.env) : '', result.tokenUsage ? `${result.tokenUsage.totalTokens} 令牌` : ''].filter(Boolean).join(' · ');
      renderer.printStepLine('success', 'AI 回复', result.provider || 'local', meta);
      console.log('');
      ctx.printLines(renderer.renderAiResponse(result.reply), '  ');
    } else {
      printError('AI 未返回有效回复');
      // 一次性路径的失败必须让退出码说话：与顶层 `khy -p` 的 exit 2 同价
      // （见 bin/khy.js:1852 的 `result.errorType ? 2 : 0`）。
      // 此前这里只 printError + return，而 `khy ai` 无参入口之后没有 process.exit，
      // 于是管道/CI 里靠退出码判成败的脚本会把失败误判成成功（rc=0）。
      // 只设 exitCode、不在此处 process.exit：由调用方决定何时退，
      // 使 `khy ai "x"`(:1894)/`khy ai run <m> "x"`(:1859)/stdin 契约三条路一致。
      process.exitCode = 2;
    }
    console.log('');
    return {
      __replReturn: true,
      value: undefined
    };
  }

  // Set terminal window title
  ctx.setTerminalTitle('khy OS');

  /**
   * Print resume recovery hints from saved session metadata.
   * @closuredeps {Object} c - chalk instance (startRepl-scoped, assigned after fmt() load)
   * @closuredeps {Function} ai - lazy ai module loader (module-scoped)
   */
  function printResumeRecoveryHints(savedMeta) {
    // Prefer the FULL transcript (Store B / JSONL, auto-saved every turn) over
    // the legacy summary snapshot: after Ctrl-C the user should be able to
    // restore the complete conversation, not a compacted digest. Bare `/resume`
    // now reloads the most-recent persisted session for this cwd, and
    // `khy resume <id>` resolves the full store first.
    try {
      const liveId = ctx.ai().getLiveSessionId && ctx.ai().getLiveSessionId();
      if (liveId) {
        // 文案/着色由 resumeHint 叶子供给,与 Ink TUI(printInkResumeHint)共用同一份 SSOT。
        // 收敛后命令 token(/resume、khy resume <id>)统一 cyan(此前本行整行 dim,与 TUI 分叉)。
        const {
          buildResumeHintLines,
          renderResumeHintLines
        } = require('./resumeHint');
        for (const line of renderResumeHintLines(buildResumeHintLines({
          liveId
        }), {
          dim: c.dim,
          cyan: c.cyan
        })) {
          console.log(line);
        }
        return;
      }
    } catch {
      /* fall back to summary-store hints below */
    }
    const sessionId = String(savedMeta?.sessionId || '').trim();
    if (!sessionId) {
      let fallbackId = '';
      try {
        const latest = ctx.ai().listConversations()[0];
        fallbackId = String(latest?.sessionId || '').trim();
      } catch {
        /* ignore */
      }
      if (fallbackId) {
        if (savedMeta && savedMeta.success === false) {
          console.log(c.dim('  未写入新的会话快照，已回退到最近可恢复会话'));
        }
        console.log(c.dim(`  恢复命令: khy resume ${fallbackId}`));
      } else {
        console.log(c.dim('  对话摘要已保存，下次输入 /resume 恢复上下文'));
      }
      return;
    }
    console.log(c.dim(`  会话已保存，恢复命令: khy resume ${sessionId}`));
  }

  // On Ctrl+C while an agent task is running, flip its boulder checkpoint to
  // 'interrupted' (so it survives the auto-resume gate and stays addressable)
  // and surface the resumable task id. Best-effort — never throws into SIGINT.
  /**
   * @closuredeps {Object} c - chalk instance (startRepl-scoped)
   */
  function printInterruptedTaskHint() {
    try {
      const {
        markBoulderInterrupted
      } = require('../../../core/runtime/node/backend/src/services/boulderState');
      const taskId = markBoulderInterrupted(process.cwd(), {
        interruptReason: 'Ctrl+C'
      });
      if (taskId) {
        console.log(c.dim(`  任务进度已保存，恢复命令: khy resume ${taskId}`));
      }
    } catch {
      /* best-effort */
    }
  }

  // ── Startup visuals cluster — extracted to repl/startupHeader.js (T-017 batch 1) ──
  // Factory wiring: every @closuredeps entry documented at the old inner defs is
  // passed explicitly; the once-only guard (_startupHeaderRendered) moved into the
  // module. Behavior-preserving: same identifiers, same call order, same output.
  const {
    renderStartupHeader,
    resetStartupHeaderRendered
  } = ctx.createStartupVisuals({
    ai: ctx.ai,
    fmt: ctx.fmt,
    c,
    VERSION: ctx.VERSION,
    getDisplayWidthChar: ctx.getDisplayWidthChar,
    formatShortCwd: ctx.formatShortCwd,
    printBanner,
    getClassicMonsterPetLines,
    claudeUiEnabled,
    showGettingStarted
  });

  // ── 默认适配器新鲜度校验 ──
  // Force-refresh detection ONLY on the adapter about to be shown as the
  // default in the banner, so a stale 60s detect cache never promotes an
  // unavailable adapter (missing CLI / expired key). If it turns out dead,
  // getActiveAdapter() re-evaluates and falls through to the next available
  // one. Bounded by the visited set — never probes all adapters.
  try {
    const gateway = require('../../../core/runtime/node/backend/src/services/gateway/aiGateway');
    const probed = new Set();
    let candidate = gateway.getActiveAdapter();
    while (candidate?.key && !probed.has(candidate.key)) {
      probed.add(candidate.key);
      const adapter = gateway.getAdapter(candidate.key);
      if (!adapter || typeof adapter.detect !== 'function') {
        break;
      }
      let fresh = adapter.detect(true);
      if (fresh && typeof fresh.then === 'function') {
        fresh = await fresh;
      }
      if (fresh) {
        break;
      }
      console.log(c.yellow(`校验默认适配器: ${candidate.name || candidate.key} 当前不可用，正在切换到下一个可用适配器`));
      candidate = gateway.getActiveAdapter();
    }
  } catch {
    /* freshness guard is best-effort — never blocks startup */
  }
  renderStartupHeader(true);

  // Initialize proxy configuration from saved settings
  try {
    const proxyConfig = require('../../../core/runtime/node/backend/src/services/proxyConfigService');
    proxyConfig.initFromConfig();
  } catch {
    /* proxy init is non-critical */
  }

  // Windows clipboard image bridge:
  // bitmap clipboard -> PNG file -> quoted file path text for Ctrl+V in CLI.
  // Boot-time residency is off by default (see service shouldAutoStart()); the
  // gate is read there, not here, so both modes share one ruler.
  try {
    const clipboardBridge = require('../../../core/runtime/node/backend/src/services/windowsClipboardImg2FileService');
    if (clipboardBridge.shouldAutoStart()) {
      const bridgeResult = clipboardBridge.startClipboardImg2FileBridge();
      if (bridgeResult && bridgeResult.started) {
        const pollMs = bridgeResult.meta?.pollMs || 500;
        process.stderr.write(`[repl] clipboard bridge started: poll=${pollMs}ms\n`);
      }
    }
  } catch {
    // Non-critical on unsupported environments.
  }

  // Initialize SDK plugin system (discovers and activates khy-* plugins)
  if (enablePluginAutoload) {
    try {
      const pluginLoader = require('../../../core/runtime/node/backend/src/plugin-loader/index');
      const {
        createContextFactory
      } = require('../../../core/runtime/node/backend/src/plugin-loader/contextFactory');
      const cmdRegistry = require('./commandRegistry');
      let aiGw = null;
      try {
        aiGw = require('../../../core/runtime/node/backend/src/services/gateway/aiGateway');
      } catch {}
      const contextFactory = createContextFactory({
        commandRegistry: cmdRegistry,
        toolRegistry: null,
        aiGateway: aiGw,
        logger: console,
        hostVersion: ctx.VERSION
      });
      pluginLoader.init({
        hostVersion: ctx.VERSION,
        contextFactory,
        logger: {
          info: () => {},
          warn: console.warn,
          error: console.error,
          debug: () => {}
        }
      }).catch(() => {}); // Non-blocking — don't hold up REPL
    } catch {
      /* plugin system is non-critical */
    }
  }

  // Start periodic base self-check loop (can be disabled by KHY_SELF_CHECK_ENABLED=false)
  try {
    const selfCheck = require('../../../core/runtime/node/backend/src/services/baseSelfCheckService');
    selfCheck.autoStartFromEnv();
  } catch {
    /* self-check is non-critical */
  }

  // 经典 REPL 的同款启动预检（[DESIGN-ARCH-136] §9.5；TUI 版在上方 startInkApp 之前）：
  // 结果直接打印（此处无 ink，console 安全）。上方 autoStartFromEnv 的全量周期自检照旧。
  ctx._kickoffGatewayPinStartupCheck({
    toTui: false
  });

  // Start each session with a clean slate.
  // Previous conversations are saved on exit and can be restored explicitly
  // via /resume, which compacts and extracts key context before restoring.
  // Exception: when launched as `khy resume <id>` the caller has ALREADY
  // restored the transcript into ai._messages — clearing here would wipe the
  // very context the user asked to resume, so honor options.resumed and skip.
  const _autoResumed = !!ctx.options.resumed;
  if (!ctx.options.resumed) {
    try {
      ctx.ai().clearHistory();
    } catch {
      /* non-critical */
    }
  }

  // ── State variables (must be before setTimeout calls and renderStatusBar) ──
  let _busy = false;
  // Shadow REPL phase FSM (bridge mode): mirrors the boolean flags below via
  // fire() calls inserted next to their assignments; never replaces them.
  let _replFsm = null;
  try {
    _replFsm = require('../../../core/runtime/node/backend/src/services/domain/state/stateMachine/replPhases.js').createReplFsm({
      name: 'repl'
    });
  } catch {
    /* fsm is optional */
  }
  ctx._replFsmInstance = _replFsm;
  // Optional stderr transition logger (KHY_STATE_DEBUG=1 only); fail-soft.
  try {
    require('../../../core/runtime/node/backend/src/services/domain/state/stateMachine/debugLog.js').attachDebugLog(_replFsm, 'repl');
  } catch {
    /* debug log optional */
  }
  let _busyStreaming = false; // true 当 AI 正在流式输出文本/thinking，不应重绘 prompt
  const _tstatus = {
    active: false
  }; // in-place status line state (objectified T-020 B5 groundwork: passable to extracted modules)
  const _deferredStatuses = []; // statuses buffered while _busyStreaming, flushed when streaming ends
  // Deferred-status flush — extracted to repl/deferredStatuses.js (T-020 B5 first
  // slice). The buffer array stays owned here, passed by reference (push/splice
  // semantics identical across the boundary — no ref-object conversion needed).
  const _flushDeferredStatuses = ctx._createDeferredStatusFlush(_deferredStatuses);
  let _planMode = false;
  let _fastMode = false; // T-050 模块一:会话级紧急选路(/fast on|off;旧的无参 toggle 语义已重定义)
  let _fastThisTurn = false; // T-050 模块一:本轮紧急(/fast 无参;下一轮开头消费并清零)
  let _localMode = false; // force local-only processing (Tier 1 + Tier 2, no AI model)
  // Single source for the /local toggle so the command path and the slash-menu
  // path stay in lockstep (avoids two drifting copies of the message).
  const _toggleLocalMode = () => {
    _localMode = !_localMode;
    printSuccess(`本地模式 ${_localMode ? '已开启 — 所有请求将使用本地能力处理' : '已关闭 — 恢复 AI 模型调用'}`);
  };

  // ── T-050 模块一/三:紧急信号解析 + auto 选择播报消费 ──────────────────────
  // busyInputClassifiers 的 /fast 解析与关键词推断(单一真源,与 TUI 输入分类同源)。
  const _bicClassifiers = require('./repl/busyInputClassifiers');
  const _parseFastCommand = text => _bicClassifiers.parseFastCommand(text);

  /**
   * auto 本轮首次选择播报(模块三)。网关 autoSelectModel 经 setSelectionListener 触发,
   * aiChatCore 在每趟 generate 前置复该监听(把 options.onSelection 透传过来)。
   * 降噪音判据在网关侧(仅当与上轮不同、或 urgency/能力路由生效才播);这里只负责上屏,
   * 且对播抛异常完全 best-effort——绝不影响本轮回复。
   */
  function _handleAutoSelectionNotice(sel) {
    try {
      if (!sel || typeof sel !== 'object') {
        return;
      }
      const {
        buildAutoSelectionNotice
      } = require('../../../core/runtime/node/backend/src/services/gateway/aiGatewayModelMethods');
      const notice = buildAutoSelectionNotice(sel);
      if (!notice) {
        return;
      }
      const renderer = require('./aiRenderer');
      renderer.printStepLine(notice.kind === 'capability_gap' ? 'error' : 'active', notice.title, notice.target, notice.detail);
    } catch {
      /* 播报 best-effort:失败绝不影响请求 */
    }
  }
  let _effortLevel = 'medium'; // low/medium/high/max
  let _lastCheckpointAt = 0; // Auto-checkpoint cooldown tracker
  const _sessionStart = Date.now();
  let _ctrlCCount = 0;
  let _ctrlCTimer = null;
  // 忙碌态中断逃生阀状态(KHY_BUSY_FORCE_EXIT,默认开):记录忙碌中优雅取消的连按序列。
  // 前两次仍走优雅取消(尽量打断卡住的任务);同窗口内累计第 3 次(仍忙)= 优雅取消没落地
  // → 强制结束会话,兑现用户「3 次,Ctrl+C 结束会话」。每轮 turn 边界(finally)重置,不跨轮泄漏。
  let _busyInterruptState = null;
  let _lastTipShown = 0;
  const _recentCommands = [];
  const PATTERN_WINDOW = 5;
  let _startupTimers = [];

  // ── Deferred prefetch: all non-blocking startup tasks in one place ─────
  // Replaces 8+ individual setTimeout calls with a single managed module.
  // Falls back to empty array if the bootstrap module is not available.
  try {
    const {
      deferredPrefetch
    } = require('../../../core/runtime/node/backend/src/bootstrap/prefetch');
    _startupTimers = deferredPrefetch({
      mode: runtimeMode === 'khy' ? 'khy' : 'khyquant',
      isBusy: () => _busy,
      onOutput: msg => {
        if (!_busy) {
          console.log(msg);
          try {
            rl.prompt();
          } catch {
            /* ignore */
          }
        }
      }
    });
  } catch {
    // Fallback: if bootstrap module unavailable, no deferred tasks.
    // This should never happen in normal operation but ensures safety.
  }

  // Startup model picker is opt-in (avoid unexpected operation prompts).
  if (startupModelPickerEnabled && process.stdin.isTTY && process.stdout.isTTY) {
    await ctx.offerModelSelection();
  }

  // Setup readline
  // 上箭头历史回放只限当前 session，不跨会话
  const _persistedHistory = ctx.loadHistory(); // 文件历史仅用于保存（追加本次输入）
  const history = [];

  // Build prompt with abbreviated working directory (like Claude Code).
  // Prompt mode reflects the last turn type: 'command' keeps the cyan '>' glyph;
  // 'ai' conversation mode switches to a magenta '*'. AI conversation is always-on
  // and routed per line, so we track the most recent turn type and re-render the
  // glyph on the next prompt accordingly.
  let _promptMode = 'command';
  /**
   * @closuredeps {Object} c - chalk instance (startRepl-scoped); path shortening itself is pure (displayFormatters)
   */
  function buildCwdPrompt() {
    // ~-collapse + intermediate-dir shortening are pure (displayFormatters);
    // this wrapper only applies the closure-bound chalk styling.
    const display = ctx.shortenPromptPath(ctx.formatShortCwd());
    const glyph = _promptMode === 'ai' ? c.bold.magenta('*') : c.bold.cyan('>');
    return `${c.dim(display)} ${glyph} `;
  }
  const _plainTerminalUi = _caps.ansi === false || _caps.interactive === false;

  // ── /compact 编排器进度显示（compactOrchestrator 注入用）──────────────
  // 与对话轮内自动压缩的 spinner 视觉同源（replSession 'compacting' 分支同款）：
  // DynamicSpinner + compactionDisplay.buildCompactionLine 单一真源。
  function _makeCompactSpinner() {
    const renderer = require('./aiRenderer');
    const spinner = new renderer.DynamicSpinner();
    if (_plainTerminalUi) {
      spinner.start = () => {};
      spinner.stop = () => {};
    }
    return spinner;
  }

  // DynamicSpinner 无 update 方法——沿用 chat 路径的 stop/start 重绘模式更新进度行。
  function _compactPhaseRenderer(spinner) {
    const disp = require('./compactionDisplay');
    return evt => {
      spinner.stop();
      spinner.start(c.magenta(`✻ `) + disp.buildCompactionLine(evt, {
        now: Date.now
      }));
    };
  }
  const rl = ctx.readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: buildCwdPrompt(),
    historySize: ctx.MAX_HISTORY,
    // Lower ESC ambiguity wait to improve perceived input responsiveness.
    escapeCodeTimeout: ctx.resolveEscapeCodeTimeout(process.env),
    completer: line => {
      const completions = getCompletions(line);
      return [completions.length > 0 ? completions : [], line];
    }
  });

  // ── Unhandled rejection safety net ──
  // 收敛变更（v2）：crashRecovery.install 已经在 bin/khy.js 顶层注册过
  // process.on('unhandledRejection') 并走 reportKhyError 渲染面板；
  // 这里不再重复打 `console.error('Unhandled async error: ...')`，避免
  // 同一个 promise rejection 被打印两次（一次 [CrashRecovery] banner +
  // 一次 ❌ Unhandled async error）。
  //
  // REPL 仍有自己的职责：**恢复会话状态**——把 _busy 重置、把 FSM 拉回
  // idle、重新拉 prompt。打印交由 crashRecovery + reportKhyError 负责。
  process.on('unhandledRejection', _reason => {
    try {
      _busy = false;
      if (_replFsm) {
        _replFsm.fire('reset', {
          reason: 'unhandled_rejection'
        });
      }
      rl.prompt();
    } catch {
      /* ignore — we're already in an error path */
    }
  });

  // ── TUI Phase 1: side-channel state bridge (best-effort, never affects legacy REPL) ──
  let _tuiCtrl = null;
  try {
    const {
      createReplController
    } = require('./tui/adapters/replController');
    _tuiCtrl = createReplController({
      stdout: process.stdout
    });
  } catch {
    /* TUI controller is optional — legacy REPL continues unaffected */
  }

  // ── 自维护顾问 · 外部编辑器监视器(§3,经典 REPL 路径)──────────────────
  // 会话 cwd 位于某 khy monorepo 内时,监视 khy 源码被外部编辑器直改,闲时主动向人
  // (清行 console.log)与 AI(下一轮 btw 注记)反馈。非 khy / 门控关 → no-op。模块级
  // 单例(_started 幂等),与 ink TUI 路径互斥,双启也只有一个真正运行。fail-open。
  let _selfEditWatcher = null;
  try {
    const _seaSvc = require('../../../core/runtime/node/backend/src/services/selfEditAdvisoryService');
    _selfEditWatcher = require('../../../core/runtime/node/backend/src/services/selfEditWatcher');
    const _seRoot = _seaSvc.detectKhyRepoRoot(process.env.KHYQUANT_CWD || process.cwd());
    if (_seRoot) {
      _selfEditWatcher.start({
        root: _seRoot,
        onAdvisory: adv => {
          if (!adv) {
            return;
          }
          // 人面:清输入框 → 打印 → 重画提示。
          try {
            if (adv.humanLine) {
              if (!_busy) {
                ctx.leaveInputPromptFrame();
              }
              console.log('\n' + adv.humanLine);
              if (!_busy) {
                rl.prompt();
              }
            }
          } catch {
            /* best-effort */
          }
          // AI 下一轮:btw 注记。
          try {
            if (adv.aiNote) {
              require('../../../core/runtime/node/backend/src/services/conversation/index').btwNoteQueue.enqueue(adv.aiNote);
            }
          } catch {
            /* best-effort */
          }
        }
      });
    }
  } catch {
    /* watcher is best-effort; never disturbs the REPL */
  }

  // readline history 只含当前 session 输入（不预填充文件历史）

  // Bottom HUD live bar mode:
  // - while user is typing: disabled (prevents input overlap)
  // - while command/AI is running: enabled
  let _liveHudEnabled = true;
  let _liveHudActive = false;
  try {
    const raw = String(process.env.KHY_LIVE_STATUS_BAR || 'true').trim().toLowerCase();
    _liveHudEnabled = !['0', 'false', 'off', 'no'].includes(raw);
  } catch {
    /* best effort */
  }
  function _setLiveHudTypingMode() {
    if (!_liveHudEnabled || !_liveHudActive) {
      return;
    }
    try {
      const hud = require('./hudRenderer');
      hud.stopLiveStatusBar();
      _liveHudActive = false;
    } catch {
      /* non-critical */
    }
  }
  function _setLiveHudWorkingMode() {
    if (!_liveHudEnabled || _liveHudActive) {
      return;
    }
    try {
      const hud = require('./hudRenderer');
      hud.startLiveStatusBar();
      _liveHudActive = true;
    } catch {
      /* non-critical */
    }
  }

  // Start in typing mode to avoid covering prompt text.
  _setLiveHudTypingMode();

  // Bridge account-email events from kiroAdapter to HUD status bar.
  const _handleAccountEmail = email => {
    try {
      require('./hudRenderer').updateAccountEmail(email);
    } catch {
      /* non-critical */
    }
  };
  process.on('khy:adapter:account-email', _handleAccountEmail);

  // ── Intercept _ttyWrite to suppress echo during bracketed paste ──
  // Node.js readline echoes every character via _ttyWrite.  We must intercept
  // this to prevent pasted text from flooding the terminal.  The bracketed
  // paste markers (\e[200~ … \e[201~) arrive inside the raw data but readline
  // would blindly echo every byte before our `line` handler can act.

  // ── Inline slash picker state ──
  const _lowLatencyInputOpt = String(process.env.KHY_LOW_LATENCY_INPUT || '').toLowerCase();
  const _lowLatencyInputEnabled = ['1', 'true', 'yes', 'on'].includes(_lowLatencyInputOpt);
  // Plain / recorded terminals are much more sensitive to machine-speed input.
  // Keep line batching enabled there, but disable aggressive byte-level paste
  // heuristics so Enter still commits normal scripted input.
  const _aggressivePasteDetectionEnabled = !_lowLatencyInputEnabled && !_plainTerminalUi;
  let _slashPickerActive = false;
  let _slashFilter = '';
  let _slashMatches = [];
  let _slashSelectedIdx = 0;
  let _slashRenderedLines = 0;
  const SLASH_PICKER_MAX = 12;
  let _slashCommandsCache = null;
  let _slashRenderPending = false; // Render throttle flag

  // ── Inline @ file picker state ──
  let _atPickerActive = false;
  let _atFilter = ''; // characters typed after '@'
  let _atMatches = []; // filtered file/dir entries
  let _atSelectedIdx = 0;
  let _atRenderedLines = 0;
  let _atCurrentDir = ''; // absolute path of directory being browsed
  let _atAnchorCol = 0; // cursor position in rl.line where '@' was typed
  // References alias the picker has descended into ('' when browsing cwd).
  // Kept so dir/file picks render `@alias/…` instead of a `../..` relative
  // path when the reference root lies outside cwd.
  let _atRefAlias = '';
  let _atRefRoot = ''; // absolute root of the descended reference
  const AT_PICKER_MAX = 14;
  let _atRenderPending = false;

  /**
   * Merge user skill / CC custom slash commands into the base command list.
   * @closuredeps none - self-contained (require-only); safe extraction candidate
   */
  function _mergeUserSkillCommands(baseCmds) {
    // 用户自建技能每次现扫并入(不缓存到进程生命周期),使刚创建的技能无需重启即出现在 `/` 菜单。
    // Claude Code 自定义斜杠命令(~/.claude/commands)同样现扫并入,复用第三方命令包。
    // 既有命令优先:同名 cmd 一律以 baseCmds 为准,技能/CC 命令仅补位。
    //
    // 性能:发现(listUserSkillCommands/listCcCommands)是同步磁盘 IO + JSON.parse,过去每次按键
    // (每次斜杠菜单刷新)都跑一遍;且合并每次产生新数组身份,击穿下游 slashRankIndexMemo 的 WeakMap。
    // → 经 mergedSlashCommandsCache 加短墙钟 TTL 缓存:亚秒突发按键复用同一合并引用(免 IO,恢复投影
    // 记忆命中),TTL 过后重扫(新建技能仍 ~1s 内出现)。门控关 → 每次现扫合并(逐字节回退今日行为)。
    const _discover = () => {
      let userSkills = [];
      try {
        userSkills = require('./repl/userSkillCommands').listUserSkillCommands();
      } catch {
        /* 发现失败不影响既有命令 */
      }
      let ccCommands = [];
      try {
        ccCommands = require('./repl/ccUserCommands').listCcCommands();
      } catch {
        /* 发现失败不影响既有命令 */
      }
      return {
        userSkills,
        ccCommands
      };
    };
    try {
      return require('./repl/mergedSlashCommandsCache').getMergedCommands(baseCmds, _discover);
    } catch {
      // 叶子加载失败 → 内联现算(与历史逐字节一致)。
      const {
        userSkills,
        ccCommands
      } = _discover();
      if (!userSkills.length && !ccCommands.length) {
        return baseCmds;
      }
      const existing = new Set(baseCmds.map(sc => sc && sc.cmd));
      const merged = baseCmds.slice();
      for (const us of userSkills) {
        if (us && us.cmd && !existing.has(us.cmd)) {
          merged.push(us);
          existing.add(us.cmd);
        }
      }
      for (const cc of ccCommands) {
        if (cc && cc.cmd && !existing.has(cc.cmd)) {
          merged.push(cc);
          existing.add(cc.cmd);
        }
      }
      return merged;
    }
  }
  function _getSlashCommands() {
    // 内置/路由命令稳定 → 缓存到 _slashCommandsCache;用户技能每次现扫合并(见 _merge…)。
    if (_slashCommandsCache) {
      return _mergeUserSkillCommands(_slashCommandsCache);
    }
    let cmds = [];
    try {
      const cmdReg = require('./commandRegistry');
      cmds = cmdReg.toSlashCommands();
    } catch {
      try {
        const {
          SLASH_COMMANDS
        } = ctx.router();
        cmds = SLASH_COMMANDS || [];
      } catch {
        /* ignore */
      }
    }
    // commandRegistry 之外的额外菜单命令(/study /hud …)现由 slashExtraCommands 单一真源供给,
    // 与 Ink TUI 菜单(tui/hooks/useCompletions)共用同一份列表——改一处两入口同步,不再两处维护。
    // 合并语义(既有 cmd 优先、按序补位)与历史内联 extras 逐字节一致;叶子加载失败则不追加(fail-soft)。
    try {
      cmds = require('./slashExtraCommands').mergeExtraCommands(cmds);
    } catch {
      /* 叶子不可用 → 保留 registry/router 命令,不因额外命令列表拖垮菜单 */
    }
    // 内置/路由/extras 稳定 → 缓存;用户技能经 _mergeUserSkillCommands 每次现扫并入。
    _slashCommandsCache = cmds;
    return _mergeUserSkillCommands(cmds);
  }
  function _filterSlashCommands(filter) {
    // 纯排序内核已抽到 repl/slashCommandFilter，便于独立单测（REQ-2026-002 拆 repl.js）。
    return ctx.rankSlashCommands(_getSlashCommands(), filter);
  }
  function _clearSlashPicker() {
    if (_slashRenderedLines <= 0 || !process.stdout.isTTY) {
      return;
    }
    const promptLen = ctx.fmt().stripAnsi(rl._prompt || '> ').length;
    const col = promptLen + ctx.fmt().displayWidth(rl.line || '');
    // Single ANSI write: down 1, col 1, clear below, up 1, restore col
    process.stdout.write(`\x1b[B\x1b[1G\x1b[J\x1b[A\x1b[${col + 1}G`);
    _slashRenderedLines = 0;
  }
  function _renderSlashPicker() {
    if (!process.stdout.isTTY) {
      return;
    }
    // Debounce: collapse rapid successive calls into one paint on next tick
    if (_slashRenderPending) {
      return;
    }
    _slashRenderPending = true;
    setImmediate(() => {
      _slashRenderPending = false;
      // Guard: ESC may have been pressed during debounce — don't render residual menu
      if (_slashPickerActive) {
        _renderSlashPickerNow();
      }
    });
  }
  function _renderSlashPickerNow() {
    if (!process.stdout.isTTY || !_slashPickerActive) {
      return;
    }
    _slashMatches = _filterSlashCommands(_slashFilter);
    if (_slashMatches.length === 0) {
      _clearSlashPicker();
      return;
    }
    const totalMatches = _slashMatches.length;
    if (_slashSelectedIdx >= totalMatches) {
      _slashSelectedIdx = totalMatches - 1;
    }
    if (_slashSelectedIdx < 0) {
      _slashSelectedIdx = 0;
    }

    // Keep selected option visible: render a moving window instead of always the first N items.
    const maxVisible = Math.max(4, SLASH_PICKER_MAX);
    const halfWindow = Math.floor(maxVisible / 2);
    let windowStart = 0;
    if (totalMatches > maxVisible) {
      windowStart = _slashSelectedIdx - halfWindow;
      const maxStart = totalMatches - maxVisible;
      if (windowStart < 0) {
        windowStart = 0;
      }
      if (windowStart > maxStart) {
        windowStart = maxStart;
      }
    }
    const windowEnd = Math.min(totalMatches, windowStart + maxVisible);
    const visible = _slashMatches.slice(windowStart, windowEnd);
    const cols = ctx.fmt().getTerminalColumns();

    // Build picker lines with enhanced display
    const lines = [];
    const filterLower = (_slashFilter || '').toLowerCase().slice(1); // strip leading '/'
    for (let i = 0; i < visible.length; i++) {
      const sc = visible[i];
      // Highlight matching characters in command name
      let cmdDisplay = sc.cmd;
      if (filterLower) {
        const cmdLower = sc.cmd.toLowerCase();
        const matchIdx = cmdLower.indexOf(filterLower, 1); // skip '/'
        if (matchIdx > 0) {
          cmdDisplay = sc.cmd.slice(0, matchIdx) + `\x1b[1m${sc.cmd.slice(matchIdx, matchIdx + filterLower.length)}\x1b[22m` + sc.cmd.slice(matchIdx + filterLower.length);
        }
      }
      const label = sc.label ? `\x1b[36m${sc.label}\x1b[39m` : '';
      const desc = sc.desc || '';
      const cmdPad = sc.cmd.length < 16 ? ' '.repeat(16 - sc.cmd.length) : ' ';
      const labelPart = label ? ` ${label}` : '';
      const row = `  ${cmdDisplay}${cmdPad}${desc}${labelPart}`;
      const trimmedRow = row.length > cols + 20 ? row.slice(0, cols + 20) : row; // allow ANSI overhead
      const absoluteIdx = windowStart + i;
      if (absoluteIdx === _slashSelectedIdx) {
        lines.push(`\x1b[7m${trimmedRow}\x1b[27m`);
      } else {
        lines.push(`\x1b[2m${trimmedRow}\x1b[22m`);
      }
    }
    const currentPage = Math.floor(_slashSelectedIdx / maxVisible) + 1;
    const totalPages = Math.ceil(totalMatches / maxVisible);
    const pageInfo = totalPages > 1 ? ` · Page ${currentPage}/${totalPages}` : '';
    const positionText = totalMatches > maxVisible ? `  ${_slashSelectedIdx + 1}/${totalMatches}${pageInfo}` : `  ${_slashSelectedIdx + 1}/${totalMatches}`;
    lines.push(`\x1b[2m${positionText} · ↑/↓ move · PgUp/PgDn page · Enter select · Esc 取消\x1b[22m`);

    // Single write: move down, clear, content, move back up, restore col
    const promptLen = ctx.fmt().stripAnsi(rl._prompt || '> ').length;
    const col = promptLen + ctx.fmt().displayWidth(rl.line || '');
    const content = lines.join('\n');
    const up = lines.length;
    // \x1b[B = cursor down 1, \x1b[G = cursor to col 1, \x1b[J = clear below
    // After content: \x1b[{up}A = cursor up N, \x1b[{col+1}G = cursor to col
    process.stdout.write(`\x1b[B\x1b[1G\x1b[J${content}\x1b[${up}A\x1b[${col + 1}G`);
    _slashRenderedLines = lines.length;
  }
  function _acceptSlashPick() {
    const match = _slashMatches[_slashSelectedIdx];
    _clearSlashPicker();
    _slashPickerActive = false;
    if (!match) {
      return;
    }
    if (process.stdout.isTTY) {
      ctx.readline.clearLine(process.stdout, 0);
      ctx.readline.cursorTo(process.stdout, 0);
    }
    rl.line = '';
    rl.cursor = 0;
    // Suppress readline echo of the internal line prefix
    const savedOutput = rl.output;
    try {
      rl.output = null;
      rl.emit('line', `${ctx.INTERNAL_LINE_PREFIX}${match.cmd}`);
    } finally {
      rl.output = savedOutput;
    }
  }
  function _cancelSlashPicker() {
    _slashRenderPending = false; // Prevent any pending debounced render from firing
    _clearSlashPicker();
    _slashPickerActive = false;
    if (process.stdout.isTTY) {
      ctx.readline.clearLine(process.stdout, 0);
      ctx.readline.cursorTo(process.stdout, 0);
    }
    rl.line = '';
    rl.cursor = 0;
    // Esc / backspace-to-empty discards the typed slash input — observable cancel.
    if (_replFsm) {
      _replFsm.fire('input_start');
      _replFsm.fire('cancel_input', {
        reason: 'slash_picker_cancel'
      });
    }
    rl.prompt();
  }

  // ── Inline @ file picker functions ──

  function _listAtEntries(dir, filter) {
    // 纯列举内核已抽到 repl/atPicker（并修复 _DIR_SKIP 未定义的潜伏 bug，REQ-2026-002）。
    //
    // 流畅性(keystroke):`@` 后每键都到这里。历史实现每键 readdirSync + 全量排序 + 映射;同一目录内
    // 连续键入 filter 时这些全不变,只有子串收窄。→ 两级缓存去掉每键 IO+排序:
    //   1. completionDirCache.readdirCached 按目录短 TTL 记忆 readdirSync(与 TUI @-mention 共享同一缓存);
    //   2. atProjectionCache.getProjection 按目录短 TTL 记忆「排序好的基础投影」;
    //   3. applyAtFilter 每键只做廉价子串收窄。
    // 任一叶子加载/执行失败 → 回退纯内核 _listAtEntriesPure(逐字节等价历史)。
    try {
      const _abs = dir;
      const _readdirCache = require('./tui/completionDirCache');
      const _projCache = require('./repl/atProjectionCache');
      const projection = _projCache.getProjection(_abs, () => ctx._buildAtProjection(_abs, d => _readdirCache.readdirCached(d, ctx._atDefaultReaddir)));
      return ctx._applyAtFilter(projection, filter);
    } catch {
      return ctx._listAtEntriesPure(dir, filter);
    }
  }
  function _clearAtPicker() {
    if (_atRenderedLines <= 0 || !process.stdout.isTTY) {
      return;
    }
    const promptLen = ctx.fmt().stripAnsi(rl._prompt || '> ').length;
    const col = promptLen + ctx.fmt().displayWidth(rl.line || '');
    process.stdout.write(`\x1b[B\x1b[1G\x1b[J\x1b[A\x1b[${col + 1}G`);
    _atRenderedLines = 0;
  }
  function _renderAtPicker() {
    if (!process.stdout.isTTY) {
      return;
    }
    if (_atRenderPending) {
      return;
    }
    _atRenderPending = true;
    setImmediate(() => {
      _atRenderPending = false;
      _renderAtPickerNow();
    });
  }
  function _renderAtPickerNow() {
    if (!process.stdout.isTTY) {
      return;
    }
    _atMatches = _listAtEntries(_atCurrentDir, _atFilter);
    // References aliases (opencode-aligned): while the picker still sits at the
    // cwd root (no descent yet), merge configured reference aliases into the
    // candidate list so `@docs/…` can be completed. Selection sets the picker
    // root to the reference directory (see _acceptAtPick). Fail-soft: service
    // unavailable → plain cwd-only list (historical behavior).
    if (_atCurrentDir === (process.env.KHYQUANT_CWD || process.cwd())) {
      try {
        const {
          listRefEntries
        } = require('../../../core/runtime/node/backend/src/services/referencesService');
        const refs = listRefEntries(_atCurrentDir);
        if (refs.length > 0) {
          const f = _atFilter ? _atFilter.toLowerCase() : '';
          for (const r of refs) {
            if (f && !r.name.toLowerCase().includes(f)) {
              continue;
            }
            _atMatches.push({
              name: r.name,
              display: r.display,
              isDir: true,
              isRef: true,
              desc: r.desc || ''
            });
          }
        }
      } catch {
        /* referencesService unavailable → cwd-only */
      }
    }
    if (_atMatches.length === 0) {
      _clearAtPicker();
      return;
    }
    if (_atSelectedIdx >= _atMatches.length) {
      _atSelectedIdx = _atMatches.length - 1;
    }
    if (_atSelectedIdx < 0) {
      _atSelectedIdx = 0;
    }
    const visible = _atMatches.slice(0, AT_PICKER_MAX);
    const cols = ctx.fmt().getTerminalColumns();
    const lines = [];
    for (let i = 0; i < visible.length; i++) {
      const entry = visible[i];
      const row = `  + ${entry.display}`;
      const trimmedRow = row.length > cols - 1 ? row.slice(0, cols - 1) : row;
      if (i === _atSelectedIdx) {
        lines.push(`\x1b[7m${trimmedRow}\x1b[27m`);
      } else {
        lines.push(`\x1b[2m${trimmedRow}\x1b[22m`);
      }
    }
    if (_atMatches.length > AT_PICKER_MAX) {
      lines.push(`\x1b[2m  ... ${_atMatches.length - AT_PICKER_MAX} more\x1b[22m`);
    }
    const promptLen = ctx.fmt().stripAnsi(rl._prompt || '> ').length;
    const col = promptLen + ctx.fmt().displayWidth(rl.line || '');
    const content = lines.join('\n');
    const up = lines.length;
    process.stdout.write(`\x1b[B\x1b[1G\x1b[J${content}\x1b[${up}A\x1b[${col + 1}G`);
    _atRenderedLines = lines.length;
  }
  function _acceptAtPick() {
    const match = _atMatches[_atSelectedIdx];
    _clearAtPicker();
    if (!match) {
      _atPickerActive = false;
      return;
    }
    const cwd = process.env.KHYQUANT_CWD || process.cwd();
    if (match.isRef) {
      // Reference alias selected → set the picker root to the reference dir and
      // render `@alias/` as the anchored prefix so further typing drills inside
      // the reference tree (opencode-aligned). Fail-soft: unknown alias → cancel.
      let refAbs = null;
      try {
        refAbs = require('../../../core/runtime/node/backend/src/services/referencesService').resolveMentionAbs(match.name, cwd);
      } catch {
        refAbs = null;
      }
      if (!refAbs) {
        _atPickerActive = false;
        return;
      }
      _atCurrentDir = refAbs;
      _atRefAlias = match.name;
      _atRefRoot = refAbs;
      _atFilter = '';
      _atSelectedIdx = 0;
      const before = (rl.line || '').slice(0, _atAnchorCol);
      const after = (rl.line || '').slice(rl.cursor);
      const newLine = before + '@' + match.name + '/' + after;
      if (process.stdout.isTTY) {
        ctx.readline.clearLine(process.stdout, 0);
        ctx.readline.cursorTo(process.stdout, 0);
      }
      rl.line = newLine;
      rl.cursor = before.length + 1 + match.name.length + 1;
      rl._refreshLine();
      _renderAtPicker();
      return;
    }
    if (match.isDir) {
      // Descend into directory
      _atCurrentDir = ctx.path.join(_atCurrentDir, match.name);
      _atFilter = '';
      _atSelectedIdx = 0;
      // Render path as `@alias/…` when inside a reference root (keeps the
      // mention resolvable by referencesService.resolveMentionAbs even when the
      // reference root lies outside cwd); otherwise keep the historical
      // cwd-relative form.
      let relPath;
      if (_atRefAlias && _atRefRoot) {
        relPath = _atRefAlias + '/' + ctx.path.relative(_atRefRoot, _atCurrentDir).replace(/\\/g, '/') + '/';
      } else {
        relPath = ctx.path.relative(cwd, _atCurrentDir).replace(/\\/g, '/') + '/';
      }
      const before = (rl.line || '').slice(0, _atAnchorCol);
      const after = (rl.line || '').slice(rl.cursor);
      const newLine = before + '@' + relPath + after;
      if (process.stdout.isTTY) {
        ctx.readline.clearLine(process.stdout, 0);
        ctx.readline.cursorTo(process.stdout, 0);
      }
      rl.line = newLine;
      rl.cursor = before.length + 1 + relPath.length;
      rl._refreshLine();
      _renderAtPicker();
      return;
    }

    // File selected
    _atPickerActive = false;
    let relDir, relPath;
    if (_atRefAlias && _atRefRoot) {
      relDir = ctx.path.relative(_atRefRoot, _atCurrentDir).replace(/\\/g, '/');
      relPath = `${_atRefAlias}/${relDir ? relDir + '/' : ''}${match.name}`;
    } else {
      relDir = ctx.path.relative(cwd, _atCurrentDir).replace(/\\/g, '/');
      relPath = relDir ? `${relDir}/${match.name}` : match.name;
    }
    const before = (rl.line || '').slice(0, _atAnchorCol);
    const after = (rl.line || '').slice(rl.cursor);
    const newLine = before + '@' + relPath + ' ' + after;
    if (process.stdout.isTTY) {
      ctx.readline.clearLine(process.stdout, 0);
      ctx.readline.cursorTo(process.stdout, 0);
    }
    rl.line = newLine;
    rl.cursor = before.length + 1 + relPath.length + 1;
    rl._refreshLine();
  }
  function _cancelAtPicker() {
    _clearAtPicker();
    _atPickerActive = false;
    _atRefAlias = '';
    _atRefRoot = '';
  }

  // ── Claude Code style: raw stdin paste detection state ──
  // These must be in the outer function scope so _clearTransientInputState
  // and _flushRawPaste can access them.
  const RAW_PASTE_THRESHOLD = 40; // chars — shorter than Claude's 800 for CJK/tables
  let _rawPasteActive = false;
  let _rawPasteBuf = [];
  let _rawPasteTimer = null;
  return {
    __replReturn: false,
    state: {
      printError: printError,
      printErrorPanel: printErrorPanel,
      printSuccess: printSuccess,
      printInfo: printInfo,
      printWarn: printWarn,
      ICON_BOT: ICON_BOT,
      MASCOT_MINI: MASCOT_MINI,
      getRandomFarewell: getRandomFarewell,
      c: c,
      parseInput: parseInput,
      route: route,
      compactGatewayStatusText: compactGatewayStatusText,
      DOT_PENDING: DOT_PENDING,
      TREE_LAST: TREE_LAST,
      printResumeRecoveryHints: printResumeRecoveryHints,
      printInterruptedTaskHint: printInterruptedTaskHint,
      resetStartupHeaderRendered: resetStartupHeaderRendered,
      renderStartupHeader: renderStartupHeader,
      _busy: _busy,
      _replFsm: _replFsm,
      _busyStreaming: _busyStreaming,
      _tstatus: _tstatus,
      _deferredStatuses: _deferredStatuses,
      _flushDeferredStatuses: _flushDeferredStatuses,
      _planMode: _planMode,
      _fastMode: _fastMode,
      _fastThisTurn: _fastThisTurn,
      _localMode: _localMode,
      _toggleLocalMode: _toggleLocalMode,
      _bicClassifiers: _bicClassifiers,
      _parseFastCommand: _parseFastCommand,
      _handleAutoSelectionNotice: _handleAutoSelectionNotice,
      _lastCheckpointAt: _lastCheckpointAt,
      _sessionStart: _sessionStart,
      _ctrlCCount: _ctrlCCount,
      _ctrlCTimer: _ctrlCTimer,
      _busyInterruptState: _busyInterruptState,
      _lastTipShown: _lastTipShown,
      _recentCommands: _recentCommands,
      PATTERN_WINDOW: PATTERN_WINDOW,
      _startupTimers: _startupTimers,
      history: history,
      _promptMode: _promptMode,
      buildCwdPrompt: buildCwdPrompt,
      _plainTerminalUi: _plainTerminalUi,
      _makeCompactSpinner: _makeCompactSpinner,
      _compactPhaseRenderer: _compactPhaseRenderer,
      rl: rl,
      _tuiCtrl: _tuiCtrl,
      _selfEditWatcher: _selfEditWatcher,
      _setLiveHudTypingMode: _setLiveHudTypingMode,
      _setLiveHudWorkingMode: _setLiveHudWorkingMode,
      _handleAccountEmail: _handleAccountEmail,
      _lowLatencyInputEnabled: _lowLatencyInputEnabled,
      _aggressivePasteDetectionEnabled: _aggressivePasteDetectionEnabled,
      _slashPickerActive: _slashPickerActive,
      _slashFilter: _slashFilter,
      _slashMatches: _slashMatches,
      _slashSelectedIdx: _slashSelectedIdx,
      _slashRenderedLines: _slashRenderedLines,
      SLASH_PICKER_MAX: SLASH_PICKER_MAX,
      _atPickerActive: _atPickerActive,
      _atFilter: _atFilter,
      _atMatches: _atMatches,
      _atSelectedIdx: _atSelectedIdx,
      _atRenderedLines: _atRenderedLines,
      _atCurrentDir: _atCurrentDir,
      _atAnchorCol: _atAnchorCol,
      _atRefAlias: _atRefAlias,
      _atRefRoot: _atRefRoot,
      _getSlashCommands: _getSlashCommands,
      _clearSlashPicker: _clearSlashPicker,
      _renderSlashPicker: _renderSlashPicker,
      _acceptSlashPick: _acceptSlashPick,
      _cancelSlashPicker: _cancelSlashPicker,
      _clearAtPicker: _clearAtPicker,
      _renderAtPicker: _renderAtPicker,
      _acceptAtPick: _acceptAtPick,
      _cancelAtPicker: _cancelAtPicker,
      RAW_PASTE_THRESHOLD: RAW_PASTE_THRESHOLD,
      _rawPasteActive: _rawPasteActive,
      _rawPasteBuf: _rawPasteBuf,
      _rawPasteTimer: _rawPasteTimer
    }
  };
}

module.exports = { bootstrapRepl };
