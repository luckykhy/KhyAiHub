'use strict';

// uiComposerToolbarHierarchy.test.cjs — P1-3 输入区工具栏「读数 / 动作」视觉分层契约
// （2026-11-23 初版；同日修正轮）
//
// 问题：Composer 底部工具栏右侧的「状态簇（字数 / 上下文用量 / 后台任务，只读读数）」
// 与「动作簇（模式 / 强度 / 模型 / 停止 / 发送，可点控件）」此前同字号同色、簇间只隔
// gap-2（8px），用户分不清「上下文已用 0 / 总量 128K」这类读数与「安全访问 / 最高 /
// 选择模型」这类可点控件。
//
// 硬约束（2026-10-26 用户点名定，见 composerInputFrame.test.cjs 的 C1 断言）：框内
// 零线条 —— 分层只能靠色阶、间距、对齐，**不许加任何分隔线**。
//
// 修正轮（2026-11-23）：初版把三处读数前景色降到 --color-foreground-subtle（装饰级
// 3:1 档），但读数是**信息性文字**，按仓库自己的文字阶梯（globals.css：信息性文字
// 门槛 4.5:1；subtle 的 3:1 只给纯图形 / 纯标点；占位符都按 muted 不给豁免 ——
// works/ui-beautify/specs/text-contrast-spec.md §1 同口径）应走
// --color-foreground-muted。用 check-contrast.mjs 同一套公式实测 subtle 在 input /
// card 底上暗色 4.03 / 3.67、浅色 3.63 / 4.03，全部 < 4.5:1，已改回 muted（同些
// 底色实算 5.92~6.63:1）。故本契约的机器判据从「读数与控件令牌必须不同」改为：
//   ① 读数用满足 4.5:1 的 muted 档、不用 3:1 装饰档 subtle；控件同用 muted；
//      两簇区分**不靠对比度**，靠簇间距 / tabular-nums / 读数无 chevron；
//   ② 可点读数（上下文用量 aria-haspopup="dialog"、后台任务 aria-haspopup="menu"）
//      保留 hover 提亮的可点 affordance，常态仍按读数渲染；
//   ③ 簇间距 gap-3（原 gap-2），工具栏行内无 border-t/border-b 分隔线；
//   ④ 窄窗换行结构不退化：右容器 flex-wrap、状态簇 min-w-0、动作簇 shrink-0；
//      另钉 P0-1 发送按钮禁用态未被本轮改动波及；
//   ⑤ 读数前景色对底部形态 input 底与 card 形态 card 底的对比度**实算** ≥4.5:1
//      （公式与主题合并逐字复制自 works/ui-beautify/check-contrast.mjs A 段，
//      每次跑测试从 globals.css 现文解析，不抄数）。
//
// 本契约走源码扫描（与 composerInputFrame / uiSendButtonDisabledState 同款做法）。

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { join } = require('node:path');

const projectRoot = join(__dirname, '..');
const read = (...parts) => {
  const file = join(projectRoot, ...parts);
  return existsSync(file) ? readFileSync(file, 'utf-8') : '';
};

const composerSrc = read('src', 'renderer', 'components', 'composer', 'Composer.tsx');
const modeSelectorSrc = read('src', 'renderer', 'components', 'composer', 'ModeSelector.tsx');
const globalsSrc = read('src', 'renderer', 'theme', 'globals.css');

// 信息性文字档（门槛 4.5:1）：读数与控件**同档** —— 修正轮（2026-11-23）裁定
// 分层不靠色阶（读数是信息性文字，按仓库文字阶梯走 muted；subtle 是 3:1 装饰档）。
const INFORMATIONAL_TOKEN = 'text-foreground-muted';
// 装饰档（门槛 3:1，仅纯图形 / 纯标点）：工具栏行内任何信息性文字不得使用。
const DECORATIVE_TOKEN = 'text-foreground-subtle';

// ── 块提取（锚点全部走代码结构，不依赖注释措辞） ──────────────────────

/** 状态簇块：gap-1 + min-w-0 的那个容器（读数全在这段里）。 */
const statusCluster = (() => {
  const m = composerSrc.match(/<div className="flex items-center gap-1 min-w-0">[\s\S]*?<\/div>/);
  assert.ok(m, 'Composer.tsx 里应能找到状态簇容器（flex items-center gap-1 min-w-0）');
  return m[0];
})();

/** 动作簇块：gap-1 + shrink-0 的那个容器（可点控件全在这段里）。 */
const actionCluster = (() => {
  const m = composerSrc.match(/<div className="flex items-center gap-1 shrink-0">[\s\S]*?<\/div>/);
  assert.ok(m, 'Composer.tsx 里应能找到动作簇容器（flex items-center gap-1 shrink-0）');
  return m[0];
})();

