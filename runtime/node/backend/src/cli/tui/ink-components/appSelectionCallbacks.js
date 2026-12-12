'use strict';

function createOnSelectEvent(getContext) {
  let ctx;
  return (kind, ev) => {
    if (!ctx) ctx = getContext();
    
    const sel = ctx._selectMod;
    if (!sel || !ev) {
      return;
    }
    // 视口偏移:与渲染用的是同一个值(见 Viewport 的 clampedScroll 推导)。
    // 这里读 ref 而不是 state —— useInput 的 handler 在 render 早期闭包,读 state
    // 会拿到本帧的旧值。
    const total = Math.max(0, Number(ctx._viewportTotalLinesRef.current) || 0);
    // 盒子高 ≠ 内容行数:指示器占一行(见 Viewport 的 viewportContentRows)。
    // 这里若用盒子高,`offset` 在贴底态会比渲染侧的 `clampedScroll` 少 1,
    // 于是整屏选区整体上移一行 —— 与 BUG-24 同一类「两侧口径不一致」。
    const vp = require('./Viewport');
    const viewH = vp.viewportContentRows(
      Math.max(1, Number(ctx._viewportHeightRef.current) || 1),
      total
    );
    const rawScroll = ctx.previewLayoutActiveRef.current
      ? ctx._previewViewportScrollRef.current
      : ctx._mainViewportScrollRef.current;
    // ⚠ 偏移解析**只能**走 Viewport 的那个函数,不能在这里手写数字判断。
    // 贴底态存的是哨兵 `null`(默认值,即「跟随最新内容」),而 `Number(null) === 0`
    // —— 手写解析会把「贴底」误读成「停在顶部」,于是屏幕第 0 行映射到数组第 0 行,
    // 也就是**根本看不见的最早那几行**:用户拖动时反色不出现、复制出来的是陈年旧消息。
    const offset = vp.resolveViewportOffset(rawScroll, viewH, total);

    // 屏幕行 → 行数组下标:唯一的一次换算。**先减「视口首行的屏幕行」,再加 offset**。
    //
    // ⚠ `ev.row` 是**物理终端行**,不是「视口内第几行」。这两者从来不等价:
    //   ink 把 `<Static>` 横幅先写进屏幕,live 帧整体被推到它下面(实测 118 列、
    //   真 App:rows=40 时帧高 38 ⇒ 帧首行 1;rows=18 时帧高 16 ⇒ 帧首行 1 ——
    //   账本给帧留了 2 行余量,所以稳态就是 1 行),Preview 布局另有一行 Topbar
    //   画在视口上方。改动前把 `ev.row` 当成
    //   「视口内行」直接用 ⇒ 每次点击/拖选整体偏这么多行(用户看到的
    //   「指针在第 5 行却复制到第 6 行」)。
    //   校正值由鼠标事件入口每次重算并写入 ref(见 `_viewportScreenTopRef`);
    //   NaN(取不到 ink 账本)= 不校正,逐字节退回老行为。
    //
    // ⚠ 这里曾经写成 `- offset`,方向反了 —— 后果是「只要滚动过,选中的行就整体
    // 偏移」,用户一滚就选不中想选的东西,而且看起来像是随机选错行。
    // 真源在 Viewport.js:
    //     const start = clampedScroll;
    //     const visible = lines.slice(start, end);
    // 即**视口**第 0 行 = 数组下标 `clampedScroll` ⇒ `line = 视口行 + offset`。
    // 这条是端到端探针抓的(单测各自自洽,发现不了方向错误)。
    const _screenTop = Number.isFinite(ctx._viewportScreenTopRef.current)
      ? ctx._viewportScreenTopRef.current
      : 0;
    const rawLine = Math.trunc(Number(ev.row)) - _screenTop + offset;
    const displayCol = Math.max(0, Math.trunc(Number(ev.col)));
    // 绝对行 → 选区点。**换算必须放在最后一步做**,因为 `charColForDisplay`
    // 要按**该行的实际文本**把显示列折成字符下标 —— 边缘自动滚动会换行,提前算好
    // 的 col 属于滚动前的那一行。
    // 鼠标列是**显示列**(终端单元格,CJK 字占 2 格),而选区两端与 extractText
    // 都按**字符下标**工作 —— 不换算就是「拖选选不中、复制比选中的多一截」,
    // 中文转录上差近一倍。换算口径真源见 `selection.js` 的 `charColForDisplay`。
    const toPoint = (absLine) => {
      const ln = Math.max(0, Math.min(Number(absLine) || 0, Math.max(0, total - 1)));
      return {
        line: ln,
        col: sel.charColForDisplay(ctx._mainContentLinesRef.current[ln], displayCol),
      };
    };
    let pt = toPoint(rawLine);

    if (kind === 'down') {
      ctx._selectingRef.current = true;
      // 新手势 → 先停掉可能还在跑的边缘滚动定时器(上一个手势被 resize/切视图
      // 打断时会留下一个仍在 tick 的表)。
      ctx._stopHoldScroll();
      // BUG-18: 新拖选开始 → 撤销可能挂着的「复制后自动清除」定时器,
      // 否则用户连续两次拖选时,第一次的定时器会把第二次的选区擦掉。
      clearTimeout(ctx._selectClearTimerRef.current);
      ctx._selectClearTimerRef.current = null;
      // ⚠ 三个 API 的签名都是 `(sel, line, col)` —— line 与 col **分开传**,
      // 不是传一个点对象。这里曾经写成 `beginSelection(sel, pt)`(传点),于是
      // `col` 是 undefined → `_point` 归零 → 选区永远从第 0 列开始。三层单测全绿,
      // 因为各层都自洽;是端到端探针把这条缝抓出来的。
      // 第四参 fp = T0(按下那一帧)的行原文(见本函数上方的指纹说明)。
      const t0 = ctx._mainContentLinesRef.current;
      ctx._selectFromLinesRef.current = Array.isArray(t0) ? t0 : null;
      ctx.setSelectRegion(
        sel.beginSelection(ctx._selectRegionRef.current, pt.line, pt.col, ctx._lineFpAt(t0, pt.line))
      );
      return;
    }
    if (kind === 'move') {
      if (!ctx._selectingRef.current) {
        // 没有拖选手势：这一「位移」只是鼠标移过。返回 undefined（未消费）让
        // dispatcher 把它交给悬停层 —— 菜单开着时要靠它给行高亮（2026-10-10
        // 用户报「悬停和点击对照不清晰」的根因：旧代码在这里之后仍被
        // `selectEnabled` 无条件吞掉，onMouseOver 一次都不触发）。
        return;
      }
      // 拖动位移**必到**:1002 每一点都上报(dispatcher 侧不限流)。
      //
      // ── A-09 拖到视口边缘自动滚动(2026-09-24 起改为「持续滚动」)──────────
      // 终端只会把指针报告到**窗口边界**为止:指针到了最后一行就不再产生新的行号,
      // 选区于是被一屏卡死 —— 用户看到的正是「能选中,但只能选当前这一页,
      // 跨页就复制不出来」。这里在每次位移上滚一格:滚动改的是偏移,而指针的
      // **屏幕行**不变 ⇒ 它对应的绝对行跟着走一格,于是锚点不动、活动端继续扩展。
      // 内容与视口等高的情形 delta 恒为 0,退化为「clamp 不崩」(A-09 允许的简化)。
      //
      // ⚠ 「每个位移事件滚一格」**单独存在时不足以跨页**:1002 只在指针位置变化时
      // 上报,指针一停(或拖出窗口)事件就断了,滚动随之停住。所以这里把每次位移的
      // 边缘判定喂给 hold-to-scroll 定时器:delta ±1 → 起表并持续滚;delta 0
      // (指针离开边缘 / 已滚到底)→ 停表。定时器重放的就是**这次**事件,因此它
      // 复用的正是下面这段算术,不存在第二套口径。
      const drag = vp.dragAutoScroll(rawLine, offset, viewH, total);
      ctx._lastDragEvRef.current = ev;
      const hold = ctx._holdScroller();
      if (hold) {
        hold.note(drag.delta);
      }
      if (drag.delta !== 0) {
        const step = drag.delta > 0 ? 'lineDown' : 'lineUp';
        const sticky = vp.applyStickyViewportAction(step, rawScroll, viewH, total);
        if (ctx.previewLayoutActiveRef.current) {
          ctx.setPreviewViewportScroll(sticky);
          ctx._previewViewportScrollRef.current = sticky;
        } else {
          ctx.setMainViewportScroll(sticky);
          ctx._mainViewportScrollRef.current = sticky;
        }
        pt = toPoint(drag.line);
      }
      // 活动端也带指纹(见上方说明):两端**各自**重定位;指纹取 T0 快照的同一行号。
      ctx.setSelectRegion(
        sel.extendSelection(
          ctx._selectRegionRef.current,
          pt.line,
          pt.col,
          ctx._lineFpAt(ctx._selectFromLinesRef.current, pt.line)
        )
      );
      // 拖动进行中 = 这一位移已被选择层消费。dispatcher 靠这个返回值决定是否还要
      // 把它交给悬停层（菜单期的高亮预览）—— 返回 true 就不会。
      return true;
    }
    if (kind === 'up') {
      if (!ctx._selectingRef.current) {
        return;
      }
      ctx._selectingRef.current = false;
      // 松手 = 手势结束 → 停掉边缘滚动定时器。**必须在这一支里做**:它下面有多个
      // `return`,漏一处就会留下一个还在 tick 的表,松手后视口继续自己滚。
      ctx._stopHoldScroll();
      // ⚠ 松手点**也要**算进选区(与 `CcApp` 同一条规则):1002 的位移上报是
      // 「尽力而为」,快速小拖动可能一个 `move` 都没到 —— 那样 head 还停在按下点,
      // 选区零宽,用户看到反色画出来了却复制不出东西(最迷惑的一种「复制失灵」)。
      // 按下点→松手点才是用户的真实意图。
      const dragged = sel.extendSelection(
        ctx._selectRegionRef.current,
        pt.line,
        pt.col,
        ctx._lineFpAt(ctx._selectFromLinesRef.current, pt.line)
      );
      const finished = sel.endSelection(dragged);
      // 零宽 = 一次普通点击,不当作选区(否则每次点空白都会留下一个闪烁空选区)。
      // `normalizeSelection` 对零宽返回 null,所以这里用 normalize 的结果做判据 ——
      // 与 extractText 内部同源,不会出现「画了但提取为空」的不一致。
      const range = sel.normalizeSelection(finished);
      if (!range) {
        // 零宽 = 一次普通点击 ⇒ **明确取消**既存选区(2026-09-24 用户主诉:
        // 「选择复制后点空白取消不掉」)。此前这里存的是零宽残迹(anchor==head),
        // 非空行上渲染无差异,但残迹落在**空行**上时 Viewport 会画出一条反色
        // 空行条(mid=' '),且语义上选区仍「活着」—— 点击等于取消,状态必须
        // 真空(探针实测:零宽残迹在空行 highlighted=true,清除态 false)。
        // 注意定时器已在 down 分支撤销,这里不重复。
        const cleared = sel.clearSelection();
        ctx.setSelectRegion(cleared);
        ctx._selectRegionRef.current = cleared;
        ctx._selectTextRef.current = '';
        // 零宽 → 这次手势**不是**选区 ⇒ 明确回答「没消费」,让 dispatcher 照旧触发
        // 点击(点工具卡片仍然要能展开)。返回值契约见 `mouseButtons.js` 的
        // `createMouseDispatcher` 文档。
        return false;
      }
      ctx.setSelectRegion(finished);
      ctx._selectRegionRef.current = finished;
      // 松手即定稿:提取文本 + 写剪贴板。**这是整条链路唯一的产出点** ——
      // 少了这一步就是「能拖不能复制」,正是用户报的症状。
      // `extractTextRelocated` = 先按内容指纹重定位再切片(见上方说明)。
      const text = sel.extractTextRelocated(
        ctx._mainContentLinesRef.current,
        ctx._selectFromLinesRef.current,
        finished
      );
      ctx._selectTextRef.current = text || '';
      if (ctx._selectClipEnabled(process.env) && text) {
        try {
          const clip = require('../utils/ccClipboard');
          clip.writeClipboard(text);
          // BUG-18:复制落剪贴板后,反色选区延时 1.5s 自动清除(对齐 Claude Code
          // 的「复制完成即消失」直觉);清除前用户若继续拖选/按键,cancel/down
          // 分支会撤销本定时器,不会把进行中的手势擦掉。
          clearTimeout(ctx._selectClearTimerRef.current);
          ctx._selectClearTimerRef.current = setTimeout(() => {
            ctx._selectClearTimerRef.current = null;
            const cleared = sel.clearSelection();
            ctx._selectRegionRef.current = cleared;
            ctx.setSelectRegion(cleared);
          }, ctx._SELECT_CLEAR_DELAY_MS);
        } catch {
          /* fail-soft —— 剪贴板失败绝不能连累 UI,用户至少还看得见选区 */
        }
      }
      // 选出了非空区间 ⇒ 这次手势被选择层消费掉了,dispatcher 不得再把它当点击
      // (否则在工具卡片上拖选文字会顺手把卡片展开 —— 探针 C3)。
      return true;
    }
    if (kind === 'cancel') {
      // 半截手势(窗口 resize / 切视图 / 任意键) → 丢弃,不留悬空选区。
      ctx._selectingRef.current = false;
      ctx._stopHoldScroll();
      // BUG-18: 取消同样要撤销自动清除定时器 —— 选区已被主动清掉,
      // 迟到的定时器只会再清一次(无害)但会持 ref 泄漏到卸载后。
      clearTimeout(ctx._selectClearTimerRef.current);
      ctx._selectClearTimerRef.current = null;
      const cleared = sel.clearSelection();
      ctx._selectRegionRef.current = cleared;
      ctx.setSelectRegion(cleared);
    }
    return false;
  
  };
}

