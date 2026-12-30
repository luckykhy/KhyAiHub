'use strict';

/**
 * oneShotPathsNoInk.test.js — 回归:一次性(one-shot)出口绝不加载 Ink(方案 D6 / A5)。
 *
 * 为什么值得钉死:Ink + React 的 require 图是冷启动最大的单一成本(~1.4s 实测),
 * 而一次性出口(`khy -p` / `khy ai -p` / `khy ai run <m> -p` / `khy ai "x"`)是管道
 * 与脚本用法,终端控制权从不交回给交互界面——为它装载 Ink 是纯浪费,还会在非 TTY 下
 * 留下无人关闭的渲染残留。本测试把这条不变量钉成红灯。
 *
 * 覆盖的一次性出口(bin/khy.js,任务点名的 4 个 + 实测多出来的第 5 个):
 *   ① 顶层 `khy -p` / `khy --print` —— printOutputFormat 分支(text/json/stream-json);
 *   ② `khy ai -p`                      —— 裸 chat 后 process.exit;
 *   ③ `khy ai run <model> -p`          —— 同款裸 chat 后 process.exit;
 *   ④ `khy ai "问题"`                   —— startRepl({ oneShot: true }) 早退分支;
 *   ⑤ `khy --ai "问题"`(分支4)          —— 同款裸 chat 后 process.exit,顺带钉死。
 * ②③ 曾被漏掉(复核指出「只回归顶层 -p 会漏掉两个裸 chat 出口」),故此处四个全测。
 *
 * 另外钉两处机制真源:
 *   - replSession.js 的 one-shot 分支体(早退,不进交互 REPL)本身零 ink 引用;
 *   - Ink 预加载门 tuiPlanned 显式排除 options.oneShot,且 replSession.js 在
 *     tuiPlanned 门之前的模块顶部零 ink 引用 —— 即 one-shot 进程连预加载都碰不到。
 *
 * 纯静态源码断言:不启动 khy、不加载 ink、无网络、无 fixture。
 * 运行:node --test tests/oneShotPathsNoInk.test.js(本仓 node:test 套件勿加 jest 前缀)。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const BACKEND_ROOT = path.join(__dirname, '..');
const KHY_BIN = path.join(BACKEND_ROOT, 'bin', 'khy.js');
const REPL_SESSION = path.join(BACKEND_ROOT, 'src', 'cli', 'replSession.js');

// ── ink 引用探测器 ───────────────────────────────────────────────────────────
// 词边界锚定:'thinking' / 'link' / 'symlink' / 'unlinkSync' 这些含 ink 子串的
// 标识符不得误伤;'ink-components' 这类连字符写法靠 \bink\b 后的非词字符边界命中。
const INK_PATTERNS = [
  [/\bink\b/i, 'ink 命名空间'],
  [/\binkRuntime\b/i, 'ink 运行时加载器'],
  [/\bloadInk\b/i, 'ink 懒加载入口'],
  [/\bregisterJsx\b/i, 'ink JSX 注册'],
  [/\bstartInkApp\b/i, 'ink 应用入口'],
  // Ink 应用图 / TUI 适配器住在 tui/ 下,但同目录也有非 ink 的纯 ANSI 叶子
  // (bootFrameAnsi),所以按具体模块名钉,不按整个 tui/ 目录一刀切。
  [/['"][^'"]*tui\/app(?:\.js)?['"]/i, 'TUI 应用图(tui/app)'],
  [/['"][^'"]*tui\/adapters\//i, 'TUI REPL 适配器(tui/adapters)'],
  [/['"][^'"]*tui\/ink-components/i, 'Ink 组件树(tui/ink-components)'],
];

/**
 * 注释不计为引用:'ink' 出现在 doc 注释里不是现役 require(采集器口径与
 * tests/architectureLayering.test.js 的 stripComments 一致),但额外去行尾注释,
 * 并先把 URL 协议前缀掩掉,避免剥离器误伤 'https://' 这类字符串。
 */
