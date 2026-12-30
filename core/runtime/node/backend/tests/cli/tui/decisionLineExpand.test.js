'use strict';

/**
 * decisionLineExpand.test — T-048 决策行（授权决定行）点击展开 + 门控回退。
 *
 * 用户实测原话：「这三个点的地方要能点击展开，并且鼠标悬浮要高亮」。
 * 本文件钉**投影层**（transcriptLines，纯叶子）的四条契约：
 *   ① argSummary 被截断的决策行 → folds 产出 `{kind:'decision', key, full}` 锚点，
 *      full 是**未截断原文**（展开必须真的多显示内容，否则功能等于没做）；
 *   ② 门控 KHY_DECISION_LINE_EXPAND=0 → 无锚点、无提示、渲染逐字节回退今日
 *      （与改动前的实现同输出，见下方「字节回退」用例的期望值是硬编码的今日形态）；
 *   ③ 展开态（expandedDecision / Ctrl+O showAll）→ 完整 input 缩进多行，不撑爆宽度；
 *   ④ 三数组恒同长 + 门控全开 vs 全关的金帧差异**只有**可点提示那一处。
 *
 * 悬浮高亮（Viewport.linePropsAt 的 hoverRow）与 App.js 的点击/1003 接线在
 * decisionLineHover.test.js（同目录）与 tests/tui/decisionLineHoverRender.test.js。
 *
 * Run: `node --test tests/cli/tui/decisionLineExpand.test.js`
 */

const test = require('node:test');
const assert = require('node:assert');

const tl = require('../../../../../../../terminal/src/cli/tui/transcriptLines');
const cardClick = require('../../../../../../../terminal/src/cli/tui/ink-components/cardClick');
const { linePropsAt } = require('../../../../../../../terminal/src/cli/tui/ink-components/Viewport');

const EXPAND_GATE = 'KHY_DECISION_LINE_EXPAND';
const HOVER_GATE = 'KHY_DECISION_LINE_HOVER';

// 用户截图同族：网关 control input 的语义摘要 action · scope · resource。
const RESOURCE = 'Get-ChildItem -Path "D:\\Portable\\2-tools" -Directory | Select-Object -First 5';
const FULL = `process · process · ${RESOURCE}`;
const SUMMARY = FULL.slice(0, 59) + '…'; // 数据层 60 字帽（59 + …）

const decisionMsg = (extra = {}) => ({
  role: 'decision',
  uuid: 'd1',
  decision: 'allow',
  tool: 'PowerShell',
  argSummary: SUMMARY,
  argFull: FULL,
  ...extra,
});

const project = (msgs, opts = {}) =>
  tl.buildTranscriptLineRecords(msgs, { cols: 60, ...opts });

// ── ① 折叠锚点 ───────────────────────────────────────────────────────────────

test('被截断的决策行 → folds 产 {kind:decision, key, full}，full 是未截断原文', () => {
  const rec = project([decisionMsg()]);
  const marks = rec.folds.filter(Boolean);
  assert.ok(marks.length >= 1, '截断的决策行必须带锚点');
  for (const m of marks) {
    assert.equal(m.kind, 'decision');
    assert.equal(m.key, 'd1');
    assert.equal(m.full, FULL, 'full 必须是未截断原文，而不是再截一次的同一份');
    assert.ok(!m.body, '折叠态锚点不是正文行（lineClickAt 要放行它）');
  }
  // 折叠行被 _wrap 折成多行时**每一行**都挂锚点（整条决定是一个可点单元）。
  assert.ok(rec.lines.length >= 2, '该行在 60 列下应被折成多行');
  // T-045 主动线分区:首行是 dim 分区标签(「── 权限决定 ──」),它**不进 folds**
  // (标签不可折叠/不可点,锚点口径保持干净)—— 锚点覆盖除标签外的每一行。
  assert.equal(
    rec.folds.filter(Boolean).length,
    rec.lines.length - 1,
    '除分区标签行外每一行都带锚点'
  );
  // 折叠态头部行 = 今日形态 + 点击提示。
  assert.ok(rec.lines.join('').includes('…'), '折叠态保留省略号');
  assert.ok(rec.lines.join('').endsWith('（点击展开）'), '折叠态带点击提示');
});

