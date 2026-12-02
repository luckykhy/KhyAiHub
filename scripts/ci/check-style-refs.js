#!/usr/bin/env node
/**
 * check-style-refs — 五端样式引用守卫（G-A 三层同登记 / G-B 类名可生成 / G-C var() 有定义）
 *
 * 为什么单独立脚本而不并进 check-aesthetics.js：
 *   check-aesthetics.js 的 STAGE=S1 恒 exit 0（观察者），且
 *   scripts/tests/check-aesthetics-coverage.test.js:108 把「unmeasured 恒等于
 *   tui/desktop/mobile」钉成了被测不变量。往里加规则会破坏既定契约。本脚本自带
 *   退出码，两条契约互不影响。
 *
 * 三条判据针对的都是**同一个故障族**：令牌/类名写出来了，Tailwind 4 却不生成对应
 * 工具类，且不报任何错，颜色静默退回继承前景色。--color-trajectory-* 当年就是这样
 * （globals.css:115-121 有注释记录）；2026-11-28 的 *-foreground / card-border-focused
 * 同型。并进 check-aesthetics.js 会让「没人量过」和「量过且通过」共用同一个退出码。
 *
 * 用法：
 *   node scripts/ci/check-style-refs.js                # 全量
 *   node scripts/ci/check-style-refs.js --changed      # 只窄化「扫哪些源文件」
 *   node scripts/ci/check-style-refs.js --strict-theme # G-A 关闭豁免（字面规则）
 *   node scripts/ci/check-style-refs.js --json         # 机器可读
 *   node scripts/ci/check-style-refs.js <文件或目录>    # 追加显式扫描目标
 *
 * 显式目标是给「负向测试」用的：把一份带假令牌的临时副本指给脚本，确认它真能抓出来。
 * 目录与**单个文件**都扫（单文件不进 explicitDirs 也曾让 G-B 静默跳过它，于是
 * 「指向一个新组件文件」会报 0 error + PASS）。覆盖面读数里显式目标单独一行计数，
 * 不并进「renderer 下 N 个文件」冒充。G-A 与所有定义侧在全量/--changed/显式目标
 * 三种模式下都一样完整加载 —— 覆盖面不随扫描范围缩小。
 *
 * 仓根一律由 __dirname（scripts/ci/ 上两级）推导，不依赖 process.cwd()：git 输出的
 * 是仓根相对路径，拿 cwd 去 resolve 会让「从子目录跑 --changed」几乎所有目标都变成
 * [SKIP] 却仍 exit 0。
 *
 * --changed 的语义（本脚本最重要的约定）：
 *   它**只**用来窄化 G-B / G-C 扫哪些源文件。G-A 永远全量读 globals.css ——
 *   本仓既有守卫正是「相关主题文件不在改动集里就跳过整节」，于是只改一个组件时
 *   打印 findings=0 并 exit 0，把「没检查」报成了「通过」。本脚本不允许这个形态。
 *
 * 退出码：0 = 0 error；1 = 有 error；2 = 没扫成。
 *   2 覆盖五种形态，全部**与 0 严格分开**（「没测成」永不被读作「通过」）：
 *     (a) 找不到 globals.css / 切不出三个块（G-A 判据失效）；
 *     (b) --changed 取不到改动集（git 不可用，或三条查询全空）；
 *     (c) 一个源文件都没扫到；
 *     (d) 显式目标一个都没被 G-B 实际读到 —— 目标不存在、扩展名不认
 *         （.txt / 大写 .TSX）、目标是 .vue/.css/.dart、目录里没有可扫文件；
 *     (e) 任何模式下有目标被跳过（[SKIP]）—— 与 --changed 对齐，不再
 *         只在全军覆没时才报。
 *   2 与 1 分开：1 表示「扫了，但有违规」，2 表示「这次运行没有证明任何事」。
 *   2 压过 1：覆盖面有缺口时，error 读数本身也不可信。
 * --json 在**任何**退出码下都往 stdout 输出可解析 JSON（exitCode / exitReason /
 * coverage.scan 三样供机器消费者区分「没测成」与「通过」）。
 */

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const ROOT = path.join(__dirname, '..', '..');

/* ------------------------------------------------------------------ 路径 */

const GLOBALS_CSS = 'apps/khyos-desktop/src/renderer/theme/globals.css';
const DESKTOP_RENDERER = 'apps/khyos-desktop/src/renderer';
const DESKTOP_SRC = 'apps/khyos-desktop/src';

const WEB_SRC = 'delivery/channel/web/ai-frontend/src';
const WEB_THEME = 'delivery/channel/web/ai-frontend/src/styles/newapi-theme.css';

const KHYQUANT_SRC = 'delivery/channel/khyquant/frontend/src';
const KHYQUANT_STYLES = 'delivery/channel/khyquant/frontend/src/styles';

const MOBILE_SRC = 'delivery/channel/mobile/khy-os-client-app/lib';
const MOBILE_THEME = 'delivery/channel/mobile/khy-os-client-app/lib/ui/theme';

const TUI_SRC = 'runtime/node/backend/src/cli/tui';
const TUI_THEME = 'runtime/node/backend/src/cli/tui/theme';

/** G-C 的「定义侧」：引用了但这里没有 → error。 */
const DEFINITION_SIDES = {
  desktop: [GLOBALS_CSS],
  web: [WEB_THEME],
  khyquant: null, // 运行时展开成 styles/*.css
  mobile: [MOBILE_THEME + '/app_theme.dart', MOBILE_THEME + '/app_colors.dart', MOBILE_THEME + '/design_tokens.dart'],
  tui: [TUI_THEME + '/ccTheme.js', TUI_THEME + '/ccThemeBg.js', TUI_THEME + '/themeRegistry.js'],
};

/** G-C 的「引用侧」：五个端的源码根。 */
const REFERENCE_SIDES = {
  desktop: DESKTOP_SRC,
  web: WEB_SRC,
  khyquant: KHYQUANT_SRC,
  mobile: MOBILE_SRC,
  tui: TUI_SRC,
};

const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.dart', '.vue', '.css', '.scss', '.html']);
const PRUNE_DIRS = new Set(['node_modules', 'dist', 'out', 'build', '.dart_tool', '.git', '__pycache__']);

/* ------------------------------------------------- 文本工具（CRLF 安全） */

/**
 * 把注释体替换成空格，但**原样保留每一个 \r 与 \n**。
 *
 * 为什么必须这样：本仓工作树是 CRLF。任何「按行处理后重新拼接」或「用 [^\n]
 * 吞掉 \r」的做法都会让行号与列号整体偏移，于是守卫报出来的 file:line 指不到
 * 真正的行。本仓有过 stripLineComment 对 CRLF 全失效、导致注释里的 `console.`
 * 虚增 consoleCount 的前科，这里不再复现。
 */
function maskComments(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  let state = 'code';
  while (i < n) {
    const c = text[i];
    const c2 = text[i + 1];
    if (state === 'code') {
      if (c === '/' && c2 === '/') { state = 'lineComment'; out += '  '; i += 2; continue; }
      if (c === '/' && c2 === '*') { state = 'blockComment'; out += '  '; i += 2; continue; }
      if (c === "'") { state = 'sq'; out += c; i += 1; continue; }
      if (c === '"') { state = 'dq'; out += c; i += 1; continue; }
      if (c === '`') { state = 'tpl'; out += c; i += 1; continue; }
      out += c; i += 1; continue;
    }
    if (state === 'sq' || state === 'dq') {
      if (c === '\\') { out += text.substr(i, 2); i += 2; continue; }
      if ((state === 'sq' && c === "'") || (state === 'dq' && c === '"')) { state = 'code'; out += c; i += 1; continue; }
      out += c; i += 1; continue;
    }
    if (state === 'tpl') {
      if (c === '\\') { out += text.substr(i, 2); i += 2; continue; }
      if (c === '`') { state = 'code'; out += c; i += 1; continue; }
      out += c; i += 1; continue;
    }
    if (state === 'lineComment') {
      if (c === '\r' || c === '\n') { state = 'code'; out += c; i += 1; continue; }
      out += ' '; i += 1; continue;
    }
    // blockComment
    if (c === '*' && c2 === '/') { state = 'code'; out += '  '; i += 2; continue; }
    out += (c === '\r' || c === '\n') ? c : ' ';
    i += 1;
  }
  return out;
}

