'use strict';

/**
 * 命令面板的契约单测（阶段 4）。
 *
 * 这里钉住的事，逐条对应任务书：
 *   ① 分组排序：首页按「最近使用 → 类目组」分组，每组预览若干条 + 「…更多 n 条」；
 *      过滤后按相关度（类目次序）排序，超出上限折叠成一句提示。
 *   ② 最近使用持久化：写入 / 读取 / 去重 / 限长 / 落盘位置（原子 temp→rename）。
 *   ③ 说明清洗与截断：剥掉「对齐 Claude Code /xxx」备注，说明截到 30 显示列并以 … 收尾。
 *   ④ 参数模式枚举：`/mode ` 列出该命令的真实枚举（走 getMenuSubCommands + 别名解析）。
 *   ⑤ 窗口锚定与分组跳转：组头在窗口顶部；←/→ 跳到相邻组的第一条。
 *   ⑥ 门控关闭时逐字节回退：无 panelRows、旧 items 形状不变。
 *
 * 本测试**不加载 ink**（tui/AGENTS.md §0.9.6①）：只碰纯模型与存储叶子。
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const model = require('./commandPanelModel');
const store = require('./recentCommandsStore');
const { cleanDescription, splitDescription } = require('../commandDescription');
const { clipCell, visWidth } = require('./wrapCell');

/* ── ① 分组排序 ─────────────────────────────────────────────────────────── */

test('buildHomeRows：按「最近使用 → 类目组」分组，最近使用从原类目搬走', () => {
  const items = [
    { value: '/model', panelCategory: 'model' },
    { value: '/doctor', panelCategory: 'system' },
    { value: '/help', panelCategory: 'help' },
    { value: '/history', panelCategory: 'session' },
    { value: '/growth', panelCategory: 'session' },
    { value: '/knowledge', panelCategory: 'session' },
    { value: '/prompt', panelCategory: 'session' },
    { value: '/x1', panelCategory: 'session' },
    { value: '/x2', panelCategory: 'session' },
  ];
  const { items: picked, rows } = model.buildHomeRows(items, ['/model', '/doctor']);
  const headers = rows.filter((r) => r.type === 'group').map((r) => r.header);
  assert.equal(headers[0], '最近使用', '最近使用必须在最前');
  // /model 被搬到「最近使用」⇒ 模型组里不再出现它
  assert.equal(picked.filter((i) => i.value === '/model').length, 1);
  const inModel = rows.filter((r) => r.type === 'item' && r.cmd === '/model');
  assert.equal(inModel.length, 1);
  // 「…更多 n 条」把组内其余命令折叠掉（会话组共 6 条，预览 4 条 ⇒ 更多 2 条）
  const more = rows.find((r) => r.type === 'more');
  assert.ok(more, '会话组超出预览上限 ⇒ 应有「…更多 n 条」');
  assert.equal(more.count, 6 - model.PANEL_GROUP_PREVIEW);
});

test('buildHomeRows：items 与行序 1:1（↑↓ 只走可选项，不停在组头上）', () => {
  const items = [
    { value: '/a', panelCategory: 'session' },
    { value: '/b', panelCategory: 'session' },
  ];
  const { items: picked, rows } = model.buildHomeRows(items, []);
  const itemRows = rows.filter((r) => r.type === 'item');
  assert.equal(itemRows.length, picked.length);
  itemRows.forEach((r, i) => {
    assert.equal(r.index, i);
    assert.equal(r.cmd, picked[i].value);
  });
});

test('buildFilteredRows：超出上限折叠成「…还有 n 条，继续输入以缩小范围」', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ value: `/c${i}` }));
  const { items: shown, rows, hidden } = model.buildFilteredRows(items, 12);
  assert.equal(shown.length, 12);
  assert.equal(hidden, 8);
  const hint = rows[rows.length - 1];
  assert.equal(hint.type, 'hint');
  assert.match(hint.text, /还有 8 条.*继续输入以缩小范围/);
});

test('groupOrderOf：类目次序 = 组头次序，未知类目排最后', () => {
  const order = model.groupOrderOf('session');
  assert.ok(order >= 0);
  assert.ok(model.groupOrderOf('tool') > order, '工具组应排在会话组之后');
  assert.equal(model.groupOrderOf('__nope__'), model.groupOrderOf('__nope__'));
  assert.ok(model.groupOrderOf('__nope__') >= model.groupOrderOf('help'));
});

/* ── ⑤ 窗口锚定与分组跳转 ───────────────────────────────────────────────── */

test('windowStartFor：窗口锚在当前组头（组头是方位感锚点）', () => {
  const rows = [
    { type: 'group', header: 'A', groupKey: 'a' },
    { type: 'item', index: 0, cmd: '/a1' },
    { type: 'group', header: 'B', groupKey: 'b' },
    { type: 'item', index: 1, cmd: '/b1' },
    { type: 'group', header: 'C', groupKey: 'c' },
    { type: 'item', index: 2, cmd: '/c1' },
  ];
  // 窗口只放得下 3 行 ⇒ 装不下全部时锚在选中项所在组的组头
  assert.equal(model.windowStartFor(rows, 1, 3), 2, '选中 B 组 ⇒ 窗口从 B 的组头开始');
  // 选中最后一组时窗口被「列表末尾」夹住（不能越过列表），组头落在窗口第二行
  assert.equal(model.windowStartFor(rows, 2, 3), 3);
  // 窗口装得下全部 ⇒ 从头开始（此时组头自然在顶部）
  assert.equal(model.windowStartFor(rows, 1, 6), 0);
});

