'use strict';

function createMainContentLines(getContext) {
  let ctx;
  return () => {
    if (!ctx) ctx = getContext();
    
    if (ctx.transcriptOpen) return [];
    // 排版宽度必须等于**实际渲染列宽**,否则行会在视口里二次软换行:按全宽折好的行落进
    // 「cols − 看板宽」的左列 → 视觉行数超出视口高度 → live 区触顶 → ink 全屏清屏(备屏下
    // 即「转录被整片抹掉」)。树内看板存在时用 sidebarLayout.mainColumnCols 的口径。
    const cols = ctx._mainContentCols;
    const lines = [];
    // 流式思考段的行下标(**平移前**,CAP 在下面统一平移)。只在本 memo 内存活,
    // 算完即写进 `_streamThinkingRowsRef`。
    const _streamThinkingRows = [];
    // 展开态下流式思考**正文行**的下标(同样只在本 memo 内存活)。与上面那个数组
    // 一对:anchor 行可点切换折叠,正文行不可点但带底色 —— 两套下标必须分开记。
    const _streamThinkingBodyRows = [];
    // T-045 主动线分区(live 侧):门控判据 + 标签行推送助手。判据取投影层的单一真源
    // (transcriptLines.activeLineZonesEnabled,默认开);叶子缺失 ⇒ false ⇒ 一个标签
    // 都不插(与今日逐字节一致 —— 「叶子加载不了」也落到同一条路上)。
    // 文案同样取投影层 zoneLabelLine(六个区的标签单一真源,不另写一份)。
    const _zonesOn =
      ctx._transcriptLines && typeof ctx._transcriptLines.activeLineZonesEnabled === 'function'
        ? ctx._transcriptLines.activeLineZonesEnabled(process.env)
        : false;
    // 标签行只记下标、不参与任何点击/hover(纯呈现分隔)。下标在 push 时记绝对値,
    // 与 _streamThinkingRows 同一口径(CAP 平移在下面统一做)。
    const _liveZoneRows = [];
    const _pushZoneLabel = (zone) => {
      if (!_zonesOn) {
        return;
      }
      const label =
        ctx._transcriptLines && typeof ctx._transcriptLines.zoneLabelLine === 'function'
          ? ctx._transcriptLines.zoneLabelLine(zone)
          : '';
      if (!label) {
        return; // 未知区不造文案
      }
      _liveZoneRows.push(lines.length);
      lines.push(label);
    };

    // 1) committed messages 投影为行(复用 transcriptLines 的渲染逻辑)。
    //    正常路径直接复用 _committedRecords.lines —— buildTranscriptLines 本就是
    //    buildTranscriptLineRecords(...).lines,同一份投影、逐字节相同。
    if (ctx._committedRecords) {
      for (const ln of ctx._committedRecords.lines) {
        lines.push(ln);
      }
    } else if (ctx._transcriptLines && ctx.query.messages.length > 0) {
      // 兜底:投影函数缺失/抛错时退回行投影,行照常出,只是没有 roles/folds。
      const committedLines = ctx._transcriptLines.buildTranscriptLines(ctx.query.messages, {
        cols,
        showAll: ctx.expanded,
        renderMarkdown: ctx.Transcript.renderMarkdown,
        summarizeTool: ctx.ToolLines.summarizeArgs,
        expandedThinking: ctx.expandedThinking,
        expandedOverflow: ctx.expandedOverflow,
        expandedDecision: ctx.expandedDecision,
        thinkingHint: ctx._THINKING_CLICK_HINT,
      });
      for (const ln of committedLines) {
        lines.push(ln);
      }
    }

    // 2) streaming 内容投影为行
    if (ctx.query.streaming) {
      const _tlItems = Array.isArray(ctx.query.streaming.timelineItems)
        ? ctx.query.streaming.timelineItems
        : null;
      if (_tlItems && _tlItems.length > 0) {
        const { buildTimelineRows } = require('../timelineItemsView');
        const { rows } = buildTimelineRows(_tlItems, {
          cols,
          expanded: false,
          expandedThinking: ctx.expandedThinking,
          renderMarkdown: ctx.Transcript && ctx.Transcript.renderMarkdown
            ? ctx.Transcript.renderMarkdown
            : undefined,
          keyBase: 'live',
        });
        for (const row of rows) {
          lines.push(row.text);
        }
      } else {
      // 流式文本段
      if (ctx.query.streaming.text) {
        // 按**显示宽度**折行(与 committed 区 buildTranscriptLines 的 cols 口径一致)。
        // 旧实现按 `tl.length`(字符数)切块,而 Viewport 用 overflow:hidden 截断而非
        // 再折行 ⇒ 中文每字≈2 列,切出的块实际≈2×cols 宽,右半被裁掉、看着像丢字。
        //
        // **增量折行**:memo 的 deps 含 query.streaming,而 useQueryBridge 每帧给
        // 新对象 ⇒ 每帧都对本轮**累积全文**重跑一次全量折行,一轮答复因此是 O(N²)。
        // 这里只扫新增尾巴,已折好的行与跨行 SGR 状态原地续用;换 turn / rewind /
        // 缩窗时 wrapCellIncremental 的 prefix 校验不过,自动退回全量。
        // 结果与全量逐字节相同(同一个 _scan),见 wrapCell.test.js 的等价性用例。
        // state 是一次性的:_streamWrapRef 里那份会被本次调用原地消费掉,取用后立刻
        // 换成新 state;同一份 state 不可复用于第二个推演。
        const _sw = ctx.wrapCellIncremental(
          ctx._streamWrapRef.current,
          String(ctx.query.streaming.text),
          cols
        );
        ctx._streamWrapRef.current = _sw.state;
        for (const seg of _sw.lines) {
          lines.push(seg);
        }
      }
      // 思考段
      if (ctx.query.streaming.thinking) {
        // T-045 主动线分区:流式思考(折叠预览 / 展开态整块)归 thinking 区,
        // 标签行在块外第一行之前 —— 与 committed 侧投影层插的标签同文案同样式。
        _pushZoneLabel('thinking');
        // 展开态由 `expandedThinking` 驱动(lineClickAt 点这一行时写入同一个 Set),
        // 合成 key 见 `_STREAM_THINKING_KEY`。它是本 memo 的 dep,所以点一下就会
        // 重算本块 —— 这正是「点击流式思考行画面真的切换」的那根线。
        // 零新 env 门:门预算已透支(check-tui-gates 223/242),展开态只能由这个 Set 驱动。
        const _stOpen = !!(
          ctx.expandedThinking &&
          typeof ctx.expandedThinking.has === 'function' &&
          ctx.expandedThinking.has(ctx._STREAM_THINKING_KEY)
        );
        const _stBuild =
          _stOpen && ctx._transcriptLines && typeof ctx._transcriptLines.buildStreamThinkingExpansion === 'function'
            ? ctx._transcriptLines.buildStreamThinkingExpansion
            : null;
        if (_stBuild) {
          // 展开态:头行 + 折行正文。折行走**增量**单一真源(wrapCellIncremental),
          // 与上面的流式正文段同一个范式:每帧只扫新增尾巴,已折好的行原地续用 ——
          // 全量重折会让「一边展开一边思考」变成 O(N²),而 wrapCell 每个码点都要走
          // 一次 visWidth(内部还有一次 require),全量的代价在这条路上被放得更大。
          // state 专用一份(`_streamThinkWrapRef`),与正文段的 `_streamWrapRef` 不共用。
          const _stRaw = String(ctx.query.streaming.thinking).trim();
          // 冷折行的预算封顶:只折「必然填满 body 上限」的那一段前缀 —— 每行最多
          // `cols` 列、每字符至少 1 列 ⇒ `上限行数 × cols` 个字符一定折得出上限行数。
          // 没有它,点开一个已经积累了几万字的思考段就要先全量折一遍,那一下卡顿随轮次
          // 长度线性增长。**取前缀**是关键:文本继续增长时切片不变,增量续扫的前缀校验
          // 照样通过(取的若是尾部,每帧切片都会变,增量就废了)。
          const _stBudget =
            (Number(ctx._transcriptLines.STREAM_THINKING_BODY_CAP) || 40) * Math.max(20, cols || 80);
          let _stText = _stRaw;
          let _stCut = false;
          if (_stRaw.length > _stBudget) {
            _stCut = true;
            _stText = _stRaw.slice(0, _stBudget + 2);
            // 别把代理对劈开:wrapCell 按码点走,半个代理对会被当成一个字符打出乱码。
            if (/[\uD800-\uDBFF]$/.test(_stText)) {
              _stText = _stText.slice(0, -1);
            }
          }
          const _stw = ctx.wrapCellIncremental(ctx._streamThinkWrapRef.current, _stText, cols);
          ctx._streamThinkWrapRef.current = _stw.state;
          // 文案与行数封顶在 transcriptLines 的单一真源里;这里只做「记下标 + 拼进行数组」。
          // helper 缺失(投影模块没加载上)时上面 `_stBuild` 为 null ⇒ 落回折叠态,
          // 逐字节回退,不会因为少个函数就把思考段整块吞掉。
          const _st = _stBuild({ bodyLines: _stw.lines, truncated: _stCut });
          for (const off of _st.anchorRows) {
            _streamThinkingRows.push(lines.length + off);
          }
          for (const off of _st.bodyRows) {
            _streamThinkingBodyRows.push(lines.length + off);
          }
          for (const r of _st.rows) {
            lines.push(r);
          }
        } else {
          // 单行预览:换行压成空格后按**显示宽度**取窗口(旧 slice 按字符数,中文会超宽被裁)。
          // 窗口是**跟随尾部**的:每来一个 chunk,起点向右推进一格 ⇒ 读者看到的位置从左往右
          // 移动、旧字符从左侧移出。相位来自已累积的字符数,不是计时器 —— chunk 到达本身就
          // 让本 memo 重算(deps 含 query.streaming),所以推进免费、定格后自动静止。
          const _budget = Math.max(1, cols - 5); // 预留 '  ' 2 列 + '⋯ ' 2 列 + 1 列余量
          const _win = ctx._thinkingTailWindow(ctx.query.streaming.thinking, _budget);
          // 记下这一行的下标。有了它,`_mainContentRecords` 才能给流式思考行补
          // thinking 锚点:底色与 committed 折叠行同一真源
          // (userMessageStyle.thinkingLineTextProps),可点性复用 lineClickAt 的既有
          // 判据(`body` 缺省 = 可点的头行)。**折叠态刻意不加「点击展开」后缀** ——
          // 本行是思考原文的跟随尾部窗口而不是摘要,加后缀只会挤占窗口预算。
          _streamThinkingRows.push(lines.length);
          lines.push('  ' + (_win.headCut ? '⋯ ' : '') + _win.text);
        }
      }
      // 工具调用
      if (ctx.query.streaming.tools && ctx.query.streaming.tools.length > 0) {
        // T-045 主动线分区:直播工具行归 tool 区(与 committed 侧「── 工具 ──」
        // 同一标签;直播侧一条一行,commit 后由投影层的分组头接管)。
        _pushZoneLabel('tool');
        for (const tool of ctx.query.streaming.tools) {
          const name = tool.name || tool.toolName || 'tool';
          const summary = ctx.ToolLines.summarizeArgs ? ctx.ToolLines.summarizeArgs(tool) : '';
          const status = tool.result
            ? tool.result.isError
              ? '✗'
              : tool.result.severity === 'notice'
                ? ctx.NOTICE_GLYPH
                : '✓'
            : '●';
          lines.push(`  ${status} ${name}${summary ? ' ' + summary : ''}`);
        }
      }
      }
    }

    // 3) 活动指示(spinner / 队列 / 中断提示)
    // T-045 主动线分区:spinner 与队列提示同属 activity 区,共用**一个**标签行
    // (同一帧里这两行是同一活动的两行,插两个标签反而是噪声)。
    let _activityLabeled = false;
    if (ctx.busy && !ctx.awaitingUserChoice) {
      const spinnerLabel = ctx._turnPhaseLabel(
        ctx.query.turnPhase,
        ctx._getStatusLabel(ctx.query.status, ctx._liveActivity(ctx.query.status, ctx.query.streaming, ctx.query.statusDetail) || ctx._taskActivity())
      );
      if (spinnerLabel) {
        if (!_activityLabeled) {
          _activityLabeled = true;
          _pushZoneLabel('activity');
        }
        lines.push('  ◎ ' + spinnerLabel);
      }
    }
    if (ctx.query.queueLen > 0) {
      if (!_activityLabeled) {
        _activityLabeled = true;
        _pushZoneLabel('activity');
      }
      lines.push(`  ⋯ 已排 ${ctx.query.queueLen} 条待发`);
    }

    // 上限:防止超长会话爆内存(保留尾部)
    const CAP = 5000;
    if (lines.length > CAP) {
      const dropped = lines.length - CAP;
      const tail = lines.slice(lines.length - CAP);
      tail.unshift(`  ⋯ (已省略最早 ${dropped} 行)`);
      // 下标平移:前切掉 `dropped` 行 ⇒ +dropped;unshift 插一行 ⇒ −1。
      // 即 `新下标 = 旧下标 − dropped + 1`(CAP 分支的行数因此是 CAP+1)。
      // 平移后为负的行已被整段切掉,一律丢弃 —— 越界下标等于给别的行涂底色。
      // **过滤线是 `>= 1` 而不是 `>= 0`**:下标 0 被 unshift 的省略横幅占着,而
      // 「旧下标恰好 = dropped − 1」(即被切掉的最后一行)平移后正是 0 —— 放它过去
      // 就是给横幅涂上思考底色、还让它变成可点行。实测:一行思考 + 5000 行工具 ⇒
      // 平移出 0,横幅被误涂(见 works/data/khy/T4-transient/tmp/rev_cap_boundary.cjs)。
      ctx._streamThinkingRowsRef.current = _streamThinkingRows
        .map((r) => r - dropped + 1)
        .filter((r) => r >= 1);
      // 正文行走同一条平移/过滤线。**漏写这一处 = 展开态涂错行**:CAP 之后 anchor 与
      // 正文两套下标必须仍然互相对应,少平移一套就会把底色盖到无关行上。
      ctx._streamThinkingBodyRowsRef.current = _streamThinkingBodyRows
        .map((r) => r - dropped + 1)
        .filter((r) => r >= 1);
      // T-045 主动线分区:live 标签行走同一条 CAP 平移/过滤线(与上面两套同口径,
      // 漏平移 ⇒ 分区标签的 dim 底色盖到无关行上)。
      ctx._liveZoneRowsRef.current = _liveZoneRows.map((r) => r - dropped + 1).filter((r) => r >= 1);
      return tail;
    }
    ctx._streamThinkingRowsRef.current = _streamThinkingRows;
    ctx._streamThinkingBodyRowsRef.current = _streamThinkingBodyRows;
    // T-045 主动线分区:live 标签行的下标镜像(与行投影同一帧,供 _mainContentRecords
    // 补 zone 锚点 —— 与 _streamThinkingRowsRef 完全同范式)。
    ctx._liveZoneRowsRef.current = _liveZoneRows;
    return lines;
  
  };
}

module.exports = { createMainContentLines };
