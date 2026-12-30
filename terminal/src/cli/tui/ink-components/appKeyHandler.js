'use strict';

const ShellView = require('./ShellView');
const { PERMISSION_MODES } = require('./appHostHelpers');

const DOUBLE_PRESS_MS = 1000;
let _sgrHold = null;
try {
  _sgrHold = require('../sgrHold');
} catch {
  _sgrHold = null;
}

function createAppKeyHandler(getContext) {
  let handler;
  return function dispatchAppKeyHandler(input, key) {
    // App installs this handler before later render-scoped bindings initialize.
    if (!handler) {
      const {
    _arrowRouting,
    _chatChords,
    _completionPerPageRef,
    _f2NextSelection,
    _f2StaleCleanup,
    _keyDispatch,
    _mouse,
    _navClaimRef,
    _overlayOwnsLive,
    _resRows,
    _revSearch,
    _scrollActions,
    _sgrHoldRef,
    _startupAnchor,
    _transcriptOn,
    _transcriptView,
    _viewportHeightRef,
    _viewportScreenTopRef,
    _viewportTopChromeRef,
    _viewportTotalLinesRef,
    acceptCompletionItem,
    applyCompletion,
    applyPermissionMode,
    attachClipboardImage,
    busy,
    committedExpansion,
    completion,
    computeCompletions,
    ctrlCAt,
    ctrlCBusyEsc,
    ctrlDAt,
    dismissedFor,
    escAt,
    exit,
    exitNativePassthrough,
    footer,
    formFlow,
    gatewayCollapsed,
    handleFlag,
    handlePlanCommand,
    imeCommitGuard,
    inkRuntime,
    interruptHint,
    khyosOpen,
    messageCenterComposer,
    messageCenterOpen,
    messageCenterProviderRef,
    messageCenterScroll,
    messageCenterSearch,
    messageCenterSearching,
    messageCenterSnapshot,
    messageCenterView,
    modelPicker,
    mouseDispatcherRef,
    navOn,
    openModelPicker,
    openParamPanel,
    openRewindPicker,
    paramPanel,
    pendingImageAttachments,
    pendingImages,
    planPhase,
    previewLayoutActiveRef,
    query,
    queueHintUsesRef,
    recentModels,
    resolveModelPicker,
    revSearch,
    rewindControl,
    rewindPicker,
    rollbackPicker,
    selectedIndex,
    selectedTool,
    setCommittedExpansion,
    setDismissedFor,
    setExpanded,
    setGatewayCollapsed,
    setHint,
    setMainViewportScroll,
    setMessageCenterComposer,
    setMessageCenterOpen,
    setMessageCenterScroll,
    setMessageCenterSearch,
    setMessageCenterSearching,
    setMessageCenterStatus,
    setMessageCenterView,
    setPendingImages,
    setPermissionMode,
    setPreviewSidebarScroll,
    setPreviewViewportScroll,
    setRecentModels,
    setRevSearch,
    setSelectedIndex,
    setSelectedTool,
    setShellScroll,
    setShellViewOpen,
    setShowHelp,
    setTasksHidden,
    setTopologyView,
    setTranscriptOpen,
    setTranscriptScroll,
    shellViewOpen,
    showHelp,
    showHint,
    sidebarLayout,
    sidebarNav,
    textInput,
    toggleDictation,
    topologyView,
    transcriptOpen,
    value,
    vimEnabled,
  } = getContext();

      handler = function khyKeyHandler(input, key) {
      // 0) SGR 重组：不完整前缀先拼装（必须在鼠标分发之前，否则碎片会掉进文本编辑）
      {
        const _hold = _sgrHoldRef.current;
        let _in = input;
        if (_hold.buf) {
          _in = _hold.buf + _in;
          _hold.buf = '';
          if (_hold.timer) {
            clearTimeout(_hold.timer);
            _hold.timer = null;
          }
        }
        if (_sgrHold.isPartialSgr(_in)) {
          _hold.buf = _in;
          _hold.timer = setTimeout(() => {
            _hold.timer = null;
            const _stuck = _hold.buf;
            _hold.buf = '';
            // 兜底放行：按旧行为当普通输入处理（绝不永久吞用户的键）。
            if (_stuck) _keyDispatch(_stuck, key || {});
          }, _sgrHold.HOLD_MS);
          return;
        }
        input = _in;
      }
      // 0) Mouse events own the top slot: dispatch clicks/hovers to <Box
      //    onClick/onMouseUp/…> buttons (e.g. the mic voice button) and consume
      //    the sequence so it can NEVER fall through to text editing as literal
      //    characters. Fail-soft: no root / bad tree → swallowed regardless.
      if (_mouse && mouseDispatcherRef.current && _mouse.isMouseSequence(input)) {
        try {
          const _inst = inkRuntime.getInkInstance();
          // 与 startupAnchor 完全同源的 rows 解析(stickyDim 三态 + fallback),避免
          // conpty 帧间 rows 瞬时 undefined 时映射错位(鼠标 SGR y 是物理终端行)。
          let _rows = null;
          try {
            _rows = sidebarLayout.stickyDim(process.stdout.rows, null, process.env);
          } catch {
            _rows = null;
          }
          if (typeof _rows !== 'number' || !Number.isFinite(_rows) || _rows <= 0) {
            _rows = sidebarLayout.fallbackRows(process.env);
          }
          const _anchorBottom = _startupAnchor
            ? _startupAnchor.anchorBottomEnabled(process.env)
            : false;
          // live 帧在终端里的首行。ink 先把 `<Static>` 写进屏幕、再在其下方反复重绘
          // live 帧,所以树内 y=0 **不在**屏幕第 0 行 —— 只有 ink 自己的账本
          // (fullStaticOutput / lastOutputHeight) 能给出这个数。取不到实例时
          // liveFrameTop 退化成 0 = 老行为,绝不抛。
          // anchorBottom 开启时首行由那套 CUP 贴底决定,继续走 screenOffset 的老分支;
          // 此时两个消费者都收到 NaN —— 它是「本帧无法确定」的哨兵,等价于不校正。
          let _liveTop = 0;
          try {
            _liveTop = _mouse.liveFrameTop({
              staticRows: _mouse.staticRowCount(_inst && _inst.fullStaticOutput),
              frameRows: Number(_inst && _inst.lastOutputHeight) || 0,
              rows: _rows,
            });
          } catch {
            _liveTop = 0;
          }
          const _screenTop = _anchorBottom ? Number.NaN : _liveTop;
          // 选区换算用的「视口首行的屏幕行」= 帧首行 + 帧内视口上方的 chrome。
          // 必须在 onInput 之前写:fireSelect 在同一批调用里同步读它。
          _viewportScreenTopRef.current = _anchorBottom
            ? Number.NaN
            : _liveTop + (Number(_viewportTopChromeRef.current) || 0);
          mouseDispatcherRef.current.onInput(input, {
            rootNode: (_inst && _inst.rootNode) || null,
            rows: _rows,
            anchorBottom: _anchorBottom,
            screenTop: _screenTop,
            // 布局缓存失效信号:每帧渲染后 lastOutput 变化 → 命中测试用新布局;
            // 渲染之间(移动事件风暴)复用同一份布局,避免整树 DFS 拖垮输入。
            cacheKey: (_inst && _inst.lastOutput) || '',
          });
          // KHY_TUI_DIAG=1 → stderr 打印每次鼠标事件的解析结果,便于真终端排查
          // 「图标可见但点不中」(坐标映射/命中测试)。
          if (String(process.env.KHY_TUI_DIAG || '').trim() === '1') {
            const _ev = _mouse.parseSgrMouse(input);
            const _root = (_inst && _inst.rootNode) || null;
            process.stderr.write(
              `[mouse] ${input} → col=${_ev && _ev.col} row=${_ev && _ev.row} ` +
                `rows=${_rows} anchorBottom=${_anchorBottom} root=${!!_root} ` +
                `liveTop=${_liveTop} topChrome=${_viewportTopChromeRef.current} ` +
                `screenTop=${_viewportScreenTopRef.current}\n`
            );
          }
        } catch {
          /* fail-soft */
        }
        return;
      }

      // 0a) Anything that is not a mouse sequence is a keystroke: the user is back
      //     at the prompt, so end any native passthrough now instead of waiting out
      //     the idle window. No-op unless we are actually in passthrough.
      exitNativePassthrough();

      // 0) Model picker overlay owns input while mounted (its own useInput drives
      //    navigation/selection); yield so there is no double-handling.
      if (modelPicker) {
        return;
      }
      // 0a2) Rewind picker overlay (Phase 2 double-ESC 回溯) owns input while mounted.
      if (rewindPicker) {
        return;
      }
      // 0a3) Rollback checkpoint picker (/rollback) likewise owns input while mounted.
      if (rollbackPicker) {
        return;
      }
      // 0b) FormFlow overlay (/login, /register, /passwd) likewise owns input.
      if (formFlow) {
        return;
      }
      // 0c) KHY OS kernel terminal overlay owns input (its own useInput sends
      //     keystrokes to the kernel serial port; Esc there closes the view).
      if (khyosOpen) {
        return;
      }
      // 0d) 会话拓扑只读面板(/topology view)挂载时:任意 Esc/Enter 关闭并归还输入。
      //     面板只读、不导航,故在此直接消费关闭键即可,其余键一律吞掉防穿透。
      if (topologyView) {
        if (key.escape || key.return) {
          setTopologyView(null);
        }
        return;
      }

      if (messageCenterOpen) {
        if (key.ctrl && input === 'x') {
          setMessageCenterOpen(false);
          return;
        }
        if (key.escape) {
          if (messageCenterSearching) setMessageCenterSearching(false);
          else if (messageCenterView !== 'sessions') {
            setMessageCenterView('sessions');
            setMessageCenterScroll(0);
          } else setMessageCenterOpen(false);
          return;
        }
        if (messageCenterView === 'thread') {
          if (key.return) {
            const text = messageCenterComposer.trim();
            if (text) {
              try {
                messageCenterProviderRef.current?.sendMessage(text);
                setMessageCenterComposer('');
                setMessageCenterStatus('');
              } catch (error) {
                setMessageCenterStatus(error.message || String(error));
              }
            }
            return;
          }
          if (key.backspace || key.delete) {
            setMessageCenterComposer((prev) => prev.slice(0, -1));
            return;
          }
          if (input && !key.ctrl) setMessageCenterComposer((prev) => prev + input);
          return;
        }
        if (key.upArrow || key.downArrow) {
          setMessageCenterScroll((prev) => Math.max(0, prev + (key.upArrow ? -1 : 1)));
          return;
        }
        if (input === '/') {
          setMessageCenterSearching(true);
          setMessageCenterSearch('');
          setMessageCenterScroll(0);
          return;
        }
        if (messageCenterSearching) {
          if (key.return) setMessageCenterSearching(false);
          else if (key.backspace || key.delete) setMessageCenterSearch((prev) => prev.slice(0, -1));
          else if (input && !key.ctrl) setMessageCenterSearch((prev) => prev + input);
          return;
        }
        if (input === 's') setMessageCenterView('sessions');
        else if (input === 'n') setMessageCenterView('notifications');
        else if (input === 'p') setMessageCenterView('preferences');
        else if (input === 'm') messageCenterProviderRef.current?.markAllRead();
        else if (key.return) {
          const sessions = require('../messageCenterViewModel').filterSessions(
            messageCenterSnapshot?.sessions || [],
            messageCenterSearch,
          );
          const selected = sessions[messageCenterScroll];
          if (selected) {
            messageCenterProviderRef.current?.openSession(selected.session_id);
            setMessageCenterView('thread');
          }
        }
        return;
      }

      // 0e) 参数面板(/gateway status、/color blue… 的参数调整)挂载期间自管按键:
      //     ↑↓ 选参数、←→ 调值、回车执行、Esc 返回。这里整段 yield,绝不双重处理。
      if (paramPanel) {
        return;
      }

      // 1) Permission prompt has top priority. Both QuestionPrompt and
      //    PermissionsPrompt own their own useInput (arrow-key navigation) and are
      //    mounted only while their request is pending, so we just yield here and
      //    let the overlay consume the key — no y/n/a handling in the parent.
      if (query.controlRequest) {
        return;
      }

      // 阶段四 (交互能力增强): board keyboard nav. GATED entirely on navOn — when
      // BOTH the scroll and focus flags are off (default) this whole block is
      // skipped and every existing key binding below runs byte-identically (zero
      // regression). When on: Alt+<focusKey> toggles board focus; while focused,
      // the arrows / Enter / Esc drive AND swallow navigation; when NOT focused the
      // arrows fall through to the existing handlers untouched (no return).
      // Guarded by !revSearch: reverse-incremental history search (Ctrl+R, the
      // branch below) owns ALL input while active, so an opt-in board-nav focus
      // must never swallow its ↑/↓/Enter/Esc — that would break the existing
      // Ctrl+R keyboard contract. navOn=false path stays byte-identical.
      if (navOn && !revSearch) {
        const _focusKey = sidebarLayout.focusKey(process.env);
        if (key.meta && !key.ctrl && input && input.toLowerCase() === _focusKey) {
          sidebarNav.onToggleFocus();
          return;
        }
        if (sidebarNav.focused) {
          if (key.leftArrow && selectedTool) {
            setSelectedTool(null);
            return;
          }
          if (key.upArrow) {
            sidebarNav.onUp();
            return;
          }
          if (key.downArrow) {
            sidebarNav.onDown();
            return;
          }
          if (key.return) {
            sidebarNav.onExpand();
            return;
          }
          if (key.escape) {
            setSelectedTool(null);
            sidebarNav.onEscape();
            return;
          }
        }
      }

      // Gateway status collapse toggle: Ctrl+G expands/collapses the latest
      // gateway status notice by mutating the message's _collapsed field (a new
      // object reference makes the <Static> child re-render). Guarded by
      // !revSearch: while reverse history search is active, Ctrl+G belongs to
      // the revSearch branch below (cancel search), so we must not steal it.
      if (key.ctrl && input === 'g' && !revSearch) {
        setGatewayCollapsed((c) => !c);
        const next = !gatewayCollapsed; // 切换后的目标状态
        query.setMessages((m) => {
          const msgs = [...m];
          for (let i = msgs.length - 1; i >= 0; i--) {
            const msg = msgs[i];
            if (
              msg.role === 'notice' &&
              msg.content &&
              typeof msg.content === 'object' &&
              msg.content.gateway === true
            ) {
              const updated = { ...msg, content: { ...msg.content, _collapsed: next } };
              msgs[i] = updated;
              break;
            }
          }
          return msgs;
        });
        return;
      }

      // When the prompt is empty, Backspace/Delete removes only the most recently
      // staged image. With text in the prompt these keys continue to edit text.
      if (pendingImages.length > 0 && value === '' && (key.backspace || key.delete)) {
        setPendingImages((list) => pendingImageAttachments.removeLastAttachment(list));
        showHint('已删除最后一张图片');
        return;
      }

      // 1a) Reverse-incremental history search (Ctrl+R) owns all input while
      //     active — mirrors the completion.active intercept. All decisions come
      //     from the pure leaf historyReverseSearch; this shell only maps keys to
      //     leaf calls and moves text into/out of the buffer.
      if (revSearch) {
        const hist = (textInput.getHistory && textInput.getHistory()) || [];
        // Esc / Ctrl+C / Ctrl+G → cancel, leave the input buffer untouched.
        if (key.escape || (key.ctrl && (input === 'c' || input === 'g'))) {
          setRevSearch(null);
          return;
        }
        // Ctrl+R again → advance to the next (older) match; no wrap.
        if (key.ctrl && input === 'r') {
          try {
            setRevSearch(_revSearch.nextMatch(hist, revSearch));
          } catch {
            setRevSearch(null);
          }
          return;
        }
        // Enter / Tab → accept the current match into the input buffer, close.
        // IME guard: the Enter an IME sends to confirm a composition (e.g.
        // typing a CJK query) must not be read as "accept match + close".
        if (key.return || key.tab) {
          if (key.return && imeCommitGuard.shouldSwallowBareEnter()) {
            return;
          }
          const chosen = revSearch.current || '';
          setRevSearch(null);
          if (chosen) {
            textInput.setText(chosen, chosen.length);
          }
          return;
        }
        // Arrow keys → CC behaviour: accept current into buffer, close, then let
        // the arrow move the cursor on the next tick (here we just accept + close).
        if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
          const chosen = revSearch.current || '';
          setRevSearch(null);
          if (chosen) {
            textInput.setText(chosen, chosen.length);
          }
          return;
        }
        // Backspace / Delete → trim one char off the query and re-search.
        if (key.backspace || key.delete) {
          const q = String(revSearch.query || '').slice(0, -1);
          try {
            setRevSearch(_revSearch.search(hist, q));
          } catch {
            setRevSearch(null);
          }
          return;
        }
        // Printable char (no ctrl/meta) → append to query and re-search.
        // Stamp the IME recency marker: a CJK query char is a fullwidth
        // insert, and the composition-confirm Enter that follows is checked
        // above (revSearch owns ALL input — nothing falls through to
        // useTextInput, so the stamp must live here).
        if (input && !key.ctrl && !key.meta) {
          imeCommitGuard.noteImeCommit(input);
          const q = String(revSearch.query || '') + input;
          try {
            setRevSearch(_revSearch.search(hist, q));
          } catch {
            setRevSearch(null);
          }
          return;
        }
        // Any other key while active → swallow so it can't leak to the buffer.
        return;
      }

      // 1b) Transcript 视图(CC 的 `Transcript` context)打开时拥有全部输入。
      //     位置在 Ctrl+C / Ctrl+D 的全局处理**之前**:CC 在这个 context 里把
      //     ctrl+c 绑成 transcript:exit、ctrl+d 绑成 scroll:halfPageDown,若排在
      //     全局之后就永远被「双击退出」抢走。键位表逐条照抄 CC:
      //       ctrl+u/d 半页 · ctrl+b/f 整页 · ctrl+p/n & j/k & ↑↓ 单行
      //       g/home 顶 · G/end 底 · space 整页下 · b 整页上
      //       ctrl+e 展开/折叠工具输出 · esc/q/ctrl+c/ctrl+o 关闭
      //     偏移算术全部走 scrollActions 叶子(唯一真源,已 clamp),这里只做键→动作名。
      if (transcriptOpen) {
        if (key.escape || input === 'q' || (key.ctrl && (input === 'c' || input === 'o'))) {
          setTranscriptOpen(false);
          setTranscriptScroll(0);
          return;
        }
        // CC transcript:toggleShowAll —— 复用全局 expanded,所以退出视图后 live 区与
        // committed 区也保持同一展开态(这正是 CC 的语义)。
        if (key.ctrl && input === 'e') {
          setExpanded((v) => {
            const next = !v;
            showHint(next ? '会话记录：已展开工具输出' : '会话记录：已折叠工具输出');
            return next;
          });
          return;
        }
        let _act = null;
        if (key.ctrl && input === 'u') {
          _act = 'halfPageUp';
        } else if (key.ctrl && input === 'd') {
          _act = 'halfPageDown';
        } else if (key.ctrl && input === 'b') {
          _act = 'fullPageUp';
        } else if (key.ctrl && input === 'f') {
          _act = 'fullPageDown';
        } else if ((key.ctrl && input === 'p') || key.upArrow || (!key.ctrl && input === 'k')) {
          _act = 'lineUp';
        } else if ((key.ctrl && input === 'n') || key.downArrow || (!key.ctrl && input === 'j')) {
          _act = 'lineDown';
        } else if (key.pageUp) {
          _act = 'fullPageUp';
        } else if (key.pageDown) {
          _act = 'fullPageDown';
        } else if (key.home) {
          _act = 'top';
        } else if (key.end) {
          _act = 'bottom';
        } else if (input === 'g' || (input === 'G' && !key.ctrl)) {
          // 小写 g 跳顶、大写 G(shift+g)跳底 —— less/vim 惯例,与 CC 一致。
          _act = input === 'g' ? 'top' : 'bottom';
        } else if (!key.ctrl && input === ' ') {
          _act = 'fullPageDown';
        } else if (!key.ctrl && input === 'b') {
          _act = 'fullPageUp';
        }
        if (_act) {
          const _dims = _transcriptView || { lines: [], viewport: 0 };
          setTranscriptScroll((s) =>
            _scrollActions.applyScroll(_act, {
              offset: s,
              viewport: _dims.viewport,
              total: _dims.lines.length,
            })
          );
          return;
        }
        return; // 视图拥有输入:其余按键一律吞掉,绝不漏进输入缓冲区
      }

      //    a double-press exit — the first press also clears any pending input and
      //    arms the timer; a second press within the window exits.
      if (key.ctrl && input === 'c') {
        // Claude Code semantics: while a turn runs, Ctrl-C only cancels it — it does
        // NOT arm the exit timer. abort() flips status to a terminal state within a
        // tick, so the *next* Ctrl-C is evaluated as idle and starts a fresh
        // double-press-to-exit (and Ctrl-D double-press still exits a hung idle
        // line). This stops an accidental second press from killing the process
        // mid-task. When idle it is the plain double-press exit.
        if (busy) {
          query.clearQueue();
          query.abort();
          // 逃生阀(对齐 classic replSession 的 busyInterruptEscalation 契约):优雅取消
          // 可能不落地(适配器忽略 abortSignal/事件循环被卡)。同窗口 3s 内累计 3 次
          // → 强制退出;窗口断了重新计数。前两次给明确反馈。
          const busyNow = Date.now();
          if (busyNow - ctrlCAt.current < 3000) {
            ctrlCBusyEsc.current += 1;
          } else {
            ctrlCBusyEsc.current = 1;
          }
          ctrlCAt.current = busyNow;
          if (ctrlCBusyEsc.current >= 3) {
            exit();
            return;
          }
          showHint(
            ctrlCBusyEsc.current === 1
              ? '已中断当前轮次'
              : `已中断当前轮次（再按 ${3 - ctrlCBusyEsc.current} 次 Ctrl-C 强制退出）`
          );
          return; // note: do NOT arm the idle double-press while busy
        }
        const now = Date.now();
        if (now - ctrlCAt.current < DOUBLE_PRESS_MS) {
          exit();
          return;
        }
        ctrlCAt.current = now;
        if (value) {
          textInput.clear();
        }
        showHint('再按一次 Ctrl-C 退出');
        return;
      }
      // Ctrl+D (CC chord): forward-delete when the line has text; on an empty
      // line, double-press exits.
      if (key.ctrl && input === 'd') {
        if (value) {
          textInput.onInput(input, key);
          return;
        }
        const now = Date.now();
        if (now - ctrlDAt.current < DOUBLE_PRESS_MS) {
          exit();
          return;
        }
        ctrlDAt.current = now;
        showHint('再按一次 Ctrl-D 退出');
        return;
      }
      // Ctrl+L: clear committed transcript.
      if (key.ctrl && input === 'l') {
        setCommittedExpansion(null);
        // 清空后 Transcript 视图会变成空壳,顺手关掉并归零偏移(与它的数据源同生命周期)。
        setTranscriptOpen(false);
        setTranscriptScroll(0);
        query.setMessages([]);
        return;
      }
      // Image paste (stage a clipboard image for the next turn). Windows binds
      // Alt+V because Ctrl+V is the terminal's own paste there (conhost / Windows
      // Terminal) and never reaches the app; other platforms keep Ctrl+V (their
      // terminal paste is Ctrl+Shift+V). In ink, Alt+V arrives as key.meta + 'v'.
      if (input === 'v' && (process.platform === 'win32' ? key.meta : key.ctrl)) {
        attachClipboardImage();
        return;
      }
      // Ctrl+O (CC app:toggleTranscript): open the scrollable full-conversation
      // view. 视图里能滚到**任意**早前段落并按 Ctrl+E 展开它 —— 这正是旧的「只能展开
      // 最后一条」做不到的事,也是不接管鼠标就能提供「点开某段」能力的那条路。
      if (key.ctrl && input === 'o') {
        if (_transcriptOn) {
          setTranscriptOpen((v) => {
            const next = !v;
            if (next) {
              setCommittedExpansion(null);
              setTranscriptScroll(0);
            }
            return next;
          });
          return;
        }
        // 门控关(或叶子 require 失败)→ 逐字节回退为旧的就地展开。
        // While a turn is live-streaming, the process group / thinking lives in the
        // dynamic StreamingBlock, which re-renders on prop change — toggle the
        // global flag so it expands/collapses in place.
        if (query.streaming) {
          setCommittedExpansion(null);
          setExpanded((v) => {
            const next = !v;
            showHint(next ? '过程组：已展开（显示完整详情）' : '过程组：已收起');
            return next;
          });
          return;
        }
        // The committed detail has landed in Ink's immutable <Static> region.
        // Toggle a force-expanded copy in the removable live layer: first press
        // opens it, second press lets Ink erase it in place.
        if (committedExpansion) {
          setCommittedExpansion(null);
          showHint('上一步详情：已收起');
          return;
        }
        const expansion = query.expandLastFoldable();
        if (expansion) {
          setCommittedExpansion(expansion);
          showHint('上一步详情：已展开（显示完整详情）');
        } else {
          showHint('暂无可展开的折叠内容');
        }
        return;
      }
      // Shift+Tab: cycle permission mode and push it to the real tool gate.
      if (key.tab && key.shift) {
        setPermissionMode((m) => {
          const next =
            PERMISSION_MODES[(PERMISSION_MODES.indexOf(m) + 1) % PERMISSION_MODES.length];
          // RedPass 首次进入时显示警告提示
          if (next === 'RedPass') {
            try {
              const redpassCheckpoint = require('../../../../../core/runtime/node/backend/src/services/domain/security/redpass/redpassCheckpoint');
              if (redpassCheckpoint.hasCheckpoint()) {
                const cp = redpassCheckpoint.loadCheckpoint();
                showHint(`● RedPass 发现未完成破击（第${cp.retryCount}次），输入任意内容继续`);
              } else {
                showHint('● RedPass 模式已激活：安全过滤器已禁用，所有对话将被审计记录');
              }
            } catch {
              showHint('● RedPass 模式已激活：安全过滤器已禁用，所有对话将被审计记录');
            }
            try {
              const redpassEngine = require('../../../../../core/runtime/node/backend/src/services/domain/security/redpass/redpassEngine');
              redpassEngine.logModeSwitch(m, 'RedPass');
            } catch {
              /* audit non-fatal */
            }
          } else if (m === 'RedPass') {
            showHint(`已退出 RedPass，回到 ${next} 模式`);
            try {
              const redpassEngine = require('../../../../../core/runtime/node/backend/src/services/domain/security/redpass/redpassEngine');
              redpassEngine.logModeSwitch('RedPass', next);
            } catch {
              /* audit non-fatal */
            }
          } else {
            showHint(`权限模式：${next}`);
          }
          applyPermissionMode(next);
          return next;
        });
        return;
      }

      if (key.ctrl && input === 'x' && require('../messageCenterProvider').isMessageCenterEnabled() && !showHelp && !revSearch) {
        setMessageCenterOpen(true);
        setMessageCenterScroll(0);
        return;
      }

      // CC-aligned chat/global chords (meta+p/o/t, ctrl+t). The pure leaf decides
      // key→action; the dispatch here runs the matching existing feature. Placed
      // after Shift+Tab and the dedicated ctrl chords above so those keep priority.
      // Gate off / leaf missing → resolveChatChord is null → fall through to input.
      if (_chatChords) {
        let _chord = null;
        try {
          _chord = _chatChords.resolveChatChord({ key, input }, process.env);
        } catch {
          _chord = null;
        }
        if (_chord === 'modelPicker') {
          if (busy) {
            showHint('忙碌中：请等当前轮次结束再切模型');
            return;
          }
          openModelPicker();
          return;
        }
        if (_chord === 'fastMode') {
          handleFlag('fast');
          return;
        }
        if (_chord === 'thinkingToggle') {
          handleFlag('thinking');
          return;
        }
        if (_chord === 'toggleTasks') {
          setTasksHidden((v) => {
            const next = !v;
            showHint(next ? '任务清单：已隐藏（Ctrl+T 再显示）' : '任务清单：已显示');
            return next;
          });
          return;
        }
      }

      // F2: cycle through recent models (same as frontend). Only when no overlay
      // is mounted and not busy; Meta+P still opens the full picker.
      if (key.name === 'f2' && !key.ctrl && !key.meta && !key.shift && !busy) {
        if (recentModels.length >= 2) {
          // T-054 项②：F2 站点上的对账闸。isSelectableNow 是 gatewayModelChoices 的
          // 只读快照对账（那文件正被批26 修改，这里只读调用、不写它）；取不到 → 不传闸，
          // 由纯叶子 fail-open 放行（与 resolveModelPicker 内同一道闸同口径）。
          let gwF2 = null;
          try {
            gwF2 = require('../../handlers/gateway');
          } catch {
            gwF2 = null;
          }
          const f2Next = _f2NextSelection({
            recentModels,
            footer,
            isSelectableNow:
              gwF2 && typeof gwF2.isSelectableNow === 'function' ? gwF2.isSelectableNow : null,
          });
          if (!f2Next.ok) {
            // 陈旧条目：拒绝应用。T-054 遗留①（批38 收官）：批30 到此为止——陈旧条目
            // 仍留在 recent_models.json 里，用户连按 F2 会反复看到同一条说明。现在经
            // 存储模块正规写口把它清出去并播报（清用户数据不许静默）；清理成功后
            // recentModels 状态同轮更新，F2 列表立即不含它。store 不可用/条目已不在
            // → 退回批30 的瞬态说明（showHint），不新增噪音。
            if (f2Next.reason === 'stale') {
              const staleCleanup = _f2StaleCleanup(f2Next.adapter, f2Next.model);
              if (staleCleanup.removed) {
                if (Array.isArray(staleCleanup.list)) {
                  setRecentModels(staleCleanup.list);
                }
                // 清掉了用户数据 → 落一条耐久通知，与 resolveModelPicker 的通知同通道。
                query.setMessages((m) => [
                  ...m,
                  {
                    role: 'notice',
                    content: staleCleanup.notice,
                    timestamp: Date.now(),
                  },
                ]);
              } else {
                showHint(staleCleanup.notice);
              }
            }
            return;
          }
          resolveModelPicker({ adapter: f2Next.adapter, model: f2Next.model });
        }
        return;
      }

      // Alt+M: 语音输入 — 触发/关闭 Windows Win+H 语音听写(与麦克风按钮同源,
      // 同一个 toggleDictation:再按一次即停止,静音超时自动停止)。纯 meta 不带
      // ctrl,与 chatChords 的 Meta+P/O/T、图片粘贴 Alt+V 同族但键位互不重叠;
      // shift 不计较(部分终端 Alt 组合带 shift 位)。非 Windows 平台由
      // triggerWinH 自身的平台检查返回 error,提示后不再有副作用。与既有 /voice
      // 命令(TTS/STT 会话模式)正交:本键只唤起系统听写面板。
      if (key.meta && !key.ctrl && input.toLowerCase() === 'm') {
        toggleDictation();
        return;
      }

      // Ctrl+R: open reverse-incremental history search (CC parity). Only when
      // idle and the gate is on; otherwise fall through so the key is unchanged.
      // Initialises with an empty query (awaits typing, like bash reverse-i-search).
      if (key.ctrl && input === 'r' && _revSearch && _revSearch.isEnabled(process.env)) {
        const hist = (textInput.getHistory && textInput.getHistory()) || [];
        try {
          setRevSearch(_revSearch.search(hist, ''));
        } catch {
          setRevSearch(null);
        }
        return;
      }

      // 3) Completion menu navigation (when open).
      // 是否「菜单开着」一律问同步镜像：同一个输入包里的第二键跑在 React 提交之前，
      // 闭包里的 value 还没带上刚敲的 `/`，↑/↓ 于是掉进「历史回溯」，把用户刚打的
      // 字符整条换掉（BUG-64，AR/repro-bug64-sametick.txt 实测 6/6）。
      let menu = completion;
      let menuValue = value;
      if (!menu.active) {
        const live = textInput.liveCursor;
        if (live && live.text !== value) {
          const raw = computeCompletions(live.text, live.offset);
          if (raw.active && dismissedFor !== live.text) {
            menu = raw;
            menuValue = live.text;
            _navClaimRef.current = `${live.text}|${live.offset}`;
          }
        }
      }
      if (menu.active) {
        // ── 命令面板路（门控 KHY_MENU_PANEL，默认开）────────────────────────
        // 面板没有分页、没有「第 N 页」，键盘语义与旧的候选列表路不同：
        //   · ← / → = 分组跳转（不是翻页）；PageUp/PageDown = 整组
        //   · Enter = 命令名没写全时**先补全**到高亮项，再按一次才执行
        //   · Esc   = 先清空过滤词（退回首页），再按一次才关菜单
        //   · Tab   = 参数提示模式下循环枚举值
        //
        // 决策在纯函数里（commandPanelKeys.js）—— 真 App（App.js 的内联按键
        // 处理）与本模块共用同一份，两处不会漂。门控关 → 动作恒为 null →
        // 下面每一条都不走，旧路径逐字节不变。
        const _panelAction = (() => {
          try {
            return require('../commandPanelKeys').panelKeyAction({
              menu,
              menuValue,
              key,
              selectedIndex,
            });
          } catch {
            return null;
          }
        })();
        if (_panelAction) {
          const _act = _panelAction.type;
          if (_act === 'jumpGroup') {
            // 落值用函数式更新（拿得到最新索引）：同包连按两键时闭包里的
            // selectedIndex 还没提交（BUG-64 的成因）。
            setSelectedIndex((i) => {
              const t = require('../commandPanelModel').jumpGroup(menu.panelRows, i, _panelAction.dir);
              return t >= 0 ? t : i;
            });
            return;
          }
          if (_act === 'cycle') {
            setSelectedIndex((i) => (i + 1) % menu.items.length);
            return;
          }
          if (_act === 'complete') {
            const _item = menu.items[selectedIndex] || menu.items[0];
            const { text, offset: off } = applyCompletion(menuValue, menu, _item);
            textInput.setText(text, off);
            setDismissedFor(null);
            return;
          }
          if (_act === 'execute') {
            const _item = menu.items[selectedIndex] || menu.items[0];
            const _value = _panelAction.value || (_item && _item.value);
            if (!_value) return;
            const _target = _panelAction.value
              ? { value: _panelAction.value, label: _panelAction.value }
              : _item;
            if (menu.kind === 'slash' && openParamPanel(_value, menuValue)) {
              textInput.setText('', 0);
              return;
            }
            acceptCompletionItem(menu, _target, menuValue);
            return;
          }
          if (_act === 'clearFilter') {
            textInput.setText('/', 1);
            setDismissedFor(null);
            return;
          }
          if (_act === 'close') {
            setDismissedFor(menuValue);
            return;
          }
        }
        // 页大小向账本要（`_completionPerPageRef`，由 `perPageFor(maxRows)` 写入）：
        // 写死 10 时矮屏一页只画 2 条，按 PageDown 会翻到框外去(BUG-60 高度分支)。
        const ITEMS_PER_PAGE =
          Number(_completionPerPageRef.current) > 0
            ? Number(_completionPerPageRef.current)
            : 10;
        const totalPages = Math.ceil(menu.items.length / ITEMS_PER_PAGE);
        // 只动 selectedIndex：画哪一页由它派生（见 `_completionPage`）。这里曾同时
        // `setCompletionPage(闭包 selectedIndex ± 1)` —— 函数式更新让索引正确前进，
        // 闭包里的旧索引却让页码停在第 0 页，连按 ↓ 越过一页后高亮跑到框外，
        // 屏上找不到光标（`AQ/repro-before-40x24.txt`：40×24 按 11 次 ↓，`›` 0 次）。
        if (key.upArrow) {
          setSelectedIndex((i) => (i - 1 + menu.items.length) % menu.items.length);
          return;
        }
        if (key.downArrow) {
          setSelectedIndex((i) => (i + 1) % menu.items.length);
          return;
        }
        // PageUp/PageDown — 整页移动高亮（落在目标页第一条，与改前一致）
        // 面板路的 PageUp/PageDown 已被上面的「整组」接管（面板没有页）。
        if (key.pageUp && totalPages > 1) {
          setSelectedIndex((i) => Math.max(0, Math.floor(i / ITEMS_PER_PAGE) - 1) * ITEMS_PER_PAGE);
          return;
        }
        if (key.pageDown && totalPages > 1) {
          setSelectedIndex((i) => Math.min(
            totalPages - 1,
            Math.floor(i / ITEMS_PER_PAGE) + 1
          ) * ITEMS_PER_PAGE);
          return;
        }
        // 左右键（2026-10-10 用户要的「左右键选择」）：
        //   · 斜杠菜单：多页时 = 上一页/下一页（与 PageUp/PageDown 同落点）；
        //     单页时不拦 —— 左右键留给光标在命令 token 内移动，逐字节回退旧行为。
        //   · @文件菜单：左 = 退回上级目录，右 = 进入高亮目录（文件浏览器直觉），
        //     改的是缓冲区里的 @token，菜单据此重算。
        if (key.leftArrow || key.rightArrow) {
          // 面板路的 ←/→ = 分组跳转，已被上面的 jumpGroup 接管（面板没有页）。
          if (menu.kind === 'file') {
            const item = menu.items[selectedIndex] || menu.items[0];
            const before = String(menuValue).slice(0, Math.max(0, Number(menu.start) || 0));
            const token = String(menuValue).slice(
              Math.max(0, Number(menu.start) || 0),
              Math.max(0, Number(menu.end) || 0)
            );
            if (key.leftArrow) {
              // `@a/b/` → `@a/`；`@a/b` → `@a/`；`@a` → `@`（回到别名根）。
              const stripped = token.endsWith('/') ? token.slice(0, -1) : token;
              const cut = stripped.lastIndexOf('/');
              const parent = cut <= 0 ? '@' : `${stripped.slice(0, cut)}/`;
              textInput.setText(before + parent, (before + parent).length);
              setDismissedFor(null);
              return;
            }
            if (item && item.isDir) {
              const next = `${token}${item.label || item.value || ''}`;
              textInput.setText(before + next, (before + next).length);
              setDismissedFor(null);
              return;
            }
            // 高亮的是文件：右键不拦，落下去让光标右移。
          } else if (totalPages > 1) {
            const dir = key.leftArrow ? -1 : 1;
            setSelectedIndex((i) => {
              const cur = Math.floor(i / ITEMS_PER_PAGE);
              const nextPage = Math.max(0, Math.min(totalPages - 1, cur + dir));
              return nextPage * ITEMS_PER_PAGE;
            });
            return;
          }
        }
        // Home/End — 直接跳首/末条。212 条命令一页 10 条时，翻到第一/最后一条
        // 不再靠 21 次 PageDown；菜单开着时行首/行尾的光标移动让位给这条。
        if (key.home) {
          setSelectedIndex(0);
          return;
        }
        if (key.end) {
          setSelectedIndex(menu.items.length - 1);
          return;
        }
        // Tab → complete the highlighted item into the buffer (keep editing).
        // 参数提示模式（slash-sub）的 Tab 已被上面的「循环枚举值」接管。
        if (key.tab) {
          const item = menu.items[selectedIndex] || menu.items[0];
          const { text, offset: off } = applyCompletion(menuValue, menu, item);
          textInput.setText(text, off);
          setDismissedFor(null);
          return;
        }
        // Enter → for a slash command, run the highlighted command immediately
        // (Claude Code behaviour). For a file completion, accept into the buffer
        // and keep editing so the user can add more.
        // IME guard: the Enter an IME sends to confirm a composition must not
        // execute the highlighted slash command — swallow it; the composed
        // text lands in the buffer via the fall-through below.
        if (key.return) {
          if (!key.shift && !key.ctrl && !key.meta && imeCommitGuard.shouldSwallowBareEnter()) {
            return;
          }
          // 与鼠标点击共用同一口径（acceptCompletionItem），两条入口不分叉。
          const item = menu.items[selectedIndex] || menu.items[0];
          // 面板路（命令名没写全 → 先补全 / 写全了 → 执行它自己）已被上面的
          // panelKeyAction 接管。
          // 带可调参数的斜杠命令(规格真源 commandParamSpecs)：先开参数面板，
          // 让用户 ↑↓ 选参数、←→ 调值后再执行；无规格的命令行为逐字节不变。
          // 开面板前清空输入：否则 `/gateway` 留在框里，下一条命令会接成
          // `/gateway/instructions`（PTY 实测形态）；Esc 会把它放回来。
          if (menu.kind === 'slash' && item && openParamPanel(item.value, menuValue)) {
            textInput.setText('', 0);
            return;
          }
          acceptCompletionItem(menu, item, menuValue);
          return;
        }
        if (key.escape) {
          // 面板路（先清空过滤词，再按一次才关菜单）已被上面的 panelKeyAction 接管。
          setDismissedFor(menuValue);
          return;
        }
        // any other key falls through to editing (and recomputes the menu)
      }

      // 4) Help overlay: "?" on an empty prompt toggles it.
      if (!completion.active && input === '?' && value === '') {
        setShowHelp((v) => !v);
        return;
      }
      if (showHelp && key.escape) {
        setShowHelp(false);
        return;
      }

      // 4.4) Esc while reviewing a plan cancels it (mirrors the `n` command).
      if (key.escape && planPhase === 'reviewing') {
        handlePlanCommand('n');
        return;
      }

      // 4.5) Esc (CC chat:cancel): a running turn is interrupted first so the user
      //      can always stop Claude. When idle, Esc clears the input line on a
      //      double-press ("Esc again to clear"), saving it to history.
      if (key.escape) {
        if (busy) {
          // CC-like graduated interrupt that never loses or auto-sends an unsent
          // message. A queued message hasn't reached the model yet, so it must go
          // back to the input box rather than being dropped — and it must never be
          // resurrected by the turn's abort/drain (the catch path calls drainNext,
          // which would otherwise send it). So while anything is still queued, Esc
          // returns the most recent unsent message to the (empty) input box and
          // clears the rest; only once nothing is left to recover does the next
          // Esc abort the in-flight turn itself.
          if (query.queueLen > 0) {
            if (value === '') {
              const item = query.dequeueLast();
              if (item) {
                query.clearQueue();
                textInput.setText(item.text);
                showHint('已取回未发送消息到输入框，可编辑后重发');
                return;
              }
            }
            // The box already holds a draft — keep it intact, just clear the queue
            // so the abort below can't auto-send the unsent messages.
            query.clearQueue();
            showHint('已清空排队消息（输入框草稿已保留）');
            return;
          }
          query.abort();
          // 对齐 CC 中断后 `What should Claude do instead?`:补一条「想让 khy 做什么
          // 替代?」引导。文案+门控住在 interruptHint 叶子;门关/异常→回退旧「已中断」。
          showHint(interruptHint.buildPostInterruptHint());
          return;
        }
        // Idle Esc: a single source (rewindControl.decideEscIdle) reconciles the
        // two double-press semantics — the draft-clear affordance and the
        // Claude-Code-style double-ESC rewind — so they never collide. Vim still
        // owns Esc; staged images still drop first; rewind never hijacks a draft.
        const verdict = rewindControl.decideEscIdle({
          vimEnabled,
          pendingImagesLen: pendingImages.length,
          value,
          withinWindow: Date.now() - escAt.current < DOUBLE_PRESS_MS,
          rewindEnabled: rewindControl.isRewindEnabled(),
        });
        switch (verdict) {
          case 'vim':
            textInput.onInput(input, key);
            return;
          case 'drop-images':
            setPendingImages([]);
            showHint('已清除附加图片');
            return;
          case 'clear-input':
            textInput.clear();
            setHint('');
            return;
          case 'arm-clear':
            escAt.current = Date.now();
            showHint('再按一次 Esc 清空');
            return;
          case 'arm-rewind':
            escAt.current = Date.now();
            showHint('再按一次 Esc 回溯对话');
            return;
          case 'open-rewind':
            escAt.current = 0;
            openRewindPicker();
            return;
          default:
            return; // 'noop'
        }
      }

      // 4.7) Arrow navigation routed by interaction state (块4). Runs before the
      //      editing fallthrough. Vim owns its own motions, plan/help overlays
      //      keep their handling, so we only route plain arrows outside those.
      //
      //      判定全部下沉到 arrowRouting 叶子(照抄 CC 的 context → bindings 结构):这里
      //      只做「动作名 → 副作用」。历史上这段是一串有序 if,把优先级、条件与副作用缠在
      //      一起,读的人得从缩进反推谁压过谁;现在优先级只有叶子里那一个定义处,且可单测。
      const isArrow = key.upArrow || key.downArrow || key.leftArrow || key.rightArrow;
      if (isArrow && !vimEnabled && !planPhase && !showHelp) {
        const empty = value === '';
        const _arrowAct = _arrowRouting
          ? _arrowRouting.resolveArrowAction({
              key,
              shellViewOpen,
              busy,
              empty,
              queueLen: query.queueLen,
              // ↓ 只在「本回合已有工具调用」时才开窥视面板。同一把尺:`ShellView.latestTool`
              // —— 面板自己就是拿它取内容的,故此处有值 ⇔ 面板不会开成空框。
              hasTool: !!(ShellView.latestTool && ShellView.latestTool(query.streaming)),
            })
          : null;
        switch (_arrowAct) {
          case 'subview:exit':
            setShellViewOpen(false);
            return;
          case 'scroll:lineUp':
            setShellScroll((s) => Math.max(0, s - 1));
            return;
          case 'scroll:lineDown':
            setShellScroll((s) => s + 1);
            return;
          case 'subview:openShell':
            setShellScroll(0);
            setShellViewOpen(true);
            return;
          case 'subview:peekUnavailable':
            // 本回合还没有工具调用:面板开了也是空框。如实说清入口与时机,而不是静默吞掉
            // 这个键 —— 用户按了没反应,和看到一个不说话的框一样费解(2026-10-09 反馈)。
            showHint('本回合还没有工具调用；工具开始运行后，↓ 可查看它的命令与实时输出');
            return;
          case 'queue:editLast': {
            const item = query.dequeueLast();
            if (item) {
              textInput.setText(item.text);
              queueHintUsesRef.current += 1; // 学会一次「按 ↑ 编辑」→ 计入,达上限后占位符不再提示
              showHint('已取回排队消息，可编辑后重新发送');
            }
            return;
          }
          // history:previous / history:next / input:forward 都是「交给 useTextInput」:
          // 历史回溯本就由它实现(第一次 ↑ 暂存草稿、↓ 走过最新一条时还原),动作名分开
          // 是为了与 CC 注册表同构、让叶子的返回值自解释,副作用这里是同一个。
          case 'history:previous':
          case 'history:next':
          case 'input:forward':
            textInput.onInput(input, key);
            return;
          case 'noop':
            return; // 该 context 下此方向无绑定:吞掉,绝不漏进输入缓冲区
          default:
            break; // 叶子 require 失败(_arrowRouting 为 null)→ 落到下面的兜底转发
        }
        textInput.onInput(input, key);
        return;
      }

      // 4.8) 主内容视口滚动(非 Preview 布局时生效)。
      // 当消息区内容超出视口高度时,PgUp/PgDn 在消息区内滚动,输入框不动。
      // 仅在非 transcript 视图、非覆盖层、非补全菜单时生效。
      // 裸字母 j/k/space/g/G 曾在此绑定为滚动键(2026-09-27 移除):本分支先于
      // 文本编辑(块 5)执行,且不看输入框是否为空 —— 只要内容超视口,输入框就
      // 打不出这些字符。vim 式滚动键只属于独占全部输入的 transcript 覆盖层(块 1b)。
      // ↑/↓ 在此不可达:块 4.7 的守卫与 4.8 内层守卫相同且对方向键恒 return。
      if (
        !previewLayoutActiveRef.current &&
        !transcriptOpen &&
        !_overlayOwnsLive &&
        !revSearch &&
        !completion.active
      ) {
        if (!vimEnabled && !planPhase && !showHelp) {
          const _vp = require('./Viewport');
          const _total = _viewportTotalLinesRef.current || 0;
          // 内容行数(不是盒子高):与 Viewport 渲染侧同一口径,指示器那一行不归内容。
          const _viewH = _vp.viewportContentRows(
            _viewportHeightRef.current || Math.max(3, Number(_resRows) - 10),
            _total
          );
          if (_viewH > 0 && _total > _viewH) {
            let _act = null;
            if (key.pageUp) _act = 'fullPageUp';
            else if (key.pageDown) _act = 'fullPageDown';
            if (_act) {
              setMainViewportScroll((s) => _vp.applyStickyViewportAction(_act, s, _viewH, _total));
              return;
            }
          }
        }
      }

      // 4.9) Preview 布局 · 主内容 + 右栏看板滚动(PgUp/PgDn,不带动输入框)。
      // 主视口与右栏独立滚动(偏移各自维护),共享同一组键位。
      // 裸字母 j/k/space/g/G 同块 4.8 一并移除(2026-09-27):Preview 布局下同样
      // 先于文本编辑执行,曾导致输入框打不出这些字符。
      if (previewLayoutActiveRef.current && !revSearch && !completion.active && !_overlayOwnsLive) {
        if (!vimEnabled && !planPhase && !showHelp) {
          const _vp = require('./Viewport');
          // 视口几何必须取**同一本 chrome 账本**的值。历史实现写死 `rows - 8` / `total: 30`,
          // 与 `_viewportHeight`(已按布局扣 topbar/分隔线/spinner)不一致 → 滚动上界算错,
          // 「滚到底」够不着真正的最后一行。
          const _viewH = Math.max(3, Number(_viewportHeightRef.current) || 3);
          const _total = Number(_viewportTotalLinesRef.current) || 0;
          // 主内容视口要按**内容行数**换算(指示器占掉的那一行不归内容),右栏看板
          // 没有指示器,继续用盒子高。
          const _contentH = _vp.viewportContentRows(_viewH, _total);
          let _act = null;
          if (key.pageUp) _act = 'fullPageUp';
          else if (key.pageDown) _act = 'fullPageDown';
          if (_act) {
            // 主内容视口滚动
            setPreviewViewportScroll((s) => _vp.applyStickyViewportAction(_act, s, _viewH, _total));
            // 右栏看板滚动(同步偏移方向)
            setPreviewSidebarScroll((s) =>
              _vp.applyViewportScroll(_act, { offset: Number(s) || 0, viewport: _viewH, total: 20 })
            );
            return;
          }
        }
      }

      // 5) Everything else → text editing.
      textInput.onInput(input, key);
      };
    }
    return handler(input, key);
  };
}

module.exports = { createAppKeyHandler };