/**
 * 标出「字符串 / 模板 / 正则字面量」的**内部区间**（不含定界符），供 ATTR_RE
 * 回判「这个 className= 是不是写在字面量里面」。
 *
 * 为什么不能只靠 lookbehind：`(?<![-\w$])` 只挡 data-class= / myClassName=
 * 这类同名尾巴，挡不住字符串内部的 class=。上一轮复核人用一份 tsx 一次跑出
 * 5 条误报（HTML_SNIPPET / TPL_SNIPPET / 两条中文文档串 / 一条正则），
 * 外加一条「外层单引号内层双引号」的嵌套串，全是这个形态 —— 正是本脚本自己
 * 要消灭的「把不该检查的报成违规」。
 *
 * 状态机与 maskComments 同源（同样的注释/字符串/模板迁移，逐字符保长度），
 * 外加 maskComments 不认识的正则字面量。跑在**注释遮蔽后**的文本上，所以注释
 * 里的引号不会造出幽灵字面量。
 *
 * 正则起点用经典前导字符启发式，且**故意不收 `<` 与 `>`**：JSX 的 `</div>`
 * 会被 `<` 误判成正则起点，一路吞到下一个 `/`，把后面真正的 className 一起
 * 藏掉。假阴性比假阳性更糟（真违规被静默放过），所以判不准时（前导是标识符 /
 * `)` / `]` / 数字）按除法处理，只损失一条跳过机会。没找到闭合 `/` 时也按
 * 普通字符处理，绝不吞后续代码。
 */
function literalSpans(text) {
  const spans = [];
  const n = text.length;
  let i = 0;
  let state = 'code';
  let litStart = 0;
  const REGEX_PRECEDING = new Set(['(', ',', '=', ':', '[', '!', '&', '|', '?', '{', ';']);
  const REGEX_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'case', 'do', 'else', 'void', 'delete', 'yield', 'await', 'new', 'throw']);
  const regexAhead = (idx) => {
    let j = idx - 1;
    while (j >= 0 && /\s/.test(text[j])) j -= 1;
    if (j < 0) return false;
    const c = text[j];
    if (REGEX_PRECEDING.has(c)) return true;
    if (/[A-Za-z_$]/.test(c)) {
      let k = j;
      while (k >= 0 && /[A-Za-z_$0-9]/.test(text[k])) k -= 1;
      return REGEX_KEYWORDS.has(text.slice(k + 1, j + 1));
    }
    return false;
  };
  while (i < n) {
    const c = text[i];
    const c2 = text[i + 1];
    if (state === 'code') {
      if (c === '/' && c2 === '/') { state = 'lineComment'; i += 2; continue; }
      if (c === '/' && c2 === '*') { state = 'blockComment'; i += 2; continue; }
      if (c === '/' && regexAhead(i)) {
        let j = i + 1;
        let cls = false;
        let closed = -1;
        while (j < n) {
          const d = text[j];
          if (d === '\\') { j += 2; continue; }
          if (d === '\r' || d === '\n') break; // 正则不跨行
          if (cls) { if (d === ']') cls = false; j += 1; continue; }
          if (d === '[') { cls = true; j += 1; continue; }
          if (d === '/') { closed = j; break; }
          j += 1;
        }
        if (closed < 0) { i += 1; continue; }
        spans.push({ start: i + 1, end: closed });
        i = closed + 1;
        continue;
      }
      if (c === "'") { state = 'sq'; litStart = i; i += 1; continue; }
      if (c === '"') { state = 'dq'; litStart = i; i += 1; continue; }
      if (c === '`') { state = 'tpl'; litStart = i; i += 1; continue; }
      i += 1;
      continue;
    }
    if (state === 'sq' || state === 'dq') {
      if (c === '\\') { i += 2; continue; }
      const close = state === 'sq' ? "'" : '"';
      if (c === close) { spans.push({ start: litStart + 1, end: i }); state = 'code'; }
      i += 1;
      continue;
    }
    if (state === 'tpl') {
      if (c === '\\') { i += 2; continue; }
      if (c === '`') { spans.push({ start: litStart + 1, end: i }); state = 'code'; }
      i += 1;
      continue;
    }
    if (state === 'lineComment') {
      if (c === '\r' || c === '\n') state = 'code';
      i += 1;
      continue;
    }
    // blockComment
    if (c === '*' && c2 === '/') { state = 'code'; i += 2; continue; }
    i += 1;
  }
  return spans;
}

function lineStarts(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineAt(starts, idx) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= idx) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function relOf(abs) {
  return path.relative(ROOT, abs).replace(/\\/g, '/');
}

/** 花括号配对切块。selector 必须能在注释遮蔽后的文本里原样命中。 */
function matchBlock(masked, selector) {
  const selStart = masked.indexOf(selector);
  if (selStart < 0) return null;
  const open = masked.indexOf('{', selStart);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '{') depth += 1;
    else if (masked[i] === '}') {
      depth -= 1;
      if (depth === 0) return { selStart, bodyStart: open + 1, bodyEnd: i, end: i };
    }
  }
  return null;
}

/** 取一个块体内所有 `--name:` 声明，附带原文件行号。 */
function declarationsIn(masked, block) {
  const out = [];
  if (!block) return out;
  const body = masked.slice(block.bodyStart, block.bodyEnd);
  const rx = /(--[a-zA-Z0-9-]+)\s*:/g;
  let m;
  while ((m = rx.exec(body))) {
    out.push({ name: m[1], line: lineAt(lineStarts(masked), block.bodyStart + m.index) });
  }
  return out;
}

function walkFiles(absDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (PRUNE_DIRS.has(e.name)) continue;
    const p = path.join(absDir, e.name);
    if (e.isDirectory()) walkFiles(p, out);
    else if (CODE_EXTS.has(path.extname(e.name))) out.push(p);
  }
  return out;
}

/* --------------------------------------------------------- Tailwind 词表 */

const CLASS_PREFIXES = ['text', 'bg', 'border', 'fill', 'stroke', 'ring', 'shadow', 'outline', 'decoration', 'caret', 'accent', 'divide', 'placeholder'];

/** 非颜色的布局 / 排版工具类令牌。缺一个就会把 text-sm 报成 error。 */
const LAYOUT_TOKENS = {
  text: new Set(['xs', 'sm', 'base', 'lg', 'xl', '2xl', '3xl', '4xl', '5xl', '6xl', '7xl', '8xl', '9xl',
    'left', 'center', 'right', 'justify', 'start', 'end',
    'wrap', 'nowrap', 'balance', 'pretty', 'ellipsis', 'clip']),
  bg: new Set(['none', 'fixed', 'local', 'scroll', 'repeat', 'no-repeat', 'repeat-x', 'repeat-y',
    'auto', 'cover', 'contain']),
  border: new Set(['solid', 'dashed', 'dotted', 'double', 'hidden', 'none', 'collapse', 'separate']),
  fill: new Set(['none']),
  stroke: new Set(['none']),
  ring: new Set(['inset']),
  outline: new Set(['none', 'hidden', 'solid', 'dashed', 'dotted', 'double']),
  decoration: new Set(['solid', 'double', 'dashed', 'dotted', 'wavy', 'none', 'auto', 'from-font']),
  divide: new Set(['solid', 'dashed', 'dotted', 'double', 'none', 'hidden', 'reverse']),
  caret: new Set([]),
  accent: new Set([]),
  placeholder: new Set([]),
  shadow: new Set(['2xs', 'xs', 'sm', 'md', 'lg', 'xl', '2xl', 'none', 'inner']),
};