test('锚点 key 用消息 keyBase（无 uuid 时退化为下标，与 thinking 同命名空间）', () => {
  const withUuid = project([decisionMsg()]);
  assert.equal(withUuid.folds.find(Boolean).key, 'd1');
  const noUuid = project([decisionMsg({ uuid: undefined })]);
  assert.equal(noUuid.folds.find(Boolean).key, 'i0', '无 uuid ⇒ 下标 key（messages 位移时整体清空）');
});

test('没被截断 / 无 argFull 的旧记录 → 不挂锚点（不许每行都变成按钮）', () => {
  // argFull === argSummary（未被裁）
  const short = project([decisionMsg({ argSummary: 'ls -la', argFull: 'ls -la' })]);
  assert.equal(short.folds.filter(Boolean).length, 0);
  // T-045 主动线分区:决定行进 decision 区,首行是 dim 标签(门控默认开)。
  assert.deepStrictEqual(short.lines, ['── 权限决定 ──', '  ✓ 已批准：PowerShell(ls -la)']);
  // 旧记录（T-048 之前的会话）没有 argFull 字段
  const legacy = project([{ role: 'decision', decision: 'deny', tool: 'rm', argSummary: '-rf /' }]);
  assert.equal(legacy.folds.filter(Boolean).length, 0);
  assert.deepStrictEqual(legacy.lines, ['── 权限决定 ──', '  ✗ 已拒绝：rm(-rf /)']);
  // 完全没有 arg
  const bare = project([{ role: 'decision', decision: 'discuss', tool: 'tool' }]);
  assert.equal(bare.folds.filter(Boolean).length, 0);
  assert.deepStrictEqual(bare.lines, ['── 权限决定 ──', '  ✻ 先一起讨论：tool']);
});

// ── ② 门控回退 ───────────────────────────────────────────────────────────────

test('门控 KHY_DECISION_LINE_EXPAND=0 → 无锚点、无提示、逐字节回退今日', () => {
  const rec = project([decisionMsg()], { env: { [EXPAND_GATE]: '0' } });
  assert.equal(rec.folds.filter(Boolean).length, 0, '门关 ⇒ 一个锚点都不挂');
  const joined = rec.lines.join('');
  assert.ok(!joined.includes('（点击展开）'), '门关 ⇒ 无点击提示');
  // 今日形态的硬编码期望：头部行 = 判词 + 工具 + (60 字摘要)，60 列折两行。
  // T-045 主动线分区:decision 区的 dim 标签行是唯一增量(门控默认开;两条门都关时
  // 它也随之消失 —— 见 tests/tui/transcriptLinesZones.test.js 的逐字节回退用例)。
  assert.deepStrictEqual(rec.lines, [
    '── 权限决定 ──',
    '  ✓ 已批准：PowerShell(process · process · Get-ChildItem -Pa',
    'th "D:\\Portable\\2-tool…)',
  ]);
});

test('门控全开 vs 全关：金帧差异只有「可点提示」那一处', () => {
  const on = project([decisionMsg()]);
  const off = project([decisionMsg()], { env: { [EXPAND_GATE]: '0' } });
  assert.equal(on.lines.length, off.lines.length, '行数相同（提示在同一行内，不增行）');
  // 逐行对比：门开时每行只可能在尾部多出「（点击展开）」。
  for (let i = 0; i < off.lines.length; i++) {
    const a = on.lines[i];
    const b = off.lines[i];
    assert.ok(
      a === b || a === b + '（点击展开）',
      `第 ${i} 行差异必须是「仅多提示」: on=${JSON.stringify(a)} off=${JSON.stringify(b)}`
    );
  }
  // roles 两侧恒等（门控不改角色）。
  assert.deepStrictEqual(on.roles, off.roles);
});

// ── ③ 展开态 ────────────────────────────────────────────────────────────────