/** 工具栏行块：从「底部工具栏」注释到行收尾（发送按钮后三个 </div>）。 */
const toolbarRow = (() => {
  const m = composerSrc.match(/底部工具栏 — 左：添加上下文[\s\S]*?<\/button>\s*<\/div>\s*<\/div>\s*<\/div>/);
  assert.ok(m, 'Composer.tsx 里应能找到底部工具栏注释（工具栏行锚点）');
  return m[0];
})();

/** 发送按钮块（与 uiSendButtonDisabledState.test.cjs 同一锚点）。 */
const sendButton = (() => {
  const m = composerSrc.match(/<button\s+onClick=\{\(\) => handleSend\(\)\}[\s\S]*?<\/button>/);
  assert.ok(m, 'Composer.tsx 里应能找到 onClick={() => handleSend()} 的按钮');
  return m[0];
})();

/**
 * 取包含锚点文本的那个 <button …>…</button> 块：按 <button 切块后找锚点
 * （锚点在该按钮内唯一），切到第一个 </button> 收尾 —— class 在开标签里。
 */
const buttonBlockContaining = (src, anchor) => {
  const chunk = src.split(/(?=<button)/).find((c) => c.includes(anchor));
  assert.ok(chunk, `应能找到包含锚点「${anchor}」的 <button> 块`);
  return chunk.split('</button>')[0];
};

// ── ① 读数 / 控件：前景令牌分层 ───────────────────────────────────────

test('H1: 字数读数用 muted 档（信息性文字 4.5:1）+ tabular-nums', () => {
  const m = composerSrc.match(/<span className="[^"]*">\{input\.length\} 字<\/span>/);
  assert.ok(m, '应能找到字数读数 span（{input.length} 字）');
  assert.match(m[0], new RegExp(INFORMATIONAL_TOKEN), '字数读数是信息性文字，应走 muted 档（≥4.5:1）');
  assert.doesNotMatch(m[0], new RegExp(DECORATIVE_TOKEN), '字数读数不得用装饰档 foreground-subtle（3:1 档不承载信息性文字）');
  assert.match(m[0], /tabular-nums/, '字数读数应带 tabular-nums（数字刷新不跳动）');
});

test('H1: 上下文用量读数按 muted 档渲染，保留可点 affordance', () => {
  const btn = buttonBlockContaining(composerSrc, 'aria-haspopup="dialog"');
  assert.match(btn, new RegExp(INFORMATIONAL_TOKEN), '上下文用量按钮常态应按 muted 档渲染（信息性文字 ≥4.5:1）');
  assert.doesNotMatch(btn, new RegExp(DECORATIVE_TOKEN), '上下文用量不应降到装饰档 foreground-subtle —— 那是 3:1 档');
  assert.match(btn, /tabular-nums/, '上下文用量读数应带 tabular-nums');
  assert.match(btn, /hover:text-foreground/, '可点读数要保留 hover 提亮的 affordance');
  assert.match(btn, /aria-haspopup="dialog"/, '上下文用量按钮应保留 aria-haspopup="dialog"（读数可点开弹窗）');
});

test('H1: 后台任务读数按 muted 档渲染，保留可点 affordance', () => {
  // 锚点取 title 属性里的模板串（按钮独有）；「打开运行中的后台任务」这个说法
  // 同时出现在组件定义的注释里，会被切进上一个 <button> 块，不能作锚点。
  const btn = buttonBlockContaining(composerSrc, '后台任务：${label}');
  assert.match(btn, new RegExp(INFORMATIONAL_TOKEN), '后台任务按钮常态应按 muted 档渲染（信息性文字 ≥4.5:1）');
  assert.doesNotMatch(btn, new RegExp(DECORATIVE_TOKEN), '后台任务读数不应降到装饰档 foreground-subtle');
  assert.match(btn, /tabular-nums/, '后台任务计数应带 tabular-nums（3s 轮询刷新不跳动）');
  assert.match(btn, /hover:text-foreground/, '可点读数要保留 hover 提亮的 affordance');
  assert.match(btn, /aria-haspopup="menu"/, '后台任务按钮应保留 aria-haspopup="menu"（读数可点开面板）');
});