/** 宽度档位：border-2 / ring-1 / divide-x-2 / stroke-2 / outline-4 / decoration-2。 */
const WIDTH_PREFIXES = new Set(['border', 'ring', 'divide', 'stroke', 'outline', 'decoration']);
const SIDES = new Set(['x', 'y', 't', 'r', 'b', 'l', 's', 'e']);
const NUMERICISH = /^(?:\d+(?:\.\d+)?|\[[^\]]*\])$/;

/** Tailwind 4 默认调色板（放行，但单独计数并出 warning）。 */
const PALETTE_FAMILIES = new Set(['slate', 'gray', 'zinc', 'neutral', 'stone', 'red', 'orange', 'amber',
  'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky', 'blue', 'indigo', 'violet',
  'purple', 'fuchsia', 'pink', 'rose']);
const PALETTE_SHADE = /^(?:50|100|200|300|400|500|600|700|800|900|950)$/;
const COLOR_KEYWORDS = new Set(['white', 'black', 'transparent', 'current', 'inherit', 'currentcolor']);

/* ------------------------------------------------------------- 变更集 */

/**
 * git 一律以 ROOT 为 cwd。
 *
 * 为什么不能用 process.cwd()：git 输出的路径是**仓根相对**的，而旧实现拿
 * process.cwd() 去 resolve 它们。于是从 apps/khyos-desktop 跑
 * `node ../../scripts/ci/check-style-refs.js --changed` 时，几乎全部目标都变成
 * 「[SKIP] 目标不存在」，却仍然 exit 0 —— 「没扫」被报成了「通过」。仓根从
 * __dirname 推导（scripts/ci/ → 上两级），不依赖调用方在哪个目录敲。
 */