test('点击展开（expandedDecision 含 key）→ 完整 input 缩进多行', () => {
  const folded = project([decisionMsg()]);
  const open = project([decisionMsg()], { expandedDecision: new Set(['d1']) });
  // 真的多显示内容
  assert.ok(
    open.lines.join('').length > folded.lines.join('').length,
    '展开后必须真的多显示内容'
  );
  // 展开态必须含完整参数原文（正文行带 4 列缩进，剥掉缩进后拼接即原文）。
  // T-045 主动线分区:lines[0] 是 dim 分区标签,头行落在 lines[1]。
  const bodyText = open.lines.slice(2).map((ln) => ln.slice(4)).join('');
  assert.ok(bodyText.includes(RESOURCE), '展开态必须含完整参数原文');
  assert.ok(bodyText.includes('Select-Object -First 5'), '展开态含被裁掉的那一半');
  // 头行 = 判词 + 工具（无括号摘要）；正文行 4 列缩进，宽度不撑爆（60 列预算）。
  assert.equal(open.lines[1], '  ✓ 已批准：PowerShell');
  for (const ln of open.lines.slice(2)) {
    assert.ok(ln.startsWith('    '), `正文行必须 4 列缩进: ${JSON.stringify(ln)}`);
  }
  // 锚点：头行可点（再点收起），正文行 body:true（lineClickAt 跳过）。
  assert.ok(open.folds[1] && open.folds[1].kind === 'decision' && !open.folds[1].body, '头行锚点可点');
  for (let i = 2; i < open.folds.length; i++) {
    assert.ok(open.folds[i] && open.folds[i].kind === 'decision' && open.folds[i].body, `正文行 ${i} 必须 body:true`);
  }
});

test('Ctrl+O（showAll 全局展开）对决策行渲染全文，与鼠标展开等价', () => {
  const viaClick = project([decisionMsg()], { expandedDecision: new Set(['d1']) });
  const viaCtrlO = project([decisionMsg()], { showAll: true });
  assert.deepStrictEqual(viaCtrlO.lines, viaClick.lines, 'Ctrl+O 与点击展开的行投影逐字节相同');
  assert.deepStrictEqual(viaCtrlO.folds, viaClick.folds, '锚点也相同');
});

test('expandedDecision 不含本行 key ⇒ 该行保持折叠（互不干涉）', () => {
  const rec = project([decisionMsg()], { expandedDecision: new Set(['other-key']) });
  assert.ok(rec.lines.join('').endsWith('（点击展开）'), '别的 key 不影响本行');
});

test('展开态正文行数硬上限：超限诚实标注丢了多少（绝不静默丢内容）', () => {
  const huge = 'x'.repeat(400 * 40); // 远超过 TOOL_BODY_LINE_CAP 行
  const rec = project([decisionMsg({ argFull: huge, argSummary: huge.slice(0, 59) + '…' })], {
    expandedDecision: new Set(['d1']),
  });
  const last = rec.lines[rec.lines.length - 1];
  assert.ok(/还有 \d+ 行未展开/.test(last), `超限必须标注: ${JSON.stringify(last)}`);
  assert.ok(last.includes(`单条上限 ${tl.TOOL_BODY_LINE_CAP} 行`), '标注带上限数字');
});

test('点击提示走调用方注入的 thinkingHint（与 App 的 _THINKING_CLICK_HINT 同一 plumbing）', () => {
  const rec = project([decisionMsg()], { thinkingHint: '（点我展开）' });
  assert.ok(rec.lines.join('').endsWith('（点我展开）'));
});

// ── ④ 平行数组不变量 ────────────────────────────────────────────────────────

test('三数组恒同长（lines/roles/folds）—— 一切形态下', () => {
  const variants = [
    project([decisionMsg()]),
    project([decisionMsg()], { env: { [EXPAND_GATE]: '0' } }),
    project([decisionMsg()], { expandedDecision: new Set(['d1']) }),
    project([decisionMsg()], { showAll: true }),
    project([
      { role: 'user', content: 'go' },
      decisionMsg(),
      { role: 'turn-stats', content: '✓ 1m30s · 3 工具' },
      { role: 'assistant', timeline: [{ type: 'thinking', text: '想一想' }] },
    ]),
  ];
  for (const rec of variants) {
    assert.equal(rec.lines.length, rec.roles.length);
    assert.equal(rec.lines.length, rec.folds.length);
  }
});

test('决策行与思考/工具摘要的展开态互不干涉（三套 key 空间）', () => {
  const msgs = [
    {
      role: 'assistant',
      uuid: 'a1',
      timeline: [
        { type: 'thinking', text: '先想' },
        // 直播路径的形态是单条 {type:'tool'}（tlPushTool 产物）；内联投影经
        // ProcessGroup.groupTimeline 并入相邻工具成组。
        { type: 'tool', tool: { name: 'Bash', input: { command: 'echo ' + 'x'.repeat(100) }, result: { success: true } } },
      ],
    },
    decisionMsg(),
  ];
  const rec = project(msgs, { expandedDecision: new Set(['d1']) });
  const kinds = rec.folds.filter(Boolean).map((f) => f.kind);
  assert.ok(kinds.includes('decision'), '决策锚点在');
  // 思考行与工具行保持折叠（它们的 key 不在各自 Set 里）。
  assert.ok(kinds.includes('thinking'), '思考折叠行仍在折叠态');
  const joined = rec.lines.join('');
  assert.ok(joined.includes('echo ' + 'x'.repeat(20)), '工具摘要折叠可见');
});

