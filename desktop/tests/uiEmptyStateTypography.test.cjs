'use strict';

// uiEmptyStateTypography.test.cjs — P2-10 空态副标题中文词内断行、快捷动作语义混排
//
// 判据链（源码契约；不引入 jsdom——khyos-desktop 未安装该依赖，同 P0-2 测试的取舍）：
//   ① 副标题容器不得带会切断「重构」这类词的窄宽上限：max-w 换算像素必须装得下
//      默认副标题单行宽度（31 个全角字符 × text-sm 14px ≈ 434px）并留余量；
//      断行策略带 text-balance，窄视口均分两行不甩孤儿行；文案一个字节不动。
//   ② 快捷动作分两组：组间 gap 大于组内 gap；分组由 toAutomations 旗标派生
//      （数据驱动，不写死条目 id）；跳转类 pill 带「→ 自动化」去处提示；
//      两组共用同一 pill 样式与同一点击入口，交互语义不变。
//   ③ 令牌制：样式只走 globals.css 语义令牌，不出现十六进制色值或默认调色板类。
//   ④ 外科手术：P0-2 模型引导块与 P1-7 判据注释原样保留。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP_DIR = path.resolve(__dirname, '..');
const emptyStateSrc = fs.readFileSync(
  path.join(APP_DIR, 'src', 'renderer', 'components', 'ui', 'EmptyState.tsx'),
  'utf-8'
);

// 剥注释再断言样式与结构：判据注释里会引用旧形态的样貌，那不算「代码里还存在」。
// 与 uiEmptyStateWatermark.test.cjs 同款手法。
function stripComments(src) {
  return src
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '') // JSX {/* ... */}
    .replace(/\/\*[\s\S]*?\*\//g, '') // 普通块注释
    .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1'); // 行注释（避开 https:// 之类）
}

const code = stripComments(emptyStateSrc);

// ── ① 文案池：时段 × 条目数 × 主问候长度 × 禁用词 ─────────────────────
//
// 文案真源已从组件内硬编码迁到 welcomeCopy.json（运营可直接改）。这里只做
// 数据契约：六时段齐全、每时段 3–5 条、主问候 ≤12 字、禁用词 0 命中、
// 「好运/运气」每时段最多 1 条轻表达。

const WELCOME_JSON_PATH = path.join(APP_DIR, 'src', 'renderer', 'components', 'ui', 'welcomeCopy.json');
const welcomeData = JSON.parse(fs.readFileSync(WELCOME_JSON_PATH, 'utf-8'));
const SLOTS = ['dawn', 'morning', 'noon', 'afternoon', 'evening', 'night'];

test('文案池：六个时段齐全，每时段 3–5 条，主问候 ≤12 字', () => {
  for (const slot of SLOTS) {
    const lines = welcomeData.welcome[slot];
    assert.ok(Array.isArray(lines), `缺少时段 ${slot}`);
    assert.ok(lines.length >= 3 && lines.length <= 5, `${slot} 应有 3–5 条，实际 ${lines.length}`);
    for (const line of lines) {
      assert.ok(line.main && line.sub, `${slot} 的条目必须同时有 main/sub`);
      assert.ok([...line.main].length <= 12, `${slot} 主问候超过 12 字：${line.main}`);
    }
  }
});

test('文案池：禁用词 0 命中', () => {
  const text = JSON.stringify(welcomeData);
  for (const word of ['辛苦啦', '加油', '亲爱的', '宝子', '祝您愉快']) {
    assert.ok(!text.includes(word), `文案池不得出现「${word}」`);
  }
});

test('文案池：「好运/运气」每时段最多 1 条轻表达', () => {
  for (const slot of SLOTS) {
    const hits = welcomeData.welcome[slot].filter((line) => /好运|运气/.test(line.main + line.sub));
    assert.ok(
      hits.length <= 1,
      `${slot} 的好运表达超过 1 条：${hits.map((h) => h.main).join(' / ')}`
    );
  }
});

test('文案池：占位符与胶囊顺序覆盖全部六个时段', () => {
  for (const slot of SLOTS) {
    assert.ok(Array.isArray(welcomeData.placeholders[slot]) && welcomeData.placeholders[slot].length > 0, `缺少 ${slot} 占位符`);
    assert.ok(Array.isArray(welcomeData.quickActionOrder[slot]) && welcomeData.quickActionOrder[slot].length > 0, `缺少 ${slot} 胶囊顺序`);
  }
});