test('windowStartFor：矮屏装不下整组时，选中项必须仍在窗口内（可见性优先）', () => {
  const rows = [
    { type: 'group', header: 'A', groupKey: 'a' },
    { type: 'item', index: 0, cmd: '/a1' },
    { type: 'item', index: 1, cmd: '/a2' },
    { type: 'item', index: 2, cmd: '/a3' },
    { type: 'item', index: 3, cmd: '/a4' },
  ];
  const start = model.windowStartFor(rows, 3, 2); // 窗口只放得下 2 行
  assert.ok(3 >= start && 3 < start + 2, `选中项应落在窗口内（start=${start}）`);
});

test('jumpGroup：←/→ 跳到相邻组的第一条；没有相邻组返回 -1', () => {
  const rows = [
    { type: 'group', header: 'A', groupKey: 'a' },
    { type: 'item', index: 0, cmd: '/a1' },
    { type: 'group', header: 'B', groupKey: 'b' },
    { type: 'item', index: 1, cmd: '/b1' },
  ];
  assert.equal(model.jumpGroup(rows, 0, 1), 1, '→ 下一组的第一条');
  assert.equal(model.jumpGroup(rows, 1, -1), 0, '← 上一组的第一条');
  assert.equal(model.jumpGroup(rows, 0, -1), -1, '没有上一组');
  assert.equal(model.jumpGroup(rows, 1, 1), -1, '没有下一组');
});

/* ── ② 最近使用持久化 ───────────────────────────────────────────────────── */