// ── 门控判据（cardClick 单一真源） ───────────────────────────────────────────

test('decisionLineExpandEnabled: unset 开；显式 falsy 族关', () => {
  assert.equal(cardClick.decisionLineExpandEnabled({}), true);
  assert.equal(cardClick.decisionLineExpandEnabled({ [EXPAND_GATE]: '' }), true);
  assert.equal(cardClick.decisionLineExpandEnabled(), true);
  for (const v of ['0', 'false', 'off', 'no', 'OFF', ' False ', 'No']) {
    assert.equal(cardClick.decisionLineExpandEnabled({ [EXPAND_GATE]: v }), false);
  }
  for (const v of ['1', 'true', 'on', 'anything']) {
    assert.equal(cardClick.decisionLineExpandEnabled({ [EXPAND_GATE]: v }), true);
  }
});

test('decisionLineHoverEnabled: unset 开；显式 falsy 族关', () => {
  assert.equal(cardClick.decisionLineHoverEnabled({}), true);
  for (const v of ['0', 'false', 'off', 'no']) {
    assert.equal(cardClick.decisionLineHoverEnabled({ [HOVER_GATE]: v }), false);
  }
});

// ── 悬浮高亮的 props 判据（Viewport.linePropsAt 第五参） ────────────────────

test('linePropsAt: hoverRow === rowIdx 且该行带 decision 锚点 ⇒ 整行上 hover 底色', () => {
  const folds = [null, { kind: 'decision', key: 'k' }, null];
  const props = linePropsAt(['decision'], 1, process.env, folds, 1);
  assert.deepStrictEqual(props, { backgroundColor: 'blue', color: 'white' });
});

test('linePropsAt: hover 只作用于被 hover 的那一行', () => {
  const folds = [
    { kind: 'decision', key: 'k1' },
    { kind: 'decision', key: 'k2' },
    { kind: 'decision', key: 'k3' },
  ];
  // hover 第 1 行：只有它带底色，其余恒 null。
  assert.deepStrictEqual(linePropsAt([], 1, process.env, folds, 1), {
    backgroundColor: 'blue',
    color: 'white',
  });
  assert.equal(linePropsAt([], 0, process.env, folds, 1), null);
  assert.equal(linePropsAt([], 2, process.env, folds, 1), null);
});

test('linePropsAt: 非 decision 锚点（thinking/overflow）不因 hover 上色', () => {
  assert.deepStrictEqual(linePropsAt(['assistant'], 0, process.env, [{ kind: 'thinking', key: 'k' }], 0), {
    backgroundColor: '#241f38',
  });
  assert.equal(linePropsAt(['assistant'], 0, process.env, [{ kind: 'overflow', key: 'k' }], 0), null);
  assert.equal(linePropsAt(['assistant'], 0, process.env, [null], 0), null);
});

test('linePropsAt: hoverRow 不传/传 null ⇒ 不加任何 prop（逐字节回退硬承诺）', () => {
  const folds = [{ kind: 'decision', key: 'k' }];
  // 四参旧调用形状：decision 行也恒 null。
  assert.equal(linePropsAt(['decision'], 0, process.env, folds), null);
  assert.equal(linePropsAt(['decision'], 0, process.env, folds, null), null);
  // user 行的米白底不受 hover 缺省影响（旧形状逐字节不变）。
  assert.deepStrictEqual(linePropsAt(['user'], 0, process.env, null, 0), {
    backgroundColor: '#F0EAD6',
    color: '#1A1A1A',
    bold: true,
  });
});

// ── App.js 接线守卫（源码形状锁，与 menuHover.test.js 同范式） ───────────────