const WELCOME_LOGIC_PATH = path.join(APP_DIR, 'src', 'renderer', 'components', 'ui', 'welcomeCopy.ts');
const welcomeLogicSrc = fs.readFileSync(WELCOME_LOGIC_PATH, 'utf-8');

test('时段逻辑：六个边界、周五专属与周末排序规则在源码里可判定', () => {
  assert.match(welcomeLogicSrc, /hour >= 5 && hour < 9/, '清晨边界 05:00–09:00');
  assert.match(welcomeLogicSrc, /hour >= 9 && hour < 12/, '上午边界 09:00–12:00');
  assert.match(welcomeLogicSrc, /hour >= 12 && hour < 14/, '午间边界 12:00–14:00');
  assert.match(welcomeLogicSrc, /hour >= 14 && hour < 18/, '下午边界 14:00–18:00');
  assert.match(welcomeLogicSrc, /hour >= 18 && hour < 22/, '傍晚边界 18:00–22:00');
  assert.match(welcomeLogicSrc, /line\.days\?\.includes\(day\)/, '周五专属条目必须按星期过滤');
  assert.match(welcomeLogicSrc, /day === 0 \|\| day === 6/, '周末清晨/上午的胶囊排序必须有独立分支');
});

test('组件：问候/副文案从文案池抽取，不在组件内硬编码', () => {
  assert.match(code, /import \{ orderQuickActions, pickWelcomeLine, resolveTimeSlot \} from '\.\/welcomeCopy'/);
  assert.match(code, /const \[welcome\] = useState\(\(\) => pickWelcomeLine\(slot, now\)\)/);
  assert.match(code, /const textGreeting = greeting \?\? welcome\.main/);
  assert.match(code, /const textSubtitle = subtitle \?\? welcome\.sub/);
});

// 副标题容器宽度：按文案池里最长的一条算单行宽度，留 ≥48px 余量。
const longestSub = Math.max(
  ...SLOTS.flatMap((slot) => welcomeData.welcome[slot].map((line) => [...line.sub].length))
);
// text-sm = 0.875rem = 14px；globals.css 字体栈下 CJK 字形与全角标点进宽均为 1em。
const SUBTITLE_SINGLE_LINE_PX = longestSub * 14;
const SUBTITLE_MIN_HEADROOM_PX = 48;

const TAILWIND_MAX_W_PX = { xs: 320, sm: 384, md: 448, lg: 512, xl: 576, '2xl': 672, '3xl': 768 };

function maxWidthPx(className) {
  const arbitrary = className.match(/max-w-\[(\d+(?:\.\d+)?)px\]/);
  if (arbitrary) return Number(arbitrary[1]);
  const scale = className.match(/(?:^|\s)max-w-(3xl|2xl|xl|lg|md|sm|xs)(?:\s|$)/);
  assert.ok(scale, `className 必须带可解析的 max-w-*：${className}`);
  return TAILWIND_MAX_W_PX[scale[1]];
}

const subtitlePMatch = code.match(/<p\s+className="([^"]*)"\s*>\{textSubtitle\}<\/p>/);
const subtitleCls = subtitlePMatch ? subtitlePMatch[1] : '';

test('副标题：默认文案来自文案池，组件不再硬编码旧文案', () => {
  assert.ok(subtitlePMatch, '应能定位含 {textSubtitle} 的副标题段落');
  assert.match(code, /const textSubtitle = subtitle \?\? welcome\.sub/, '默认副标题必须从 welcomeCopy 抽取');
  assert.doesNotMatch(code, /有什么想让我帮忙的吗/, '组件里不得再硬编码旧副标题');
});

test('副标题：容器宽度装得下单行，不出现切断词组的窄宽上限', () => {
  assert.doesNotMatch(subtitleCls, /(?:^|\s)max-w-(?:xs|sm)(?:\s|$)/, '不得沿用 max-w-xs/max-w-sm 这类窄宽上限');
  const widthPx = maxWidthPx(subtitleCls);
  assert.ok(
    widthPx >= SUBTITLE_SINGLE_LINE_PX + SUBTITLE_MIN_HEADROOM_PX,
    `副标题容器 max-w=${widthPx}px，需 ≥ 最长单行 ${SUBTITLE_SINGLE_LINE_PX}px + 余量 ${SUBTITLE_MIN_HEADROOM_PX}px`
  );
});