function createPerformRewind(getContext) {
  let ctx;
  return (preselected, scope) => {
    if (!ctx) ctx = getContext();
    
      const target = preselected || ctx.rewindControl.selectLastUserTarget(ctx.query.messages);
      if (!target) {
        ctx.showHint('无可回溯的对话');
        return;
      }
      if (typeof ctx.query.rewind !== 'function') {
        ctx.showHint('回溯不可用');
        return;
      }
      let res;
      try {
        res = ctx.query.rewind(target, scope);
      } catch {
        res = null;
      }
      if (!res || !res.success) {
        ctx.showHint('回溯失败');
        return;
      }
      // Code-only scope keeps the conversation intact: skip the transcript truncation
      // and text reload, and surface a code-only notice. Every other scope (both /
      // conversation / gate-off) rewinds the conversation exactly as before.
      const conversationRewound = res.conversationRewound !== false;
      if (conversationRewound) {
        ctx.query.setMessages((m) => m.slice(0, target.idx));
        ctx.textInput.setText(String(target.content || ''));
      }
      // Notice routes through the rewindNotice leaf so a code rewind surfaces the
      // diff-stat it rolled back (CC parity). Gate off / no stat / require failure →
      // the plain legacy notices, byte-identical to before.
      let _notice;
      if (res.summarized) {
        // Summarize-from-here: transcript is intentionally NOT truncated (model
        // context was collapsed, visible scrollback stays). A durable notice makes
        // the divergence explicit rather than an ephemeral hint.
        const n = Number(res.summarizedCount) || 0;
        const summaryNotice = `已把此处及之后的 ${n} 条对话压缩为摘要（模型上下文已更新，界面记录保留）`;
        try {
          ctx.query.setMessages((m) => [
            ...m,
            { role: 'notice', content: summaryNotice, timestamp: Date.now() },
          ]);
        } catch {
          /* fail-soft: fall back to the hint below */
        }
        _notice = summaryNotice;
      } else if (!conversationRewound) {
        // Code-only: conversation preserved.
        let stat = '';
        if (res.codeDiffStats) {
          stat = `（+${res.codeDiffStats.additions}/-${res.codeDiffStats.deletions} 行）`;
        }
        _notice = res.codeRestored ? `已恢复代码${stat},对话保留` : '代码检查点不可用,未改动';
      } else {
        try {
          _notice = require('../../rewindNotice').buildRewindNotice(
            { codeRestored: res.codeRestored, stats: res.codeDiffStats },
            process.env
          );
        } catch {
          _notice = res.codeRestored
            ? '已回溯对话与代码，可编辑后重发'
            : '已回溯对话（代码检查点不可用），可编辑后重发';
        }
      }
      ctx.showHint(_notice);
    
  };
}

module.exports = {
    createOnSelectEvent,
    createPerformRewind,
};