function stripComments(src) {
  const masked = src.replace(/:\/\//g, ':\u0000\u0000');
  return masked
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    .replace(/\u0000\u0000/g, '://');
}

function findInkHits(text) {
  const hits = [];
  for (const [re, why] of INK_PATTERNS) {
    if (re.test(text)) hits.push(why);
  }
  return hits;
}

/** 按起止锚点切出区域;锚点缺失或区域异常短 → 明确失败,不静默返回空。 */
function sliceRegion(src, from, to, label) {
  const a = src.indexOf(from);
  assert.ok(a !== -1, `[${label}] 起始锚点未找到: ${from}`);
  const b = src.indexOf(to, a + from.length);
  assert.ok(b !== -1, `[${label}] 结束锚点未找到(须在起始锚点之后): ${to}`);
  const body = src.slice(a, b);
  assert.ok(body.length > 40, `[${label}] 区域仅 ${body.length} 字符 —— 锚点很可能配错了对`);
  return body;
}

function assertInkFree(body, label) {
  const hits = findInkHits(body);
  assert.deepStrictEqual(hits, [], `[${label}] 一次性路径上出现 Ink 引用: ${hits.join(', ')}`);
}

function readStripped(file) {
  return stripComments(fs.readFileSync(file, 'utf8'));
}

// ── bin/khy.js 的 4 个一次性出口 ────────────────────────────────────────────
// 每个出口的「签名串」用来证明切片真的落在了这个出口上(否则区域可能被切空而假绿)。
const ONE_SHOT_REGIONS = [
  {
    label: '① khy -p / --print(顶层 headless 打印·text/json/stream-json)',
    from: "const { parsePrintFlags, render, resolveExitCode } = require('../../../../../terminal/src/cli/printOutputFormat');",
    to: "const aiIdx = args.indexOf('--ai');",
    signatures: [
      "require('../../../../../terminal/src/cli/printOutputFormat')",
      'render(format, result || {}, ctx)',
      'resolveExitCode(result, { limitExitEnabled: _exitOnLimit })',
    ],
  },
  {
    label: '② khy ai -p(裸 chat 后 process.exit)',
    from: "step: 'ai_print'",
    to: "step: 'ai_oneshot'",
    signatures: [
      "const { chat } = require('../../../../../terminal/src/cli/ai')",
      'await chat(prompt, { onChunk: null })',
      'process.exit(result && result.errorType ? 2 : 0)',
    ],
  },
  {
    label: '③ khy ai run <model> -p(裸 chat 后 process.exit)',
    from: "step: 'ai_run_print'",
    to: "step: 'ai_run_oneshot'",
    signatures: [
      "const { chat } = require('../../../../../terminal/src/cli/ai')",
      'await chat(prompt, { onChunk: null })',
      'process.exit(result && result.errorType ? 2 : 0)',
    ],
  },
  {
    label: '④ khy ai "问题"(startRepl oneShot 早退)',
    from: "step: 'ai_oneshot'",
    to: "step: 'ai_repl_init'",
    signatures: [
      "const { startRepl } = require('../../../../../terminal/src/cli/repl')",
      "await startRepl({ oneShot: true, prompt: aiArgs.join(' ') })",
      // 2026-11-22 退出码订正：原字面量是 process.exit(0)，它会把 startRepl 内部
      // 设的 exitCode 盖掉，使一次性失败在管道/CI 里返回 0（误判成功）。
      // 现改为尊重 exitCode。刻意**不**绑死整串写法，只要求「exit 的参数来自
      // exitCode」——否则将来换个等价写法又会把本套件打红。
      'process.exit(process.exitCode || 0)',
    ],
  },
  {
    // 2026-11-22 补：这个出口此前不在区域表里，于是「退出码契约」根本约束不到它，
    // 而它正是第二处硬写 process.exit(0) 的地方。区域表漏一个出口，
    // 不变量就有一个缺口——这就是本表必须穷举的理由。
    label: '⑥ khy ai run <model> "问题"(startRepl oneShot 早退)',
    from: "step: 'ai_run_oneshot'",
    to: "step: 'ai_run_repl_init'",
    signatures: [
      "const { startRepl } = require('../../../../../terminal/src/cli/repl')",
      'await startRepl({ oneShot: true, prompt })',
      'process.exit(process.exitCode || 0)',
    ],
  },
  // 附带的第 5 个一次性出口:任务清单只列了 4 个,但 bin/khy.js 分支4 的
  // `khy --ai "prompt"` 是同款「裸 chat 后 process.exit」形态,漏了它这条不变量
  // 就仍有缺口,故一并钉死。
  {
    label: '⑤ khy --ai "问题"(分支4 裸 chat 后 process.exit)',
    from: "step: 'ai_flag_oneshot'",
    to: 'if (args.length === 0) {',
    signatures: [
      "const { chat } = require('../../../../../terminal/src/cli/ai')",
      'await chat(prompt, { onChunk: null })',
      'process.exit(result && result.errorType ? 2 : 0)',
    ],
  },
];

// 全部一次性出口在启动状态机里的步名;少任何一个都说明出口被删/改名,测试必须红。
const ONE_SHOT_STEPS = ['ai_run_print', 'ai_print', 'ai_oneshot', 'headless_print', 'ai_flag_oneshot'];

// ── replSession.js 的 one-shot 分支 ────────────────────────────────────────
const ONE_SHOT_BRANCH = {
  from: 'if (options.oneShot && options.prompt) {',
  to: "setTerminalTitle('khy OS');",
  signatures: [
    "require('./aiRenderer')",
    'ai().chat(options.prompt',
    'return;',
  ],
};

test('探测器自身有效:合成 ink 片段必被检出(防断言退化成永真)', () => {
  const hits = findInkHits(stripComments(
    "const inkRuntime = require('./tui/inkRuntime');\n"
    + "inkRuntime.loadInk().catch(() => {});\n"
    + "const { startInkApp } = require('./tui/app.js');\n",
  ));
  assert.ok(hits.length >= 3, `合成片段应命中多条,实得: ${JSON.stringify(hits)}`);
});

test('探测器不误伤:含 ink 子串的普通标识符零命中', () => {
  const clean = stripComments(
    'function thinking(x) { return link(symlink, unlinkSync, replink); }\n'
    + "const bootFrame = require('./tui/bootFrameAnsi');\n"
    + '// doc comment mentioning ink and inkRuntime on purpose\n',
  );
  assert.deepStrictEqual(findInkHits(clean), []);
});

test('区域切片:锚点缺失 → 明确失败(不静默返回空区域)', () => {
  const src = 'alpha\nbeta\ngamma\n';
  assert.throws(() => sliceRegion(src, 'nope', 'gamma', 'x'), /起始锚点未找到/);
  assert.throws(() => sliceRegion(src, 'alpha', 'nope', 'x'), /结束锚点未找到/);
});

test('bin/khy.js 的全部一次性出口步名齐全(出口没被删/改名)', () => {
  const src = readStripped(KHY_BIN);
  const missing = ONE_SHOT_STEPS.filter((s) => !src.includes(`step: '${s}'`));
  assert.deepStrictEqual(missing, [], `bin/khy.js 缺少一次性出口步名: ${missing.join(', ')}`);
});

for (const region of ONE_SHOT_REGIONS) {
  test(`一次性出口 ${region.label} 不加载 Ink`, () => {
    const src = readStripped(KHY_BIN);
    const body = sliceRegion(src, region.from, region.to, region.label);
    for (const sig of region.signatures) {
      assert.ok(body.includes(sig), `[${region.label}] 区域缺少签名串(切片落点可疑): ${sig}`);
    }
    assertInkFree(body, region.label);
  });
}

test('replSession.js 的 one-shot 分支体不加载 Ink', () => {
  const src = readStripped(REPL_SESSION);
  const body = sliceRegion(src, ONE_SHOT_BRANCH.from, ONE_SHOT_BRANCH.to, 'replSession one-shot 分支');
  for (const sig of ONE_SHOT_BRANCH.signatures) {
    assert.ok(body.includes(sig), `[one-shot 分支] 区域缺少签名串(切片落点可疑): ${sig}`);
  }
  assertInkFree(body, 'replSession one-shot 分支');
});

test('replSession.js 的 one-shot 分支只 require 已知无 ink 的叶子', () => {
  const src = readStripped(REPL_SESSION);
  const body = sliceRegion(src, ONE_SHOT_BRANCH.from, ONE_SHOT_BRANCH.to, 'replSession one-shot 分支');
  const required = [];
  const re = /require\((['"])(\.\/[^'"]+)\1\)/g;
  let m;
  while ((m = re.exec(body)) !== null) required.push(m[2]);
  const ALLOWED = ['./aiRenderer', './messageRenderer', './ccFormat'];
  assert.deepStrictEqual(required, ALLOWED,
    'one-shot 分支新增了 require;确认它不拖 Ink 后再往 ALLOWED 里登记');
});

// ── 一次性路径的退出码契约（2026-11-22 订正）─────────────────────────────────
// 病症：one-shot 失败时 replSession 只 printError + return，而 bin/khy.js 的两处
// 一次性出口硬写 process.exit(0)，于是管道/CI 里靠退出码判成败的脚本把失败
// 误判成成功（rc=0）。顶层 `khy -p` 在 result.errorType 时是 exit 2。
// 修法：replSession 在失败分支设 process.exitCode = 2；bin/khy.js 改成
// process.exit(process.exitCode || 0)，让内部决定的值活到进程外。

test('退出码契约：one-shot 失败分支设 exitCode = 2（与 khy -p 同价）', () => {
  const src = readStripped(REPL_SESSION);
  const body = sliceRegion(src, ONE_SHOT_BRANCH.from, ONE_SHOT_BRANCH.to, 'replSession one-shot 分支');
  assert.match(body, /process\.exitCode\s*=\s*2\s*;/,
    'one-shot 失败分支没有设 process.exitCode = 2——一次性失败会以 rc=0 结束');
  // 且必须落在「AI 未返回有效回复」那个 else 里，而不是分支外某处（否则成功路径也会非零）
  const errIdx = body.indexOf("content: 'AI 未返回有效回复'");
  assert.ok(errIdx !== -1, 'one-shot 分支里找不到失败报错点');
  const codeIdx = body.indexOf('process.exitCode = 2');
  assert.ok(codeIdx > errIdx, 'process.exitCode = 2 不在失败报错点之后——成功路径可能被误设非零');
});

test('退出码契约：经 startRepl 的一次性出口不得硬写 process.exit(0)', () => {
  const src = readStripped(KHY_BIN);
  // 只约束「经 startRepl({oneShot:true}) 的一次性出口」——它们的成败由
  // replSession 内部设的 exitCode 决定，硬写 exit(0) 会把它盖掉。
  // ①（khy -p）走 printOutputFormat.resolveExitCode、②③（裸 chat）走
  // `result.errorType ? 2 : 0`，两者自有正确的退出码机制，不在本约束内。
  const viaStartRepl = ONE_SHOT_REGIONS.filter((r) => {
    const body = sliceRegion(src, r.from, r.to, r.label);
    return body.includes('startRepl({ oneShot: true');
  });
  assert.ok(viaStartRepl.length >= 2,
    `预期至少 2 个经 startRepl 的一次性出口，实得 ${viaStartRepl.length}——区域表漏了出口，不变量就有缺口`);
  for (const region of viaStartRepl) {
    const body = sliceRegion(src, region.from, region.to, region.label);
    assert.ok(!/process\.exit\(\s*0\s*\)/.test(body),
      `[${region.label}] 仍硬写 process.exit(0)——会盖掉 startRepl 设的 exitCode`);
    assert.match(body, /process\.exit\(\s*process\.exitCode/,
      `[${region.label}] 没有改成尊重 exitCode 的写法`);
  }
});

test('退出码契约：不经 startRepl 的一次性出口也各自有条件的退出码', () => {
  const src = readStripped(KHY_BIN);
  const byLabel = (frag) => ONE_SHOT_REGIONS.find((r) => r.label.includes(frag));
  // ① khy -p：经 printOutputFormat.resolveExitCode
  const r1 = byLabel('①');
  const b1 = sliceRegion(src, r1.from, r1.to, r1.label);
  assert.ok(b1.includes('resolveExitCode'), '① khy -p 不再经 resolveExitCode 决定退出码');
  // ②③ 裸 chat：`process.exit(result && result.errorType ? 2 : 0)`
  for (const frag of ['②', '③']) {
    const r = byLabel(frag);
    const body = sliceRegion(src, r.from, r.to, r.label);
    assert.match(body, /process\.exit\(\s*result\s*&&\s*result\.errorType\s*\?\s*2\s*:\s*0\s*\)/,
      `${frag} 的退出码不再是 errorType 条件式`);
  }
});

test('Ink 预加载门 tuiPlanned 显式排除 oneShot', () => {
  const src = readStripped(REPL_SESSION);
  const i = src.indexOf('const tuiPlanned =');
  assert.ok(i !== -1, 'replSession.js 找不到 tuiPlanned 预加载门');
  const gate = src.slice(i, src.indexOf(';', i));
  assert.match(gate, /!options\.oneShot/,
    `tuiPlanned 门未排除 oneShot,一次性会话会被预加载 Ink:\n${gate}`);
});

test('replSession.js 模块顶部(tuiPlanned 门之前)零 ink 引用', () => {
  const src = readStripped(REPL_SESSION);
  const gateIdx = src.indexOf('const tuiPlanned =');
  assert.ok(gateIdx !== -1, 'replSession.js 找不到 tuiPlanned 预加载门');
  const head = src.slice(0, gateIdx);
  assert.ok(head.length > 1000, '模块顶部区域异常短,tuiPlanned 门定位可疑');
  assertInkFree(head, 'replSession 模块顶部(tuiPlanned 之前)');
});

test('replSession.js 首个 inkRuntime require 被 tuiPlanned 门包住', () => {
  const src = readStripped(REPL_SESSION);
  const gateIdx = src.indexOf('const tuiPlanned =');
  const firstInkIdx = src.indexOf("require('./tui/inkRuntime')");
  assert.ok(gateIdx !== -1, 'replSession.js 找不到 tuiPlanned 预加载门');
  assert.ok(firstInkIdx !== -1, "replSession.js 找不到 require('./tui/inkRuntime')");
  assert.ok(firstInkIdx > gateIdx,
    'inkRuntime 在 tuiPlanned 门之前就被 require —— 一次性进程也会付 Ink 的钱');
  const between = src.slice(gateIdx, firstInkIdx);
  assert.match(between, /if \(tuiPlanned\)/,
    'inkRuntime 的 require 不在 if (tuiPlanned) 守卫体内');
});