test('副标题：断行策略带 text-balance（窄视口均分两行，不甩孤儿行）', () => {
  assert.match(subtitleCls, /(?:^|\s)text-balance(?:\s|$)/, '副标题必须带 text-balance');
});

// ── ② 快捷动作：两组 + 组间距 + 去处提示 ──────────────────────────────

const GAP_STEP_PX = 4; // Tailwind gap-{n} = n × 0.25rem
function gapPx(token) {
  const m = token.match(/^gap-(\d+(?:\.\d+)?)$/);
  assert.ok(m, `无法解析 gap 令牌：${token}`);
  return Number(m[1]) * GAP_STEP_PX;
}

// 外层容器 + 两个组容器共用此前缀；顺序即源码顺序（外层在前）。
const flexGaps = [...code.matchAll(/className="flex flex-wrap justify-center (gap-[\d.]+)"/g)].map((m) => m[1]);
// 渲染区：从快捷动作外层容器到 ModelPromptPicker 定义之前（P0-2 归属，不算本区）。
const quickRenderStart = code.indexOf('className="flex flex-wrap justify-center gap-');
const quickRenderEnd = code.indexOf('function ModelPromptPicker');
const quickRenderRegion = quickRenderStart >= 0 && quickRenderEnd > quickRenderStart
  ? code.slice(quickRenderStart, quickRenderEnd)
  : '';

test('快捷动作：分为两个组容器，组间 gap 大于组内 gap', () => {
  assert.equal(flexGaps.length, 3, '应有一个外层容器 + 两个组容器（填入提示词 / 跳转页面）');
  const outerGap = gapPx(flexGaps[0]);
  const groupGaps = flexGaps.slice(1).map(gapPx);
  assert.ok(outerGap > Math.max(...groupGaps), `组间 gap(${outerGap}px) 必须大于组内 gap(${groupGaps.join('/')}px)`);
  assert.equal(groupGaps[0], groupGaps[1], '两个组容器内部间距必须一致');
});