test('App 接线：lineClickAt 认识 decision 锚点并 toggle 进 expandedDecision', () => {
  const fs = require('fs');
  const path = require('path');
  const appSrc = fs.readFileSync(
    path.resolve(__dirname, '../../../../../../../terminal/src/cli/tui/ink-components/App.js'),
    'utf8'
  );
  // kind 判据纳入 decision
  assert.ok(
    /anchor\.kind === 'thinking' \|\| anchor\.kind === 'overflow' \|\| anchor\.kind === 'decision'/.test(appSrc),
    'lineClickAt 的可点 kind 判据必须包含 decision'
  );
  // toggle 三分支：decision → setExpandedDecision
  assert.ok(
    /kind === 'thinking'\s*\?\s*setExpandedThinking\s*:\s*kind === 'decision'\s*\?\s*setExpandedDecision\s*:\s*setExpandedOverflow/.test(appSrc),
    'toggle 必须把 decision 分派到 setExpandedDecision'
  );
  // expandedDecision 状态与 messages 清空
  assert.ok(/const \[expandedDecision, setExpandedDecision\] = React\.useState/.test(appSrc));
  assert.ok(/setExpandedDecision\(\(prev\) => \(prev\.size === 0 \? prev : new Set\(\)\)\)/.test(appSrc));
  // 投影两处调用 + deps 都带上 expandedDecision
  assert.ok((appSrc.match(/expandedDecision,/g) || []).length >= 3, '投影调用与 memo deps 都必须带 expandedDecision');
});

test('App 接线：dispatcher 悬停判据纳入本批门控；1003 字节 effect 门控可回退', () => {
  const fs = require('fs');
  const path = require('path');
  const appSrc = fs.readFileSync(
    path.resolve(__dirname, '../../../../../../../terminal/src/cli/tui/ink-components/App.js'),
    'utf8'
  );
  // dispatcher 初始 hover 档并入决策行门控结论
  assert.ok(
    /hover: _mouse\.mouseHoverEnabled\(process\.env\) \|\| _decisionHoverOn/.test(appSrc),
    'dispatcher 初始悬停档必须并入 _decisionHoverOn'
  );
  // 1003 字节 effect：门控关 ⇒ 整体早退（一个字节都不写）
  assert.ok(
    /if \(!_decisionHoverOn\) return undefined;/.test(appSrc),
    '门控关时 effect 必须早退（不写 1003、不 setHover）'
  );
  // 只追加 1003 一个 bit（不重写整组，否则打回 select 档）
  assert.ok(
    /(?:process\.stdout\.write|_writeTerminalBytes)\('\\x1b\[\?1003h'\)/.test(appSrc),
    'effect 只写 1003h'
  );
  // 与菜单悬停的协调：deps 含 _menuHoverOn/_menuHoverWanted（菜单关闭不带走 1003）
  assert.ok(
    /\[_decisionHoverOn, _menuHoverOn, _menuHoverWanted\]/.test(appSrc),
    'effect deps 必须含菜单悬停两个量（联合口径收尾）'
  );
  // lineHoverAt 门控 + Viewport props 接线（门控关 ⇒ 每行返 null 的三元形态；
  // 判据/谓词在模块级 _decisionHoverHandler）
  assert.ok(
    /_decisionHoverOn\s*\?\s*_decisionHoverHandler\(/.test(appSrc),
    'lineHoverAt 门控开时才产 handler（三元收尾）'
  );
  assert.ok(
    /function _decisionHoverHandler\(rowIdx, folds, setHoveredLine\)/.test(appSrc),
    '模块级 _decisionHoverHandler 在场（行下标闭包携带，无坐标反查）'
  );
  assert.ok(/hoveredLine,\s*\n\s*lineHoverAt,/.test(appSrc), 'Viewport 必须收到 hoveredLine 与 lineHoverAt');
});

test('App 接线：菜单悬停 effect 仍在其后收尾（定义序保证联合口径）', () => {
  const fs = require('fs');
  const path = require('path');
  const appSrc = fs.readFileSync(
    path.resolve(__dirname, '../../../../../../../terminal/src/cli/tui/ink-components/App.js'),
    'utf8'
  );
  const menuEffect = appSrc.indexOf('disp.setHover(_menuHoverWanted)');
  // 1003 字节的主体在模块级 _runDecisionHoverBytes；定义序判据看**调用点** —— 它
  // 必须出现在菜单 effect 之后（effect 按定义序执行，联合口径由本 effect 收尾）。
  const decisionEffect = appSrc.indexOf('_runDecisionHoverBytes(mouseDispatcherRef.current)');
  assert.ok(menuEffect > 0 && decisionEffect > 0, '两个 effect 的调用都在场');
  assert.ok(menuEffect < decisionEffect, '决策行 effect 必须定义在菜单 effect 之后（effect 按定义序执行）');
});