function run(cmd) {
  try {
    return cp.execSync(cmd, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

function gitUsable() {
  try {
    cp.execSync('git rev-parse --is-inside-work-tree', {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * 改动集 = 暂存 → 对 HEAD → 未跟踪新文件。
 *
 * 为什么要收未跟踪：本仓工作树长期极脏，新写的组件在 commit 前对任何
 * `git diff` 都不可见。而「新组件里写了一个不存在的令牌」恰恰是本守卫最该抓的
 * 形态 —— 只认 diff 会让它在被提交之前完全不可见。
 */
function listChangedFiles() {
  const git = 'git -c core.quotePath=false';
  const seen = new Set();
  const add = (out) => {
    if (!out) return;
    for (const line of out.split('\n')) {
      const p = line.trim();
      if (p) seen.add(p);
    }
  };
  add(run(`${git} diff --name-only --cached --diff-filter=ACMR`));
  add(run(`${git} diff --name-only --diff-filter=ACMR HEAD`));
  add(run(`${git} ls-files --others --exclude-standard`));
  return [...seen];
}

/* ------------------------------------------------------- G-B：类名抽取 */

const CLASS_TOKEN_RE = new RegExp('^(' + CLASS_PREFIXES.join('|') + ')-(.+)$');

/**
 * 从一个文件里抽出「静态可判定」的类名令牌。
 * 返回 { tokens: [{raw, prefix, token, line}], dynamic: n }
 *
 * 类名源**只认 className / class 属性的值**。这不是洁癖，是误报问题：renderer
 * 里满是中文 UI 文案，任何散文字符串、import 路径、title/aria-label 提示文案里
 * 出现形如 bg-quoted-fake-token 的子串都会被旧实现报成 error —— 一条随时会响的
 * tripwire，会把真错误淹掉。JSX 文本、普通字符串常量、注释（已由 maskComments
 * 遮蔽）一律不抽。
 *
 * 属性值里仍然完整支持：双/单引号静态串、无 ${} 的模板串（静态可判）、`+` 拼接
 * 的静态部分、花括号表达式里的字面量。动态部分（${} / + 拼接 / 计算表达式）
 * 一律跳过**并计数** —— 静默跳过等于把覆盖面谎报成完整。
 */
function extractClassTokens(rel, text) {
  const masked = maskComments(text);
  const starts = lineStarts(masked);
  // F5：字面量区间表。ATTR_RE 命中后先回判「是否身处字面量内部」。
  const litSpans = literalSpans(masked);
  let litCursor = 0;
  const inLiteral = (idx) => {
    while (litCursor < litSpans.length && litSpans[litCursor].end <= idx) litCursor += 1;
    return litCursor < litSpans.length && litSpans[litCursor].start <= idx && idx < litSpans[litCursor].end;
  };

  const tokens = [];
  let dynamic = 0;

  const pushTokens = (value, line) => {
    for (const raw of value.split(/\s+/)) {
      if (!raw) continue;
      const cls = raw.replace(/^!/, '').replace(/^-+/, '');
      const colon = cls.lastIndexOf(':');
      const core = colon >= 0 ? cls.slice(colon + 1) : cls;
      const mm = CLASS_TOKEN_RE.exec(core);
      if (!mm) continue;
      tokens.push({ raw: core, prefix: mm[1], token: mm[2], line, file: rel });
    }
  };

  // (?<![-\w$]) 挡掉 data-class= / myClassName= 这类同名尾巴；
  // 注释已被 maskComments 换成空格，所以注释里的 className= 不会命中。
  const ATTR_RE = /(?<![-\w$])(?:className|class)\s*=\s*/g;
  let am;
  while ((am = ATTR_RE.exec(masked))) {
    // F5：命中点落在字符串 / 模板 / 正则字面量内部 → 这是文档示例或代码片段，
    // 不是真属性，跳过。判据只有 !usedAsClass 那种「看起来没问题」的旧写法在这里
    // 同样不成立 —— 必须是测出来的（同状态机回判偏移）。
    if (inLiteral(am.index)) continue;
    const line = lineAt(starts, am.index);
    let i = am.index + am[0].length;
    const ch = masked[i];

    if (ch === '"' || ch === "'") {
      // className="a b c" —— 纯静态
      const end = masked.indexOf(ch, i + 1);
      if (end < 0) continue;
      pushTokens(masked.slice(i + 1, end), line);
      ATTR_RE.lastIndex = end + 1;
      continue;
    }

    if (ch === '`') {
      // className={`bg-x`}：没有 ${} 时静态可判，必须抽；有 ${} 则整串跳过并计数。
      const end = masked.indexOf('`', i + 1);
      if (end < 0) continue;
      const body = masked.slice(i + 1, end);
      if (/\$\{/.test(body)) dynamic += 1;
      else pushTokens(body, line);
      ATTR_RE.lastIndex = end + 1;
      continue;
    }

    if (ch === '{') {
      // className={ ... } —— 取花括号配对体内的所有字面量，逐字判静态/动态。
      let depth = 0;
      let end = -1;
      for (let j = i; j < masked.length; j++) {
        if (masked[j] === '{') depth += 1;
        else if (masked[j] === '}') { depth -= 1; if (depth === 0) { end = j; break; } }
      }
      if (end < 0) continue;
      const body = masked.slice(i + 1, end);
      const lits = [];
      const litRe = /'((?:[^'\\\r\n]|\\.)*)'|"((?:[^"\\\r\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g;
      let lm;
      while ((lm = litRe.exec(body))) {
        const kind = lm[1] !== undefined ? 'sq' : lm[2] !== undefined ? 'dq' : 'tpl';
        const value = lm[1] !== undefined ? lm[1] : lm[2] !== undefined ? lm[2] : lm[3];
        lits.push({ start: lm.index, end: lm.index + lm[0].length, value, kind });
      }
      // 去掉字面量后还剩标识符/调用（clsx( / cond ? …）→ 类名表是算出来的，计一次动态
      let rest = '';
      let prev = 0;
      for (const l of lits) { rest += body.slice(prev, l.start) + ' '; prev = l.end; }
      rest += body.slice(prev);
      if (/[A-Za-z_$]/.test(rest)) dynamic += 1;
      for (const l of lits) {
        const before = body.slice(Math.max(0, l.start - 3), l.start);
        const after = body.slice(l.end, l.end + 3);
        if (/\+\s*$/.test(before) || /^\s*\+/.test(after)) { dynamic += 1; continue; }
        if (l.kind === 'tpl' && /\$\{/.test(l.value)) { dynamic += 1; continue; }
        pushTokens(l.value, line);
      }
      ATTR_RE.lastIndex = end + 1;
      continue;
    }
    // className={x} 之外的形态（无引号/花括号/反引号）不含字面量，无可抽。
  }

  return { tokens, dynamic };
}

/**
 * 判定一个 `prefix-token` 是否可生成。
 * 返回 'theme' | 'layout' | 'arbitrary' | 'keyword' | 'palette' | 'unknown'
 */
function classify(prefix, token, colorTheme, shadowTheme) {
  // 任意值：text-[10px] / bg-[var(--x)] / bg-[#e2703a]/80
  const slash = token.indexOf('/');
  const base = slash >= 0 ? token.slice(0, slash) : token;
  if (!base) return 'arbitrary';
  if (base.startsWith('[')) return 'arbitrary';

  if (COLOR_KEYWORDS.has(base)) return 'keyword';
  if (LAYOUT_TOKENS[prefix] && LAYOUT_TOKENS[prefix].has(base)) return 'layout';

  // bg-gradient-to-br / bg-linear-to-r / bg-radial-*
  if (prefix === 'bg' && /^(?:gradient|linear|radial|conic)-/.test(base)) return 'layout';

  // 宽度档位与边限定：border-2 / border-b-0 / ring-1 / divide-x-2 / stroke-2
  if (WIDTH_PREFIXES.has(prefix)) {
    if (NUMERICISH.test(base)) return 'layout';
    const sideMm = /^([trblsexy])-(.+)$/.exec(base);
    if (sideMm && NUMERICISH.test(sideMm[2])) return 'layout';
    if (SIDES.has(base)) return 'layout';
  }

  // ring-offset-2 是偏移量，ring-offset-card 是颜色
  let effective = base;
  if (prefix === 'ring' && base.startsWith('offset-')) {
    const rest = base.slice('offset-'.length);
    if (NUMERICISH.test(rest)) return 'layout';
    effective = rest;
  }
  // border-l-trajectory-reasoning：边限定 + 颜色
  if (prefix === 'border') {
    const sideMm = /^([trblsexy])-(.+)$/.exec(base);
    if (sideMm && !NUMERICISH.test(sideMm[2])) effective = sideMm[2];
  }
  // divide-y 已是 layout；divide-<color> 走下面
  if (prefix === 'text' && base.startsWith('indent-')) return 'layout';

  if (colorTheme.has('--color-' + effective)) return 'theme';
  if (prefix === 'shadow' && shadowTheme.has('--shadow-' + effective)) return 'theme';

  const dash = effective.indexOf('-');
  const family = dash >= 0 ? effective.slice(0, dash) : effective;
  const shade = dash >= 0 ? effective.slice(dash + 1) : '';
  if (PALETTE_FAMILIES.has(family) && (shade === '' || PALETTE_SHADE.test(shade))) return 'palette';

  return 'unknown';
}

/* ------------------------------------------------------------------ main */

const args = new Set(process.argv.slice(2));
const changedMode = args.has('--changed');
const strictTheme = args.has('--strict-theme');
const asJson = args.has('--json');

/** 命令行显式目标（剥掉 --flag）。提前到这里声明：failEarly 也要能读它。 */
const rawTargets = process.argv.slice(2).filter((a) => !a.startsWith('--'));

const findings = [];
const notices = [];

function addFinding(severity, gate, file, line, message) {
  findings.push({ severity, gate, file, line, message });
}

/**
 * F3：连「前置条件就不满足」的早退路径也要遵守 --json 契约。
 * 旧实这几处直接 console.error + process.exit(2)，--json 下 stdout 空 ——
 * 机器消费者拿到 exit 2 却没有任何结构化输出，只能去解析中文 stderr。
 */
function failEarly(lines) {
  if (asJson) {
    console.log(JSON.stringify({
      exitCode: 2,
      exitReason: lines,
      errorCount: 0,
      warnCount: 0,
      coverage: { ga: null, gb: null, gc: null, scan: { sourceFiles: 0, scannedByGb: 0, explicitTargets: rawTargets.length, skippedTargets: 0 } },
      findings: [],
      notices: lines.slice(),
      gaExemptions: [],
    }, null, 2));
  } else {
    for (const l of lines) console.error(l);
  }
  process.exit(2);
}

/* ---- 读 globals.css，切三个块 ---- */

const globalsRel = GLOBALS_CSS;
const globalsAbs = path.join(ROOT, globalsRel);
if (!fs.existsSync(globalsAbs)) {
  failEarly([
    'check-style-refs: 找不到 ' + globalsRel + ' —— G-A 无法进行，本次运行没有证明任何事。',
    '  修复：确认 globals.css 路径后重跑，或改用全量：node scripts/ci/check-style-refs.js',
  ]);
}
const globalsText = readText(globalsRel);
const globalsMasked = maskComments(globalsText);
const globalsStarts = lineStarts(globalsMasked);

const themeBlock = matchBlock(globalsMasked, '@theme {');
const rootBlock = matchBlock(globalsMasked, ':root, .dark, .theme-zai-dark {');
const lightBlock = matchBlock(globalsMasked, '.theme-zai-light {');

for (const [name, blk] of [['@theme', themeBlock], [':root/.dark/.theme-zai-dark', rootBlock], ['.theme-zai-light', lightBlock]]) {
  if (!blk) {
    failEarly([
      'check-style-refs: globals.css 里切不出 ' + name + ' 块 —— G-A 判据失效，本次运行没有证明任何事。',
      '  修复：确认 globals.css 的三个块后重跑。',
    ]);
  }
}

const themeDecls = declarationsIn(globalsMasked, themeBlock);
const rootDecls = declarationsIn(globalsMasked, rootBlock);
const lightDecls = declarationsIn(globalsMasked, lightBlock);

const colorTheme = new Set(themeDecls.map((d) => d.name).filter((n) => n.startsWith('--color-')));
const shadowTheme = new Set(themeDecls.map((d) => d.name).filter((n) => n.startsWith('--shadow-')));

/** globals.css 里手写的工具类（.bg-diff-added 等）—— 有它就不需要 @theme 注册。 */
const handWritten = new Set();
{
  const rx = /^\s*\.([a-zA-Z0-9_-]+)/gm;
  let m;
  while ((m = rx.exec(globalsMasked))) handWritten.add(m[1]);
}

/* ---- G-B / G-C 的源文件集 ---- */

const sourceFileSet = new Set();
/** 显式传入的单个文件 —— G-B 必须扫它，否则「指向一个新组件文件」会静默不扫。 */
const explicitFiles = new Set();
const explicitDirs = new Set();
/** 显式 / 变更目标贡献的源文件（任何 CODE_EXTS 扩展名，含 .vue/.css/.dart）。 */
const explicitSourceSet = new Set();
let skippedTargets = 0;
let changedTargets = 0;

/**
 * 收一个显式/变更目标。baseDir 决定相对路径怎么解析：
 *   --changed 走 git，输出是仓根相对 → 必须传 ROOT；
 *   命令行显式目标按调用方 cwd 解析（用户在那个目录敲的相对路径），
 *   cwd 下找不到再退回 ROOT，避免「在子目录敲仓根相对路径」被误判成不存在。
 */
function collectTarget(rel, baseDir, fromCli) {
  let abs = path.resolve(baseDir, rel);
  if (!fs.existsSync(abs) && baseDir !== ROOT) abs = path.resolve(ROOT, rel);
  if (!fs.existsSync(abs)) {
    skippedTargets += 1;
    notices.push(`[SKIP ] 目标不存在，未扫描：${rel}（按 ${path.relative(ROOT, abs).replace(/\\/g, '/')} 解析）`);
    return;
  }
  let st;
  try { st = fs.statSync(abs); } catch { return; }
  if (st.isDirectory()) {
    explicitDirs.add(abs);
    for (const f of walkFiles(abs, [])) { sourceFileSet.add(f); explicitSourceSet.add(f); }
  } else if (CODE_EXTS.has(path.extname(rel))) {
    sourceFileSet.add(abs);
    explicitFiles.add(abs);
    explicitSourceSet.add(abs);
  } else if (fromCli) {
    // 目标存在但扩展名不认 —— 不许静默丢掉：调用方指过来要查的东西没被查，
    // 读数里必须有一行（全部目标都是这种形态时由 F1 总闸直接 exit 2）。
    // 只对命令行显式目标提示：--changed 的改动集里大量 .md/.json 是正常的，
    // 逐个提示只会把真正的缺口埋掉。
    notices.push(`[SKIP ] 扩展名不受支持，未扫描：${rel}（G-B 只解析 .ts/.tsx；CODE_EXTS=${[...CODE_EXTS].join(' ')}）`);
  }
}

if (changedMode) {
  if (!gitUsable()) {
    failEarly([
      'check-style-refs: --changed 取不到改动集 —— git 不可用（不在 PATH，或当前不在 git 工作树内）。',
      '  本次运行没有证明任何事，不得读作通过。修复：把 git 加入 PATH 后重跑，或改用全量：node scripts/ci/check-style-refs.js',
    ]);
  }
  const changed = listChangedFiles();
  if (changed.length === 0) {
    failEarly([
      'check-style-refs: --changed 取不到改动集 —— 暂存 / 对 HEAD / 未跟踪三条查询全部为空。',
      '  本仓工作树长期极脏，「三条都空」只在 git 本身失效时出现。不得读作通过。',
      '  修复：把 git 加入 PATH 后重跑，或改用全量：node scripts/ci/check-style-refs.js',
    ]);
  }
  for (const rel of changed) { collectTarget(rel, ROOT); changedTargets += 1; }
} else {
  for (const rel of Object.values(REFERENCE_SIDES)) {
    for (const f of walkFiles(path.join(ROOT, rel), [])) sourceFileSet.add(f);
  }
}
for (const rel of rawTargets) collectTarget(rel, process.cwd(), true);
const sourceFiles = [...sourceFileSet];

/**
 * 覆盖面缺口（F1 / F2）—— 收集而不立即 exit。
 *
 * 为什么不当场 process.exit：F3 要求 --json 在**任何**退出码下都往 stdout 输出
 * 可解析 JSON，而 JSON 里要能看出「扫了几个文件、跳过几个、为什么退出 2」。
 * 那些计数（尤其 G-B 实际读到几个显式文件）要等 G-B 跑完才齐，所以缺口在这里
 * 登记，统一到输出段裁决。
 */
const coverageProblems = [];
if (sourceFiles.length === 0 && rawTargets.length === 0) {
  coverageProblems.push('一个源文件都没扫到' + (skippedTargets > 0 ? '（' + skippedTargets + ' 个目标不存在，已跳过）' : '') + ' —— 本次运行没有证明任何事');
}

/* ---- G-B ---- */

const gb = { rendererFiles: 0, explicitFiles: 0, tokens: 0, dynamic: 0, theme: 0, layout: 0, arbitrary: 0, keyword: 0, palette: 0, unknown: 0 };
const rendererClassTokens = new Set(); // 'prefix-token'，供 G-A 判断「是否被当类名用过」
const paletteHits = [];

/**
 * F4：var() 消费点实测表。令牌名 → { count, examples }。
 *
 * 上一轮给每条 G-A 豁免写的理由是「渲染层无 text-xxx 等同名类名（仅经 var()
 * 消费）」——「仅经 var() 消费」这句话代码从未验证（判据只有 !usedAsClass 一个
 * 条件），复核人实测 13/21 条与事实相反：类名 0 处、var() 也 0 处，是死声明。
 * 所以这里把消费点真正数出来，理由分两档，都必须是测出来的。
 */
const varUsage = new Map();
const varScanned = new Set();
function collectVarUsage(rel, masked, starts) {
  const re = /var\(\s*(--[a-zA-Z0-9-]+)/g;
  let m;
  while ((m = re.exec(masked))) {
    let e = varUsage.get(m[1]);
    if (!e) { e = { count: 0, examples: [] }; varUsage.set(m[1], e); }
    e.count += 1;
    if (e.examples.length < 3) e.examples.push(rel + ':' + lineAt(starts, m.index));
  }
}
function collectVarUsageFile(abs, rel) {
  if (varScanned.has(abs)) return;
  varScanned.add(abs);
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch { return; }
  const masked = maskComments(text);
  collectVarUsage(rel, masked, lineStarts(masked));
}

/**
 * F4 的 var() 证据必须与「本次扫哪些源文件」无关。
 *
 * G-A 本来就约定永远全量读 globals.css、不随 --changed 缩小；豁免理由若跟着
 * 扫描范围缩水，同一个令牌会在全量下判「仅经 var() 消费」、在 --changed 下判
 * 「死声明」（实测：全量 18 处死声明，--changed 会变成 28 处，多出的 10 处全是
 * 假死声明）。所以这里固定走 renderer 全树，不看 sourceFiles。
 */
for (const abs of walkFiles(path.join(ROOT, DESKTOP_RENDERER), [])) {
  collectVarUsageFile(abs, relOf(abs));
}
// 显式目标里 renderer 之外的文件也贡献证据（负向测试常把副本指到 tmp 目录）。
for (const abs of explicitSourceSet) collectVarUsageFile(abs, relOf(abs));

for (const abs of sourceFiles) {
  const rel = relOf(abs);
  // 默认扫 renderer 根；**显式传入的单个文件**（不只是目录）也扫 —— 否则把守卫
  // 指向一个新建组件文件时，它的类名一个都没被检查，却报「扫过 131 个文件、
  // 0 error、PASS」。这正是本脚本声称要消灭的「把没检查报成通过」形态。
  const isExplicit = explicitFiles.has(abs) || [...explicitDirs].some((d) => abs === d || abs.startsWith(d + path.sep));
  if (!isExplicit && !rel.startsWith(DESKTOP_RENDERER + '/')) continue;
  if (!/\.tsx?$/.test(rel)) continue;
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
  if (isExplicit) gb.explicitFiles += 1;
  else gb.rendererFiles += 1;
  const { tokens, dynamic } = extractClassTokens(rel, text);
  gb.dynamic += dynamic;
  for (const t of tokens) {
    gb.tokens += 1;
    const kind = classify(t.prefix, t.token, colorTheme, shadowTheme);
    gb[kind] += 1;
    const full = t.prefix + '-' + t.token;
    rendererClassTokens.add(full);
    if (kind === 'unknown') {
      addFinding('error', 'G-B', rel, t.line,
        `类名 \`${full}\` 的令牌既不在 globals.css 的 @theme --color-* 里，也不是 Tailwind 默认调色板色 / 标准布局工具类 —— Tailwind 4 不会生成它，颜色静默退回继承前景色`);
    } else if (kind === 'palette') {
      paletteHits.push({ cls: full, file: rel, line: t.line });
    }
  }
}

// G-A 的 var() 证据也要覆盖「定义侧自己消费」：globals.css / 各端主题文件里出现的
// 消费点同样是真实消费点，漏掉会把活令牌误判成死声明。
// （注释里不写具体令牌名：本文件自身在 --changed 里也会被 G-C 扫到。）
{
  const defFiles = [];
  for (const files of Object.values(DEFINITION_SIDES)) {
    if (!files) continue;
    for (const f of files) defFiles.push(f);
  }
  const stylesAbs = path.join(ROOT, KHYQUANT_STYLES);
  if (fs.existsSync(stylesAbs)) {
    for (const f of fs.readdirSync(stylesAbs)) if (f.endsWith('.css')) defFiles.push(KHYQUANT_STYLES + '/' + f);
  }
  for (const rel of defFiles) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    collectVarUsageFile(abs, rel);
  }
}

// 默认调色板 warning 按类名聚合：逐处刷屏会把真正的 error 埋掉，而「哪个类名
// 用了多少次」才是可行动的读数。前 5 处位置足够定位。
const paletteByClass = new Map();
for (const h of paletteHits) {
  if (!paletteByClass.has(h.cls)) paletteByClass.set(h.cls, []);
  paletteByClass.get(h.cls).push(h.file + ':' + h.line);
}
for (const [cls, locs] of [...paletteByClass.entries()].sort((a, b) => b[1].length - a[1].length)) {
  addFinding('warning', 'G-B', locs[0].split(':').slice(0, -1).join(':'), Number(locs[0].split(':').pop()),
    `类名 \`${cls}\` 用 Tailwind 默认调色板色 ${locs.length} 处，未走语义令牌 —— 主题切换时不跟随（例：${locs.slice(0, 5).join('、')}）`);
}

/**
 * F1 总闸：调用方显式指过来的目标，一个都没被 G-B 实际读到 → exit 2。
 *
 * 旧实现的 /\.tsx?$/ 过滤器在 isExplicit 之外又开了几扇门，且 full 模式恒扫
 * renderer 131 个文件，于是「sourceFiles.length === 0」这道闸永远不响 ——
 * 复核人实测四种输入（.txt / 大写 .TSX / .vue / 只含非 tsx 的目录）全部
 * 「扫 0 个显式文件 + PASS exit 0 + 零 notice」。四种形态在这里一并覆盖。
 */
if (rawTargets.length > 0 && gb.explicitFiles === 0) {
  const why = (skippedTargets > 0 && skippedTargets >= rawTargets.length)
    ? '全部 ' + rawTargets.length + ' 个显式目标都不存在（见 [SKIP ] 行）'
    : explicitSourceSet.size === 0
      ? '显式目标 ' + rawTargets.length + ' 个，其中 0 个是受支持的源码扩展名（.txt / 大写 .TSX 进不了 CODE_EXTS）'
      : '显式目标 ' + rawTargets.length + ' 个，落到源文件 ' + explicitSourceSet.size + ' 个，但 G-B 实际读取 0 个（.vue / .css / .dart / .html 不在 G-B 覆盖面内，G-B 只解析 .ts/.tsx）';
  coverageProblems.push(why + ' —— 你指过来要查的东西一个都没被查，本次运行没有证明任何事');
}

/**
 * F2：任何模式下「有目标被跳过」都必须 exit 2，与 --changed 对齐。
 * 旧实现在「1 个好目录 + 1 个不存在路径」时静默 exit 0（只有 --changed 报 2），
 * 同一个「有 SKIP」两种退出码，自相矛盾。full 模式无参时不会走到这里
 * （rawTargets 与 changed 都为空，collectTarget 一次都不调）。
 */
if (skippedTargets > 0) {
  coverageProblems.push(skippedTargets + ' 个目标不存在、未扫描（见上面 [SKIP ] 行）—— 覆盖面有缺口，本次运行没有证明任何事');
}

/* ---- G-A ---- */

const ga = {
  themeTokens: colorTheme.size,
  rootTokens: rootDecls.filter((d) => d.name.startsWith('--color-')).length,
  lightTokens: lightDecls.filter((d) => d.name.startsWith('--color-')).length,
  missing: 0, rootMissing: 0, lightMissing: 0,
  exempt: 0, exemptHandWritten: 0, exemptPalette: 0, exemptVar: 0,
  dead: 0,
};

const runtimeColorDecls = [];
for (const d of rootDecls) if (d.name.startsWith('--color-')) runtimeColorDecls.push({ ...d, block: 'root' });
for (const d of lightDecls) if (d.name.startsWith('--color-')) runtimeColorDecls.push({ ...d, block: 'light' });

const reportedMissing = new Set();
/**
 * G-A 豁免/死声明逐条表，**按唯一令牌名分组**（一个名字在 :root 与
 * .theme-zai-light 各声明一次，42 处声明去重后 21 个唯一令牌）—— 旧实现只打
 * 第一条（全是 root 块），读数却写「42 处…可证明豁免 42 处」，读者数不出 42。
 * 每行的 decls 列出两块各自的行号。
 */
const exemptByName = new Map();
const GA_KIND_LABEL = { handwritten: 'globals.css 手写规则', palette: 'Tailwind 默认调色板', var: '仅经 var() 消费', dead: '死声明' };
for (const d of runtimeColorDecls) {
  if (colorTheme.has(d.name)) continue;
  ga.missing += 1;
  if (d.block === 'root') ga.rootMissing += 1; else ga.lightMissing += 1;
  const tokenName = d.name.slice('--color-'.length);
  const dash = tokenName.indexOf('-');
  const family = dash >= 0 ? tokenName.slice(0, dash) : tokenName;
  const shade = dash >= 0 ? tokenName.slice(dash + 1) : '';
  const isPalette = PALETTE_FAMILIES.has(family) && (shade === '' || PALETTE_SHADE.test(shade));

  // 豁免必须是「可证明的」，不是「看起来没问题」。四种理由全部实测：
  //  (1) handwritten：globals.css 里有手写的 .prefix-token 规则 → 类名确实解析；
  //  (2) palette：令牌名命中 Tailwind 默认调色板 → 默认主题生成；
  //  (3) var：varUsage 实测到 var() 消费点（带处数与例：file:line）；
  //  (4) dead：类名 0 处**且** var() 0 处 → 完全无人消费的死声明，
  //      单独归一类计数，不混进 (1)-(3) 冒充「已证明没问题」。
  // 旧实现的第三种理由写的是「仅经 var() 消费」，但判据只有 !usedAsClass 一个
  // 条件，从未数过 var() —— 复核人实测 13/21 条与事实相反。
  const hasHandWritten = CLASS_PREFIXES.some((p) => handWritten.has(p + '-' + tokenName));
  const usedAsClass = CLASS_PREFIXES.some((p) => rendererClassTokens.has(p + '-' + tokenName));
  const varUse = varUsage.get(d.name);
  const varCount = varUse ? varUse.count : 0;
  let reason = null;
  let kind = null;
  if (hasHandWritten) {
    kind = 'handwritten';
    reason = 'globals.css 有手写 .' + CLASS_PREFIXES.find((p) => handWritten.has(p + '-' + tokenName)) + '-' + tokenName + ' 规则';
  } else if (isPalette) {
    kind = 'palette';
    reason = '命中 Tailwind 默认调色板（' + tokenName + '），工具类由默认主题生成';
  } else if (!usedAsClass && varCount > 0) {
    kind = 'var';
    reason = '仅经 var() 消费（' + varCount + ' 处，例：' + varUse.examples.join('、') + '）';
  } else if (!usedAsClass) {
    kind = 'dead';
    reason = '完全无人消费（死声明）：渲染层类名 0 处、var() 0 处';
  }

  if (strictTheme || !reason) {
    if (!reportedMissing.has(d.name)) {
      reportedMissing.add(d.name);
      addFinding('error', 'G-A', globalsRel, d.line,
        `令牌 \`${d.name}\` 声明在 ${d.block === 'root' ? ':root/.dark/.theme-zai-dark' : '.theme-zai-light'}（第 ${d.block === 'root' ? lineAt(globalsStarts, rootBlock.selStart) : lineAt(globalsStarts, lightBlock.selStart)} 行起）却不在 @theme 里${strictTheme ? '' : '，且找不到可证明的豁免理由'} —— Tailwind 4 不生成对应工具类且不报错`);
    }
  } else {
    if (kind === 'dead') {
      ga.dead += 1;
    } else {
      ga.exempt += 1;
      if (kind === 'handwritten') ga.exemptHandWritten += 1;
      else if (kind === 'palette') ga.exemptPalette += 1;
      else ga.exemptVar += 1;
    }
    const row = exemptByName.get(d.name);
    if (row) row.decls.push({ block: d.block, line: d.line });
    else exemptByName.set(d.name, { name: d.name, kind, reason, decls: [{ block: d.block, line: d.line }] });
  }
}

const gaExemptions = [...exemptByName.values()].sort((a, b) => a.decls[0].line - b.decls[0].line);

/* ---- G-C ---- */

const gc = { endpoints: 0, files: 0, refs: 0, defined: 0, drift: 0, fallback: 0, unknownEndpoint: 0 };
// 带第二参数的 var(--x, <fallback>) 不可能产出「未定义」—— CSS 保证它有值。
// 桌面端 globals.css 的 --khy-message-font-size / --khy-bg-image 等就是靠这个
// 机制在「没有被 JS 注入时仍可渲染」，把它们报成 error 是假阳性。
const VAR_RE = /var\(\s*(--(?:khy|color|theme)-[a-zA-Z0-9-]+)\s*(,)?/g;

function canonicalFilesFor(endpoint) {
  let defFiles = DEFINITION_SIDES[endpoint];
  if (defFiles === null) {
    const stylesAbs = path.join(ROOT, KHYQUANT_STYLES);
    defFiles = fs.existsSync(stylesAbs)
      ? fs.readdirSync(stylesAbs).filter((f) => f.endsWith('.css')).map((f) => KHYQUANT_STYLES + '/' + f)
      : [];
  }
  return defFiles;
}

/** 按路径推断这个文件属于哪个端；认不出来时归 desktop 并在读数里单独计数。 */
function endpointOf(abs) {
  const rel = relOf(abs);
  for (const [endpoint, srcRel] of Object.entries(REFERENCE_SIDES)) {
    if (rel.startsWith(srcRel + '/')) return endpoint;
  }
  return null;
}

const declSetCache = new Map();
function declSetOf(abs) {
  if (declSetCache.has(abs)) return declSetCache.get(abs);
  const set = new Set();
  try {
    const masked = maskComments(fs.readFileSync(abs, 'utf8'));
    const rx = /(--[a-zA-Z0-9-]+)\s*:/g;
    let m;
    while ((m = rx.exec(masked))) set.add(m[1]);
  } catch { /* 读不了就当没有定义，交给调用方报 error */ }
  declSetCache.set(abs, set);
  return set;
}

const endpointDefCache = new Map();
function definitionSideFor(endpoint) {
  if (endpointDefCache.has(endpoint)) return endpointDefCache.get(endpoint);
  const defFiles = canonicalFilesFor(endpoint);
  const canonical = new Set();
  for (const rel of defFiles) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) { notices.push(`[G-C] ${endpoint} 定义侧文件缺失：${rel}`); continue; }
    for (const n of declSetOf(abs)) canonical.add(n);
  }
  // 端内宽口径：Vue SFC 在自己 <style> 里定义的局部变量同样是有效定义
  // （Profile.vue 的 --theme-primary 就在本文件内定义并使用）。字面只认 canonical
  // 主题文件会把这种形态报成假阳性，于是真正的悬空引用被埋在噪音里。
  // 但「定义在 canonical 之外」要单独计数 —— 那是令牌漂移，不是合规。
  const endpointWide = new Set();
  for (const abs of walkFiles(path.join(ROOT, REFERENCE_SIDES[endpoint]), [])) {
    for (const n of declSetOf(abs)) endpointWide.add(n);
  }
  const out = { defFiles, canonical, endpointWide };
  endpointDefCache.set(endpoint, out);
  return out;
}

const touchedEndpoints = new Set();
for (const abs of sourceFiles) {
  const rel = relOf(abs);
  const endpoint = endpointOf(abs) || 'desktop';
  if (!endpointOf(abs)) {
    if (gc.unknownEndpoint === 0) {
      notices.push(`[G-C] ${rel} 不在五个端源码根之内，按 desktop 定义侧（globals.css）判定`);
    }
    gc.unknownEndpoint += 1;
  }
  touchedEndpoints.add(endpoint);
  const { defFiles, canonical, endpointWide } = definitionSideFor(endpoint);
  let text;
  try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
  gc.files += 1;
  const masked = maskComments(text);
  const starts = lineStarts(masked);
  let m;
  while ((m = VAR_RE.exec(masked))) {
    const name = m[1];
    const hasFallback = m[2] === ',';
    gc.refs += 1;
    if (canonical.has(name)) { gc.defined += 1; continue; }
    if (endpointWide.has(name)) {
      gc.drift += 1;
      notices.push(`[G-C 漂移] ${rel}:${lineAt(starts, m.index)} 引用 \`var(${name})\` 有定义，但不在 ${endpoint} 的 canonical 主题文件（${defFiles.join(', ') || '（空）'}）里`);
      continue;
    }
    if (hasFallback) { gc.fallback += 1; continue; }
    addFinding('error', 'G-C', rel, lineAt(starts, m.index),
      `引用了 \`var(${name})\`（无 fallback），${endpoint} 端整个源码树里都没有这个变量的定义 —— 该处会解析为未定义值`);
  }
}
gc.endpoints = touchedEndpoints.size;

/* ------------------------------------------------------------ 输出 */

const errorCount = findings.filter((f) => f.severity === 'error').length;
const warnCount = findings.filter((f) => f.severity === 'warning').length;

/**
 * F1/F2 的最终裁决：有覆盖面缺口 → 2（没扫成），压过 1（扫了但有违规）和 0。
 * 2 与 1 分开的意义就在于「这次运行没有证明任何事」必须比「有问题」更响。
 */
const exitCode = coverageProblems.length > 0 ? 2 : (errorCount > 0 ? 1 : 0);

/**
 * F3：--json 在**任何**退出码下都往 stdout 输出可解析 JSON。
 * 旧实现 4 条 exit 2 路径全部只往 stderr 打纯文本，机器消费者在最需要区分
 * 「没测成」与「通过」时拿不到结构化输出。exitCode / exitReason / coverage.scan
 * 三样就是为了让消费者能自己判断，而不是去解析 stderr 的中文。
 */
const scanCoverage = {
  sourceFiles: sourceFiles.length,
  scannedByGb: gb.rendererFiles + gb.explicitFiles,
  explicitTargets: rawTargets.length,
  explicitSourceFiles: explicitSourceSet.size,
  explicitScannedByGb: gb.explicitFiles,
  explicitDirs: explicitDirs.size,
  changedTargets,
  skippedTargets,
};
if (asJson) {
  console.log(JSON.stringify({
    exitCode,
    exitReason: coverageProblems.length > 0 ? coverageProblems : null,
    errorCount, warnCount,
    coverage: { ga, gb, gc, scan: scanCoverage },
    findings, notices, gaExemptions,
  }, null, 2));
  process.exit(exitCode);
}

const mode = changedMode ? '--changed（G-B/G-C 只扫改动集内的源文件；G-A 仍全量）' : '全量';
console.log('check-style-refs — desktop/web/khyquant/mobile/tui 样式引用守卫');
console.log('mode: ' + mode + (strictTheme ? '  --strict-theme（G-A 豁免已关闭）' : ''));
console.log('');

for (const gate of ['G-A', 'G-B', 'G-C']) {
  const rows = findings.filter((f) => f.gate === gate);
  const title = {
    'G-A': 'G-A desktop 三层同登记：运行时块定义的 --color-* 必须进 @theme',
    'G-B': 'G-B desktop 类名必须可生成：className 里的颜色令牌必须在 @theme / 默认调色板内',
    'G-C': 'G-C var() 引用必须有定义：五端源码引用的 --khy-*/--color-*/--theme-* 必须在定义侧',
  }[gate];
  const e = rows.filter((r) => r.severity === 'error').length;
  const w = rows.filter((r) => r.severity === 'warning').length;
  console.log('[' + gate + '] ' + title + '  → error ' + e + ' / warning ' + w);
  for (const f of rows) {
    console.log('  ' + (f.severity === 'error' ? 'ERROR' : 'WARN ') + ' ' + f.file + ':' + f.line + '  ' + f.message);
  }
  console.log('');
}

for (const n of notices) console.log('[NOTE ] ' + n);
if (notices.length) console.log('');

console.log('── 覆盖面读数（本次真的检查了多少）──');
console.log('G-A: @theme --color-* ' + ga.themeTokens + ' 个；:root/.dark/.theme-zai-dark ' + ga.rootTokens + ' 个；.theme-zai-light ' + ga.lightTokens + ' 个');
console.log('     未进 @theme 的运行时令牌声明 ' + ga.missing + ' 处（:root/.dark/.theme-zai-dark ' + ga.rootMissing + ' 处 + .theme-zai-light ' + ga.lightMissing + ' 处），按名字去重后 ' + gaExemptions.length + ' 个唯一令牌 —— 下表按唯一令牌列，每行给出两块各自的行号（旧读数只打 root 块，读者数不出 ' + ga.missing + '）');
console.log('     其中可证明豁免 ' + ga.exempt + ' 处 = globals.css 手写规则 ' + ga.exemptHandWritten + ' 处 + Tailwind 默认调色板 ' + ga.exemptPalette + ' 处 + 仅经 var() 消费 ' + ga.exemptVar + ' 处');
console.log('     完全无人消费的死声明 ' + ga.dead + ' 处（类名 0 处且 var() 0 处，单独一类，不冒充「已证明没问题」；--strict-theme 会把它们全部转成 error）；报 error ' + findings.filter((f) => f.gate === 'G-A' && f.severity === 'error').length + ' 处');
if (gaExemptions.length) {
  console.log('     逐条（名字 + 两块行号 + 实测理由；var() 统计范围 = renderer 全树 + 五端 canonical 主题定义文件 + 显式目标，**不随 --changed 的扫描范围缩小**）：');
  for (const e of gaExemptions) {
    const where = e.decls.map((x) => (x.block === 'root' ? ':root/.dark/.theme-zai-dark' : '.theme-zai-light') + ' 第 ' + x.line + ' 行').join(' / ');
    console.log('       - ' + e.name + '（' + where + '）【' + (GA_KIND_LABEL[e.kind] || e.kind) + '】' + e.reason);
  }
}
const gbTargetLine = changedMode
  ? '变更集目标 ' + changedTargets + ' 个（实际扫了 ' + gb.explicitFiles + ' 个 ts/tsx 文件）'
  : '显式目标 ' + (explicitFiles.size + explicitDirs.size) + ' 个（落到源文件 ' + explicitSourceSet.size + ' 个，G-B 实际读取 ' + gb.explicitFiles + ' 个 —— 单个文件显式传入也扫，不并进上面那行冒充）';
console.log('G-B: 扫描 renderer 下 ts/tsx ' + gb.rendererFiles + ' 个文件；' + gbTargetLine + '；合计抽出类名令牌 ' + gb.tokens + ' 个');
console.log('     归类 → @theme 令牌 ' + gb.theme + ' / 布局排版 ' + gb.layout + ' / 任意值 ' + gb.arbitrary + ' / 关键字 ' + gb.keyword + ' / 默认调色板 ' + gb.palette + ' / 无法判定 ' + gb.unknown);
console.log('     动态拼接（模板串 ${} / + 拼接 / 计算表达式）跳过 ' + gb.dynamic + ' 处 —— 这些类名本次未被检查');
if (skippedTargets > 0) {
  console.log('     目标不存在已跳过 ' + skippedTargets + ' 个（见上面 [SKIP ]）—— 这些文件本次未被检查，不得读作通过');
}
if (coverageProblems.length > 0) {
  console.log('!! 覆盖面有缺口，本次运行没有证明任何事，不得读作通过：');
  for (const p of coverageProblems) console.log('     - ' + p);
}
console.log('G-C: 触及 ' + gc.endpoints + ' 个端的定义侧（全部端在需要时都会完整加载）；扫描源文件 ' + gc.files + ' 个；var() 引用 ' + gc.refs + ' 处');
console.log('     其中 canonical 主题文件命中 ' + gc.defined + ' 处；端内其它位置有定义（令牌漂移，不计 error）' + gc.drift + ' 处；带 fallback 故不可能未定义 ' + gc.fallback + ' 处；报 error ' + findings.filter((f) => f.gate === 'G-C' && f.severity === 'error').length + ' 处');
if (gc.unknownEndpoint > 0) {
  console.log('     另有 ' + gc.unknownEndpoint + ' 个文件不在五个端源码根之内，按 desktop 定义侧（globals.css）判定');
}
if (changedMode) {
  console.log('     注意：--changed 模式下 G-B 只覆盖落在 apps/khyos-desktop/src/renderer 下的改动文件，G-C 只覆盖落在五个端源码根下的改动文件。');
}
console.log('');
console.log('合计 error ' + errorCount + ' / warning ' + warnCount);
if (exitCode === 2) {
  // 读数里说一次，stderr 里再说一次 —— 管道消费者常常只接其中一个流。
  console.log('结果: 没扫成（exit 2）—— 覆盖面有缺口，本次运行没有证明任何事，不得读作通过');
  for (const p of coverageProblems) console.error('check-style-refs: ' + p);
  console.error('  本次运行没有证明任何事，不得读作通过。修复后重跑，或改用全量：node scripts/ci/check-style-refs.js');
  process.exit(2);
}
if (errorCount > 0) {
  console.log('结果: FAIL（exit 1）');
  process.exit(1);
}
console.log('结果: PASS（exit 0）');