test('快捷动作：分组由 toAutomations 旗标派生，不写死条目 id', () => {
  assert.match(
    code,
    /orderedActions\.map\(\(item\) =>\s+item\.toAutomations \? null : renderActionPill\(item\)/,
    '填入提示词组从时段排序后的动作表派生，并排除跳转类条目'
  );
  assert.match(
    code,
    /orderedActions\.filter\(\(item\) => item\.toAutomations\)\.map\(renderActionPill\)/,
    '跳转页面组由同一旗标派生（数据驱动分组）'
  );
  assert.doesNotMatch(
    quickRenderRegion,
    /'(?:report|bugfix|ppt|review|doc|idle)'/,
    '快捷动作渲染区不得写死条目 id（分组语义必须可判定、随数据走）'
  );
});

test('快捷动作：跳转类 pill 带明确去处提示（与侧边导航同词汇）', () => {
  assert.match(
    code,
    /item\.toAutomations && <span className="text-foreground-muted">→ 自动化<\/span>/,
    '跳转类 pill 必须尾缀「→ 自动化」去处提示'
  );
});

test('快捷动作：QUICK_ACTIONS 预设 prompt 一个字节未动，标签改为场景短语', () => {
  const EXPECTED = [
    { id: 'report', label: '写周报', prompt: '总结本周工作进展：已完成 / 进行中 / 下周计划 / 风险与依赖，附关键数据与结论。' },
    { id: 'bugfix', label: '修个报错', prompt: '粘贴报错信息或日志，我来定位根因并给出最小修复：' },
    { id: 'ppt', label: '做份 PPT', prompt: '生成一份 PPT：主题 / 受众 / 页数 / 风格：' },
    { id: 'review', label: '过一遍代码', prompt: '审查以下代码，按「正确性 / 可读性 / 性能 / 安全」分级列出问题与改进建议，附修复示例：' },
    { id: 'doc', label: '补个文档', prompt: '为以下内容生成文档（README / API / 使用指南），说明目标读者与侧重：' },
    { id: 'idle', label: '挂个闲时任务' },
  ];
  for (const a of EXPECTED) {
    assert.ok(emptyStateSrc.includes(`id: '${a.id}'`), `条目 ${a.id} 必须保留`);
    assert.ok(emptyStateSrc.includes(`label: '${a.label}'`), `条目 ${a.id} 的 label 必须改为场景短语`);
    if (a.prompt) {
      assert.ok(emptyStateSrc.includes(`prompt: '${a.prompt}'`), `条目 ${a.id} 的 preset prompt 不得改动`);
    }
  }
  assert.ok(emptyStateSrc.includes('toAutomations: true'), '跳转类条目必须保留 toAutomations 旗标');
});

// ── ③ 点击语义原样（不改交互） ────────────────────────────────────────

test('快捷动作：点击入口与分支原样（handleCard 语义未改）', () => {
  assert.match(code, /const handleCard = \(action: QuickAction\) => \{/, 'handleCard 必须保留');
  assert.match(code, /if \(action\.toAutomations\) \{\s*window\.location\.hash = '#\/automations'/, '跳转分支仍是置 hash 去 #/automations');
  assert.match(code, /if \(action\.prompt && onQuickAction\) \{\s*onQuickAction\(action\.prompt\)/, '填入分支仍是 onQuickAction(action.prompt)');
  assert.equal(
    (code.match(/onClick=\{\(\) => handleCard\(item\)\}/g) ?? []).length,
    1,
    '两组 pill 必须共用同一点击入口（renderActionPill），不得出现第二条 onClick 路径'
  );
});

// ── ④ 令牌制：不得硬编码色值 ─────────────────────────────────────────

test('样式只用语义令牌：无十六进制色值、无默认调色板类', () => {
  assert.doesNotMatch(code, /#[0-9a-fA-F]{3,8}\b/, '不得硬编码十六进制色值');
  assert.doesNotMatch(
    code,
    /(?:text|bg|border|ring|from|via|to)-(?:red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\d{2,3}\b/,
    '不得使用 Tailwind 默认调色板类（颜色一律走 globals.css 语义令牌）'
  );
});

// ── ⑤ 外科手术：P0-2 模型引导块与 P1-7 判据注释原样保留 ──────────────

// needsModelPrompt 门槛必须「恰好」是两个条件（判据同 uiEmptyStateModelPrompt
// .test.cjs 与 uiEmptyStateWatermark.test.cjs）：曾出现追加
// `&& catalog.options.length === 0` 的死代码变体，`!selectedId\b` 式前缀匹配
// 抓不到——`\b` 不阻止在行尾追加条件。故把整条声明（含换行续写）取出、
// 归一化空白后与唯一合法形态比对：同行追加、删条件、换行续写追加都会转红。
function needsModelPromptDecl(src) {
  const lines = src.split(/\r?\n/);
  const start = lines.findIndex((l) => /^\s*const needsModelPrompt\s*=/.test(l));
  if (start < 0) return null;
  let stmt = lines[start].trim();
  for (let i = start + 1; i < lines.length; i++) {
    const next = lines[i].trim();
    const continues = /^(?:&&|\|\||\?\?|[?:+.])/.test(next) || /[&|?:=+.[(]$/.test(stmt);
    if (!continues) break;
    stmt += ` ${next}`;
  }
  return stmt.replace(/\s+/g, ' ');
}

test('P0-2 模型引导块未被本条目改动', () => {
  assert.match(emptyStateSrc, /\{needsModelPrompt && \(/, 'P0-2 引导块渲染路径必须保留');
  assert.match(emptyStateSrc, /<ModelPromptPicker options=\{catalog\.options\} error=\{catalog\.error\} \/>/, 'ModelPromptPicker 接线必须保留');
  assert.equal(
    needsModelPromptDecl(emptyStateSrc),
    'const needsModelPrompt = !catalog.loading && !selectedId',
    'P0-2 门槛不得被本条目改动：必须恰好是「未加载中 且 未选中」两个条件（追加 catalog.options 会让 picker 选项分支变死代码，删掉 !catalog.loading 会把「还没采回来」说成「没有模型」）'
  );
});

test('P1-7 判据注释原样保留（注释即真源，防顺手回退）', () => {
  assert.match(emptyStateSrc, /P1-7：右上角斜杠水印已移除/, 'P1-7 判据注释必须保留');
  assert.match(emptyStateSrc, /契约见 tests\/uiEmptyStateWatermark\.test\.cjs/, 'P1-7 对契约测试的指向必须保留');
});