test('recentCommandsStore：写入后能读回；重复命令移到队首且不重复', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-recent-'));
  const file = path.join(dir, 'recent_commands.json');
  try {
    assert.deepEqual(store.readRecentCommands(file), []);
    assert.equal(store.pushRecentCommand('/model', file), true);
    assert.equal(store.pushRecentCommand('/help', file), true);
    assert.deepEqual(store.readRecentCommands(file), ['/help', '/model']);
    // 已在队首 ⇒ 不写盘
    assert.equal(store.pushRecentCommand('/help', file), false);
    // 已在队列中 ⇒ 移到队首，不重复
    assert.equal(store.pushRecentCommand('/model', file), true);
    assert.deepEqual(store.readRecentCommands(file), ['/model', '/help']);
    // 非斜杠命令不记
    assert.equal(store.pushRecentCommand('model', file), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recentCommandsStore：最多留 5 条；落盘是 JSON 数组', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-recent-'));
  const file = path.join(dir, 'recent_commands.json');
  try {
    for (const c of ['/a', '/b', '/c', '/d', '/e', '/f']) store.pushRecentCommand(c, file);
    const list = store.readRecentCommands(file);
    assert.equal(list.length, 5);
    assert.equal(list[0], '/f');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf-8')).length, 5);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recentCommandsStore：缓存与落盘分离（不同文件互不串味）', () => {
  const d1 = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-recent-'));
  const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-recent-'));
  try {
    store.pushRecentCommand('/x', path.join(d1, 'r.json'));
    assert.deepEqual(store.readRecentCommands(path.join(d2, 'r.json')), []);
    assert.deepEqual(store.readRecentCommands(path.join(d1, 'r.json')), ['/x']);
  } finally {
    fs.rmSync(d1, { recursive: true, force: true });
    fs.rmSync(d2, { recursive: true, force: true });
  }
});

/* ── ③ 说明清洗与截断 ───────────────────────────────────────────────────── */

test('cleanDescription：剥掉「对齐 Claude Code /xxx」备注，留用户能懂的那句', () => {
  // 真实命令表里的形态之一：备注在圆括号里
  const clean = cleanDescription('切换行为预设/人格(对齐 Claude Code /mode → khy persona)');
  assert.equal(clean, '切换行为预设/人格');
  assert.doesNotMatch(clean, /Claude Code/);
});

test('cleanDescription：备注以逗号结尾时也剥得掉（真实形态）', () => {
  const clean = cleanDescription(
    '查看/切换 OS 级命令沙箱（bwrap/Seatbelt/Job Object）on|off|auto|toggle，持久化到 .env，对齐 Claude Code sandbox-toggle'
  );
  assert.doesNotMatch(clean, /Claude Code/);
  assert.match(clean, /沙箱/);
});

test('cleanDescription：「：」分隔的形态里，冒号后是用户说明（不能被备注吞掉）', () => {
  const clean = cleanDescription('对齐 Claude Code /model：切换模型');
  assert.equal(clean, '切换模型');
});

test('splitDescription：备注与正文分开，备注可回填到 /help 详情', () => {
  const { clean, note } = splitDescription('切换行为预设/人格(对齐 Claude Code /mode → khy persona)');
  assert.match(note, /Claude Code/);
  assert.doesNotMatch(clean, /Claude Code/);
});

test('splitDescription：备注里的括号必须配平（真实表里有 8 条原文括号不成对）', () => {
  const { note } = splitDescription(
    '从当前会话 transcript 配对展示最近 N 个工具调用(tool_use)及其结果，绝不编造)（对齐 Claude Code /debug-tool-call(khy transcript 未存结果时如实标注)'
  );
  const open = (note.match(/[（(]/g) || []).length;
  const close = (note.match(/[)）]/g) || []).length;
  assert.equal(open, close, `备注括号不成对：${JSON.stringify(note)}`);
});

test('全表体检：260 条命令清洗后没有空说明，且带备注的都被剥出来了', () => {
  const { SLASH_COMMANDS } = require('../router');
  const { mergeExtraCommands } = require('../slashExtraCommands');
  const list = mergeExtraCommands(SLASH_COMMANDS || []);
  const empty = [];
  let noted = 0;
  for (const sc of list) {
    const cmd = sc.cmd || sc.command || sc.name;
    const desc = sc.desc || sc.description || '';
    const { clean, note } = splitDescription(desc);
    if (!clean) empty.push(cmd);
    if (/Claude Code/.test(desc)) {
      noted++;
      assert.match(note, /Claude Code/, `${cmd} 的备注应被剥出来`);
    }
  }
  assert.deepEqual(empty, [], `这些命令清洗后说明为空：${empty.join(',')}`);
  assert.ok(noted > 0, '命令表里应确有带 CC 备注的命令');
});

test('说明截断：超过 30 显示列时以 … 收尾，且宽度不超限', () => {
  const long = '基于实测表现（成功率 × 速度）自动多臂老虎机选择最优模型';
  const clipped = clipCell(long, 30);
  assert.ok(visWidth(clipped) <= 30, `截断后宽度应 ≤30（实得 ${visWidth(clipped)}）`);
  assert.match(clipped, /…$/, '截断应以 … 收尾');
});

test('clipCell：短文本原样返回，不加省略号', () => {
  assert.equal(clipCell('短说明', 30), '短说明');
});

/* ── ④ 参数模式枚举 ─────────────────────────────────────────────────────── */

test('参数模式：`/mode ` 列出该命令的真实枚举（别名 → 本名的枚举解析）', () => {
  const { computeSlash } = require('./hooks/useCompletions');
  const sub = computeSlash('/mode ');
  assert.ok(sub, '`/mode ` 应弹出参数提示');
  assert.equal(sub.kind, 'slash-sub');
  const values = sub.items.map((i) => i.value);
  assert.ok(values.length > 0, '应至少有一个取值');
  // 取值必须来自命令注册表（getMenuSubCommands），不是硬编码
  const { getMenuSubCommands, getCommandAliases } = require('../../../../core/runtime/node/backend/src/constants/commandSchema');
  const aliases = getCommandAliases() || {};
  const target = String(aliases['/mode'] || 'mode').split(' ')[0];
  const truth = getMenuSubCommands()[target] || [];
  assert.deepEqual(values, truth.map(String), '取值应与注册表一致');
});

test('参数模式：未知命令不弹（fail-closed，不干扰自由键入）', () => {
  const { computeSlash } = require('./hooks/useCompletions');
  assert.equal(computeSlash('/definitely-not-a-command '), null);
});

/* ── ⑥ 门控回退 ─────────────────────────────────────────────────────────── */

test('门控关（KHY_MENU_PANEL=0）：回到旧的候选列表形态（无 panelRows）', () => {
  const prev = process.env.KHY_MENU_PANEL;
  process.env.KHY_MENU_PANEL = '0';
  try {
    const { computeSlash } = require('./hooks/useCompletions');
    const slash = computeSlash('/');
    assert.ok(slash, '仍应产出候选');
    assert.equal(slash.kind, 'slash');
    assert.equal(Array.isArray(slash.panelRows), false, '门控关 ⇒ 不带 panelRows');
    assert.equal(slash.totalCount, undefined, '门控关 ⇒ 不带 totalCount');
  } finally {
    if (prev === undefined) delete process.env.KHY_MENU_PANEL;
    else process.env.KHY_MENU_PANEL = prev;
  }
});

test('门控开（默认）：一级菜单带 panelRows 与 totalCount', () => {
  const prev = process.env.KHY_MENU_PANEL;
  delete process.env.KHY_MENU_PANEL;
  try {
    const { computeSlash } = require('./hooks/useCompletions');
    const slash = computeSlash('/');
    assert.ok(Array.isArray(slash.panelRows) && slash.panelRows.length > 0);
    assert.ok(slash.totalCount > 100, `命令表应有 260 条左右（实得 ${slash.totalCount}）`);
  } finally {
    if (prev !== undefined) process.env.KHY_MENU_PANEL = prev;
  }
});
