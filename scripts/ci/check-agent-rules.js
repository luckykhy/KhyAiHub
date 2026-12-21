#!/usr/bin/env node
/**
 * @pattern Command, Visitor
 */
/**
 * Agent Rule Checker
 *
 * Validates changed files for:
 *  1) hard-coded host:port endpoints
 *  2) opaque generic status strings
 *  3) suspicious hard-timeout kill patterns
 *  4) ANSI scroll-region escapes (DECSTBM) outside full-screen alt-buffer UIs
 *  5) obvious unbounded loops (while(true)/for(;;)/while True: with no exit path)
 *
 * Usage:
 *   node scripts/ci/check-agent-rules.js --changed
 *   node scripts/ci/check-agent-rules.js <file-or-dir> [more...]
 *   node scripts/ci/check-agent-rules.js --changed --strict-warnings
 *   node scripts/ci/check-agent-rules.js --changed --json   (machine-readable)
 */
const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const cwd = process.cwd();
const args = process.argv.slice(2);
const strictWarnings = args.includes('--strict-warnings');
const changedMode = args.includes('--changed');
const rawTargets = args.filter((a) => !a.startsWith('--'));

const CODE_EXTS = new Set([
  '.js', '.cjs', '.mjs', '.ts', '.tsx', '.vue',
  '.py', '.json', '.yaml', '.yml',
  // Setup scripts ship to users verbatim, so a hardcoded path in one of them
  // (install-khy.ps1 shipped `node D:\Code\...\khy.js`) breaks every install
  // that is not the author's machine. Scanned for Rule 1c.
  '.ps1', '.sh', '.bat', '.cmd',
  // Flutter/Dart 客户端。2026-10-26 补：此前这份清单没有 .dart，于是
  // delivery/channel/mobile/ 下整个 App——系统提示、文件工具、桥的原生通道、提供商
  // 注册表——四条 AI 工程规则一条都没被扫过。不是"扫过没问题"，是"没扫"，
  // 而门读到的是绿灯。
  //
  // 实测补上后不撞既有代码：Rule 1 的 HARD_ENDPOINT_PATTERNS 只匹配
  // localhost / 127.0.0.1 / 0.0.0.0，不匹配 built_in_keys.dart 里那 8 个
  // 公网 baseUrl；Rule 4（滚动区）是 TUI 专属，Dart 无从触发。
  '.dart',
  // 移动端原生侧：Kotlin / Java。2026-11-10 补：此前这份清单没有 .kt/.java，
  // 于是 delivery/channel/mobile/ 的原生层（MainActivity / VfsBridge / VfsCopier /
  // ShellCommandPolicy / Tools…）**一条 AI 工程规则都没被扫过**。不是「扫过
  // 没问题」，是「没扫」，而门读到的是绿灯。
  //
  // 实测补上后的命中：全仓 106 个 .kt/.java 文件里 10 条，**全在测试文件**
  // （原生测试里写回环地址是为了断言「回环被拦」，正是该出现的地方），
  // 已由 [isTestLikePath] 按 Kotlin/Java 的 `FooTest.kt` 命名豁免。
  '.kt',
  '.java',
]);

const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.cache',
  '.tmp',
  'coverage',
  'logs',
  // Flutter 的构建缓存。与 `.ai/` 同一条理由（见下）：这里放的是**机器生成的
  // 数据**，不是本仓作者的源码。.dart_tool/flutter_build/*/outputs.json 逐字
  // 记录本机绝对路径（vm_snapshot_data、各 ABI 的 app.so），
  // hooks_runner/objective_c/*/input.json 还带 pub.dev 缓存路径——每换一台
  // 机器就全变。把这些报成 no-hardcoded-abs-path 是纯假阳性：改不动（改了
  // 下次构建又写回），也不该改。假报告比漏报告更贵（axiom A4）：它把门钉红，
  // 训练读报告的人跳过真发现。
  '.dart_tool',
  // Third-party / generated trees. These hold code this repo does not author and
  // cannot refactor, so every hit in them is unactionable noise. A single
  // unignored Python virtualenv produced 30 `no-hardcoded-endpoint` errors from
  // library docstrings and pinned the whole gate red, which makes the real
  // findings invisible and trains readers to skip the output.
  '.venv',
  'venv',
  'site-packages',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'vendor',
  'third_party',
  // `.ai/` holds machine-readable *state and prose*, not this repo's source:
  // task/bug records, the roadmap, and the 19 prompt templates. A bug report
  // quoting the symptom it was filed about (`connect ECONNREFUSED 127.0.0.1:7890`)
  // is DATA describing a failure, not a hardcoded endpoint in shipped code —
  // flagging it is a false positive that pins the gate red and trains readers to
  // skip real findings (axiom A4: a false report costs more than a missed one).
  //
  // This is a *scope* correction, not a suppression: RUNTIME-001's own `paths`
  // in RULES-REGISTRY.json lists `services/** apps/** platform/** software/**
  // runtime/boot/kernel/** tools/** scripts/**` and has never included `.ai/**`.
  '.ai',
]);

const HARD_ENDPOINT_PATTERNS = [
  /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::\d{2,5})?\b/i,
  /\b(?:localhost|127\.0\.0\.1|0\.0\.0\.0):\d{2,5}\b/i,
  /\bredis:\/\/localhost:\d{2,5}\b/i,
];

// First-party PRODUCTION domains. These must be sourced from
// constants/serviceDefaults.js (the single source of truth) — never hardcoded
// as bare literals in source, or a domain migration / self-hosting silently
// leaves "some modules still pointing at the old host". The loopback patterns
// above never matched these, so production-domain hardcodes used to pass the
// gate entirely. Add new first-party hosts here as they appear.
const PRODUCTION_HOST_PATTERN = /\bkhyquant\.(?:top|com|cn)\b/i;

// Branding / help / example prose that legitimately names the first-party domain
// (官网, 网址, docs, @see …). Extracted as a named constant so the same expression
// can be applied to a line AND to its \uXXXX-decoded form (see decodedForBypass):
// esbuild escapes every non-ASCII char in the bundle, so `官网` ships as
// `官网` and an inline duplicate of this regex would drift from this one.
const BRANDING_HELP_TEXT_PATTERN = /例如|e\.g\.|example|示例|官网|网址|website|文档|docs|@see|http-equiv/i;