test('H1: 可点控件保持 muted 档（模式 / 强度 / 模型 / 只读 chip）', () => {
  const cases = [
    [modeSelectorSrc, '切换模式（当前', '模式选择器'],
    [composerSrc, '推理强度 (Ctrl+T)', '推理强度选择器'],
    [composerSrc, 'title="选择模型"', '模型选择器'],
    [composerSrc, '（只读）', '只读模型 chip'],
  ];
  for (const [src, anchor, label] of cases) {
    const btn = buttonBlockContaining(src, anchor);
    assert.match(btn, new RegExp(INFORMATIONAL_TOKEN), `${label}应保持信息性文字档 foreground-muted`);
    assert.doesNotMatch(btn, new RegExp(DECORATIVE_TOKEN), `${label}不应使用装饰档 foreground-subtle`);
  }
});

test('H1: 两簇都不使用装饰档 subtle（3:1 档不承载信息性文字）', () => {
  assert.doesNotMatch(statusCluster, new RegExp(DECORATIVE_TOKEN), '状态簇（读数）不得使用装饰档 text-foreground-subtle');
  assert.doesNotMatch(actionCluster, new RegExp(DECORATIVE_TOKEN), '动作簇（控件）不得使用装饰档 text-foreground-subtle');
});

test('H1: 读数与控件的区分不靠降到 3:1 档（靠间距 / tabular-nums / 无 chevron）', () => {
  // 分层手段逐条钉住（色阶已裁定不承担分层）：
  assert.match(statusCluster, /tabular-nums/, '读数应带 tabular-nums');
  assert.doesNotMatch(statusCluster, /chevron/, '读数不带 chevron（可点读数的可点性由 hover 提亮揭示）');
  // 控件的下拉属性由 chevron 揭示 —— 与读数形成形态差。chevron 在组件定义里，
  // 按钮块按锚点提取（模式选择器在 ModeSelector.tsx）。
  const chevronCases = [
    [modeSelectorSrc, '切换模式（当前', '模式选择器'],
    [composerSrc, '推理强度 (Ctrl+T)', '推理强度选择器'],
    [composerSrc, 'title="选择模型"', '模型选择器'],
  ];
  for (const [src, anchor, label] of chevronCases) {
    const btn = buttonBlockContaining(src, anchor);
    assert.match(btn, /chevron-down/, `${label}应带 chevron-down（与无 chevron 的读数形成形态区分）`);
  }
  // 簇间距差（右容器 gap-3 vs 簇内 gap-1）由 H3 钉住，此处不重复。
});

// ── ② 语义令牌真源（globals.css 三层同登记 + 工具类存在 + 无硬编码色值） ──

/** 取顶层块的块体（块以行首 } 收尾，与 globals.css 现状一致）。 */
const blockBody = (headRe) => {
  const m = new RegExp(headRe.source + '\\s*\\{([\\s\\S]*?)\\n\\}').exec(globalsSrc);
  assert.ok(m, `globals.css 应能找到匹配 ${headRe} 的块`);
  return m[1];
};

/** 从块体取令牌的不透明 hex 字面值（非 hex / var() 引用一律视为未登记）。 */
const tokenValue = (block, name) => {
  const m = new RegExp(`${name}\\s*:\\s*(#[0-9a-fA-F]{6})\\s*;`).exec(block);
  assert.ok(m, `块里应登记不透明 #rrggbb 字面值 ${name}（找不到或不是 hex 字面值）`);
  return m[1];
};

const THEME_BLOCKS = [/@theme/, /:root, \.dark, \.theme-zai-dark/, /\.theme-zai-light/];

test('H2: 读数/控件两档前景令牌在 @theme / :root / .theme-zai-light 三层同登记', () => {
  for (const head of THEME_BLOCKS) {
    const block = blockBody(head);
    tokenValue(block, '--color-foreground-subtle');
    tokenValue(block, '--color-foreground-muted');
  }
});

test('H2: 同一主题内两档令牌取值不同（层级差真实存在，不是同色两名）', () => {
  for (const head of THEME_BLOCKS) {
    const block = blockBody(head);
    assert.notEqual(
      tokenValue(block, '--color-foreground-subtle'),
      tokenValue(block, '--color-foreground-muted'),
      `${head.source} 块里 subtle 与 muted 必须不同值`
    );
  }
});

