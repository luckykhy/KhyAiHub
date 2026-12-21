'use strict';

// uiEmptyStateWatermark.test.cjs — P1-7 空态右上水印「既像装饰又像 bug」
//
// 判据链（以真源为准，不凭观感）：
//   ① 品牌几何真源 works/brand/khy-brand-geometry.js：主标 = 内核环
//      （四段弧叶 + 菱形内核 + K 形负槽），产出路径里没有任何斜杠笔画；
//      组件副本 ui/BrandMark.tsx 同样不用字符字形 → 斜杠不是品牌形。
//   ② 结论走「移除」：不接受 text-[120px] 斜杠字符 + text-foreground/[0.04]
//      低透明度叠加这种中间态。
//   ③ 未来若要右上角装饰：必须 <BrandMark> 合法复用 + 「一眼可辨为刻意标识」
//      的透明度，且 pointer-events-none / select-none；否则不放。
//
// 手法与 brandMark.test.cjs / uiEmptyStateModelPrompt.test.cjs 同款：扫源码契约。
// 不引入 jsdom——khyos-desktop 未安装该依赖，本 checkout 跑不了（同 P0-2 测试的取舍）。

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const read = (...parts) => {
  const file = path.join(repoRoot, ...parts);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
};

const emptyStateSrc = read('apps', 'khyos-desktop', 'src', 'renderer', 'components', 'ui', 'EmptyState.tsx');
const brandMarkSrc = read('apps', 'khyos-desktop', 'src', 'renderer', 'components', 'ui', 'BrandMark.tsx');
const geo = require(path.join(repoRoot, 'works', 'brand', 'khy-brand-geometry.js'));

// 剥注释再断言：判据注释里会引用旧形态的样貌，那不算「代码里还存在」。
function stripComments(src) {
  return src
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, '') // JSX {/* ... */}
    .replace(/\/\*[\s\S]*?\*\//g, '') // 普通块注释
    .replace(/(^|[^:\w])\/\/[^\n]*/g, '$1'); // 行注释（避开 https:// 之类）
}

const code = stripComments(emptyStateSrc);

// needsModelPrompt 门槛必须「恰好」是两个条件（判据同 uiEmptyStateModelPrompt
// .test.cjs）：曾出现追加 `&& catalog.options.length === 0` 的死代码变体，
// `!selectedId\b` 式前缀匹配抓不到——`\b` 不阻止在行尾追加条件。故把整条声明
// （含换行续写）取出、归一化空白后与唯一合法形态比对：同行追加、删条件、
// 换行续写追加都会转红。
function needsModelPromptDecl(src) {
  const lines = src.split(/\r?\n/)
  const start = lines.findIndex((l) => /^\s*const needsModelPrompt\s*=/.test(l))
  if (start < 0) return null
  let stmt = lines[start].trim()
  for (let i = start + 1; i < lines.length; i++) {
    const next = lines[i].trim()
    const continues = /^(?:&&|\|\||\?\?|[?:+.])/.test(next) || /[&|?:=+.[(]$/.test(stmt)
    if (!continues) break
    stmt += ` ${next}`
  }
  return stmt.replace(/\s+/g, ' ')
}

// ── ① 判据：斜杠不是品牌形（真源举证，防未来有人凭观感把它当品牌资产加回来） ──

test('判据：品牌几何真源的主标路径里没有斜杠笔画', () => {
  const parts = geo.markParts();
  const allPaths = [...parts.blades, parts.core, parts.corePlain].join(' ');
  assert.ok(allPaths.length > 0, '真源应产出主标路径');
  assert.doesNotMatch(allPaths, /[\/／]/, '主标几何（弧叶/内核）不得含斜杠笔画');
});

test('判据：BrandMark 组件副本不用字符字形充当主标', () => {
  assert.doesNotMatch(brandMarkSrc, /[／]/, '组件里不得出现斜杠字形');
});

// ── ② 验收核心：不得保留「既像装饰又像 bug」的中间态 ──────────────────

test('P1-7：空态不再渲染全角斜杠字符水印', () => {
  assert.doesNotMatch(code, /[／]/, '不得保留 ／ 字符水印（大字号 + 低透明度叠加形态）');
});

test('P1-7：空态不得出现「超大字号的文字字形」这种瑕疵形态', () => {
  // 阈值 40px：本文件合法微文案是 text-[10px]（分组标题/角标），标题最大 text-2xl(24px)；
  // 能被读成「大号字符画」的只有 40px 以上的字号（旧水印是 120px）。
  assert.doesNotMatch(code, /text-\[(?:[4-9]\d|\d{3,})px\]/, '不得用 40px 以上的字号渲染文字字形当水印');
});

test('P1-7：空态不得出现「极低透明度前景叠加」这种瑕疵形态', () => {
  assert.doesNotMatch(code, /text-foreground\/\[0\.0\d\]/, '不得用 0.0x 档透明度把前景文字压成疑似残影');
});

// ── ③ 装饰元素契约：要么不存在，要么是 BrandMark 合法复用 ──────────────

/** 绝对定位 + pointer-events-none 的装饰层（右上角水印位就在这类层里）。
 *  按类名集合判定而非书写顺序：`absolute … pointer-events-none` 与
 *  `pointer-events-none … absolute` 是同一个装饰层，类名顺序一换不该漏检。 */
function decoLayers(src) {
  const layers = []
  const re = /className="([^"]*)"/g
  let m
  while ((m = re.exec(src)) !== null) {
    const classes = m[1].split(/\s+/).filter(Boolean)
    if (classes.includes('absolute') && classes.includes('pointer-events-none')) layers.push(m[0])
  }
  return layers
}

test('P1-7：绝对定位装饰层（若有）必须复用 BrandMark，不是字符画', () => {
  const layers = decoLayers(code);
  for (const cls of layers) {
    assert.match(
      emptyStateSrc,
      /import \{ BrandMark \} from '\.\/BrandMark'/,
      `装饰层 ${cls} 出现时必须从 ui/BrandMark 引入品牌主标（唯一合法来源）`
    );
    assert.match(code, /<BrandMark\s/, `装饰层 ${cls} 的内容必须渲染 <BrandMark>`);
  }
});

test('P1-7：装饰层必须 pointer-events-none + select-none（不挡交互、不进选中）', () => {
  // 当前无装饰层（已移除），本条锁未来：一旦加回装饰，交互与文本选中必须豁免
  for (const cls of decoLayers(code)) {
    assert.match(cls, /pointer-events-none/, `装饰层 ${cls} 必须 pointer-events-none`);
    assert.match(cls, /select-none/, `装饰层 ${cls} 必须 select-none`);
  }
});

// ── ④ 移除是外科手术：空态其余渲染路径不得被顺手改坏 ──────────────────

test('移除只动了水印：问候语、输入卡、快捷卡片渲染路径保持不变', () => {
  assert.match(code, /\{textGreeting\}/, '问候语渲染路径必须保留');
  assert.match(code, /\{composer && \(/, '空态内嵌 composer 的渲染路径必须保留');
  assert.match(code, /orderedActions\.map\(/, '快捷卡片渲染路径必须保留');
  assert.equal(
    needsModelPromptDecl(code),
    'const needsModelPrompt = !catalog.loading && !selectedId',
    'P0-2 模型引导门槛不得被本条目改动（恰好两个条件；追加 catalog.options 会让 picker 选项分支变死代码）'
  );
});