// Machine-local absolute filesystem paths. Two shapes leak a specific machine's
// layout (or write outside the project) and must never be pinned in source:
//
//  a) A drive-qualified Windows path (`D:\Code\...`, `C:/Users/...`). Whoever
//     committed it hardcoded THEIR checkout; every other user gets a broken
//     path. install-khy.ps1 shipped `node D:\Code\...\khy.js` to all users this
//     way — it must be derived from $PSScriptRoot / __dirname instead.
//
//  b) A computed bare drive root used as a write target — `path.parse(__dirname).root`
//     joined with a directory. This looks dynamic (it follows the install drive)
//     but still writes to `<drive>:\tmp\...`, i.e. OUTSIDE the project, polluting
//     the user's machine. Generated files belong under the resolved output home;
//     use utils/storageRoots.resolveGeneratedFileDir().
const ABS_PATH_PATTERNS = [
  { re: /['"`][A-Za-z]:[\\/]{1,2}(?![\\/])[^'"`\n]{2,}/, kind: 'drive-qualified' },
  { re: /\bpath\.parse\(\s*__(?:dirname|filename)\s*\)\.root\b/, kind: 'drive-root' },
];

// POSIX absolute paths that pin a specific machine's home/user directory.
// Bare `/usr/bin`, `/etc/...` are system-standard and NOT flagged; a personal
// home path is.
const POSIX_HOME_PATH_PATTERN = /['"`]\/(?:home|Users)\/(?!<|\$|\{|%|\w*(?:user|name|USER|NAME)\b)[A-Za-z0-9._-]+\//;

// Well-known Windows system directories used as an env-var fallback
// (`process.env.ProgramFiles || 'C:\\Program Files'`). Unlike a production
// domain — where an env-overridable default silently forks any install that
// lacks the var — these are fixed OS constants, identical on every Windows
// machine, so they leak no per-machine layout and cannot drift. The idiom is
// correct and stays exempt; a path under them that names a USER or a checkout
// still trips the rule, because the pattern requires the segment to end there.
const WINDOWS_SYSTEM_DIR_PATTERN =
  /['"`][A-Za-z]:[\\/]{1,2}(?:Program Files(?: \(x86\))?|ProgramData|Windows|Users|Temp)['"`]/i;


// Rule 3 termination effects. A fixed-duration timer only violates the idle-timeout
// rule if it ENDS work when it fires; see Rule 3 below for why the effect, not the
// timer, is the trigger.
//
// Hard kill: tears down a process (tree). Kill WRAPPERS count — `safeKill(child)`
// ends the child exactly as `child.kill()` does, and matching only `.kill(` let
// five real fixed-timeout child-process kills in comprehensiveDataService.js
// through as low-severity warnings instead of errors.
const HARD_KILL_SIGNALS = [
  /\.kill\s*\(/i,
  /\bprocess\.(?:kill|exit)\s*\(/,
  /\b(?:safeKill|treeKill|killTree|killProcessTree|terminateProcess)\s*\(/i,
  /\btaskkill\b/i,
];

// Soft termination: fails one operation without killing a process.
const SOFT_TERMINATION_SIGNALS = [
  /\.abort\s*\(/i,
  /\breject\s*\(/,
  /\b(?:timedOut|isTimedOut|didTimeout|hasTimedOut|timeoutHit)\s*=\s*true\b/,
];

// Rule 2 的自动覆盖面。词表逐条抄自 AGENTS.md 规则 2 正文点名禁用的含糊措辞 ——
// 原来只抄了前 3 条中文 + 3 条英文，于是「正在加载…」「请稍候…」这些同样被规则
// 禁用的说法直接漏网，而守卫读起来却像是覆盖了规则 2。
const GENERIC_STATUS_TOKENS = [
  '正在工作',
  '处理中',
  '尝试连接',
  '请稍候',
  '正在加载',
  '加载中',
  'loading',
  'processing',
  'connecting',
];

const STATUS_DETAIL_HINTS = [
  /\d+\s*\/\s*\d+/,
  /\d+\s*%/,
  /第\s*\d+\s*次/,
  /\battempt\b/i,
  /\bretry\b/i,
  /:\d{2,5}\b/,
  /\bhost\b/i,
  /\bport\b/i,
  /\bbytes?\b/i,
  /\bkb\b|\bmb\b|\bgb\b/i,
  /节点|记录|条目/,
];

const STATUS_CONTEXT_HINTS = [
  /\bprint(?:Error|Warn|Info|Success|StepLine|StepDetail)\s*\(/,
  /\bconsole\.(?:log|warn|error)\s*\(/,
  /\bemitRuntimeStatus\s*\(/,
  /\bspinner\.(?:setPhase|start)\s*\(/,
  /\bprocess\.(?:stdout|stderr)\.write\s*\(/,
  /\bon(?:Chunk|Status|Wait|Fallback)\s*:/,
  /(?:^|[({,\s])(?:status|message|text|detail|label|title|subtitle)\s*[:=]/i,
];

// ── Vue 模板上下文 ──────────────────────────────────────────────────────────
//
// 上面的 STATUS_CONTEXT_HINTS 全是「JS 代码里把文案递给某个出口」的形状
// （console.log / :label= / text= …）。Vue 单文件组件的模板正文不是这个形状：
// `<span>加载中…</span>` 里没有任何一个 hint 会命中，于是前端 198 个 .vue 模板里
// 写什么都零覆盖 —— 守卫在一处它声称在管的界面上完全不咬。
//
// 这里补的是「这行是不是模板里给用户看的字」。关键约束：只认**展示文本**
// （文本节点 + 静态字符串属性值）。`:loading="busy"` / `v-if="connecting"` 是绑定
// 表达式，里面那个 'loading' 是 prop 名不是给用户看的话 —— 按 token 命中它们会
// 一次刷出 30+ 条假阳性，那种守卫只会教会读者忽略它。
const VUE_TAG_RE = /<(\/?)([a-zA-Z][\w-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g;
const VUE_DISPLAY_ATTRS =
  /(?<!:)\b(?:title|placeholder|label|description|text|content|message|hint|subtitle|empty-text|emptyText)\s*=\s*(["'])(?:(?!\1).)*\1/g;

/**
 * 把 .vue 每一行归类为 template / script / style，并标记它是否含展示文本。
 * 需要跨行跟踪标签开闭，所以是一次性的每文件计算，不是逐行正则。
 * @param {string[]} lines
 * @returns {{zone:(lineNo:number)=>string|null, hasDisplayText:(lineNo:number)=>boolean}}
 */
function makeVueTemplateContext(lines) {
  const zones = new Array(lines.length + 1).fill(null);
  const display = new Array(lines.length + 1).fill(false);
  let zone = null;
  // <template> 可以嵌套（`<template #default="scope">` 这类插槽模板）。
  // 原来只记「当前在哪个区」，嵌套块的 </template> 把**外层** template 一起关掉了 ——
  // 于是外层 template 剩下的模板行不再被识别成模板（实测 53% 的模板行因此漏检，
  // 规则看起来在跑，实际只覆盖了模板的前半段）。用深度计数：闭标签只关自己那一层。
  let templateDepth = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const rawOpen = line.match(/^\s*<(template|script|style)(?=[\s>])/);
    // 已经在 template 区里时再遇到 <template ...>，那是**嵌套**的插槽模板
    // （<template #default="scope">），不是顶层块：它只加深，不重置深度。
    const isNestedTemplate = rawOpen && rawOpen[1] === 'template' && zone === 'template';
    if (rawOpen && !isNestedTemplate) {
      zone = rawOpen[1];
      templateDepth = zone === 'template' ? 1 : 0;
    }
    zones[i + 1] = zone;

    if (zone === 'template') {
      const stripped = line.replace(/<!--[\s\S]*?-->/g, '');
      // 文本节点：> 与 < 之间不含标签符号的片段（`>加载中…<`）。
      const textNodes = (stripped.match(/>([^<>]+)</g) || []).map((s) => s.slice(1, -1));
      const attrValues = (stripped.match(VUE_DISPLAY_ATTRS) || []).map((s) =>
        s.slice(s.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')
      );
      // 「是不是展示文本」不该看**有没有中文**：页面上被读到的字也可能是英文
      // （`<span>Loading...</span>`）。原来用 /[\u4e00-\u9fff] 判定，含英文的展示文本
      // 直接被排除，于是同一批词表在 JS 分支能抓到、在模板分支永远抓不到。
      // 判据改成「有非空文字」，具体是否命中词表由后面的 token 检查决定。
      display[i + 1] = [...textNodes, ...attrValues].some((v) => v && v.trim().length > 0);
    }

    // 本行的区标签（影响后续行）：嵌套 <template ...> 加深，</template> 减浅。
    const nestedOpens =
      (line.match(/<template(?=[\s>])/g) || []).length -
      (rawOpen && rawOpen[1] === 'template' && !isNestedTemplate ? 1 : 0);
    const templateCloses = (line.match(/<\/template\s*>/g) || []).length;
    if (nestedOpens > 0) {
      templateDepth += nestedOpens;
    }
    if (templateCloses > 0) {
      templateDepth = Math.max(0, templateDepth - templateCloses);
      if (templateDepth === 0 && zone === 'template') {
        zone = null;
      }
    }
    if (zone === 'script' && /<\/script\s*>/.test(line)) {
      zone = null;
    }
    if (zone === 'style' && /<\/style\s*>/.test(line)) {
      zone = null;
    }
  }
  return {
    zone: (lineNo) => zones[lineNo],
    hasDisplayText: (lineNo) => display[lineNo] === true,
  };
}

function run(cmd) {
  try {
    return cp.execSync(cmd, { cwd, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

/**
 * git 本身是否可用（能跑、且当前目录在某个工作树内）。
 *
 * 为什么必须单独探一次：`run()` 把所有失败吞成空串，于是 listChangedFiles() 里
 * 「git 不在 PATH」与「改动集确实为空」返回的东西完全一样（都是 []）。前者会让本
 * 守卫扫过 0 个文件却 exit 0 —— 正是本文件 212 行自述要防的形态：「静默缩小的
 * 覆盖面读起来正是"全部通过"」。所以退出前先分清这两者。
 */
function gitUsable() {
  try {
    cp.execSync('git -c core.quotePath=false rev-parse --is-inside-work-tree', {
      cwd: process.cwd(),
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
    });
    return true;
  } catch {
    return false;
  }
}

function listChangedFiles() {
  // core.quotePath=false: with the default (true), git renders any non-ASCII path
  // as a double-quoted, octal-escaped string ("docs/_\346\212\245\345\221\212/…").
  // Those never resolve on disk, so every Chinese-named file in this repo was
  // silently dropped from the scan — the gate reported a clean pass on files it
  // had never opened.
  const git = 'git -c core.quotePath=false';
  const baseRef = String(process.env.GIT_BASE_REF || '').trim();
  if (baseRef && !/^[A-Za-z0-9._\/~^@:{}\-]+$/.test(baseRef)) {
    throw new Error('GIT_BASE_REF contains unsupported characters; allowed: A-Za-z0-9 . _ / ~ ^ @ : { } -');
  }
  if (baseRef) {
    const out = run(`${git} diff --name-only --diff-filter=ACMR ${baseRef}...HEAD`);
    if (out) return out.split('\n').map((s) => s.trim()).filter(Boolean);
  }

  const staged = run(`${git} diff --name-only --cached --diff-filter=ACMR`);
  if (staged) return staged.split('\n').map((s) => s.trim()).filter(Boolean);

  const head = run(`${git} diff --name-only --diff-filter=ACMR HEAD`);
  if (head) return head.split('\n').map((s) => s.trim()).filter(Boolean);
  return [];
}

function shouldIgnore(filePath) {
  // Acceptance evidence is recorded observation, not authored source. It quotes
  // real localhost endpoints and machine paths by design; scanning it as code
  // produces false positives and must not silence findings in real source.
  const normalized = String(filePath || '').replace(/\\/g, '/');
  if (normalized === 'works/evidence' || normalized.startsWith('works/evidence/')) return true;
  const parts = filePath.split(path.sep);
  return parts.some((p) => IGNORE_DIRS.has(p));
}

// Paths deliberately left out of the scan, surfaced in the report. Coverage that
// shrinks silently reads as "everything passed" when it never looked.
const scanNotices = [];

// `git ls-files -s` used to be spawned once per directory from
// isSubmoduleGitlink() below. On Windows that dominated the whole gate
// (726 dirs × ~63ms ≈ 46s of a 60s scan). Load every tracked entry once and
// answer from memory; the old per-directory regex matched when ANY mode-160000
// entry was at or below the queried path, which the exact-or-descendant check
// preserves without a spawn per directory.
let _gitlinkEntries = null;
function _loadGitlinkEntries() {
  if (_gitlinkEntries) return _gitlinkEntries;
  _gitlinkEntries = new Set();
  try {
    const out = cp.execFileSync('git', ['ls-files', '-s'], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    for (const line of out.split(/\r?\n/)) {
      const m = /^160000\s+[0-9a-f]+\s+\d+\t(.+)$/.exec(line);
      if (m) _gitlinkEntries.add(m[1].replace(/\\/g, '/'));
    }
  } catch {
    /* git unavailable → empty set; the .git fallback below still applies */
  }
  return _gitlinkEntries;
}

function isSubmoduleGitlink(relPath) {
  // Mode 160000 marks a gitlink: a nested repository whose contents belong to
  // that repo and are governed by its own gates. `git diff --name-only` reports a
  // changed submodule as ONE directory path, so recursing into it walked the
  // submodule's untracked, .gitignore'd virtualenv and reported library
  // docstrings as this repo's violations.
  const gitPath = String(relPath).replace(/\\/g, '/').replace(/\/+$/, '');
  const entries = _loadGitlinkEntries();
  if (entries.has(gitPath)) return true;
  const prefix = gitPath && gitPath !== '.' ? `${gitPath}/` : '';
  if (prefix) {
    for (const entry of entries) {
      if (entry.startsWith(prefix)) return true;
    }
  }
  // Fallback: a nested clone that was never registered as a gitlink still is not
  // this repo's source.
  return fs.existsSync(path.join(path.resolve(cwd, relPath), '.git'));
}

function collectFilesFromTarget(targetPath, out) {
  const full = path.resolve(cwd, targetPath);
  if (!fs.existsSync(full)) {
    scanNotices.push(`missing path, nothing scanned: ${targetPath}`);
    return;
  }
  const st = fs.statSync(full);
  if (st.isDirectory()) {
    const relDir = path.relative(cwd, full);
    // Prune at the directory, not at each leaf file: the old leaf-only filter
    // still walked every entry under node_modules before discarding them.
    if (shouldIgnore(relDir)) return;
    if (isSubmoduleGitlink(targetPath)) {
      scanNotices.push(`skipped submodule (governed by its own repo): ${targetPath}`);
      return;
    }
    const entries = fs.readdirSync(full);
    for (const entry of entries) {
      collectFilesFromTarget(path.join(targetPath, entry), out);
    }
    return;
  }
  const rel = path.relative(cwd, full);
  if (shouldIgnore(rel)) return;
  if (!CODE_EXTS.has(path.extname(rel))) return;
  out.add(rel);
}

function gatherFiles() {
  const out = new Set();
  if (changedMode) {
    for (const rel of listChangedFiles()) {
      collectFilesFromTarget(rel, out);
    }
  }
  for (const t of rawTargets) collectFilesFromTarget(t, out);
  return [...out];
}

function pushFinding(list, severity, rule, file, line, message, snippet) {
  list.push({ severity, rule, file, line, message, snippet });
}

function quotedLiteralsInLine(line) {
  const matches = [];
  const regex = /(['"`])((?:\\.|(?!\1).)*)\1/g;
  let m;
  while ((m = regex.exec(line)) !== null) {
    matches.push(m[2]);
  }
  return matches;
}

function hasStatusDetail(text) {
  return STATUS_DETAIL_HINTS.some((re) => re.test(text));
}

function isTestLikePath(normPath = '') {
  return /(?:^|\/)(?:__tests__|tests)\//.test(normPath)
    || /(?:^|\/)conformance\//.test(normPath)
    || /\.(?:test|spec)\.[^.]+$/.test(normPath)
    // e2e-test.cjs, my-test.js, etc. — hyphenated "-test"/"-spec" before the extension
    || /-(?:test|spec)\.[^.]+$/i.test(normPath)
    // Dart 的约定是下划线：foo_test.dart（flutter_test 的既有惯例，整个 App 的
    // 测试都这么命名）。不认它，每个提到端点的 Dart 测试都是假阳性——
    // 而测试里出现 http://localhost:11434 是**为了断言默认值正确**，
    // 正是该出现的地方。2026-10-26 补 .dart 进 CODE_EXTS 时实测踩到。
    || /_test\.dart$/.test(normPath)
    // Kotlin / Java 的约定是**驼峰 + Test 后缀**：FooTest.kt、FooTest.java。
    // 移动端原生侧的测试目录是 `src/test/java`（**单数** test），上面那条
    // `tests/` 规则认不出来；而原生测试里写 `127.0.0.1:8896` 正是**为了断言
    // 回环地址被拦**——它是该出现的地方，不认它就全是假阳性。
    // 2026-11-10 补 .kt/.java 进 CODE_EXTS 时实测踩到（10 条命中全在测试文件）。
    || /Test(?:s)?\.(?:kt|java)$/.test(normPath);
}

/**
 * PowerShell 块注释（`<# … #>`）内部的行号集合。
 *
 * 为什么需要：守卫刻意扫 `.ps1`（CODE_EXTS 里写着理由：安装脚本逐字发给用户，
 * 里面硬编码路径会让非作者机器直接坏掉），但它的「注释行」识别只认
 * `//`、`/*`、`*`、`#` 四种行首前缀 —— PowerShell 的块注释正文既不以 `#`
 * 开头也不以 `*` 开头，于是**块注释里的说明文字会被当成代码**判红。
 *
 * 实测（2026-10-25）：khy-amoon-bridge/scripts/start.ps1 的文件头
 * `<# 流程说明 #>` 里那句「轮询 runtime.json 与 http://127.0.0.1:<port>/health」
 * 被判成硬编码端点。注释不是接线，也不是端点。
 *
 * @param {string[]} lines
 * @returns {Set<number>} 处于块注释内的行号（1 起）
 */
function makePowerShellBlockCommentLines(lines) {
  const inBlock = new Set();
  let open = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNo = i + 1;
    if (open) {
      inBlock.add(lineNo);
      if (line.includes('#>')) open = false;
      continue;
    }
    const openIdx = line.indexOf('<#');
    if (openIdx < 0) continue;
    // 同一行内闭合时整行都在注释里；否则从这一行起进入块注释。
    inBlock.add(lineNo);
    if (line.indexOf('#>', openIdx) < 0) open = true;
  }
  return inBlock;
}

/**
 * 示例配置文件（`*.example.*` / `*.sample.*`）。
 *
 * 为什么给它们 Rule 1（端点）的豁免：这类文件的存在意义就是**给出一份可复制的
 * 样例**，里面写死回环端口是它的内容而不是它的接线；真实值由写入方按运行期
 * 端口填（khy-amoon-bridge 的 daemon.js:390 就是 `http://127.0.0.1:${port}`）。
 * 本仓其它守卫（check-staged-secrets.js）对 `.example` 也是同样处理。
 *
 * 只豁免 Rule 1：Rule 1b（生产域名）与 Rule 1c（本机绝对路径）在示例文件里
 * 仍然是真问题——那两处的字面量会跟着样例被抄走。
 */
function isExampleConfigPath(normPath = '') {
  return /\.(?:example|sample)\.[^.]+$/i.test(normPath);
}

/**
 * 生成产物 bundle.mjs：源码就在仓里且会被直接扫描，产物是 esbuild 的派生副本。
 *
 * 只豁免 no-opaque-status。守卫按**物理行**取引号字面量，而 minified 产物一行
 * 可以有几十万字符，引号跨片段错配会把整段代码当成一个"字面量"。实测 21 条
 * 命中全部来自 mime 表的 `wordprocessingml`、HTTP 102 的 "Processing" 以及
 * `text:` / `onChunk:` 这类接线标识——没有一条是给用户看的含糊状态文案。
 * 判红这类副本既改不动（下次构建覆盖），又只会训练读者跳过告警。
 * 全树 bundle.mjs 均为生成副本，登记表见 scripts/ci/check-repo-size.js。
 */
function isGeneratedBundlePath(normPath = '') {
  return /(?:^|\/)bundle\.mjs$/i.test(normPath);
}

function isLikelyUserFacingStatusLine(line = '') {
  const trimmed = String(line || '').trim();
  if (!trimmed) return false;
  if (/^\s*(?:\/\/|\/\*|\*|#)/.test(trimmed)) return false;
  return STATUS_CONTEXT_HINTS.some((re) => re.test(line));
}

// This gate necessarily spells out every pattern it bans, so it must exempt
// itself. Derived from __filename rather than a literal path: the hardcoded
// 'scripts/check-agent-rules.js' silently stopped matching when the gate moved
// into scripts/ci/, and the gate started reporting its own detection regexes as
// violations.
const SELF_BASENAME = path.basename(__filename);

function isSelfScript(normPath) {
  return path.basename(normPath) === SELF_BASENAME;
}

// ── Rule 5 helpers: brace-matching body scan for unbounded loops ───────────

/**
 * Skip a JS string/template literal starting at `start` (the quote char).
 * Handles escapes and `${...}` interpolation (recursively skipping nested
 * strings inside it). Returns the index of the closing quote, or -1 if the
 * literal never closes (defensive: caller stays silent rather than guess).
 */
function _skipJsString(text, start) {
  const quote = text[start];
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (quote === '`' && ch === '$' && text[i + 1] === '{') {
      let depth = 1;
      let j = i + 2;
      while (j < text.length && depth > 0) {
        const c2 = text[j];
        if (c2 === '{') {
          depth++;
        } else if (c2 === '}') {
          depth--;
        } else if (c2 === '"' || c2 === "'" || c2 === '`') {
          j = _skipJsString(text, j);
          if (j < 0) return -1;
        }
        j++;
      }
      if (depth !== 0) return -1;
      i = j - 1;
      continue;
    }
    if (ch === quote) {
      return i;
    }
  }
  return -1;
}

/**
 * Find the index just past the `}` that closes the `{...}` block opening at
 * or after `from`. Strings, template literals and comments are skipped so a
 * brace inside them cannot unbalance the scan. Returns -1 when there is no
 * block or the scan is inconclusive — the caller then stays silent, because
 * a heuristic gate must never guess its way into a false positive.
 */
function _findJsBlockEnd(text, from) {
  let i = from;
  while (i < text.length && /\s/.test(text[i])) i++;
  if (text[i] !== '{') return -1;
  let depth = 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      i = _skipJsString(text, i);
      if (i < 0) return -1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) return -1;
      i = end + 1;
      continue;
    }
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function checkFile(relPath, findings) {
  const full = path.resolve(cwd, relPath);
  let text = '';
  try {
    text = fs.readFileSync(full, 'utf8');
  } catch {
    return;
  }
  const lines = text.split(/\r?\n/);

  // Normalized relative path for allowlist matching
  const normPath = relPath.replace(/\\/g, '/');
  const isSelf = isSelfScript(normPath);
  const skipOpaqueStatusCheck = isSelf;
  const isTestFile = isTestLikePath(normPath);
  const isExampleFile = isExampleConfigPath(normPath);
  const isGeneratedBundle = isGeneratedBundlePath(normPath);
  // PowerShell 块注释是一次性的每文件计算（跨行跟踪 <# … #>），不是逐行正则。
  const psCommentLines = /\.ps1$/i.test(normPath) ? makePowerShellBlockCommentLines(lines) : new Set();

  // Rule 1: serviceDefaults.js IS the single source of truth — exempt it entirely
  //
  // 2026-10-26 补 Dart 侧的对应物 endpoint_defaults.dart：补 .dart 进 CODE_EXTS 后
  // 它立刻被抓——而那个文件存在的唯一理由就是当第三方默认端点的真源
  // （Ollama 的 11434 等）。让真源文件被自己守护的规则判成违规，结果只能是
  // 要么把值拆成 'http://' + host + ':' + port 这种障眼法，要么整个规则被
  // 加宽到失去意义。两条都不接受，所以照 serviceDefaults.js 的先例整体豁免。
  //
  // 豁免只给这两个文件：别处再出现字面量照样红。
  // 2026-11-17 补 @khy/core 的 core-env.js（KHY_CORE_* 端点/绑定默认值的唯一真源，
  // [DESIGN-ARCH-220] §4.1：S1 必做，不是可选）。
  const isSourceOfTruth = normPath.endsWith('constants/serviceDefaults.js') ||
    normPath.endsWith('packages/core/src/contracts/core-env.js') ||
    normPath.endsWith('lib/core/config/endpoint_defaults.dart');

  // Frontend templates are their own "is user-facing" question, answered once per
  // file (needs cross-line <template> tracking, so it cannot be a per-line regex).
  const isVueFile = /\.vue$/i.test(normPath);
  const vueCtx = isVueFile ? makeVueTemplateContext(lines) : null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;

    // Test files are exempt: a test that PINS the canonical endpoint is a guard
    // (the opposite of a hidden hardcode), and test code never runs in production
    // so it cannot become a runtime fork. Consistent with Rule 1b and the
    // opaque-status rule below, which already exempt test files.
    if (!isSourceOfTruth && !isTestFile && !isExampleFile) {
      // 整行豁免先算一次，再进形态循环。
      //
      // 为什么提上来：原来每条豁免都写在形态循环**里面**，`continue` 只是跳到
      // 下一个形态。于是「一行同时命中两个形态」时，第二个形态仍会把这一行判红
      // —— 注释行、示例行都可能被第二个形态捞回来（2026-10-25 实测：
      // PowerShell 块注释里的说明文字被判成硬编码端点）。
      //
      // 豁免条件全部是**整行**性质（注释 / 插值 / 示例文本 / 变量端口），
      // 所以提上来与原语义一致，且顺带补上了「多形态只跳一个」的漏洞。
      const trimmed = line.trim();
      const lineExempt =
        psCommentLines.has(lineNo)                            // PowerShell <# … #> 块注释内
        || /^\s*(\/\/|\/?\*|\*|#)/.test(trimmed)             // comment line
        || /\$\{.*\}/.test(line)                             // template string with interpolation
        || /new URL\(/.test(line)                            // URL constructor for parsing (not network)
        // Allow printSuccess/printInfo/console.log display lines with dynamic vars
        || (/(?:printSuccess|printInfo|printError|console\.log)\(/.test(line) && /\$\{/.test(line))
        // Allow user-facing example text in error/help messages (e.g., "例如 127.0.0.1:7890")
        || /例如|e\.g\.|example|示例/i.test(line)
        // Allow Chinese "如 <url>" example phrasing (e.g. "本地 SD (如 http://127.0.0.1:7860)")
        || /如\s*https?:\/\//.test(line)
        // Allow proxy-config guidance that shows how to export/set a proxy env var
        // (e.g. "export HTTPS_PROXY=http://127.0.0.1:7890") — instruction text, not a runtime fork
        || /(?:export|set)\s+\w*PROXY\w*\s*=/i.test(line)
        // Allow string concatenation with an env/variable port (e.g.
        // 'http://localhost:' + port): nothing is pinned there. But NOT when a
        // quoted numeric port is the fallback (`+ (process.env.PORT || '3000')`)
        // — that re-pins the default port in a non-SoT module, so the backend
        // default and this copy silently drift apart. Import the port from
        // constants/serviceDefaults instead.
        || (/['"]https?:\/\/(?:localhost|127\.0\.0\.1):\s*['"]?\s*\+/.test(line)
          && !/\|\|\s*['"]\d{2,5}['"]/.test(line))
        // 端口是**运行期占位符**而不是字面量：PowerShell 的 -f 格式化
        // （"http://127.0.0.1:{0}/health" -f $Port）、printf 的 %s/%d、
        // 以及 <port> / {PORT} 形态——端口那时才由变量给，没有被钉住
        // （2026-10-25 实测：khy-amoon-bridge 的三个 PowerShell 入口都这么写，
        // 全被误判成硬编码端点）。
        || /https?:\/\/(?:localhost|127\.0\.0\.1):(?:\{0\}|\{[A-Za-z_][\w]*\}|%[sd]|<[A-Za-z_][\w]*>|\$\{[^}]+\}|\$[A-Za-z_][\w]*)/.test(line);
      if (lineExempt) continue;
      for (const re of HARD_ENDPOINT_PATTERNS) {
        if (re.test(line)) {
          // A process.env/os.getenv fallback is intentionally not exempt here.
          // Purely dynamic env-based endpoints never match HARD_ENDPOINT_PATTERNS;
          // reaching this branch means the same line still pins a numeric default.

          pushFinding(
            findings,
            'error',
            'no-hardcoded-endpoint',
            relPath,
            lineNo,
            'Hard-coded host:port detected. Use env/discovery-based config.',
            trimmed,
          );
        }
      }
    }

    // Rule 1b: first-party production domain hardcoded as a literal.
    // Exemptions: the source of truth owns the literal; the gate script names
    // the domain by design; test files that PIN the canonical endpoint are a
    // guard (the opposite of a hidden hardcode), not a runtime fork.
    if (!isSourceOfTruth && !skipOpaqueStatusCheck && !isTestFile && PRODUCTION_HOST_PATTERN.test(line)) {
      const trimmed = line.trim();
      // Minifiers escape non-ASCII into backslash-u XXXX, so the branding word
      // 官网 reaches this loop as its six-character escape form inside the bundle.
      // The SAME source line scans clean on its own (gettingStartedService.js:94
      // → 0 findings) yet flags inside the bundle (bundle.mjs:12319) — the
      // minified and unminified readings of one line disagree. Decoding before
      // the branding test closes that gap.
      //
      // Scoped to the branding clause ONLY on purpose. Feeding the decoded text to
      // the comment / abs-path / host-probe clauses below would widen each of
      // those exemptions to any \u-escaped spelling of themselves.
      //
      // Disclosed cost: this clause was already bypassable by writing 官网 in the
      // clear, so decoding adds no new CLASS of bypass — it only makes the
      // minified bundle read the same as its own source. Tightening it properly
      // means moving the branding copy into a constants module behind
      // isSourceOfTruth, not keeping a prose regex.
      const decodedForBypass = line.replace(
        /\\u([0-9a-fA-F]{4})/g,
        (m, hex) => String.fromCharCode(parseInt(hex, 16))
      );
      const bypass =
        /^\s*(\/\/|\/?\*|\*|#)/.test(trimmed)                                  // comment line
        || /\$\{[^}]*\}/.test(line)                                            // template interpolation
        || /new URL\(/.test(line)                                              // URL parsing, not a literal default
        || BRANDING_HELP_TEXT_PATTERN.test(line)                               // branding / help / example text
        || BRANDING_HELP_TEXT_PATTERN.test(decodedForBypass)                   // …or its \uXXXX-escaped form
        // NOTE: a `process.env.X || 'https://api.khyquant.top'` fallback is NOT
        // bypassed here. An env-overridable default still bakes the production
        // domain into a non-SoT module, so a domain migration silently forks any
        // install without that env var set. The literal belongs ONLY in a
        // constants/serviceDefaults.js (isSourceOfTruth, which skips this whole
        // block); every other file must import it from there. (Previously this
        // clause let business files like skillRegistry.getRegistryEndpoint hide a
        // hardcoded domain behind an env fallback.)
        // Email address (e.g. admin@khyquant.com) is a contact, not a network
        // host — it cannot strand a module on a migrated endpoint. Only bypass
        // when the domain is NOT also used as an http(s) host on the same line.
        || (/[\w.+-]+@khyquant\.(?:top|com|cn)\b/i.test(line)
            && !/https?:\/\/[^\s'"]*khyquant\.(?:top|com|cn)\b/i.test(line))
        // Host / deployment detection: comparing the CURRENT runtime host against
        // a known first-party domain (e.g. `host.includes('khyquant.top')`,
        // `window.location.hostname === 'khyquant.top'`) READS where the code is
        // running to branch behavior — it declares no network target, so a domain
        // migration cannot strand a call at a dead endpoint (worst case a
        // user-overridable UI default is wrong). This is categorically different
        // from a backend-URL literal (which stays flagged above). Only bypass when
        // the domain is an operand of a host probe (a host/hostname/location value
        // fed to .includes/.endsWith/.startsWith/.indexOf/.match or an (in)equality
        // comparison) AND is NOT also written as an http(s):// endpoint on the same
        // line — so a real hardcoded URL can never slip through this clause.
        || (/\b(?:host(?:name)?|location)\b/i.test(line)
            && /\.(?:includes|endsWith|startsWith|indexOf|match)\s*\(|[!=]==?/.test(line)
            && !/https?:\/\/[^\s'"]*khyquant\.(?:top|com|cn)\b/i.test(line));
      if (!bypass) {
        pushFinding(
          findings,
          'error',
          'no-hardcoded-prod-domain',
          relPath,
          lineNo,
          'Hard-coded first-party production domain. Import the endpoint from constants/serviceDefaults.js (or make it env-overridable).',
          trimmed,
        );
      }
    }

    // Rule 1c: machine-local absolute filesystem paths (see ABS_PATH_PATTERNS).
    // Exemptions mirror Rule 1b: comments, examples/help text, and test files
    // that deliberately pin a path as a fixture.
    if (!isSelf && !isTestFile) {
      const trimmed = line.trim();
      const isComment = /^\s*(\/\/|\/?\*|\*|#)/.test(trimmed) || psCommentLines.has(lineNo);
      const isExample = /例如|e\.g\.|example|示例|@see|如\s|placeholder|占位/i.test(line);
      if (!isComment && !isExample) {
        for (const { re, kind } of ABS_PATH_PATTERNS) {
          if (!re.test(line)) continue;
          // A drive-qualified path inside a glob/ignore pattern or a regex that
          // MATCHES paths (rather than declaring one) is a matcher, not a target.
          if (kind === 'drive-qualified' && /\[A-Za-z\]|\\\\?[A-Za-z]:|test\(|match\(|replace\(/.test(line)) break;
          // OS-standard system dir as an env fallback — see WINDOWS_SYSTEM_DIR_PATTERN.
          if (kind === 'drive-qualified' && WINDOWS_SYSTEM_DIR_PATTERN.test(line)) break;
          const exemption = line.match(/khy-allow-abs-path:\s*(.*)$/i);
          if (exemption) {
            if (exemption[1].trim()) break;
            pushFinding(findings, 'error', 'no-hardcoded-abs-path', relPath, lineNo,
              'Absolute-path exemption requires a non-empty reason.', trimmed);
            break;
          }
          pushFinding(
            findings,
            'error',
            'no-hardcoded-abs-path',
            relPath,
            lineNo,
            kind === 'drive-root'
              ? 'Bare drive root used as a write target — this writes outside the project. Use utils/storageRoots.resolveGeneratedFileDir().'
              : 'Machine-local absolute path detected. Derive it from __dirname / $PSScriptRoot or an env var.',
            trimmed,
          );
          break;
        }
        if (POSIX_HOME_PATH_PATTERN.test(line)) {
          pushFinding(
            findings,
            'error',
            'no-hardcoded-abs-path',
            relPath,
            lineNo,
            'Machine-local home path detected. Use os.homedir() or the resolved data home.',
            trimmed,
          );
        }
      }
    }

        // Rule 2: generic status text with no action/target/progress.
    //
    // .vue 文件分两半判：<script> 走 JS 侧那套（console/print/:label= …）；
    // <template> 只认展示文本（文本节点 + 静态字符串属性）。绑定表达式
    // （`:loading="busy"`、`v-if="connecting"`、`class="is-loading"`）里那个
    // 'loading' 是 prop 名/表达式，不是给用户看的话 —— 按它命中会一次刷出几十条
    // 假阳性，而那种守卫只会教会读者忽略它。
    const inVueTemplate = !!vueCtx && vueCtx.zone(lineNo) === 'template';
    const jsSideStatusLine = !vueCtx || vueCtx.zone(lineNo) !== 'template';
    if (
      !skipOpaqueStatusCheck &&
      !isGeneratedBundle &&
      !isTestFile &&
      (inVueTemplate || (jsSideStatusLine && isLikelyUserFacingStatusLine(line)))
    ) {
      if (!inVueTemplate) {
        for (const literal of quotedLiteralsInLine(line)) {
          const lower = literal.toLowerCase();
          const hit = GENERIC_STATUS_TOKENS.some((token) =>
            lower.includes(String(token).toLowerCase())
          );
          if (!hit) continue;
          if (hasStatusDetail(literal)) continue;

          pushFinding(
            findings,
            'warning',
            'no-opaque-status',
            relPath,
            lineNo,
            'Generic status text detected without explicit action/target/progress.',
            line.trim()
          );
        }
      } else if (vueCtx && vueCtx.hasDisplayText(lineNo)) {
        // 模板文本节点与静态属性值：这才是页面上真的会被读到的字。
        const stripped = line.replace(/<!--[\s\S]*?-->/g, '');
        const textNodes = (stripped.match(/>([^<>]+)</g) || []).map((s) => s.slice(1, -1));
        const attrValues = (stripped.match(VUE_DISPLAY_ATTRS) || []).map((s) =>
          s.slice(s.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')
        );
        for (const shown of [...textNodes, ...attrValues]) {
          if (!shown) continue;
          if (hasStatusDetail(shown)) continue;
          // 与 JS 分支同口径：两侧都小写再比。模板里写 `<span>Loading...</span>`
          // 应当与 `console.log('Loading...')` 一样被抓到（词表是小写的）。
          const shownLower = shown.toLowerCase();
          if (!GENERIC_STATUS_TOKENS.some((token) => shownLower.includes(String(token).toLowerCase()))) continue;
          pushFinding(
            findings,
            'warning',
            'no-opaque-status',
            relPath,
            lineNo,
            'Generic status text in a Vue template without explicit action/target/progress.',
            line.trim()
          );
          break;
        }
      }
    }
  }

  // Rule 3: fixed-duration timeouts that TERMINATE work without activity renewal.
  //
  // The trigger is the termination EFFECT, not the mere presence of a timer. A
  // timeout that kills, exits, aborts, rejects, or raises a timed-out flag ends
  // work after a fixed wall clock, which is the banned pattern. A timer with no
  // termination effect is not a timeout at all — it is a scheduler (debounce,
  // drain retry, UI linger, poll) and has nothing to renew against. Flagging
  // those produced most of this rule's output and taught readers to ignore it.
  //
  // Test files are exempt: a `setTimeout(() => resolve(...), 500)` in a test is a
  // fixture simulating a delayed response, not a production task-loop hard-kill.
  // Consistent with Rules 1/1b and the opaque-status rule, which also exempt tests.
  // The gate script itself names these patterns by design — exempt it too.
  const timeoutRegex = /setTimeout\s*\([\s\S]{0,220}?,\s*(\d{3,})\s*\)/g;
  let match;
  while (!isTestFile && !isSelf && (match = timeoutRegex.exec(text)) !== null) {
    const snippet = match[0];
    const timeoutValue = Number(match[1] || 0);
    if (timeoutValue < 500) continue;

    const hasHardKillSignal = HARD_KILL_SIGNALS.some((re) => re.test(snippet));
    // abort()/reject() on their own (no process kill) fail one operation rather
    // than tearing down a process tree — same rule, lower severity.
    const hasSoftTermination = !hasHardKillSignal
      && SOFT_TERMINATION_SIGNALS.some((re) => re.test(snippet));
    if (!hasHardKillSignal && !hasSoftTermination) continue; // scheduler, not a timeout

    const start = Math.max(0, match.index - 500);
    const end = Math.min(text.length, match.index + match[0].length + 500);
    const context = text.slice(start, end);

    // Activity renewal usually lives in the enclosing idle-timeout system rather
    // than inside the timer expression itself — the canonical shape here is a
    // `_resetIdle()` helper re-armed from the child's stdout/stderr 'data'
    // handlers. Checking only the 220-char snippet made the gate warn about
    // compliant idle timeouts whose reset helper sat three lines above.
    const hasIdlePattern = /(?:_?reset\s*Idle|_?idle\s*Timer|lastActivity|resetTimer|idleTimeout|idleMs|IDLE_MS|_resetIdle)/i.test(context);
    const hasProgressSignal = /lastactivity|heartbeat|progress|idle|renew|touch|update/i.test(snippet);
    if (hasIdlePattern || hasProgressSignal) continue; // part of an idle-timeout system

    // Bounded single operations, where there is no activity stream to slide
    // against. These checks previously sat AFTER the no-kill branch's
    // warn-and-`continue`, so reject-only timeouts could never reach them —
    // isRejectOnly was dead code and every `Promise.race` deadline warned.
    const isShortIo = timeoutValue <= 10000
      && /(?:handshake|probe|startup|connect|health|auth|fetch|race)/i.test(context);
    // Grace period after SIGTERM → SIGKILL transitions (process cleanup)
    const isGracePeriod = timeoutValue <= 5000
      && /SIG(?:TERM|KILL)/i.test(snippet) && /SIG(?:TERM|KILL)/i.test(context);
    // Single-shot fetch/request abort (AbortController pattern) — short I/O exempt
    const isFetchAbort = hasSoftTermination && /\.abort\s*\(/i.test(snippet)
      && /(?:controller|abortController|AbortController|fetch\(|request)/i.test(context);
    // reject()-only deadline without process kill (e.g. MCP RPC, Promise.race)
    const isRejectOnly = hasSoftTermination && /reject\(/i.test(snippet)
      && !/\.abort\s*\(/i.test(snippet);

    if (isShortIo || isGracePeriod || isFetchAbort || isRejectOnly) continue;

    const lineNo = text.slice(0, match.index).split(/\r?\n/).length;
    if (hasHardKillSignal) {
      pushFinding(
        findings,
        'error',
        'no-hard-timeout-kill',
        relPath,
        lineNo,
        'Hard timeout kill detected without activity/progress renewal.',
        snippet.replace(/\s+/g, ' ').slice(0, 180),
      );
    } else {
      pushFinding(
        findings,
        'warning',
        'timeout-needs-progress-awareness',
        relPath,
        lineNo,
        'Timeout logic appears fixed; prefer sliding/idle timeout with progress checks.',
        snippet.replace(/\s+/g, ' ').slice(0, 180),
      );
    }
  }

  // Rule 4: ANSI scroll-region escape (DECSTBM, `ESC [ top ; bottom r`).
  // Banned in inline CLIs — it pins a scroll margin that corrupts the parent
  // terminal's scrollback. Legitimate only inside a full-screen alternate
  // buffer (`?1049h` / `?47h`), where it is scoped to a private screen and
  // restored on exit. The check script itself names the pattern, so skip it.
  const scrollRegionSkip = isSelf;
  if (!scrollRegionSkip) {
    // Matches the escaped text forms a tool emits (backslash-x1b, -u001b, -033, -e) and a raw ESC byte.
    // Params before the final lowercase `r` are digits/semicolons or
    // interpolation tokens (%d, ${...}). A bare `[...r` with only those is DECSTBM.
    const scrollRegionRegex = /(?:\\x1[bB]|\\u001[bB]|\\033|\\e|\x1b)\[(?:[\d;]|%d|%i|\$\{[^}]*\})*r/;
    // Alternate-buffer usage anywhere in the file marks a full-screen UI where
    // DECSTBM is in-scope — downgrade to a warning for human confirmation.
    const usesAltBuffer = /\?1049[hl]|\?47[hl]/.test(text);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      if (/^\s*(?:\/\/|\/?\*|\*|#)/.test(trimmed)) continue; // comment line
      if (!scrollRegionRegex.test(line)) continue;
      pushFinding(
        findings,
        usesAltBuffer ? 'warning' : 'error',
        'no-scroll-region',
        relPath,
        i + 1,
        usesAltBuffer
          ? 'Scroll-region escape (DECSTBM) in a file that uses the alternate buffer — confirm it is scoped to the full-screen UI and restored on exit.'
          : 'Scroll-region escape (DECSTBM) detected in an inline context. It corrupts terminal scrollback; confine it to a full-screen alternate buffer (?1049h).',
        trimmed,
      );
    }
  }

  // Rule 5: obviously unbounded loops (死循环体检).
  //
  // Only the canonical always-true forms are detectable — `while (true)`,
  // `for (;;)`, Python `while True:`. Conditional hangs (`while (!done)` with
  // a flag nobody sets) are the halting problem and out of scope; the runtime
  // counterpart is services/sessionWatchdog.js (idle/stall observation).
  // A hit is a warning ONLY when the body offers NO exit path (break / return
  // / throw / process.exit / raise): flagging every intentional server accept
  // loop or `while (true) { ... if (x) break; }` would train readers to ignore
  // the gate. An intentional infinite loop is exempted with an inline marker
  // comment `khy-allow-unbounded-loop: <reason>` on the header line (or the
  // line above it) — same pattern as Rule 1c's khy-allow-abs-path.
  // Test files and this gate itself are exempt.
  if (!isTestFile && !isSelf) {
    const isJsLike = /\.(?:js|cjs|mjs|ts|tsx|vue)$/.test(normPath);
    const isPy = /\.py$/.test(normPath);

    if (isJsLike) {
      const loopHeaderRegex = /\bwhile\s*\(\s*(?:true|1)\s*\)|\bfor\s*\(\s*;\s*;\s*\)/g;
      let loopMatch;
      while ((loopMatch = loopHeaderRegex.exec(text)) !== null) {
        const lineStart = text.lastIndexOf('\n', loopMatch.index) + 1;
        const nlIdx = text.indexOf('\n', loopMatch.index);
        const headerLine = text.slice(lineStart, nlIdx < 0 ? text.length : nlIdx);
        const trimmedHeader = headerLine.trim();
        if (/^\s*(?:\/\/|\/?\*|\*|#)/.test(trimmedHeader)) continue; // comment line
        const prevLineStart = text.lastIndexOf('\n', lineStart - 2) + 1;
        const prevLine = text.slice(prevLineStart, Math.max(prevLineStart, lineStart - 1));
        if (/khy-allow-unbounded-loop/i.test(headerLine) || /khy-allow-unbounded-loop/i.test(prevLine)) {
          continue;
        }
        const bodyEnd = _findJsBlockEnd(text, loopMatch.index + loopMatch[0].length);
        if (bodyEnd < 0) continue; // inconclusive scan → stay silent
        const body = text.slice(loopMatch.index, bodyEnd);
        if (/(?:^|[^\w.])break\b|\breturn\b|\bthrow\b|\bprocess\.(?:exit|abort)\s*\(/.test(body)) {
          continue; // has an exit path — bounded, not a finding
        }
        pushFinding(
          findings,
          'warning',
          'no-unbounded-loop',
          relPath,
          text.slice(0, loopMatch.index).split(/\r?\n/).length,
          'Loop with no exit path detected (while(true)/for(;;) without break/return/throw). Add a bounded exit, or exempt with `khy-allow-unbounded-loop: <reason>`.',
          trimmedHeader.slice(0, 180),
        );
      }
    }

    if (isPy) {
      // Python `while True:` — the body is the following lines indented deeper
      // than the header; scan it for break/return/raise/exit.
      const pyHeaderRegex = /^[^\n\S]*while\s+True\s*:/gm;
      let pyMatch;
      while ((pyMatch = pyHeaderRegex.exec(text)) !== null) {
        const linesBefore = text.slice(0, pyMatch.index).split(/\r?\n/);
        const headerLineNo = linesBefore.length; // 1-based index of the header line
        const headerText = linesBefore[linesBefore.length - 1] ?? '';
        if (/^\s*#/.test(headerText.trim())) continue;
        const prevLine = linesBefore[linesBefore.length - 2] ?? '';
        if (/khy-allow-unbounded-loop/i.test(headerText) || /khy-allow-unbounded-loop/i.test(prevLine)) {
          continue;
        }
        const baseIndent = (headerText.match(/^[^\n\S]*/) || [''])[0].length;
        const bodyLines = [];
        for (let j = headerLineNo; j < lines.length; j++) {
          const l = lines[j];
          if (!l.trim()) {
            bodyLines.push(l);
            continue;
          }
          const indent = (l.match(/^[^\n\S]*/) || [''])[0].length;
          if (indent <= baseIndent) break;
          bodyLines.push(l);
        }
        const body = bodyLines.join('\n');
        if (/\bbreak\b|\breturn\b|\braise\b|\bsys\.exit\s*\(|\bexit\s*\(/.test(body)) {
          continue;
        }
        pushFinding(
          findings,
          'warning',
          'no-unbounded-loop',
          relPath,
          headerLineNo,
          'Loop with no exit path detected (while True: without break/return/raise). Add a bounded exit, or exempt with `khy-allow-unbounded-loop: <reason>`.',
          headerText.trim().slice(0, 180),
        );
      }
    }
  }
}

function printFindings(findings, scannedCount) {
  if (findings.length === 0) {
    console.log(`Agent rule check passed: no violations found (${scannedCount} file(s) scanned).`);
    return;
  }

  for (const f of findings) {
    const prefix = f.severity === 'error' ? 'ERROR' : 'WARN ';
    console.log(`[${prefix}] ${f.rule} ${f.file}:${f.line}`);
    console.log(`  ${f.message}`);
    if (f.snippet) console.log(`  ${f.snippet}`);
  }

  const errorCount = findings.filter((f) => f.severity === 'error').length;
  const warnCount = findings.filter((f) => f.severity === 'warning').length;
  console.log(`\nSummary: ${errorCount} error(s), ${warnCount} warning(s) across ${scannedCount} file(s) scanned.`);
}

// --json (eslint --format json / semgrep --json pattern): machine-readable
// findings for CI consumers (PR review bots, code-scanning ingestion, trend
// scrapers) — the human stdout lines were the ONLY output before, and nothing
// downstream could parse them. Default human output stays byte-identical.
function printFindingsJson(findings, scannedCount, notices) {
  const out = {
    summary: {
      errors: findings.filter((f) => f.severity === 'error').length,
      warnings: findings.filter((f) => f.severity === 'warning').length,
      filesScanned: scannedCount,
      skipped: notices || [],
    },
    findings: findings.map((f) => ({
      severity: f.severity,
      rule: f.rule,
      file: f.file,
      line: f.line,
      message: f.message,
      snippet: f.snippet || '',
    })),
  };
  console.log(JSON.stringify(out, null, 2));
}

function main() {
  const asJson = args.includes('--json');
  const files = gatherFiles();
  // Say what was left out. A gate whose coverage shrank (stale path, skipped
  // submodule) otherwise prints the same "passed" line as one that really looked.
  if (!asJson) {
    for (const notice of scanNotices) console.log(`[SKIP ] ${notice}`);
  }

  if (files.length === 0) {
    // 这条「合法空集」的前提是改动集**真的读到了**、只是里面没有代码文件。
    // git 不可用时前提不成立：listChangedFiles() 的三个 `git diff` 全部失败、
    // 被 run() 吞成空串，退化成与空改动集同一个返回值。此时本守卫扫过 0 个文件
    // 却 exit 0 —— 红线条文（RUNTIME-001~004）形同不存在，而门读到的是绿灯。
    // 与 check-build-artifacts.js 同款处理：报明原因并 exit 2（不是 1：1 表示
    // "扫了，但违规"，2 表示"没扫成"）。
    if (changedMode && !gitUsable()) {
      console.error('check-agent-rules: --changed 取不到改动集 —— git 不可用（不在 PATH，或当前不在 git 工作树内）。');
      console.error('  本次扫描 0 个文件 ⇒ 硬编码端点 / 含糊状态文本 / 硬超时 / 滚动区 四项均未被检查，不得读作通过。');
      console.error('  修复：把 git 加入 PATH 后重跑，或改用显式路径：node scripts/ci/check-agent-rules.js <文件或目录>');
      process.exit(2);
    }
    if (asJson) {
      printFindingsJson([], 0, scanNotices);
    } else {
      console.log('No target files found. Use --changed or pass file/directory paths.');
    }
    // An explicit target is an assertion that these paths are scannable. If none
    // resolved, the run proved nothing, so it must not read as a pass. A changed
    // set with no code files (docs-only change) is legitimately empty.
    process.exit(rawTargets.length > 0 ? 1 : 0);
  }

  const findings = [];
  for (const file of files) checkFile(file, findings);

  if (asJson) {
    printFindingsJson(findings, files.length, scanNotices);
  } else {
    printFindings(findings, files.length);
  }

  const hasError = findings.some((f) => f.severity === 'error');
  const hasWarn = findings.some((f) => f.severity === 'warning');
  if (hasError || (strictWarnings && hasWarn)) {
    process.exit(1);
  }
}

main();