test('H2: globals.css 提供两档前景的工具类（缺一个 Tailwind 不生成且不报错）', () => {
  assert.match(globalsSrc, /\.text-foreground-subtle\s*\{\s*color:\s*var\(--color-foreground-subtle\)/, '应有 .text-foreground-subtle 工具类');
  assert.match(globalsSrc, /\.text-foreground-muted\s*\{\s*color:\s*var\(--color-foreground-muted\)/, '应有 .text-foreground-muted 工具类');
});

test('H2: 工具栏行内无硬编码色值（一律走语义令牌）', () => {
  assert.doesNotMatch(toolbarRow, /#[0-9a-fA-F]{3,8}\b/, '工具栏行不得出现硬编码 hex 色值');
});

// ── ③ 簇间距 + 框内零线条 ─────────────────────────────────────────────

test('H3: 簇间距 gap-3（原 gap-2），右容器保留 flex-wrap + justify-end', () => {
  assert.match(
    composerSrc,
    /<div className="flex items-center gap-3 flex-wrap justify-end min-w-0">/,
    '右侧容器簇间距应为 gap-3（12px），并保留 flex-wrap / justify-end / min-w-0'
  );
  assert.doesNotMatch(composerSrc, /flex items-center gap-2 flex-wrap justify-end/, '不应回退到 gap-2 的等权间距');
});

test('H3: 簇内仍为 gap-1（间距差体现层次：簇间 12px、簇内 4px）', () => {
  assert.match(statusCluster, /flex items-center gap-1 min-w-0/, '状态簇应保留 gap-1 + min-w-0');
  assert.match(actionCluster, /flex items-center gap-1 shrink-0/, '动作簇应保留 gap-1 + shrink-0');
});

test('H3: 工具栏行内无 border-t/border-b 分隔线（框内零线条，2026-10-26 人定）', () => {
  assert.doesNotMatch(toolbarRow, /border-t\b|border-b\b/, '工具栏行不得画上/下边框线 —— 分层只靠色阶与间距');
});

// ── ④ 窄窗换行结构不退化 + P0-1 不回归 ───────────────────────────────

test('H4: 窄窗换行让位结构保留（flex-wrap / min-w-0 / shrink-0）', () => {
  assert.match(toolbarRow, /flex-wrap/, '右容器应保留 flex-wrap（窄窗换行）');
  assert.match(toolbarRow, /justify-end/, '右容器应保留 justify-end（换行后两簇各自右对齐）');
  assert.match(statusCluster, /min-w-0/, '状态簇应保留 min-w-0（窄窗可收缩让位）');
  assert.match(actionCluster, /shrink-0/, '动作簇应保留 shrink-0（不被压缩拆散）');
});

test('H4: 发送按钮保留 shrink-0 + whitespace-nowrap（窄窗不被拆散挤出）', () => {
  assert.match(sendButton, /shrink-0/, '发送按钮应保留 shrink-0');
  assert.match(sendButton, /whitespace-nowrap/, '发送按钮应保留 whitespace-nowrap');
});

test('H4: P0-1 发送按钮禁用态未被本轮改动波及', () => {
  assert.match(
    composerSrc,
    /const sendDisabled = inFlight \|\| \(!input\.trim\(\) && attachments\.length === 0\)/,
    'sendDisabled 单一真源表达式应保持不变'
  );
  assert.match(sendButton, /aria-disabled=\{sendDisabled\}/, '发送按钮应保留 aria-disabled={sendDisabled}');
  assert.match(sendButton, /disabled:bg-primary-disabled-bg/, '发送按钮禁用态应保留 disabled:bg-primary-disabled-bg');
  assert.match(sendButton, /disabled:text-primary-disabled-fg/, '发送按钮禁用态应保留 disabled:text-primary-disabled-fg');
});

// ── ⑤ 读数前景色对比度实算（信息性文字 ≥4.5:1，修正轮新增） ────────────
//
// 颜色四函数（parseHex / over / luminance / contrast）与主题合并
// （loadThemeVars：暗色 = @theme + :root,.dark,.theme-zai-dark，浅色 = @theme +
// .theme-zai-light，后块覆盖前块）逐字复制自仓库既有的对比度实测工具
// apps/khyos-desktop/works/ui-beautify/check-contrast.mjs 的 A 段（该工具现存
// works/data/khy/T4-transient/tmp/2026-11-19-root-cleanup/）。不手算、不抄数：
// 每次跑测试都从 globals.css 现文解析令牌实算 WCAG 2.x 比值。
//
// 实算底色是两形态的真实框底（Composer.tsx）：
//   底部形态：frameClass 含 bg-input → --color-input
//   card 形态：outerClass 含 bg-card → --color-card

function parseHex(h) {
  const s = String(h).trim().replace(/^#/, '');
  const n = s.length === 3 ? s.split('').map((c) => c + c).join('') : s;
  if (!/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(n)) return null;
  return {
    rgb: [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16)),
    a: n.length === 8 ? parseInt(n.slice(6, 8), 16) / 255 : 1,
  };
}
const over = (fg, bg) => [0, 1, 2].map((i) => fg.a * fg.rgb[i] + (1 - fg.a) * bg[i]);
function luminance(rgb) {
  const c = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contrast(fgSpec, bgSpec) {
  const fg = parseHex(fgSpec), bg = parseHex(bgSpec);
  if (!fg || !bg) return null;
  const bgFlat = over(bg, [255, 255, 255]);
  const l1 = luminance(over(fg, bgFlat)), l2 = luminance(bgFlat);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}
function extractBlock(css, headerRe) {
  const m = css.match(headerRe);
  if (!m) return null;
  let depth = 1, i = m.index + m[0].length;
  const start = i;
  while (i < css.length && depth > 0) {
    if (css[i] === '{') depth++;
    else if (css[i] === '}') depth--;
    i++;
  }
  return css.slice(start, i - 1);
}
function parseVars(blockText) {
  const vars = new Map();
  const re = /(--[a-z0-9-]+)\s*:\s*([^;]+);/gi;
  let m;
  while ((m = re.exec(blockText))) vars.set(m[1], m[2].trim());
  return vars;
}
function resolve(value, vars, depth = 0) {
  if (depth > 8) return String(value);
  return String(value).replace(/var\(\s*(--[a-z0-9-]+)\s*\)/gi, (_, name) => {
    const inner = vars.get(name);
    return inner === undefined ? `var(${name})` : resolve(inner, vars, depth + 1);
  });
}
function flatten(vars) {
  for (const [k, v] of vars) vars.set(k, resolve(v, vars));
  return vars;
}
const CONTRAST_THEMES = {
  dark: { blocks: [[/@theme\s*\{/, '@theme'], [/:root,\s*\.dark,\s*\.theme-zai-dark\s*\{/, ':root,.dark,.theme-zai-dark']] },
  light: { blocks: [[/@theme\s*\{/, '@theme'], [/\.theme-zai-light\s*\{/, '.theme-zai-light']] },
};
function loadThemeVars(css, theme) {
  const merged = new Map();
  for (const [re, label] of theme.blocks) {
    const body = extractBlock(css, re);
    assert.ok(body !== null, `globals.css 里应能找到主题块：${label}`);
    for (const [k, v] of parseVars(body)) merged.set(k, v);
  }
  return flatten(merged);
}

const CONTRAST_SURFACES = [
  ['dark', '--color-input', '底部形态 input 底'],
  ['dark', '--color-card', 'card 形态 card 底'],
  ['light', '--color-input', '底部形态 input 底'],
  ['light', '--color-card', 'card 形态 card 底'],
];

test('H5: 读数前景色（muted）对 input 底 / card 底实算 ≥4.5:1（两套主题）', () => {
  // 读数用的令牌类名 → CSS 变量名：text-foreground-muted → --color-foreground-muted
  // （Tailwind 工具类去掉 --color- 中缀，此处还原）
  const fgToken = INFORMATIONAL_TOKEN.replace(/^text-/, '--color-');
  for (const [theme, surf, label] of CONTRAST_SURFACES) {
    const vars = loadThemeVars(globalsSrc, CONTRAST_THEMES[theme]);
    const fg = vars.get(fgToken);
    const bg = vars.get(surf);
    assert.ok(fg !== undefined, `${theme} 主题块应登记 ${fgToken}`);
    assert.ok(bg !== undefined, `${theme} 主题块应登记 ${surf}`);
    const ratio = contrast(fg, bg);
    assert.ok(
      ratio !== null && ratio >= 4.5,
      `${theme} ${label}：${fgToken}=${fg} on ${surf}=${bg} 实算 ${ratio === null ? '无法解析' : `${ratio.toFixed(2)}:1`}，低于信息性文字门槛 4.5:1`
    );
  }
});

test('H5: 装饰档 subtle 在同些底色上低于 4.5:1（「不回退 3:1 档」有实算意义）', () => {
  // subtle 是装饰级（3:1 门槛）。若它哪天在 input / card 上也 ≥4.5，本断言会红 ——
  // 那意味着阶梯取值被改，需重新裁定读数档位后同步更新本断言，而不是静默放行。
  for (const [theme, surf, label] of CONTRAST_SURFACES) {
    const vars = loadThemeVars(globalsSrc, CONTRAST_THEMES[theme]);
    const ratio = contrast(vars.get('--color-foreground-subtle'), vars.get(surf));
    assert.ok(
      ratio !== null && ratio < 4.5,
      `${theme} ${label}：subtle 实算 ${ratio === null ? '无法解析' : `${ratio.toFixed(2)}:1`} 已 ≥4.5 —— 阶梯取值变了，请重新裁定读数档位后更新本断言`
    );
  }
});
