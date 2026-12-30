"use strict";
async function setupReplInput(ctx) {
  const RAW_PASTE_TIMEOUT_MS = 150;
  if (typeof ctx.rl._ttyWrite === 'function') {
    const _origTtyWrite = ctx.rl._ttyWrite.bind(ctx.rl);
    let _pasteBuf = [];
    let _pasteLinePrefix = '';
    let _pasteLineSuffix = '';

    // ── Claude Code style: raw stdin paste detection ──
    // When stdin delivers a chunk containing multiple newlines (>= 2) and
    // length above threshold, it is almost certainly a paste.  We set a flag
    // so _ttyWrite absorbs all subsequent keypress events into _rawPasteBuf
    // instead of forwarding them to readline.  A 150ms silence timer flushes
    // the accumulated content as a single paste.

    // Prepend so we see the raw data before readline's internal handler.
    // We cannot prevent readline from receiving the data (it has its own
    // listener), but by setting _rawPasteActive we make _ttyWrite swallow
    // all keypress events into our buffer.  The line events that readline
    // fires are empty/meaningless because _ttyWrite returns early.
    // 流畅性(keystroke):`data` 监听器对每一块 stdin chunk(即每次按键)都跑一遍粘贴判定。
    // 历史实现每键 `raw.match(/[\r\n]/g)` 分配一个匹配数组——普通短按键(长度 < 阈值)绝无可能被判为
    // 粘贴,却仍付正则/数组分配代价。经 rawPasteChunkClassify.isPasteChunk 先用长度短路(短 chunk 直接
    // false,零正则),仅长 chunk 才手扫换行。叶子加载/异常 → 回退历史正则(逐字节等价)。
    const _pasteClassify = ctx._tryOr(() => require('./repl/rawPasteChunkClassify'), null);
    // UTF-8-safe stdin decode (input-side twin of the SSE output-side fix):
    // stdin `data` events split on BYTE boundaries, so a multibyte char
    // (CJK = 3 bytes, emoji = 4) straddling two chunks gets decoded to U+FFFD
    // per-chunk and corrupted before it ever reaches the paste buffer. Hold ONE
    // StringDecoder (via the shared _sseTextDecoder leaf) across the listener's
    // lifetime so split sequences are stitched back together. Gate
    // KHY_STDIN_UTF8_DECODE (default on); off / leaf-load failure → historical
    // per-chunk `chunk.toString('utf8')` (byte-revert).
    let _stdinDecoder = null;
    const _stdinUtf8DecodeOn = !['0', 'false', 'off', 'no'].includes(String(process.env && process.env.KHY_STDIN_UTF8_DECODE || '').trim().toLowerCase());
    if (_stdinUtf8DecodeOn) {
      try {
        _stdinDecoder = require('../../../core/runtime/node/backend/src/services/gateway/adapters/_sseTextDecoder').createSseTextDecoder();
      } catch {
        _stdinDecoder = null;
      }
    }
    if (process.stdin.isTTY && ctx._aggressivePasteDetectionEnabled) {
      process.stdin.prependListener('data', chunk => {
        const raw = _stdinDecoder ? _stdinDecoder.write(chunk) : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
        // Skip if already inside bracketed paste capture
        if (_pasteCapturing) {
          return;
        }
        // Skip if this is a bracketed paste (handled by _ttyWrite bracket logic)
        if (raw.includes('\x1b[200~') || raw.includes('[200~')) {
          return;
        }
        // Detect paste: multiple newlines + length above threshold.
        // Fast-path via leaf (length short-circuit avoids per-keystroke regex alloc);
        // byte-identical fallback to the historical regex when the leaf is unavailable.
        const _isPaste = _pasteClassify ? _pasteClassify.isPasteChunk(raw, ctx.RAW_PASTE_THRESHOLD, process.env) : raw.length >= ctx.RAW_PASTE_THRESHOLD && (raw.match(/[\r\n]/g) || []).length >= 2;
        if (_isPaste) {
          ctx._rawPasteActive = true;
          ctx._rawPasteBuf.push(raw);
          if (ctx._rawPasteTimer) {
            clearTimeout(ctx._rawPasteTimer);
          }
          ctx._rawPasteTimer = setTimeout(() => _flushRawPaste(), RAW_PASTE_TIMEOUT_MS);
          return;
        }
        // Continuation of an active raw paste (follow-up chunk)
        if (ctx._rawPasteActive) {
          ctx._rawPasteBuf.push(raw);
          if (ctx._rawPasteTimer) {
            clearTimeout(ctx._rawPasteTimer);
          }
          ctx._rawPasteTimer = setTimeout(() => _flushRawPaste(), RAW_PASTE_TIMEOUT_MS);
        }
      });
    }
    function _flushRawPaste() {
      ctx._rawPasteTimer = null;
      ctx._rawPasteActive = false;
      const text = ctx._rawPasteBuf.join('').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\x1b\[\?2004[hl]/g, '').trim();
      ctx._rawPasteBuf = [];
      if (!text) {
        return;
      }
      // Unified paste handling (busy or not): store as _pendingPaste,
      // inject tag into readline so user can add context before pressing Enter.
      _storePendingPaste(text, _origTtyWrite, String(ctx.rl.line || '').slice(0, ctx.rl.cursor || 0), false, String(ctx.rl.line || '').slice(ctx.rl.cursor || 0));
    }

    // ── DeepSeek-TUI style: rapid keystroke paste-burst detection ──
    // Tracks timing between consecutive keypress events.  When N+ printable
    // characters arrive within BURST_CHAR_INTERVAL_MS, classify as paste.
    // During an active burst, Enter is converted to a buffered newline
    // instead of triggering readline submit.  After BURST_SUPPRESS_MS of
    // silence the buffer is flushed via _storePendingPaste.
    //
    // CJK IME compatibility: CJK composition commits can produce 3-4 characters
    // within 12-20ms, which would falsely trigger paste detection with the
    // original thresholds (3 chars @ 12ms).  Raised to 6 chars @ 20ms to
    // reliably separate fast IME typing from actual paste operations.
    const BURST_CHAR_INTERVAL_MS = 20;
    const BURST_MIN_CHARS = 6;
    const BURST_SUPPRESS_MS = 150;
    function _flushBurst() {
      if (_burstFlushTimer) {
        clearTimeout(_burstFlushTimer);
        _burstFlushTimer = null;
      }
      const wasActive = _burstActive;
      _burstActive = false;
      _burstConsecutive = 0;
      _burstLastCharAt = 0;
      _burstWindowUntil = 0;
      const text = _burstBuf.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
      _burstBuf = '';
      if (!text) {
        return;
      }
      if (wasActive) {
        _storePendingPaste(text, _origTtyWrite, '', false);
      }
    }
    function _resetBurstFlushTimer() {
      if (_burstFlushTimer) {
        clearTimeout(_burstFlushTimer);
      }
      _burstFlushTimer = setTimeout(() => _flushBurst(), BURST_SUPPRESS_MS);
    }
    ctx.rl._ttyWrite = function (s, key) {
      // When raw paste detection is active, swallow all keypress events.
      if (ctx._rawPasteActive) {
        return;
      }
      const str = typeof s === 'string' ? s : s ? s.toString() : '';
      const k = key || {};
      if (k.ctrl && k.name === 'o') {
        ctx._handleExpandShortcut();
        if (ctx._busy) {
          showBusyInterjectPrompt();
        } else {
          ctx.rl.prompt();
        }
        return;
      }

      // ── Paste-burst detection (DeepSeek-TUI style) ──
      const isPlainChar = str.length === 1 && str >= ' ' && !k.ctrl && !k.meta;
      const isEnter = k.name === 'return' || k.name === 'enter';
      const now = Date.now();
      if (ctx._aggressivePasteDetectionEnabled && isPlainChar && !_pasteCapturing && !ctx._slashPickerActive) {
        const elapsed = now - _burstLastCharAt;
        _burstLastCharAt = now;
        if (_burstLastCharAt > 0 && elapsed <= BURST_CHAR_INTERVAL_MS) {
          _burstConsecutive++;
          if (_burstConsecutive >= BURST_MIN_CHARS && !_burstActive) {
            _burstActive = true;
            // Retroactively grab what readline already has in its buffer
            const currentLine = String(ctx.rl.line || '');
            if (currentLine) {
              _burstBuf = currentLine;
              try {
                ctx.rl.write(null, {
                  ctrl: true,
                  name: 'u'
                });
              } catch {
                ctx.rl.line = '';
                ctx.rl.cursor = 0;
              }
            }
          }
        } else {
          _burstConsecutive = 1;
        }
        if (_burstActive) {
          _burstBuf += str;
          _burstWindowUntil = now + BURST_SUPPRESS_MS;
          _resetBurstFlushTimer();
          return; // Don't pass to readline
        }
      }

      // Enter during active burst or within suppress window → buffer as newline
      // BUT: if the burst buffer is very short, it's likely IME input, not paste.
      // Let Enter through to submit normally.
      if (ctx._aggressivePasteDetectionEnabled && isEnter && !_pasteCapturing && (_burstActive || now < _burstWindowUntil)) {
        const effectiveLen = _burstBuf.replace(/\n/g, '').length;
        if (effectiveLen < 10) {
          // Too short to be a real paste — likely IME. Cancel burst and submit normally.
          if (_burstFlushTimer) {
            clearTimeout(_burstFlushTimer);
            _burstFlushTimer = null;
          }
          _burstActive = false;
          _burstConsecutive = 0;
          _burstLastCharAt = 0;
          _burstWindowUntil = 0;
          // Write back any buffered content to readline before submitting
          if (_burstBuf) {
            const restored = _burstBuf.replace(/\n/g, '');
            _burstBuf = '';
            if (restored) {
              try {
                _origTtyWrite.call(ctx.rl, restored, undefined);
              } catch {
                /* ignore */
              }
            }
          }
          // Fall through — let Enter be processed by readline normally
        } else {
          _burstBuf += '\n';
          _burstWindowUntil = now + BURST_SUPPRESS_MS;
          _resetBurstFlushTimer();
          return; // Don't let readline submit — this is a real paste
        }
      }

      // ── @ file picker mode — consume all keystrokes ──
      if (ctx._atPickerActive) {
        if (k.name === 'escape' || k.ctrl && k.name === 'c') {
          ctx._cancelAtPicker();
          return;
        }
        if (k.name === 'return' || k.name === 'tab') {
          ctx._acceptAtPick();
          return;
        }
        if (k.name === 'up') {
          if (ctx._atSelectedIdx > 0) {
            ctx._atSelectedIdx--;
          }
          ctx._renderAtPicker();
          return;
        }
        if (k.name === 'down') {
          if (ctx._atSelectedIdx < ctx._atMatches.length - 1) {
            ctx._atSelectedIdx++;
          }
          ctx._renderAtPicker();
          return;
        }
        if (k.name === 'backspace') {
          if (ctx._atFilter.length <= 0) {
            ctx._cancelAtPicker();
            _origTtyWrite(s, key);
            return;
          }
          ctx._atFilter = ctx._atFilter.slice(0, -1);
          ctx._atSelectedIdx = 0;
          _origTtyWrite(s, key);
          ctx._renderAtPicker();
          return;
        }
        if (str === '/' && ctx._atMatches[ctx._atSelectedIdx]?.isDir) {
          ctx._acceptAtPick();
          return;
        }
        if (str === ' ') {
          if (ctx._atMatches.length > 0) {
            ctx._acceptAtPick();
          } else {
            ctx._cancelAtPicker();
          }
          if (!ctx._atPickerActive) {
            _origTtyWrite(s, key);
          }
          return;
        }
        if (str.length === 1 && str >= ' ') {
          ctx._atFilter += str;
          ctx._atSelectedIdx = 0;
          _origTtyWrite(s, key);
          ctx._renderAtPicker();
          return;
        }
        return;
      }

      // ── Slash picker mode — consume all keystrokes ──
      if (ctx._slashPickerActive) {
        if (k.name === 'escape' || k.ctrl && k.name === 'c') {
          ctx._cancelSlashPicker();
          return;
        }
        if (k.name === 'return' || k.name === 'tab') {
          ctx._acceptSlashPick();
          return;
        }
        if (k.name === 'up' || k.name === 'k') {
          if (ctx._slashMatches.length > 0) {
            ctx._slashSelectedIdx = (ctx._slashSelectedIdx - 1 + ctx._slashMatches.length) % ctx._slashMatches.length;
          }
          ctx._renderSlashPicker();
          return;
        }
        if (k.name === 'down' || k.name === 'j') {
          if (ctx._slashMatches.length > 0) {
            ctx._slashSelectedIdx = (ctx._slashSelectedIdx + 1) % ctx._slashMatches.length;
          }
          ctx._renderSlashPicker();
          return;
        }
        // PageUp/PageDown — navigate between pages
        if (k.name === 'pageup') {
          const maxVisible = Math.max(4, ctx.SLASH_PICKER_MAX);
          if (ctx._slashMatches.length > 0) {
            ctx._slashSelectedIdx = Math.max(0, ctx._slashSelectedIdx - maxVisible);
          }
          ctx._renderSlashPicker();
          return;
        }
        if (k.name === 'pagedown') {
          const maxVisible = Math.max(4, ctx.SLASH_PICKER_MAX);
          if (ctx._slashMatches.length > 0) {
            ctx._slashSelectedIdx = Math.min(ctx._slashMatches.length - 1, ctx._slashSelectedIdx + maxVisible);
          }
          ctx._renderSlashPicker();
          return;
        }
        if (k.name === 'backspace') {
          if (ctx._slashFilter.length <= 1) {
            ctx._cancelSlashPicker();
            return;
          }
          ctx._slashFilter = ctx._slashFilter.slice(0, -1);
          ctx._slashSelectedIdx = 0;
          _origTtyWrite(s, key);
          ctx._renderSlashPicker();
          return;
        }
        if (str === ' ') {
          const exact = ctx._slashMatches.find(sc => sc.cmd === ctx._slashFilter);
          if (exact) {
            ctx._clearSlashPicker();
            ctx._slashPickerActive = false;
            _origTtyWrite(s, key);
            return;
          }
          ctx._acceptSlashPick();
          return;
        }
        if (str.length === 1 && str >= ' ') {
          ctx._slashFilter += str;
          ctx._slashSelectedIdx = 0;
          _origTtyWrite(s, key);
          ctx._renderSlashPicker();
          return;
        }
        return;
      }

      // ── Busy + empty line + ↑ → pull the last queued (unsent) message back
      // into the input for editing (mirrors the TUI / Claude Code behaviour).
      // Placed after the picker blocks (which return earlier) and before the
      // low-latency short-circuit so it works in both input paths.
      if (k.name === 'up' && ctx._busy && (ctx.rl.line || '') === '' && _queuedInputs.length > 0 && !ctx._slashPickerActive && !ctx._atPickerActive && !_pasteCapturing) {
        const last = _queuedInputs.pop();
        _busyQueueShownSig = ''; // force the queue panel to repaint on next prompt
        _origConsoleLog(ctx.c.dim('  ↳ 已取回排队消息，可编辑后回车重新发送'));
        if (process.stdout.isTTY) {
          try {
            ctx.readline.clearLine(process.stdout, 0);
            ctx.readline.cursorTo(process.stdout, 0);
          } catch {
            /* ignore */
          }
        }
        ctx.rl.line = String(last == null ? '' : last);
        ctx.rl.cursor = ctx.rl.line.length;
        try {
          ctx.rl._refreshLine();
        } catch {
          /* ignore */
        }
        return;
      }

      // ── Detect '/' on empty line → enter picker mode ──
      if (!_pasteCapturing && !ctx._busy && str === '/' && (ctx.rl.line || '') === '') {
        ctx._slashPickerActive = true;
        ctx._slashFilter = '/';
        ctx._slashSelectedIdx = 0;
        _origTtyWrite(s, key);
        ctx._renderSlashPicker();
        return;
      }

      // ── Detect '@' → enter file picker mode ──
      if (!_pasteCapturing && !ctx._busy && !ctx._slashPickerActive && str === '@') {
        ctx._atPickerActive = true;
        ctx._atFilter = '';
        ctx._atSelectedIdx = 0;
        ctx._atCurrentDir = process.env.KHYQUANT_CWD || process.cwd();
        ctx._atRefAlias = '';
        ctx._atRefRoot = '';
        ctx._atAnchorCol = (ctx.rl.line || '').length;
        _origTtyWrite(s, key);
        ctx._renderAtPicker();
        return;
      }

      // Low-latency mode keeps slash picker but skips bracketed-paste interception
      // to avoid any extra input-path overhead.
      if (ctx._lowLatencyInputEnabled) {
        _origTtyWrite(s, key);
        return;
      }

      // ── Start marker ──
      if (str.includes('\x1b[200~') || str.includes('[200~')) {
        _pasteCapturing = true;
        _pasteBuf = [];
        _pasteLinePrefix = String(ctx.rl.line || '').slice(0, ctx.rl.cursor || 0);
        _pasteLineSuffix = String(ctx.rl.line || '').slice(ctx.rl.cursor || 0);
        const afterStart = str.split(/\x1b?\[200~/)[1];
        if (afterStart) {
          const endIdx = afterStart.indexOf('\x1b[201~');
          if (endIdx !== -1) {
            // Entire paste in one chunk (small paste)
            _pasteBuf.push(afterStart.slice(0, endIdx));
            _pasteCapturing = false;
            const tail = afterStart.slice(endIdx + 6);
            _finishPasteCapture(_origTtyWrite, /[\r\n]/.test(tail));
            if (tail) {
              _origTtyWrite(tail, key);
            }
            return;
          }
          _pasteBuf.push(afterStart);
        }
        return; // suppress echo
      }

      // ── During capture — accumulate silently ──
      if (_pasteCapturing) {
        const endIdx = str.indexOf('\x1b[201~');
        if (endIdx !== -1) {
          if (endIdx > 0) {
            _pasteBuf.push(str.slice(0, endIdx));
          }
          _pasteCapturing = false;
          const tail = str.slice(endIdx + 6);
          _finishPasteCapture(_origTtyWrite, /[\r\n]/.test(tail));
          if (tail) {
            _origTtyWrite(tail, key);
          }
          return;
        }
        _pasteBuf.push(str);
        return; // suppress echo
      }

      // ── Normal input — pass through ──
      _origTtyWrite(s, key);
    };
    function _finishPasteCapture(writeFn, autoCommittedLine = false) {
      const text = _pasteBuf.join('').replace(/\x1b\[\?2004[hl]/g, '').replace(/\x1b\[(200|201)~/g, '').replace(/\[(200|201)~/g, '').trim();
      _pasteBuf = [];
      if (!text) {
        return;
      }
      // Unified: store as pending paste with tag, user adds context then Enter.
      const prefix = _pasteLinePrefix;
      const suffix = _pasteLineSuffix;
      _pasteLinePrefix = '';
      _pasteLineSuffix = '';
      _storePendingPaste(text, writeFn, prefix, !!autoCommittedLine, suffix);
    }
  }

  // ── Vim mode handler ──
  let _vimHandler = null;
  try {
    if (ctx.vimSettings().isVimEnabled()) {
      _vimHandler = ctx.vimInput().createVimInputHandler(ctx.rl, {
        enabled: true,
        prompt: ctx.buildCwdPrompt(),
        onModeChange: mode => {
          // Status bar will pick up mode from _vimHandler.getMode()
        }
      });
    }
  } catch {
    /* vim not available — ignore */
  }
  function bindInteractiveInputGuard(renderer) {
    if (!renderer || typeof renderer.setInteractiveGuard !== 'function') {
      return;
    }
    renderer.setInteractiveGuard(() => ctx._busy && (typeof ctx.rl.line === 'string' && ctx.rl.line.length > 0 || Date.now() < _busyTypingUntil));
  }

  // ── Exit handling ──
  // IMPORTANT: Do NOT add any keypress listener on rl.input / process.stdin.
  // readline internally calls emitKeypressEvents on its input stream.
  // Adding another 'keypress' listener causes every character to echo twice
  // because the keypress event fires for both readline's internal handler
  // and our external handler, each triggering a write to stdout.
  // The SIGINT handler (Ctrl+C double-press to exit) is registered later
  // in this function, after all state variables are initialized.

  // ── Prompt Frame (Claude Code style: upper line + branch badge + lower line) ──
  let _statusBarEnabled = process.stdout.isTTY && (process.stdout.columns || 0) > 28;
  let _currentOp = ''; // Active operation name (shown during AI work)
  let _requestStart = 0; // Timestamp when current operation started
  let _sessionTokens = 0; // Running token count for display
  let _queryEngine = null; // QueryEngine singleton (KHY_QUERY_ENGINE mode)
  let _intentionalExit = false; // Guard: only exit on real user request, not inquirer side-effects
  let _inquirerActive = false; // Track inquirer stdin usage for Ctrl+D guard
  let _busyTypingUntil = 0; // Freeze spinner updates briefly while typing/deleting
  const _slashAutoMenuEnabled = !ctx._lowLatencyInputEnabled && String(process.env.KHY_SLASH_AUTOMENU || 'true').toLowerCase() !== 'false';
  let _slashAutoMenuOpening = false;
  let _slashAutoMenuCooldownUntil = 0;
  try {
    process.stdin.on('data', chunk => {
      if (ctx._busy) {
        _busyTypingUntil = Date.now() + 900;
      }
      const raw = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '');
      if (ctx._busy && ctx._plainTerminalUi && /[^\r\n\t\x00-\x1f]/.test(raw)) {
        _busyPromptSuppressedUntilInput = false;
        _busyInterjectRequested = true;
        showBusyInterjectPrompt();
      }

      // Shift+Tab: cycle permission profile in CC order
      // (normal → acceptEdits → auto → strict → yolo). Single source of truth is
      // permissionStore; toolCalling dangerousMode is toggled in lockstep with
      // yolo via the *exported* enable/disableDangerousMode (the old
      // setDangerousMode was never exported and silently no-op'd). The dontAsk
      // profile is startup/settings only (KHY_PERMISSION_MODE=dontAsk), not cycled.
      if (raw === '\x1b[Z' && !ctx._busy && !_inquirerActive) {
        try {
          const permStore = require('../../../core/runtime/node/backend/src/services/permissionStore');
          const CYCLE = ['normal', 'acceptEdits', 'auto', 'strict', 'yolo'];
          const cur = typeof permStore.getProfile === 'function' ? permStore.getProfile() : 'normal';
          const idx = CYCLE.indexOf(cur);
          const next = CYCLE[(idx + 1) % CYCLE.length] || 'normal';
          permStore.setProfile(next);
          try {
            const toolCalling = require('../../../core/runtime/node/backend/src/services/toolCalling');
            if (next === 'yolo') {
              const acked = toolCalling.enableDangerousMode();
              if (!acked) {
                // 首次进 yolo：Shift+Tab 是用户的显式动作，按确认处理并落盘
                toolCalling.acknowledgeDangerousMode();
              }
            } else {
              toolCalling.disableDangerousMode();
            }
          } catch {
            /* ignore */
          }
          leaveInputPromptFrame();
          ctx.rl.prompt();
        } catch {
          /* ignore */
        }
        return;
      }
      if (ctx._busy && !_inquirerActive && ctx._isEscOnlyInput(raw)) {
        // 逃生阀:同窗口内第 2 次 Esc(仍忙 = 优雅取消没落地)→ 强制退出;否则先优雅取消。
        if (_maybeForceExitOnBusyInterrupt('Esc')) {
          return;
        } // 已强制退出(不会返回)
        _requestRelayCancel('Interrupted by Esc');
        console.log(ctx.c.dim('\n  ⏸ Interrupted'));
        try {
          ctx.rl.prompt();
        } catch {
          /* ignore */
        }
        return;
      }
      if (!_slashAutoMenuEnabled) {
        return;
      }
      // When the inline picker is active, skip the legacy auto-menu entirely.
      if (ctx._slashPickerActive) {
        return;
      }
      if (ctx._busy || _inquirerActive || _slashAutoMenuOpening) {
        return;
      }
      if ((process.stdin && process.stdin.isTTY) !== true || (process.stdout && process.stdout.isTTY) !== true) {
        return;
      }
      if (typeof ctx.rl?.paused === 'boolean' && ctx.rl.paused) {
        return;
      }
      if (Date.now() < _slashAutoMenuCooldownUntil) {
        return;
      }
      if (!raw.includes('/')) {
        return;
      }
      if (String(ctx.rl.line || '') !== '/') {
        return;
      }
      _slashAutoMenuOpening = true;
      _slashAutoMenuCooldownUntil = Date.now() + 700;
      setTimeout(() => {
        try {
          if (ctx._slashPickerActive) {
            return;
          }
          if (ctx._busy || _inquirerActive) {
            return;
          }
          if (String(ctx.rl.line || '') !== '/') {
            return;
          }
          try {
            ctx.rl.write(null, {
              ctrl: true,
              name: 'u'
            });
          } catch {
            ctx.rl.line = '';
          }
          ctx.rl.emit('line', '__KHY_INTERNAL_LINE__ /');
        } finally {
          _slashAutoMenuOpening = false;
        }
      }, 0);
    });
  } catch {
    /* best effort */
  }

  // Wrapper for inquirer.prompt that sets _inquirerActive flag
  async function inqPrompt(questions) {
    _inquirerActive = true;
    try {
      return await ctx.inquirer().prompt(questions);
    } finally {
      _inquirerActive = false;
    }
  }

  // ANSI cursor helpers
  // ANSI cursor constants removed — using simple console.log for cross-platform compat

  // Rotating tips
  const TIPS = ['/btw 在 AI 工作时插入不打断的提示', '/review 自动多轮代码审查', '/cost 查看 AI 费用统计', '/model 快速切换 AI 模型', '/plan 生成执行计划再动手', '/hud 展开完整仪表盘', 'pool list 管理 AI 账号池', 'image <路径> 图片分析/网页还原', '!<命令> 直接跑 shell，输出进上下文（如 !git status）'];
  let _tipIdx = 0;
  const _tipTimer = setInterval(() => {
    _tipIdx = (_tipIdx + 1) % TIPS.length;
  }, 30000);

  /**
   * Render a simple static context line above the prompt.
   * No ANSI cursor movement — just prints lines that stay in the scrollback.
   * This avoids overlap/corruption issues on Windows and non-standard terminals.
   */
  function renderPromptContext() {
    // 计划执行期间：渲染任务进度面板
    try {
      const taskPanel = require('./taskPanelState');
      if (taskPanel.getTasks()) {
        taskPanel.renderPanel();
      }
    } catch {
      /* taskPanelState not available */
    }
  }

  // Wrap rl.prompt to print context before prompt (simple, no ANSI tricks)
  const _origPrompt = ctx.rl.prompt.bind(ctx.rl);

  // Claude Code style prompt
  // IMPORTANT: keep width-stable prompt text to avoid cursor drift.
  // ANSI color codes in prompt cause readline to miscalculate display width,
  // leading to ghost characters when editing CJK text.
  const {
    isLegacyWinTerminal: _isLegWin
  } = require('../../../core/runtime/node/backend/src/tools/platformUtils');
  const _promptChar = _isLegWin() ? '> ' : '❯ ';
  function _getPromptRaw() {
    return _promptChar;
  }
  function _getPlainPrompt() {
    // AI conversation mode uses a distinct '*' glyph; command mode stays the legacy
    // char. This path feeds readline echo/busy rendering, where ANSI color codes
    // cause width miscalculation and CJK cursor drift/ghosting — so keep it
    // COLOR-FREE and width-stable here (colored glyph lives in buildCwdPrompt()).
    if (ctx._promptMode === 'ai') {
      return '* ';
    }
    return _promptChar;
  }
  const _framedPromptFn = _getPlainPrompt;
  // Full REPL no longer renders a live ANSI input frame.
  // Real terminal resize + readline repainting kept corrupting scrollback and
  // prompt geometry. Keep the plain prompt permanently until the input area is
  // rebuilt on a proper TUI layout instead of cursor-relative border drawing.
  const _inputFrameEnabled = false;
  const _minFrameCols = Math.max(24, ctx.parseInt(process.env.KHY_INPUT_FRAME_MIN_COLS || '28', 10) || 28);
  const _canRenderPromptFrame = () => {
    const cols = ctx.fmt().getTerminalColumns();
    return _inputFrameEnabled && cols >= _minFrameCols;
  };

  // ── Claude Code style bottom status bar ──────────────────────────────
  // Shows: [permission mode] [X% until auto-compact]
  //        [git branch right-aligned above prompt]

  function _renderBottomStatusBar() {
    if (!process.stdout.isTTY) {
      return;
    }
    const cols = ctx.fmt().getTerminalColumns();
    try {
      const hud = require('./hudRenderer');
      hud.refreshGit();

      // 用 hudRenderer 的完整状态栏：左侧活跃工具/状态，右侧模型/tokens/git
      const statusLine = hud.renderStatusBar(cols, {
        planMode: ctx._planMode,
        localMode: ctx._localMode
      });
      if (statusLine) {
        console.log(statusLine);
        return;
      }
    } catch {
      /* fall through to basic */
    }

    // Fallback: 基础 git branch
    try {
      const hud = require('./hudRenderer');
      const state = hud.getState();
      if (state.git && state.git.branch) {
        const branchText = ` ${state.git.branch} `;
        const branchLen = branchText.length;
        const pad = Math.max(0, cols - branchLen);
        process.stdout.write(' '.repeat(pad) + ctx.c.hex('#FFFFFF').dim(branchText) + '\n');
      }
    } catch {
      /* best-effort */
    }
  }

  // Permission bar cluster (mode state + auto-compact anchor + bar renderers) —
  // extracted to repl/permissionBar.js (T-020 B2'). Behavior-preserving: bodies
  // verbatim, closure deps (c/fmt) injected; leaf modules re-required internally.
  const {
    _getPermissionModeState,
    _autoCompactAt,
    _renderPermissionBar,
    _buildPermissionBarText
  } = ctx._createPermissionBar({
    c: ctx.c,
    fmt: ctx.fmt
  });
  let _frameRendered = false; // track whether decoration has been rendered
  let _cachedBottomRule = ''; // cached bottom rule for _refreshLine repaint
  let _cachedBottomFooter = ''; // cached footer text for _refreshLine repaint
  let _lastFrameRuleWidth = 0; // previous top-rule width, used to clear wrapped residues on resize
  let _frameSuppressedUntilNextPrompt = false; // after resize, fall back to plain prompt until next prompt cycle
  // Prompt footer below input is enabled by default — EXCEPT on legacy Windows
  // conhost, where the per-keystroke repaint (rl._refreshLine → bottom-decoration
  // rewrite) turns every keystroke into a slow blocking WriteConsole and makes
  // typing visibly lag/"freeze". There it defaults OFF. Override either way with
  // KHY_PROMPT_FOOTER=1/0.
  const _promptFooterDefault = _isLegWin() ? 'false' : 'true';
  const _promptFooterEnabled = !['0', 'false', 'off', 'no'].includes(String(process.env.KHY_PROMPT_FOOTER || _promptFooterDefault).trim().toLowerCase());
  // Keep one blank line between input and bottom footer by default.
  const _inputFooterGapRows = Math.max(0, ctx.parseInt(process.env.KHY_INPUT_FOOTER_GAP_ROWS || '1', 10) || 1);

  // Recalculate how many terminal rows the current prompt+input occupies.
  // Needed so the _refreshLine patch can place bottom decoration correctly.
  function _getInputFrameRule() {
    const cols = ctx.fmt().getTerminalColumns();
    // Reserve the last column so rule writes never trigger terminal auto-wrap.
    const ruleWidth = Math.max(1, cols - 1);
    return ctx.c.hex('#D77757')('─'.repeat(ruleWidth));
  }
  function _getInputFrameRuleWidth() {
    const cols = ctx.fmt().getTerminalColumns();
    return Math.max(1, cols - 1);
  }

  // 承 keystroke 流畅性:每按键 _refreshLine 调本函数,单次刷新内还被 _inputVisualRows /
  // bottom-decoration repaint 再调。度量是 (line,cursor,cols,promptRaw) 的纯函数 → 单槽记忆。
  // promptLen 的 ANSI 剥离正则另按 prompt 串缓存(prompt 静态时跳正则)。
  // 门控 KHY_INPUT_CURSOR_METRICS_MEMO 关 / 叶子加载失败 → 现算(逐字节回退)。
  let _icmMemo;
  function _computeInputCursorMetrics(promptRaw) {
    const cols = Math.max(1, ctx.fmt().getTerminalColumns());
    const promptLen = _icmMemo ? _icmMemo.getPromptLen(promptRaw) : ctx.fmt().stripAnsi(promptRaw || '> ').length;
    const inputBeforeCursor = (ctx.rl.line || '').slice(0, ctx.rl.cursor || 0);
    const inputWidth = ctx.fmt().displayWidth(ctx.rl.line || '');
    const cursorPos = promptLen + ctx.fmt().displayWidth(inputBeforeCursor);
    const cursorRow = Math.floor(cursorPos / cols);
    const cursorCol = cursorPos % cols;
    // When prompt + input ends exactly on a column boundary, the terminal cursor
    // sits at col 0 of the next visual row. Count that trailing cursor row too.
    const totalRows = Math.max(1, Math.floor((promptLen + inputWidth) / cols) + 1);
    return {
      cols,
      promptLen,
      cursorRow,
      cursorCol,
      totalRows
    };
  }
  function _getInputCursorMetrics() {
    const promptRaw = ctx.rl._prompt || '> ';
    try {
      if (!_icmMemo) {
        _icmMemo = require('./repl/inputCursorMetricsMemo');
      }
      const cols = Math.max(1, ctx.fmt().getTerminalColumns());
      return _icmMemo.getMetrics({
        line: ctx.rl.line || '',
        cursor: ctx.rl.cursor || 0,
        cols,
        promptRaw
      }, () => _computeInputCursorMetrics(promptRaw), process.env);
    } catch {
      return _computeInputCursorMetrics(promptRaw);
    }
  }
  function _inputVisualRows() {
    return _getInputCursorMetrics().totalRows;
  }

  // 承 keystroke 流畅性:本函数在 rl._refreshLine(每按键)里被调,每次 ~6 段字符串拼接重建整段
  // bottom-decoration ANSI 序列。cursorCol-无关的前缀(下移+gap+rule+footer+上移)是
  // (rowsBelowCursor,gapRows,rule,footer) 的纯函数 → 单槽记忆前缀,每键只补廉价的 `\x1b[{col+1}G`。
  // 门控 KHY_BOTTOM_DECORATION_REPAINT_MEMO 关 / 叶子加载失败 → 现拼(逐字节回退)。
  let _bdrMemo;
  function _computeBottomDecorationRepaint(metrics) {
    const {
      cursorRow,
      cursorCol,
      totalRows
    } = metrics;
    const rowsBelowCursor = totalRows - cursorRow - 1;
    let out = '';
    if (rowsBelowCursor > 0) {
      out += `\x1b[${rowsBelowCursor}B`;
    }
    for (let i = 0; i < _inputFooterGapRows; i++) {
      out += '\x1b[1B\x1b[2K\x1b[1G';
    }
    out += '\x1b[1B\x1b[2K\x1b[1G' + _cachedBottomRule;
    out += '\x1b[1B\x1b[2K\x1b[1G' + _cachedBottomFooter;
    const rowsReturn = rowsBelowCursor + _inputFooterGapRows + 2;
    if (rowsReturn > 0) {
      out += `\x1b[${rowsReturn}A`;
    }
    out += `\x1b[${cursorCol + 1}G`;
    return out;
  }
  function _buildBottomDecorationRepaint(metrics) {
    try {
      if (!_bdrMemo) {
        _bdrMemo = require('./repl/bottomDecorationRepaintMemo');
      }
      const {
        cursorRow,
        cursorCol,
        totalRows
      } = metrics;
      const rowsBelowCursor = totalRows - cursorRow - 1;
      return _bdrMemo.getRepaint({
        rowsBelowCursor,
        gapRows: _inputFooterGapRows,
        rule: _cachedBottomRule,
        footer: _cachedBottomFooter,
        cursorCol
      }, process.env);
    } catch {
      return _computeBottomDecorationRepaint(metrics);
    }
  }
  function _clearRenderedInputFrameRegion() {
    const metrics = _getInputCursorMetrics();
    const staleRuleRows = Math.max(1, Math.ceil(Math.max(1, _lastFrameRuleWidth || _getInputFrameRuleWidth()) / metrics.cols));
    const clearUpRows = metrics.cursorRow + staleRuleRows;
    process.stdout.write(`\x1b[${clearUpRows}A\x1b[1G\x1b[J`);
  }
  function _renderPlainPromptAfterResize() {
    if (!process.stdout.isTTY) {
      return;
    }
    try {
      if (_syncOutput) {
        _syncOutput.beginSync();
      }
      _clearRenderedInputFrameRegion();
      _frameRendered = false;
      // resize 清了输入 frame 区域(终端下方内容被清/移)→ 底部装饰去重槽失效。
      try {
        if (_bdwDedup) {
          _bdwDedup.invalidate();
        }
      } catch {
        /* ignore */
      }
      _cachedBottomRule = '';
      _cachedBottomFooter = '';
      _lastFrameRuleWidth = 0;
      _frameSuppressedUntilNextPrompt = true;
      ctx.rl.setPrompt(_getPlainPrompt());
      _origRefreshLine();
    } catch {
      /* ignore */
    } finally {
      if (_syncOutput) {
        _syncOutput.endSync();
      }
    }
  }

  // Update cached decoration on terminal resize
  const _handleFooterResize = () => {
    if (!process.stdout.isTTY) {
      return;
    }
    if (_frameRendered) {
      _renderPlainPromptAfterResize();
      return;
    }
    if (_frameSuppressedUntilNextPrompt) {
      try {
        ctx.rl.setPrompt(_getPlainPrompt());
        _origRefreshLine();
      } catch {
        /* ignore */
      }
    }
  };
  process.stdout.on('resize', _handleFooterResize);

  // Monkey-patch rl._refreshLine: readline's clearScreenDown() wipes the bottom
  // decoration lines on every keystroke.  Repaint them immediately after.
  // This is the ONLY place bottom decoration is drawn — never pre-printed.
  const _origRefreshLine = ctx.rl._refreshLine.bind(ctx.rl);
  const _syncOutput = ctx._tryOr(() => require('./syncOutput'), null);
  // 承 keystroke 流畅性:每按键写出的底部装饰重绘串,仅当 (metrics,rule,footer) 变化时才不同;
  // 相同串重写纯属终端 IO + 潜在闪烁。按上次写出的串单槽去重(门控 KHY_BOTTOM_DECORATION_WRITE_DEDUP)。
  // frame 渲染/拆除时 invalidate() 强制下次必写(装饰相对光标定位,终端下方被别处改动后须重画)。
  const _bdwDedup = ctx._tryOr(() => require('./repl/bottomDecorationWriteDedup'), null);
  ctx.rl._refreshLine = function () {
    _origRefreshLine();
    if (_promptFooterEnabled && _frameRendered && process.stdout.isTTY && _cachedBottomRule) {
      try {
        // Calculate how many rows below the prompt line start the cursor is.
        // For a single-line input, cursor is on row 0 relative to prompt start.
        // For wrapped input, cursor may be on row 1, 2, etc.
        const metrics = _getInputCursorMetrics();
        // Relative repaint (avoid DECSC/DECRC restore issues on some terminals).
        // Clear any stale decoration rows left by previous wrap geometry, then
        // repaint the current gap + rule + footer and restore the input cursor.
        const _repaint = _buildBottomDecorationRepaint(metrics);
        // Skip the terminal write when the repaint string is byte-identical to the
        // last one written (gate off / leaf missing → always write = today's behavior).
        if (!_bdwDedup || _bdwDedup.shouldWrite(_repaint, process.env)) {
          if (_syncOutput) {
            _syncOutput.beginSync();
          }
          process.stdout.write(_repaint);
          if (_syncOutput) {
            _syncOutput.endSync();
          }
        }
      } catch {
        /* ignore */
      }
    }
  };
  function renderInputPromptFrame(args) {
    const currentPrompt = _getPlainPrompt();
    if (_frameSuppressedUntilNextPrompt || !_canRenderPromptFrame()) {
      ctx.rl.setPrompt(currentPrompt);
      _origPrompt(...args);
      return;
    }
    if (!_frameRendered) {
      _frameRendered = true;
      // frame 重新渲染 → 终端下方状态换新,底部装饰去重槽失效(下次重绘必写)。
      try {
        if (_bdwDedup) {
          _bdwDedup.invalidate();
        }
      } catch {
        /* ignore */
      }
      const rule = _getInputFrameRule();
      _lastFrameRuleWidth = _getInputFrameRuleWidth();

      // Cache for _refreshLine repaint (bottom decoration is ONLY drawn by _refreshLine)
      if (_promptFooterEnabled) {
        _cachedBottomRule = rule;
        _cachedBottomFooter = _buildPermissionBarText();
      } else {
        _cachedBottomRule = '';
        _cachedBottomFooter = '';
      }

      // Reserve terminal rows below cursor so the top rule + prompt + bottom
      // decoration all remain visible.  Without this, if the cursor sits on
      // the last visible terminal row, the '\n' characters push the top rule
      // off-screen before the user ever sees it.
      // Need: 1 (status bar) + 1 (top rule) + 1 (prompt) + gap + 1 (bottom rule) + 1 (footer) = 5+gap
      if (_promptFooterEnabled && process.stdout.isTTY) {
        const reserveRows = 4 + _inputFooterGapRows;
        process.stdout.write('\n'.repeat(reserveRows) + `\x1b[${reserveRows}A`);
      }

      // Print git branch + top rule (these scroll with content — safe)
      try {
        _renderBottomStatusBar();
      } catch {
        /* ignore */
      }
      process.stdout.write(rule + '\n');
    }

    // Set prompt and render — _refreshLine will paint bottom decoration
    ctx.rl.setPrompt(currentPrompt);
    _origPrompt(...args);

    // Immediately paint bottom decoration so both borders are visible before
    // the first keystroke (readline's _refreshLine only fires on input).
    if (_promptFooterEnabled && _frameRendered && process.stdout.isTTY && _cachedBottomRule) {
      try {
        process.stdout.write(_buildBottomDecorationRepaint(_getInputCursorMetrics()));
      } catch {
        /* ignore */
      }
    }
  }
  function leaveInputPromptFrame() {
    const wasRendered = _frameRendered;
    _frameRendered = false;
    _cachedBottomRule = '';
    _cachedBottomFooter = '';
    _lastFrameRuleWidth = 0;
    _frameSuppressedUntilNextPrompt = false;
    if (!wasRendered) {
      return;
    }
    // Clear any residual bottom decoration below current cursor
    try {
      if (process.stdout.isTTY) {
        process.stdout.write('\x1B7'); // save cursor
        // Move past remaining input rows
        const rowsBelow = _inputVisualRows() - 1;
        if (rowsBelow > 0) {
          process.stdout.write(`\x1b[${rowsBelow}B`);
        }
        process.stdout.write('\x1b[1B\x1b[J'); // down 1 + clear to end of screen
        process.stdout.write('\x1B8'); // restore cursor
      }
    } catch {
      /* ignore */
    }
  }
  ctx.rl.prompt = (...args) => {
    ctx._setLiveHudTypingMode();
    // TUI bridge: record prompt state (best-effort)
    try {
      if (ctx._tuiCtrl) {
        ctx._tuiCtrl.recordPrompt(ctx.rl.line, ctx.rl.cursor);
      }
    } catch {
      /* */
    }
    if (_statusBarEnabled) {
      renderPromptContext();
    }
    renderInputPromptFrame(args);
  };

  // 忙碌 prompt：明确告知用户可以输入 (/s 修正, /i 中断, 直接排队)
  const _busyHintLine = ctx.c.dim('  ↳ 注入时机: /s 下一轮注入 · /s! 紧急抢占续跑 · /i 立即打断 · 直接输入排队');
  let _busyHintShownAt = 0; // 0 = 尚未显示，非 0 = 已显示过（本轮忙碌只显示一次）
  // Signature of the last-rendered queue panel; reprint only when the queue
  // actually changes (enqueue / dequeue) to avoid flooding on every repaint.
  let _busyQueueShownSig = '';
  let _busyInterjectRequested = false;
  let _busyPromptSuppressedUntilInput = false;
  let _busyPromptVisible = false;

  // Fix C (spinner tearing): tell the spinner its line was externally touched
  // so its frame-dedup cache is invalidated and the next frame repaints fully.
  let _spinnerModuleRef = null; // cached require('./spinner') result
  function _noteSpinnerLineDirty() {
    try {
      if (!_spinnerModuleRef) {
        _spinnerModuleRef = require('./spinner');
      }
      if (typeof _spinnerModuleRef.noteExternalStdoutWrite === 'function') {
        _spinnerModuleRef.noteExternalStdoutWrite();
      }
    } catch {
      /* ignore */
    }
  }
  function _clearVisibleBusyPromptLine() {
    if (!_busyPromptVisible) {
      return;
    }
    try {
      if (process.stdout.isTTY) {
        process.stdout.write('\r\x1b[K');
        _noteSpinnerLineDirty();
      }
    } catch {
      /* ignore */
    }
    _busyPromptVisible = false;
  }
  function _suppressBusyInterjectPromptUntilNextInput() {
    _busyInterjectRequested = false;
    _busyTypingUntil = 0;
    if (!ctx._plainTerminalUi) {
      return;
    }
    _busyPromptSuppressedUntilInput = true;
    _busyPromptVisible = false;
    if (_busyPromptRepaintPending) {
      clearTimeout(_busyPromptRepaintPending);
      _busyPromptRepaintPending = null;
    }
    try {
      if (_syncOutput) {
        _syncOutput.beginSync();
      }
      if (process.stdout.isTTY) {
        process.stdout.write('\x1b[2K\x1b[1G');
        _noteSpinnerLineDirty();
      }
      if (_syncOutput) {
        _syncOutput.endSync();
      }
    } catch {
      /* ignore */
    }
  }
  function showBusyInterjectPrompt() {
    if (!ctx._busy || ctx._busyStreaming) {
      return;
    }
    // Don't overwrite an in-place transient status line — doing so pushes it
    // to a new row and causes stacking/flooding.
    if (ctx._tstatus.active) {
      return;
    }
    if (ctx._plainTerminalUi && (_busyPromptSuppressedUntilInput || !_busyInterjectRequested || Date.now() >= _busyTypingUntil)) {
      return;
    }
    try {
      ctx._setLiveHudTypingMode();
      // If frame was rendered, clear it first to prevent stale decoration
      if (_frameRendered) {
        _frameRendered = false;
        _cachedBottomRule = '';
        _cachedBottomFooter = '';
      }
      // 确保 stdin 活跃且 readline 在监听，防止输入丢失
      try {
        process.stdin.resume();
      } catch {
        /* ignore */
      }
      try {
        ctx.rl.resume();
      } catch {
        /* ignore */
      }
      try {
        if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function' && !process.stdin.isRaw) {
          process.stdin.setRawMode(true);
        }
      } catch {
        /* ignore */
      }
      // Wrap in syncOutput so clear + prompt repaint is atomic (no flicker)
      if (_syncOutput) {
        _syncOutput.beginSync();
      }
      if (process.stdout.isTTY) {
        process.stdout.write('\x1b[2K\x1b[1G'); // clear line + cursor to col 1
      }
      // 本轮忙碌只显示一次操作提示
      if (_busyHintShownAt === 0) {
        _busyHintShownAt = Date.now();
        _origConsoleLog(_busyHintLine);
      }
      // 排队消息可见原貌：队列变化时列出每条（截断），队尾标注可 ↑ 取回。
      if (_queuedInputs.length > 0) {
        const sig = `${_queuedInputs.length}|${_queuedInputs.join('')}`;
        if (sig !== _busyQueueShownSig) {
          _busyQueueShownSig = sig;
          const lastIdx = _queuedInputs.length - 1;
          _queuedInputs.forEach((raw, i) => {
            const preview = ctx._summarizeQueuedInputForDisplay(raw, 56);
            const tail = i === lastIdx ? '  ↑ 取回' : '';
            _origConsoleLog(ctx.c.dim(`  ${i + 1}. ${preview}${tail}`));
          });
          _origConsoleLog(ctx.c.dim(`  ${_queuedInputs.length} 条排队（↑ 取回最后一条，/i 优先，Ctrl+C 中断）`));
        }
      } else {
        _busyQueueShownSig = '';
      }
      ctx.rl.setPrompt(_getPlainPrompt());
      _origPrompt();
      _busyPromptVisible = true;
      // The prompt now owns the line — force the spinner's next frame to do a
      // full repaint instead of a dedup-skip (fix C, no new timers).
      _noteSpinnerLineDirty();
      if (_syncOutput) {
        _syncOutput.endSync();
      }
    } catch {
      /* ignore */
    }
  }

  // Keep busy-mode input visible even when many tool/status lines are printed.
  // We repaint with a small throttle to avoid flicker.
  const _busyPromptRepaintMinMs = Math.max(80, ctx.parseInt(process.env.KHY_BUSY_PROMPT_REPAINT_MS || '220', 10) || 220);
  let _busyPromptRepaintAt = 0;
  let _busyPromptRepaintPending = null;
  let _busyPromptKeepalive = null; // 周期定时器，确保 busy 模式下输入框持续可见

  function _startBusyPromptKeepalive() {
    if (_busyPromptKeepalive) {
      return;
    }
    _busyPromptKeepalive = setInterval(() => {
      if (!ctx._busy || _inquirerActive) {
        _stopBusyPromptKeepalive();
        return;
      }
      if (ctx._slashPickerActive || ctx._atPickerActive || _pasteCapturing || ctx._rawPasteActive) {
        return;
      }
      if (!process.stdout.isTTY || !process.stdin.isTTY) {
        return;
      }
      // Skip repaint when a transient in-place status line is occupying the
      // current row — repainting the prompt would push it to a new line and
      // cause the "flooding" bug where status lines stack up.
      if (ctx._tstatus.active) {
        return;
      }
      // 距上次重绘超过 400ms 才重绘（避免和 console.log 触发的重绘重复）
      if (Date.now() - _busyPromptRepaintAt < 400) {
        return;
      }
      _busyPromptRepaintAt = Date.now();
      showBusyInterjectPrompt();
    }, 500);
  }
  function _stopBusyPromptKeepalive() {
    if (_busyPromptKeepalive) {
      clearInterval(_busyPromptKeepalive);
      _busyPromptKeepalive = null;
    }
  }
  function _scheduleBusyPromptRepaint() {
    if (!ctx._busy || ctx._busyStreaming || _inquirerActive) {
      return;
    }
    if (ctx._slashPickerActive || ctx._atPickerActive || _pasteCapturing || ctx._rawPasteActive) {
      return;
    }
    if (!process.stdout.isTTY || !process.stdin.isTTY) {
      return;
    }
    // 始终同步重绘——保证每次 console.log 后输入框可见。
    // spinner._render 被 isRaw 拦截不会画任何东西，
    // 所以 showBusyInterjectPrompt 是唯一的输入框来源。
    const now = Date.now();
    if (_busyPromptRepaintPending) {
      clearTimeout(_busyPromptRepaintPending);
      _busyPromptRepaintPending = null;
    }
    // 最小间隔防闪烁：距上次重绘不足 50ms 时延迟到 50ms
    const elapsed = now - _busyPromptRepaintAt;
    if (elapsed < 50) {
      _busyPromptRepaintPending = setTimeout(() => {
        _busyPromptRepaintPending = null;
        if (!ctx._busy || _inquirerActive) {
          return;
        }
        if (ctx._slashPickerActive || ctx._atPickerActive || _pasteCapturing || ctx._rawPasteActive) {
          return;
        }
        _busyPromptRepaintAt = Date.now();
        showBusyInterjectPrompt();
      }, 50 - elapsed);
      return;
    }
    _busyPromptRepaintAt = now;
    showBusyInterjectPrompt();
  }

  // Patch console.log once for this REPL session: whenever execution logs are
  // printed during busy mode, repaint the interjection input line below them.
  const _origConsoleLog = console.log.bind(console);
  let _consolePatched = false;

  // ── Task panel repaint throttle ──
  let _taskPanelRepaintAt = 0;
  let _taskPanelRepaintPending = null;
  function _scheduleTaskPanelRepaint() {
    try {
      const taskPanel = require('./taskPanelState');
      if (!taskPanel.getTasks()) {
        return;
      }
      const now = Date.now();
      if (_taskPanelRepaintPending) {
        clearTimeout(_taskPanelRepaintPending);
        _taskPanelRepaintPending = null;
      }
      if (now - _taskPanelRepaintAt < 100) {
        _taskPanelRepaintPending = setTimeout(() => {
          _taskPanelRepaintPending = null;
          _taskPanelRepaintAt = Date.now();
          try {
            taskPanel.renderPanel();
          } catch {
            /* ignore */
          }
        }, 100 - (now - _taskPanelRepaintAt));
        return;
      }
      _taskPanelRepaintAt = now;
      taskPanel.renderPanel();
    } catch {
      /* taskPanelState not available */
    }
  }
  function _installBusyPromptConsolePatch() {
    if (_consolePatched) {
      return;
    }
    console.log = (...args) => {
      if (ctx._busy && !ctx._busyStreaming) {
        _clearVisibleBusyPromptLine();
      }
      _origConsoleLog(...args);
      _scheduleTaskPanelRepaint();
      _scheduleBusyPromptRepaint();
    };
    _consolePatched = true;
  }
  function _uninstallBusyPromptConsolePatch() {
    if (!_consolePatched) {
      return;
    }
    console.log = _origConsoleLog;
    _consolePatched = false;
  }
  _installBusyPromptConsolePatch();
  function showBusySlashMenu() {
    let commands = [];
    try {
      const cmdReg = require('./commandRegistry');
      const byCat = cmdReg.getByCategory();
      for (const items of Object.values(byCat)) {
        for (const sc of items || []) {
          if (sc && sc.cmd && sc.desc) {
            commands.push({
              cmd: sc.cmd,
              desc: sc.desc
            });
          }
        }
      }
    } catch {
      try {
        const {
          SLASH_COMMANDS
        } = ctx.router();
        commands = (SLASH_COMMANDS || []).filter(sc => sc && sc.cmd && sc.desc).map(sc => ({
          cmd: sc.cmd,
          desc: sc.desc
        }));
      } catch {
        /* ignore */
      }
    }
    const preferred = ['/i', '/interrupt', '/model', '/gateway', '/status', '/help'];
    const picked = [];
    for (const key of preferred) {
      const hit = commands.find(c0 => c0.cmd === key);
      if (hit) {
        picked.push(hit);
      }
    }
    if (picked.length === 0) {
      commands.slice(0, 6).forEach(c0 => picked.push(c0));
    }
    console.log(ctx.c.dim('  ↳ 忙碌菜单（可继续输入，命令会排队）:'));
    for (const item of picked.slice(0, 6)) {
      console.log(ctx.c.dim(`    ${item.cmd.padEnd(12)} ${item.desc}`));
    }
    console.log(ctx.c.dim('    注入时机四档（控制何时矫正航向）:'));
    console.log(ctx.c.dim('    /s <内容>   下一轮注入 — 不打断，当前工具/回合结束后、AI 下次决策前读取'));
    console.log(ctx.c.dim('    /s! <内容>  紧急抢占 — 抢占当前模型回合，保留进度，注入修正后原地续跑（≈几秒）'));
    console.log(ctx.c.dim('    /i <内容>   立即打断 — 取消当前回合并作为新任务优先处理（航向偏大时用）'));
    console.log(ctx.c.dim('    直接输入    任务后排队 — 作为下一个独立任务执行'));
  }
  function recoverReadlineInput() {
    // If vim is active, resume vim handler instead of readline
    if (_vimHandler && _vimHandler.getMode()) {
      _vimHandler.resume();
      return;
    }
    try {
      process.stdin.resume();
    } catch {
      /* ignore */
    }
    try {
      ctx.rl.resume();
    } catch {
      /* ignore */
    }
    try {
      if (process.stdin.isTTY && typeof process.stdin.setRawMode === 'function' && !process.stdin.isRaw) {
        process.stdin.setRawMode(true);
      }
    } catch {
      /* ignore */
    }
  }

  // Handle terminal resize
  const _handleStatusBarResize = () => {
    _statusBarEnabled = process.stdout.isTTY && (process.stdout.columns || 0) > 28;
  };
  if (process.stdout.on) {
    process.stdout.on('resize', _handleStatusBarResize);
  }
  ctx.rl.prompt();
  // REPL is interactive from here on — the first prompt has been displayed.
  if (ctx._replFsm) {
    ctx._replFsm.fire('boot_done');
  }

  // Enable bracketed paste mode so the terminal wraps pasted text in
  // \e[200~ ... \e[201~ markers.  Without this, multi-line paste triggers
  // one 'line' event per line and the bracket detection never fires.
  if (process.stdout.isTTY && !ctx._lowLatencyInputEnabled) {
    try {
      process.stdout.write('\x1b[?2004h');
    } catch {
      /* ignore */
    }
    // Disable on exit to avoid leaking mode into the parent shell
    const _disableBracketPaste = () => {
      try {
        process.stdout.write('\x1b[?2004l');
      } catch {
        /* ignore */
      }
    };
    process.on('exit', _disableBracketPaste);
    process.on('SIGINT', _disableBracketPaste);
  }

  // 安全网：确保进程退出时光标始终可见
  process.on('exit', () => {
    if (process.stdout.isTTY) {
      try {
        process.stdout.write('\x1B[?25h');
      } catch {
        /* ignore */
      }
    }
  });

  // Track session start
  ctx.userProfile().trackSessionStart();

  // Non-blocking startup tasks (cloudSync, adminService, skillLearning,
  // securityGuard) are now handled by deferredPrefetch() above.

  // /btw hint queue — non-interrupting hints queued while AI is working.
  // 收敛到进程级共享 store(conversation/btwNoteQueue),让 router `/btw` 与 ink TUI 看见同一队列;
  // 纯文本逻辑(规范化 / 并入下一回合的拼接格式)归纯叶子 conversation/btwNote(单一真源)。
  const _btwQueue = require('../../../core/runtime/node/backend/src/services/conversation/index').btwNoteQueue;
  const _btwNote = require('../../../core/runtime/node/backend/src/services/conversation/index').btwNote;
  // Queued user inputs submitted while AI is busy.
  const _queuedInputs = [];
  // Steer 队列 — 方向修正消息，注入到当前工具循环的下一轮迭代
  const _steerQueue = [];
  // 当前正在跑的 turn 的原始输入文本（话题基线）。在 _busy=true 起飞时置位，
  // 用于给忙碌插话的 steer 判定「是否其实换了新话题」（busyTopicShift）——若插话与
  // 运行话题重叠极低 → 判新话题 → steer 降级为 queue，不中途注入污染当前任务。
  let _busyTurnText = '';
  // 跨回合重复护栏的输入：最近 ~8 次「成功」工具调用签名的环形缓冲，跨回合存活
  // （每次「继续」都是一个新的 runToolUseLoop + 全新的回合内 detector，所以这个
  // 缓冲必须活在回合之上）。作为 recentToolSignatures 传入循环，让已经答过的同一
  // 条调用被引导改写/换路，而不是被静默重跑。
  const _recentToolSigs = [];
  // 当前在飞步骤 — 用于在用户 steer 的瞬间报出"修正将于何时被读取"。
  // 由主工具循环回调维护：onToolCall 起飞→置位，onToolResult/onIteration 落地→清空。
  // null 表示处于回合边界（无工具在飞），此时 steer 几乎立即被下一轮决策读取。
  let _inFlightStep = null; // { name: string, startedAt: number } | null
  // /s! 紧急 steer 抢占信号：用户用 /s! 抢占在飞模型回合后置 true，并触发 _requestRelayCancel。
  // 工具循环在 cancel 后经 consumeUrgentSteer 回调 pull-clear 读取它，据此把本次 cancel 当作
  // "注入修正并原地重发"而非整体 bail。/i 与真实网络 cancel 不置此信号，故行为不变。
  let _urgentSteerPending = false;

  // 描述一条 steer/方向修正补充提示词将于何时被注入读取，让"注入时机"对用户可见、可判断。
  // 回合边界 → 几乎立即；有长工具在飞 → 需等其返回，并报出已运行时长，便于用户改用 /i 立即打断。
  function _describeSteerLanding() {
    const step = _inFlightStep;
    if (!step || !step.name) {
      return 'AI 正处于回合边界，将在下一轮决策前立即读取（≈即时）';
    }
    const elapsedMs = Math.max(0, Date.now() - (step.startedAt || Date.now()));
    const elapsedS = Math.round(elapsedMs / 1000);
    const slow = elapsedS >= 8; // 长工具：提示用户可改用 /i 立即打断
    const tail = slow ? `；该工具已运行 ${elapsedS}s，如需立即矫正请用 /i 打断当前回合` : `（已运行 ${elapsedS}s）`;
    return `当前正在执行「${step.name}」，修正将在其返回后、AI 下一轮决策前读取${tail}`;
  }
  let _lastBusyEnterHintAt = 0;
  const INTERNAL_LINE_PREFIX = '__KHY_INTERNAL_LINE__ ';
  const INPUT_BATCH_WINDOW_MS = Math.max(20, ctx.parseInt(process.env.KHY_PASTE_MERGE_MS || '90', 10));
  // When busy, use a longer merge window — pasted lines arrive slower through
  // the readline layer because each line is a separate event.  Without bracketed
  // paste markers, this is the only way to detect paste-during-busy.
  const INPUT_BUSY_BATCH_WINDOW_MS = Math.max(INPUT_BATCH_WINDOW_MS, ctx.parseInt(process.env.KHY_BUSY_PASTE_MERGE_MS || '400', 10));
  const _inputBatchModeEnv = String(process.env.KHY_INPUT_BATCH_MODE || 'auto').toLowerCase();
  const INPUT_BATCH_MODE = ctx._lowLatencyInputEnabled ? 'off' : _inputBatchModeEnv; // off | auto | always
  let _inputBatchTimer = null;
  let _inputBatchLines = [];
  let _pendingPaste = null; // Buffered paste text waiting for user supplement
  let _pendingPasteTag = '';
  let _pendingPasteSkipNextEmptySubmit = false;
  let _pendingPasteHintedAt = 0;
  let _pendingPasteSetAt = 0; // Timestamp when _pendingPaste was last set — suppresses ghost Enters

  // ── `!` shell escape ────────────────────────────────────────────────────
  // `!<cmd>` (e.g. `!dir`, `!git status`) runs a shell command directly in the
  // REPL and feeds its output into the AI's context for the next turn. The user
  // typed the command themselves, so it is human-authorized by definition — it
  // bypasses the tool-approval prompt but still flows through the single
  // cross-platform shell tool (Windows UTF-8 / idle-timeout / truncation
  // included), so behaviour matches what the AI would get.
  // Queue state fully encapsulated in the module (T-020 B4a) — the closure had
  // zero external references to _pendingShellEscapes; callers touch only the
  // three functions below. formatShellEscapeContext was injected at host load.
  const {
    _runShellEscape,
    _enqueueShellEscapeContext,
    _drainShellEscapeContext
  } = ctx._createShellEscape({
    c: ctx.c,
    formatShellEscapeContext: ctx.formatShellEscapeContext
  });

  // Archive of all pasted content by _pasteCounter, so queued [Pasted text #N] tags
  // can be expanded even after _pendingPaste is consumed or cleared.
  const _pasteArchive = new Map();
  let _pasteCapturing = false; // True while _ttyWrite is accumulating bracketed paste
  // Burst paste detection state (DeepSeek-TUI style, must be outer scope for _clearTransientInputState)
  let _burstLastCharAt = 0;
  let _burstConsecutive = 0;
  let _burstActive = false;
  let _burstBuf = '';
  let _burstWindowUntil = 0;
  let _burstFlushTimer = null;
  let _lastBusyMergeAt = 0; // Timestamp for busy-state rapid merge
  const BUSY_QUEUE_MERGE_WINDOW_MS = Math.max(100, ctx.parseInt(process.env.KHY_BUSY_QUEUE_MERGE_MS || '150', 10));
  let _busyQueueMergeTimer = null; // Timer for deferred busy-queue flush
  let _busyQueueAccum = []; // Lines accumulating before flush
  const PASTE_TAG_RE = /\[Pasted text #\d+(?:\s\+\d+ lines)?\]\s*/g;
  const PASTE_TAG_WITH_ID_RE = /\[Pasted text #(\d+)(?:\s\+\d+ lines)?\]/g;

  /**
   * Expand any residual [Pasted text #N ...] tags in text by looking up _pasteArchive.
   * Returns the text with tags replaced by actual pasted content wrapped in <pasted-content>.
   */
  function _expandPasteTags(text) {
    if (!text || !_pasteArchive.size) {
      return text;
    }
    return text.replace(PASTE_TAG_WITH_ID_RE, (_m, idStr) => {
      const id = Number(idStr);
      const archived = _pasteArchive.get(id);
      if (archived) {
        return `<pasted-content>\n${archived}\n</pasted-content>`;
      }
      return _m; // No archived content found, leave as-is
    });
  }
  const _featureCapabilityMap = new (ctx._loadFeatureCapabilityMap())();
  let _taskMindMap = ctx.createIdleTaskMindMap(); // Dual maps are always available: AI navigation + user-visible map
  const _taskMindMapAutoShowEnv = String(process.env.KHY_TASK_MINDMAP_AUTO_SHOW || 'false').trim().toLowerCase();
  let _taskMindMapAutoShow = ['1', 'true', 'yes', 'on'].includes(_taskMindMapAutoShowEnv);
  const _intentAssuranceDebugEnv = String(process.env.KHY_INTENT_ASSURANCE_DEBUG || 'false').trim().toLowerCase();
  let _intentAssuranceDebugEnabled = ctx._loadBooleanKhySetting(ctx.INTENT_ASSURANCE_DEBUG_SETTING_KEY, ['1', 'true', 'yes', 'on'].includes(_intentAssuranceDebugEnv));
  process.env.KHY_INTENT_ASSURANCE_DEBUG = _intentAssuranceDebugEnabled ? 'true' : 'false';
  let _lastIntentAssuranceDebug = null;

  // Apply a persisted output style (CC /output-style) into the env so the
  // choice is live from the first turn. An env value set explicitly by the
  // user always wins over the persisted setting.
  try {
    if (!process.env.KHY_OUTPUT_STYLE) {
      const _persistedStyle = ctx._readKhySettings().outputStyle;
      if (_persistedStyle && typeof _persistedStyle === 'string') {
        process.env.KHY_OUTPUT_STYLE = _persistedStyle;
      }
    }
  } catch {
    /* settings optional */
  }

  // REPL-level verbosity tracker — updated by chatFn on each turn so that
  // utility functions outside chatFn scope can check the current level.
  let _currentStatusVerbosity = 'normal';
  function _resetCognitionMapsToStartNode() {
    _featureCapabilityMap.reset();
    _taskMindMap = ctx.createIdleTaskMindMap();
  }
  function _initTaskMindMap(inputTitle = '', finalInput = '') {
    try {
      const inferredSteps = ctx.extractPlanStepsFromText(finalInput || inputTitle, 8);
      _taskMindMap = ctx.createTaskMindMap({
        title: inputTitle,
        userInput: finalInput,
        steps: inferredSteps
      });
    } catch {
      _taskMindMap = ctx.createTaskMindMap({
        title: inputTitle || finalInput,
        userInput: finalInput
      });
    }
    return _taskMindMap;
  }
  function _renderTaskMindMap(reason = 'status') {
    const renderedAny = _renderCognitionMaps(reason);
    if (!renderedAny) {
      ctx.printInfo('认知双图不可用');
    }
    return renderedAny;
  }
  function _renderFeatureCapabilityMap() {
    const c = ctx.chalk();
    const lines = _featureCapabilityMap.renderLines();
    lines.forEach(line => {
      const text = String(line || '');
      if (/^Current Feature:/i.test(text)) {
        console.log(`    ${ctx.c.blue(text)}`);
        return;
      }
      if (/^Executable:/i.test(text)) {
        const state = text.split(':').slice(1).join(':').trim().toLowerCase();
        if (state === 'completed') {
          console.log(`    ${ctx.c.green(text)}`);
          return;
        }
        if (state === 'blocked') {
          console.log(`    ${ctx.c.red(text)}`);
          return;
        }
        if (state === 'running' || state === 'ready' || state === 'delegated') {
          console.log(`    ${ctx.c.blue(text)}`);
          return;
        }
      }
      if (/^Reason:/i.test(text) && /error|failed|blocked/i.test(text)) {
        console.log(`    ${ctx.c.red(text)}`);
        return;
      }
      console.log(`    ${text}`);
    });
  }
  function _renderTaskMindMapWithColors() {
    if (!_taskMindMap) {
      return;
    }
    try {
      const lines = _taskMindMap.renderColored();
      for (const line of lines) {
        console.log(`    ${line}`);
      }
    } catch {
      // Fallback: plain text rendering if colored rendering fails
      const lines = _taskMindMap.renderLines();
      for (const line of lines) {
        console.log(`    ${line}`);
      }
    }
  }
  function _renderCognitionMaps(reason = 'status') {
    const hasTaskMap = !!_taskMindMap;
    const hasFeatureMap = !!_featureCapabilityMap;
    if (!hasTaskMap && !hasFeatureMap) {
      return false;
    }
    console.log('');
    console.log(ctx.c.bold(`  认知双图 (${reason})`));
    console.log(ctx.c.dim('    AI 视角: 导航（能力图 + 任务图） | 用户视角: 地图（可随时查看）'));
    if (hasFeatureMap) {
      _renderFeatureCapabilityMap();
    }
    if (hasTaskMap) {
      _renderTaskMindMapWithColors();
    }
    console.log(ctx.c.dim('    提示: /mind show | /mind on | /mind off | /mind reset'));
    console.log('');
    return true;
  }
  function _printIntentAssuranceDebugSnapshot(snapshot, reason = 'live') {
    if (!snapshot) {
      ctx.printInfo(`暂无意图保护调试快照（自动展示: ${_intentAssuranceDebugEnabled ? '开启' : '关闭'}）`);
      return false;
    }
    const renderer = require('./aiRenderer');
    const sourceLabel = snapshot.source === 'external' ? '外部注入' : '实时提取';
    const targetLabel = snapshot.requestClass || sourceLabel;
    const headline = snapshot.shouldInject ? `${sourceLabel} | 已注入保护指令 | 约束 ${snapshot.constraintCount} · 锚点 ${snapshot.detailCount} · 尾部 ${snapshot.tailDetailCount}` : `${sourceLabel} | 未额外注入保护指令 | 直接按原始问题处理`;
    renderer.printStepLine(snapshot.shouldInject ? 'active' : 'done', '意图保护', targetLabel, headline);
    renderer.printStepDetail(`主目标: ${snapshot.primaryObjective || snapshot.summary || '未识别'}`, false);
    renderer.printStepDetail(`显式约束: ${snapshot.constraints.length > 0 ? snapshot.constraints.join(' | ') : '无'}`, false);
    renderer.printStepDetail(`细节锚点: ${snapshot.detailAnchors.length > 0 ? snapshot.detailAnchors.join(' | ') : '无'}`, false);
    renderer.printStepDetail(`尾部补充: ${snapshot.tailDetails.length > 0 ? snapshot.tailDetails.join(' | ') : '无'}`);
    if (reason === 'manual') {
      ctx.printInfo(`自动展示: ${_intentAssuranceDebugEnabled ? '开启' : '关闭'}`);
    }
    return true;
  }
  function _printTaskMindMapCompact(prefix = 'Task state') {
    if (!_taskMindMap) {
      return;
    }
    // Only show in detailed mode — these are internal diagnostics, not user-facing
    if (_currentStatusVerbosity !== 'detailed') {
      return;
    }
    try {
      const compact = _taskMindMap.getCompactStatus();
      console.log(ctx.c.dim(`  · ${prefix}: ${compact}`));
    } catch {
      /* best effort */
    }
  }
  function _printFeatureCapabilityCompact(prefix = 'Feature state') {
    // Only show in detailed mode — these are internal diagnostics, not user-facing
    if (_currentStatusVerbosity !== 'detailed') {
      return;
    }
    try {
      const compact = _featureCapabilityMap.getCompactStatus();
      console.log(ctx.c.dim(`  · ${prefix}: ${compact}`));
    } catch {
      /* best effort */
    }
  }
  function _buildTaskMindMapSteerMessage() {
    if (!_taskMindMap) {
      return '';
    }
    try {
      return _taskMindMap.buildAiSteerMessage();
    } catch {
      return '';
    }
  }
  function _buildFeatureCapabilitySteerMessage() {
    try {
      return _featureCapabilityMap.buildAiSteerMessage();
    } catch {
      return '';
    }
  }

  /**
   * Queue input during busy mode with paste merge.
   * Lines arriving within BUSY_QUEUE_MERGE_WINDOW_MS of each other are merged
   * into a single <pasted-content> block instead of creating separate queue
   * entries.  This handles terminals without bracketed paste support (e.g. SSH)
   * where pasted lines arrive as individual readline events spaced >400ms apart.
   */
  // 判定一条(已被 classifier 判为 steer 的)忙碌插话是否其实在「转向新话题」。
  // 复用纯叶子 busyTopicShift(内部用 overlap coefficient 比对包含度);token 由 memdir 的
  // SSOT tokenizer 生成、再经 memoryRecallTokens.enrichTokens 富化 CJK 二元组(缓解单字中文
  // 噪声),对称注入以保持叶子纯净。门控关 / 无基线 / memdir 异常 → 返 false(留 steer)。
  function _isBusyInterjectionNewTopic(interjectionText) {
    try {
      if (!_busyTurnText) {
        return false;
      }
      const memdir = require('../../../core/runtime/node/backend/src/memdir/memdir');
      let enrich = null;
      try {
        enrich = require('../../../core/runtime/node/backend/src/services/domain/memory/memoryEngine/memoryRecallTokens.js');
      } catch {
        /* 富化不可用则退回裸 token */
      }
      const tok = t => {
        const base = memdir._tokenizeForRecall(t);
        return enrich ? enrich.enrichTokens(base, t, process.env) : base;
      };
      return ctx._busyTopicShift.isNewTopicInterjection(tok(interjectionText), tok(_busyTurnText), process.env);
    } catch {
      return false; // fail-soft:判定绝不能拖垮忙碌插话路由
    }
  }
  function _busyQueueWithMerge(text) {
    _busyQueueAccum.push(text);
    _lastBusyMergeAt = Date.now();
    if (_busyQueueMergeTimer) {
      clearTimeout(_busyQueueMergeTimer);
    }
    _busyQueueMergeTimer = setTimeout(() => {
      _busyQueueMergeTimer = null;
      const lines = _busyQueueAccum;
      _busyQueueAccum = [];
      if (lines.length === 0) {
        return;
      }
      if (lines.length === 1) {
        // Single typed line — queue as-is (genuine single-line input during busy)
        _queuedInputs.push(lines[0]);
        const queuePreview = ctx._summarizeQueuedInputForDisplay(lines[0], 40);
        console.log(ctx.c.dim(`  ${ctx.DOT_PENDING} 已排队: "${queuePreview}" (队列: ${_queuedInputs.length})`));
        console.log(ctx.c.dim(`    ${ctx.TREE_LAST} AI 完成当前工作后自动处理，/i <内容> 可优先处理，Ctrl+C 可中断`));
        showBusyInterjectPrompt();
      } else {
        // Multiple lines merged — detected as paste.
        // Do NOT auto-queue. Instead, inject into readline as editable tag
        // so the user can add context before pressing Enter.
        const unwrapped = lines.map(l => {
          const m = ctx.PASTED_CONTENT_BLOCK_RE.exec(l);
          return m ? m[1] : l;
        });
        const merged = unwrapped.join('\n').trim();
        _storePendingPaste(merged, null, '', false);
      }
    }, BUSY_QUEUE_MERGE_WINDOW_MS);
    // Show immediate feedback for first line
    if (_busyQueueAccum.length === 1) {
      console.log(ctx.c.dim(`  ${ctx.DOT_PENDING} 输入接收中...（等待更多行以合并粘贴）`));
    }
  }

  // ── Bracketed paste detection ──
  const BRACKETED_PASTE_START = ['\u001b[200~', '[200~', '00~'];
  const BRACKETED_PASTE_END = ['\u001b[201~', '[201~', '01~'];
  const _pasteCapture = {
    active: false,
    lines: []
  };
  function _consumeBracketedPaste(rawLine) {
    const line = ctx._stripBracketArtifacts(String(rawLine || ''));
    if (!_pasteCapture.active) {
      const start = ctx._findFirstMarker(line, BRACKETED_PASTE_START);
      if (!start || start.idx > 2) {
        return {
          state: 'normal',
          text: line
        };
      }
      const withoutStart = line.slice(0, start.idx) + line.slice(start.idx + start.marker.length);
      const inlineEnd = ctx._findFirstMarker(withoutStart, BRACKETED_PASTE_END);
      if (inlineEnd) {
        const completed = (withoutStart.slice(0, inlineEnd.idx) + withoutStart.slice(inlineEnd.idx + inlineEnd.marker.length)).trim();
        return {
          state: 'completed',
          text: completed
        };
      }
      _pasteCapture.active = true;
      _pasteCapture.lines = [];
      if (withoutStart) {
        _pasteCapture.lines.push(withoutStart);
      }
      return {
        state: 'capturing',
        text: ''
      };
    }
    const end = ctx._findFirstMarker(line, BRACKETED_PASTE_END);
    if (end) {
      const chunk = line.slice(0, end.idx) + line.slice(end.idx + end.marker.length);
      if (chunk) {
        _pasteCapture.lines.push(chunk);
      }
      const completed = _pasteCapture.lines.join('\n').trim();
      _pasteCapture.active = false;
      _pasteCapture.lines = [];
      return {
        state: 'completed',
        text: completed
      };
    }
    _pasteCapture.lines.push(line);
    return {
      state: 'capturing',
      text: ''
    };
  }
  let _pasteCounter = 0; // Running paste ID for display
  const SHORT_PASTE_LINE_THRESHOLD = 5; // ≤ this many lines → show content directly

  function _injectPasteIntoLine(text, rlRef) {
    _pasteCounter++;
    const lineCount = text.split('\n').length; // bare/non-bare 分支判定(lineCount>1 ⟺ CC numLines>0,边界恒等)
    // Claude Code style: [Pasted text #N +M lines] inline in the prompt。
    // M = CC getPastedTextRefNumLines(换行数,"+2 not 3")经 pastedRefLineCountOr;
    // 门控关 → 逐字节回退本处历史的 split('\n').length。
    const _displayLines = require('./pastedRefLines').pastedRefLineCountOr(text, lineCount, process.env);
    const tag = lineCount > 1 ? `[Pasted text #${_pasteCounter} +${_displayLines} lines]` : `[Pasted text #${_pasteCounter}]`;
    // Write the tag into readline's line buffer so user can keep typing after it
    try {
      rlRef.write(tag);
    } catch {
      /* ignore */
    }
    return tag;
  }

  /**
   * Store pasted text as _pendingPaste and inject a tag into the prompt.
   * Works the same whether busy or not — user can add context then press Enter.
   *
   * Short pastes (≤ SHORT_PASTE_LINE_THRESHOLD lines): show actual content in
   * readline so user can edit it directly.
   * Long pastes: fold into [Pasted text #N +M lines] tag.
   *
   * @param {string} text - The pasted content
   * @param {Function} writeFn - The _origTtyWrite function (or rl.write fallback)
   * @param {string} [prefix] - Text the user had typed before pasting
   * @param {boolean} [autoCommittedLine] - Whether a trailing newline triggered a line event
   */
  function _storePendingPaste(text, writeFn, prefix, autoCommittedLine, suffix) {
    const lineCount = text.split('\n').length;
    const isShort = lineCount <= SHORT_PASTE_LINE_THRESHOLD && text.length <= 500;
    if (isShort) {
      // Short paste — show content directly in readline for inline editing
      _pendingPaste = null; // No need for pending — content is visible
      _pendingPasteTag = '';
      _pendingPasteSkipNextEmptySubmit = false;
      _pendingPasteHintedAt = 0;
      try {
        ctx.rl.write(null, {
          ctrl: true,
          name: 'u'
        });
      } catch {
        ctx.rl.line = '';
        ctx.rl.cursor = 0;
      }
      if (prefix) {
        try {
          (writeFn || ctx.rl.write.bind(ctx.rl))(prefix, undefined);
        } catch {
          /* ignore */
        }
      }
      // Write the actual paste content into readline
      const singleLine = text.replace(/\n/g, '  ');
      try {
        (writeFn || ctx.rl.write.bind(ctx.rl))(singleLine, undefined);
      } catch {
        /* ignore */
      }
      // Restore text that was after cursor before paste
      if (suffix) {
        try {
          (writeFn || ctx.rl.write.bind(ctx.rl))(suffix, undefined);
        } catch {
          /* ignore */
        }
      }
      return;
    }

    // Long paste — fold into tag (Claude Code style)
    _pendingPaste = text;
    _pendingPasteSkipNextEmptySubmit = !!autoCommittedLine;
    _pendingPasteHintedAt = 0;
    _pendingPasteSetAt = Date.now();
    _pasteCounter++;
    _pasteArchive.set(_pasteCounter, text); // Archive for later expansion
    // Prevent unbounded growth: keep only last 20 entries
    if (_pasteArchive.size > 20) {
      const oldest = _pasteArchive.keys().next().value;
      _pasteArchive.delete(oldest);
    }
    const tag = lineCount > 1 ? `[Pasted text #${_pasteCounter} +${require('./pastedRefLines').pastedRefLineCountOr(text, lineCount, process.env)} lines]` : `[Pasted text #${_pasteCounter}]`;
    _pendingPasteTag = tag;
    try {
      ctx.rl.write(null, {
        ctrl: true,
        name: 'u'
      });
    } catch {
      ctx.rl.line = '';
      ctx.rl.cursor = 0;
    }
    if (prefix) {
      try {
        (writeFn || ctx.rl.write.bind(ctx.rl))(prefix, undefined);
      } catch {
        /* ignore */
      }
    }
    try {
      (writeFn || ctx.rl.write.bind(ctx.rl))(tag, undefined);
    } catch {
      /* ignore */
    }
    // Restore text that was after cursor before paste
    if (suffix) {
      try {
        (writeFn || ctx.rl.write.bind(ctx.rl))(suffix, undefined);
      } catch {
        /* ignore */
      }
    }
    if (ctx._busy) {
      // Show hint so user knows they can add context
      console.log(ctx.c.dim(`  ↳ 已折叠粘贴 ${lineCount} 行，输入提示词后回车发送（将排队等待处理）`));
    }
  }
  function _shouldBatchInputLine(lineText = '') {
    if (INPUT_BATCH_MODE === 'always') {
      return true;
    }
    if (INPUT_BATCH_MODE === 'off') {
      return false;
    }
    // Auto mode is only meaningful in a live TTY. In tests and non-interactive
    // environments we already receive complete lines, so forcing a timer-based
    // re-emit adds latency and can delay deterministic local fast paths.
    if ((process.stdin && process.stdin.isTTY) !== true || (process.stdout && process.stdout.isTTY) !== true) {
      return false;
    }
    // In an interactive terminal, the 90ms (idle) / 400ms (busy) window lets
    // us detect multi-line paste before the first line gets executed. Single
    // lines that don't receive a follow-up within the window are re-emitted as
    // normal input — the only cost is a barely perceptible short delay.
    return true;
  }
  function _scheduleInputBatch(lineText, rlRef) {
    _inputBatchLines.push(String(lineText || ''));
    if (_inputBatchTimer) {
      clearTimeout(_inputBatchTimer);
    }
    const batchWindowMs = ctx._busy ? INPUT_BUSY_BATCH_WINDOW_MS : INPUT_BATCH_WINDOW_MS;
    _inputBatchTimer = setTimeout(() => {
      const merged = _inputBatchLines.join('\n').trim();
      const batchCount = _inputBatchLines.length;
      _inputBatchLines = [];
      _inputBatchTimer = null;
      if (!merged) {
        try {
          rlRef.prompt();
        } catch {
          /* ignore */
        }
        return;
      }
      // Single short line — pass through directly (busy: queue, not busy: emit)
      if (batchCount === 1 && merged.length < 180) {
        if (ctx._busy) {
          _busyQueueWithMerge(merged);
        } else {
          const savedOutput = rlRef.output;
          try {
            rlRef.output = null;
            rlRef.emit('line', `${INTERNAL_LINE_PREFIX}${merged}`);
          } catch (batchEmitErr) {
            // If the line handler threw synchronously (before its first await),
            // surface the error visibly — otherwise it becomes an uncaught
            // exception inside setTimeout that silently kills the input.
            ctx._busy = false;
            if (ctx._replFsm) {
              ctx._replFsm.fire('reset', {
                reason: 'line_handler_error'
              });
            }
            try {
              const errMsg = batchEmitErr?.message || String(batchEmitErr) || 'unknown error';
              console.error(`\n  \u2717 输入处理失败: ${errMsg}\n`);
            } catch {
              /* truly fatal */
            }
            try {
              rlRef.prompt();
            } catch {
              /* ignore */
            }
          } finally {
            rlRef.output = savedOutput;
          }
        }
        return;
      }
      // Multi-line or long content — detected as paste.
      // Use _storePendingPaste: inject tag, let user add context, Enter to send.
      _storePendingPaste(merged, null, '', false);
    }, batchWindowMs);
  }
  function _clearTransientInputState(rlRef) {
    if (_inputBatchTimer) {
      clearTimeout(_inputBatchTimer);
      _inputBatchTimer = null;
    }
    _inputBatchLines = [];
    if (_busyQueueMergeTimer) {
      clearTimeout(_busyQueueMergeTimer);
      _busyQueueMergeTimer = null;
    }
    _busyQueueAccum = [];
    // Clear raw paste detection state
    ctx._rawPasteActive = false;
    ctx._rawPasteBuf = [];
    if (ctx._rawPasteTimer) {
      clearTimeout(ctx._rawPasteTimer);
      ctx._rawPasteTimer = null;
    }
    // Clear burst paste detection state
    _burstActive = false;
    _burstBuf = '';
    _burstConsecutive = 0;
    _burstLastCharAt = 0;
    _burstWindowUntil = 0;
    if (_burstFlushTimer) {
      clearTimeout(_burstFlushTimer);
      _burstFlushTimer = null;
    }
    _pendingPaste = null;
    _pendingPasteTag = '';
    _pendingPasteSkipNextEmptySubmit = false;
    _pendingPasteHintedAt = 0;
    _pendingPasteSetAt = 0;
    _pasteCapturing = false;
    _pasteCapture.active = false;
    _pasteCapture.lines = [];
    _busyTypingUntil = 0;
    try {
      rlRef.write(null, {
        ctrl: true,
        name: 'u'
      });
    } catch {
      rlRef.line = '';
    }
  }

  // ESC / 用户中断 → 取消执行中的工具:本轮 tool-use loop 的 abort controller(仅当门控
  // KHY_TOOL_ABORT_SIGNAL 开时创建,见 loopOptions 处)。_requestRelayCancel 一并 abort 它,
  // 使在途工具(长搜索/抓取/DB)立即松手、loop 迭代间断开本轮,而不必苦等工具 120s 硬超时。
  let _activeToolLoopAbort = null;
  function _requestRelayCancel(reason = 'Interrupted by user input') {
    let cancelled = false;
    try {
      if (_activeToolLoopAbort) {
        _activeToolLoopAbort.abort(reason);
        cancelled = true;
      }
    } catch {
      /* non-critical */
    }
    try {
      const aiMod = ctx.ai();
      if (aiMod && typeof aiMod.cancelActiveRequest === 'function') {
        cancelled = !!aiMod.cancelActiveRequest(reason) || cancelled;
      }
    } catch {
      /* non-critical */
    }
    try {
      const gateway = require('../../../core/runtime/node/backend/src/services/gateway/aiGateway');
      const relay = gateway.getRelayAdapter();
      if (relay && typeof relay.cancelPending === 'function') {
        cancelled = !!relay.cancelPending(reason) || cancelled;
      }
    } catch {
      /* non-critical */
    }
    return cancelled;
  }

  // 忙碌态中断逃生阀:在 _busy 状态下每次收到 Ctrl+C / Esc 时调用。返回 true 表示本次已升级为
  // 强制退出(调用方应立即 return,不再走优雅取消);返回 false 表示这是序列中的第 1 次(或门控关),
  // 调用方照常执行优雅取消。门控 KHY_BUSY_FORCE_EXIT 关 → 恒返 false → 逐字节回退到「只优雅取消」。
  function _maybeForceExitOnBusyInterrupt(sourceLabel) {
    try {
      if (!ctx._busyInterruptEscalation.busyForceExitEnabled(process.env)) {
        return false;
      }
      const threshold = ctx._busyInterruptEscalation.resolveThreshold(process.env);
      const windowMs = ctx._busyInterruptEscalation.resolveWindowMs(process.env);
      ctx._busyInterruptState = ctx._busyInterruptEscalation.nextBusyInterruptState(ctx._busyInterruptState, Date.now(), {
        threshold,
        windowMs
      });
      if (!ctx._busyInterruptState.shouldForceExit) {
        return false;
      }
    } catch {
      return false;
    } // 决策叶子异常 → 保守回退到优雅取消,绝不误杀

    // 逃生阀触发:优雅取消没能停下本轮 → 保存后强制退出(exit 130 = 标准 SIGINT 退出码)。
    try {
      _requestRelayCancel(`Force-exit via ${sourceLabel}`);
    } catch {
      /* best effort */
    }
    let savedMeta = null;
    try {
      savedMeta = ctx.ai().saveConversation();
    } catch {
      /* best effort */
    }
    try {
      ctx.saveHistory(ctx.history);
    } catch {
      /* best effort */
    }
    try {
      ctx.setTerminalTitle('');
    } catch {
      /* best effort */
    }
    try {
      leaveInputPromptFrame();
      console.log('');
      console.log(ctx.c.hex('#FF5252')(`  ${ctx.MASCOT_MINI} 已强制结束卡住的会话并退出 KHY`));
      ctx.printResumeRecoveryHints(savedMeta);
      ctx.printInterruptedTaskHint();
      console.log('');
    } catch {
      /* best effort — never block the hard exit on rendering */
    }
    try {
      _uninstallBusyPromptConsolePatch();
    } catch {
      /* best effort */
    }
    _intentionalExit = true;
    process.exit(130);
    return true; // unreachable, kept for control-flow clarity
  }

  // 图片分析等非流式 ai().chat 子流的首响应守护(image 变体)。这些子流走
  // `await ai().chat(prompt,{images})`,无 onChunk 流、无 markChunk——只一个长 await,期间交互
  // raw-mode 终端全静默(spinner 被 render-suppress),视觉级联(vision→OCR)最耗时最像卡死。
  // arm 于 await 前,返回句柄由调用方在 await 完成/异常处 disarm;delay 内答复仍未落地 → emit
  // 「收到你的图片,正在识别分析…」(既补窗口又即时确认图片已收到,反驳偶发「没收到图片」假阴性)。
  // 门控关(父门/子门)/叶缺失/异常 → 返回 null(逐字节回退无提示)。绝不抛。
  function _armImageAck() {
    try {
      if (!ctx._firstResponseAckVoice || typeof ctx._firstResponseAckVoice.createFirstResponseAckScheduler !== 'function') {
        return null;
      }
      const s = ctx._firstResponseAckVoice.createFirstResponseAckScheduler({
        turnIndex: ctx._replTurnAckSeq++,
        env: process.env,
        variant: 'image',
        deps: {
          emit: line => {
            if (!line) {
              return;
            }
            try {
              require('./aiRenderer').printStepDetail(line);
            } catch {
              /* 渲染失败不影响主流程 */
            }
          }
        }
      });
      s.arm();
      return s;
    } catch {
      return null;
    }
  }
  return {
    __replReturn: false,
    state: {
      _vimHandler: _vimHandler,
      bindInteractiveInputGuard: bindInteractiveInputGuard,
      _currentOp: _currentOp,
      _requestStart: _requestStart,
      _sessionTokens: _sessionTokens,
      _queryEngine: _queryEngine,
      _intentionalExit: _intentionalExit,
      _inquirerActive: _inquirerActive,
      inqPrompt: inqPrompt,
      _tipTimer: _tipTimer,
      _origPrompt: _origPrompt,
      _getPlainPrompt: _getPlainPrompt,
      _inputFrameEnabled: _inputFrameEnabled,
      _frameRendered: _frameRendered,
      _inputVisualRows: _inputVisualRows,
      _handleFooterResize: _handleFooterResize,
      leaveInputPromptFrame: leaveInputPromptFrame,
      _busyHintShownAt: _busyHintShownAt,
      _busyInterjectRequested: _busyInterjectRequested,
      _busyPromptSuppressedUntilInput: _busyPromptSuppressedUntilInput,
      _busyPromptVisible: _busyPromptVisible,
      _noteSpinnerLineDirty: _noteSpinnerLineDirty,
      _clearVisibleBusyPromptLine: _clearVisibleBusyPromptLine,
      _suppressBusyInterjectPromptUntilNextInput: _suppressBusyInterjectPromptUntilNextInput,
      showBusyInterjectPrompt: showBusyInterjectPrompt,
      _busyPromptRepaintPending: _busyPromptRepaintPending,
      _startBusyPromptKeepalive: _startBusyPromptKeepalive,
      _stopBusyPromptKeepalive: _stopBusyPromptKeepalive,
      _uninstallBusyPromptConsolePatch: _uninstallBusyPromptConsolePatch,
      showBusySlashMenu: showBusySlashMenu,
      recoverReadlineInput: recoverReadlineInput,
      _handleStatusBarResize: _handleStatusBarResize,
      _btwQueue: _btwQueue,
      _btwNote: _btwNote,
      _queuedInputs: _queuedInputs,
      _steerQueue: _steerQueue,
      _busyTurnText: _busyTurnText,
      _recentToolSigs: _recentToolSigs,
      _urgentSteerPending: _urgentSteerPending,
      _describeSteerLanding: _describeSteerLanding,
      _lastBusyEnterHintAt: _lastBusyEnterHintAt,
      INTERNAL_LINE_PREFIX: INTERNAL_LINE_PREFIX,
      _pendingPaste: _pendingPaste,
      _pendingPasteTag: _pendingPasteTag,
      _pendingPasteSkipNextEmptySubmit: _pendingPasteSkipNextEmptySubmit,
      _pendingPasteHintedAt: _pendingPasteHintedAt,
      _pendingPasteSetAt: _pendingPasteSetAt,
      _runShellEscape: _runShellEscape,
      _enqueueShellEscapeContext: _enqueueShellEscapeContext,
      _drainShellEscapeContext: _drainShellEscapeContext,
      _pasteCapturing: _pasteCapturing,
      _burstLastCharAt: _burstLastCharAt,
      _burstConsecutive: _burstConsecutive,
      _burstActive: _burstActive,
      _burstBuf: _burstBuf,
      _burstWindowUntil: _burstWindowUntil,
      _burstFlushTimer: _burstFlushTimer,
      _busyQueueMergeTimer: _busyQueueMergeTimer,
      _busyQueueAccum: _busyQueueAccum,
      PASTE_TAG_RE: PASTE_TAG_RE,
      _expandPasteTags: _expandPasteTags,
      _featureCapabilityMap: _featureCapabilityMap,
      _taskMindMap: _taskMindMap,
      _taskMindMapAutoShow: _taskMindMapAutoShow,
      _intentAssuranceDebugEnabled: _intentAssuranceDebugEnabled,
      _lastIntentAssuranceDebug: _lastIntentAssuranceDebug,
      _currentStatusVerbosity: _currentStatusVerbosity,
      _resetCognitionMapsToStartNode: _resetCognitionMapsToStartNode,
      _initTaskMindMap: _initTaskMindMap,
      _renderTaskMindMap: _renderTaskMindMap,
      _printIntentAssuranceDebugSnapshot: _printIntentAssuranceDebugSnapshot,
      _printTaskMindMapCompact: _printTaskMindMapCompact,
      _printFeatureCapabilityCompact: _printFeatureCapabilityCompact,
      _buildTaskMindMapSteerMessage: _buildTaskMindMapSteerMessage,
      _buildFeatureCapabilitySteerMessage: _buildFeatureCapabilitySteerMessage,
      _isBusyInterjectionNewTopic: _isBusyInterjectionNewTopic,
      _busyQueueWithMerge: _busyQueueWithMerge,
      _consumeBracketedPaste: _consumeBracketedPaste,
      _injectPasteIntoLine: _injectPasteIntoLine,
      _storePendingPaste: _storePendingPaste,
      _shouldBatchInputLine: _shouldBatchInputLine,
      _scheduleInputBatch: _scheduleInputBatch,
      _clearTransientInputState: _clearTransientInputState,
      _activeToolLoopAbort: _activeToolLoopAbort,
      _requestRelayCancel: _requestRelayCancel,
      _maybeForceExitOnBusyInterrupt: _maybeForceExitOnBusyInterrupt,
      _armImageAck: _armImageAck
    }
  };
}

module.exports = { setupReplInput };
