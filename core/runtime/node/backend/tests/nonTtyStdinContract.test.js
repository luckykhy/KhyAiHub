'use strict';

/**
 * nonTtyStdinContract.test.js — 非 TTY 契约（删经典 REPL 的头号前置 R-1）回归套件。
 *
 * 契约（人已授权按建议 (a) 实施）：非 TTY 且无 options.prompt 时，把完整 stdin 当
 * prompt，走与 one-shot 同一契约输出后退出；stdin 为空则 stderr 明确报错 + 非零退出码，
 * 绝不再建 readline REPL。
 *
 * 覆盖四件事：
 *   ① 非 TTY 且 stdin 有内容 → 读成 prompt，并接线进 one-shot 分支（同一 renderer/退出路径）；
 *   ② 非 TTY 且 stdin 空/已关闭 → 报错 + 退出码 1、不建 readline；停滞不判死（超时收尾）；
 *   ③ TTY 路径不受影响（stdout TTY 或 stdin TTY 都判 skip，一段 stdin 都不读）；
 *   ④ -p 路径不受影响（有 options.prompt 就判 skip；bin/khy.js 的 -p 分支根本不进 startRepl）。
 *
 * 不起 khy 本体、不加载 ink、不联网、无 fixture：判据/文案/reader 都是 replSession.js
 * 导出的纯函数或可注入流的函数，接线关系用源码锚点断言钉死。
 * 运行：node --test tests/nonTtyStdinContract.test.js（本仓 node:test 套件勿加 jest 前缀）。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { PassThrough } = require('stream');

const replSession = require('../../../../../terminal/src/cli/replSession');

const REPL_SESSION_SRC = fs.readFileSync(
  path.join(__dirname, '../../../../../terminal/src/cli/replSession.js'),
  'utf8'
);
const KHY_BIN_SRC = fs.readFileSync(path.join(__dirname, '../../../../../terminal/bin/khy.js'), 'utf8');

const {
  NON_TTY_STDIN_TIMEOUT_MS_DEFAULT,
  resolveNonTtyStdinTimeoutMs,
  NON_TTY_STDIN_MAX_BYTES_DEFAULT,
  resolveNonTtyStdinMaxBytes,
  decideNonTtyStdinContract,
  readStdinFully,
  buildNonTtyStdinErrorMessage,
  exitWithStderrMessage,
} = replSession;

// ── 假 stdin：真流（data/end/error 语义与 process.stdin 一致），但绝不碰进程 ────
/** undefined = 立即 EOF 且零字节；null = 永不结束也永不报错（只能靠超时收尾）。 */
function fakeStdin(chunk) {
  const s = new PassThrough();
  if (chunk === null) return s;
  if (chunk === undefined) s.end();
  else s.end(chunk);
  return s;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 取接线块：从判据调用到 one-shot 分支条件之前。锚点缺失 → 明确失败，不静默返回空。 */
function wiringBlock() {
  const from = 'decideNonTtyStdinContract({';
  const to = 'if (options.oneShot && options.prompt) {';
  const a = REPL_SESSION_SRC.indexOf(from);
  assert.ok(a !== -1, `replSession.js 找不到接线起点锚点: ${from}`);
  const b = REPL_SESSION_SRC.indexOf(to, a + from.length);
  assert.ok(b !== -1, `replSession.js 找不到接线终点锚点(须在起点之后): ${to}`);
  const body = REPL_SESSION_SRC.slice(a, b);
  assert.ok(body.length > 200, `接线块仅 ${body.length} 字符 —— 锚点很可能配错了对`);
  return body;
}

/** 注释不计为引用（口径与 tests/oneShotPathsNoInk.test.js 的 stripComments 一致）。 */
function stripComments(src) {
  const masked = src.replace(/:\/\//g, ':\u0000\u0000');
  return masked
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`])\/\/.*$/gm, '$1')
    .replace(/\u0000\u0000/g, '://');
}

// ── ① 非 TTY 且 stdin 有内容 → 走一次性输出 ───────────────────────────────────

test('① 判据：非 TTY 且无 prompt → read-stdin（这才允许去读 stdin）', () => {
  assert.deepStrictEqual(
    decideNonTtyStdinContract({ stdoutIsTTY: false, stdinIsTTY: false, hasPrompt: false }),
    { kind: 'read-stdin' }
  );
});

test('① reader：管道里的内容被完整读出（含多字节 UTF-8 与尾随换行）', async () => {
  const r = await readStdinFully(fakeStdin('  帮我看看这个仓库\n第二行\n'), { timeoutMs: 2000 });
  assert.equal(r.timedOut, false);
  assert.equal(r.text, '  帮我看看这个仓库\n第二行\n');
  // startRepl 里就是这一下 trim：读到的文本成为 one-shot 的 prompt
  assert.equal(String(r.text).trim(), '帮我看看这个仓库\n第二行');
});

test('① reader：分多段写入的内容被拼接，不丢段', async () => {
  const s = new PassThrough();
  const p = readStdinFully(s, { timeoutMs: 2000 });
  s.write('第一段 ');
  await sleep(5);
  s.write('第二段');
  await sleep(5);
  s.end(' 第三段');
  const r = await p;
  assert.equal(r.timedOut, false);
  assert.equal(r.text, '第一段 第二段 第三段');
});

test('① 接线：读到的 prompt 被重绑进 one-shot 分支，输出逻辑零复制', () => {
  const body = wiringBlock();
  assert.ok(
    body.includes('options = { ...options, oneShot: true, prompt: _nonTtyPrompt };'),
    '接线块没有把 stdin 文本重绑成 oneShot prompt —— 一次性输出不会被复用'
  );
  // 同一 renderer / 同一退出路径的判据：one-shot 分支本体仍走 aiRenderer + ai().chat
  assert.ok(
    REPL_SESSION_SRC.includes("require('./aiRenderer')"),
    'one-shot 分支的 renderer require 不见了'
  );
  assert.ok(
    REPL_SESSION_SRC.includes('ai().chat(options.prompt'),
    'one-shot 分支不再吃 options.prompt —— stdin 契约接不上同一路径'
  );
  assert.ok(
    REPL_SESSION_SRC.includes("if (options.oneShot && options.prompt) {"),
    'one-shot 分支条件被改动 —— -p / khy ai "问题" 的契约受影响'
  );
});

// ── ② 非 TTY 且 stdin 空 → 报错 + 非零退出码、不建 readline ──────────────────

test('② reader：空 stdin（立即 EOF）解析为空文本，不 hang', async () => {
  const r = await readStdinFully(fakeStdin(undefined), { timeoutMs: 2000 });
  assert.deepStrictEqual(r, { text: '', timedOut: false });
});

test('② reader：读取前就已结束的流立即给空文本', async () => {
  const s = fakeStdin('x');
  await readStdinFully(s, { timeoutMs: 2000 }); // 先读干，使其 readableEnded
  const r = await readStdinFully(s, { timeoutMs: 2000 });
  assert.deepStrictEqual(r, { text: '', timedOut: false });
});

test('② reader：stdin 缺流/不是流 → 空文本，不抛', async () => {
  assert.deepStrictEqual(await readStdinFully(null, { timeoutMs: 100 }), { text: '', timedOut: false });
  assert.deepStrictEqual(await readStdinFully(undefined, { timeoutMs: 100 }), { text: '', timedOut: false });
  assert.deepStrictEqual(await readStdinFully({}, { timeoutMs: 100 }), { text: '', timedOut: false });
});

test('② reader：stdin 报 error（EBADF/EOF）→ 用已读内容收尾，绝不抛', async () => {
  const s = new PassThrough();
  const p = readStdinFully(s, { timeoutMs: 2000 });
  s.emit('error', new Error('EBADF'));
  assert.deepStrictEqual(await p, { text: '', timedOut: false });
});

test('② reader：上游停滞不判死——超时收尾且不带半截内容', async () => {
  const s = fakeStdin(null); // 永不 end、永不 error
  const started = Date.now();
  const r = await readStdinFully(s, { timeoutMs: 60 });
  assert.deepStrictEqual(r, { text: '', timedOut: true });
  assert.ok(Date.now() - started < 5000, '超时收尾不该拖到秒级');
});

test('② reader：有进展就续期——慢速上游不该被判死', async () => {
  const s = new PassThrough();
  const p = readStdinFully(s, { timeoutMs: 150 });
  s.write('第一半 ');
  await sleep(80);
  s.write('第二半');
  await sleep(80);
  s.end();
  const r = await p;
  assert.equal(r.timedOut, false);
  assert.equal(r.text, '第一半 第二半');
});

test('② 文案：空 stdin 的报错说明原因 + 给出 khy -p 出路', () => {
  const msg = buildNonTtyStdinErrorMessage({});
  assert.match(msg, /非交互/);
  assert.match(msg, /stdin/);
  assert.match(msg, /khy -p "/);
  assert.match(msg, /prompt/);
});

test('② 文案：超时的报错说明是超时 + 给出调大超时的旋钮', () => {
  const msg = buildNonTtyStdinErrorMessage({ timedOut: true, timeoutMs: 30000 });
  assert.match(msg, /超时/);
  assert.match(msg, /30000ms/);
  assert.match(msg, /KHY_NON_TTY_STDIN_TIMEOUT_MS/);
  assert.match(msg, /khy -p "/);
});

test('② 退出：报错写 stderr + 退出码 1（stub 掉 exit，绝不真退进程）', () => {
  const realExit = process.exit;
  const realWrite = process.stderr.write.bind(process.stderr);
  const realSetTimeout = global.setTimeout;
  const realExitCode = process.exitCode;
  const calls = [];
  process.exit = (code) => calls.push(['exit', code]);
  process.stderr.write = (chunk, cb) => {
    calls.push(['write', String(chunk)]);
    if (typeof cb === 'function') cb();
    return true;
  };
  // 兜底定时器不真建：否则它会在断言之后调用已还原的真 process.exit
  global.setTimeout = () => ({ unref() {} });
  try {
    exitWithStderrMessage(1, buildNonTtyStdinErrorMessage({}));
  } finally {
    process.exit = realExit;
    process.stderr.write = realWrite;
    global.setTimeout = realSetTimeout;
    process.exitCode = realExitCode;
  }
  const writes = calls.filter((c) => c[0] === 'write');
  const exits = calls.filter((c) => c[0] === 'exit');
  assert.equal(writes.length, 1, '报错必须只写一次');
  assert.ok(writes[0][1].endsWith('\n'), '报错要以换行收尾');
  assert.ok(writes[0][1].includes('khy -p "'), '写出去的内容必须给出 khy -p 出路');
  assert.deepStrictEqual(exits, [['exit', 1]], '必须以退出码 1 退出');
});

test('② 接线：空 stdin 分支先 return，readline.createInterface 只有一处且在它之后', () => {
  const body = wiringBlock();
  assert.ok(body.includes('exitWithStderrMessage(1, _nonTtyErrMsg);'), '空 stdin 分支没有走退出辅路');
  assert.ok(body.includes('process.exit(1);'), '空 stdin 分支缺少 process.exit(1) 兜底');
  // 空 stdin 必须在 return 里结束，否则会继续往下走到 readline
  const exitIdx = body.indexOf('exitWithStderrMessage(1, _nonTtyErrMsg);');
  assert.ok(body.indexOf('return;', exitIdx) !== -1, '空 stdin 分支之后没有 return —— 会继续走到 readline');

  const rlIdx = REPL_SESSION_SRC.indexOf('const rl = readline.createInterface({');
  assert.ok(rlIdx !== -1, 'replSession.js 找不到 readline.createInterface');
  const wiringIdx = REPL_SESSION_SRC.indexOf('decideNonTtyStdinContract({');
  assert.ok(wiringIdx < rlIdx, '非 TTY 接线在 readline.createInterface 之后 —— 会先建 REPL 再判断');
  assert.equal(
    REPL_SESSION_SRC.split('readline.createInterface(').length - 1,
    1,
    'readline.createInterface 出现多次 —— 存在第二条 REPL 入口'
  );
});

test('② 接线：非 TTY 路径不加载 ink', () => {
  const body = stripComments(wiringBlock());
  assert.ok(!/\bink\b/i.test(body), '非 TTY 接线块里出现了 ink 引用');
  assert.ok(!/\binkRuntime\b/i.test(body), '非 TTY 接线块里出现了 inkRuntime 引用');
});

// ── ③ TTY 路径不受影响 ───────────────────────────────────────────────────────

test('③ 判据：stdout 是 TTY → skip（一段 stdin 都不读，经典/TUI 路径原样）', () => {
  assert.deepStrictEqual(
    decideNonTtyStdinContract({ stdoutIsTTY: true, stdinIsTTY: false, hasPrompt: false }),
    { kind: 'skip' }
  );
  assert.deepStrictEqual(
    decideNonTtyStdinContract({ stdoutIsTTY: true, stdinIsTTY: true, hasPrompt: false }),
    { kind: 'skip' }
  );
});

test('③ 判据：stdin 是 TTY（输出被重定向的真人终端）→ skip', () => {
  assert.deepStrictEqual(
    decideNonTtyStdinContract({ stdoutIsTTY: false, stdinIsTTY: true, hasPrompt: false }),
    { kind: 'skip' }
  );
});

test('③ 判据：参数缺省/空对象/半边缺失一律 skip（fail-safe，不会误吞终端）', () => {
  assert.deepStrictEqual(decideNonTtyStdinContract(), { kind: 'skip' });
  assert.deepStrictEqual(decideNonTtyStdinContract({}), { kind: 'skip' });
  assert.deepStrictEqual(decideNonTtyStdinContract({ stdoutIsTTY: false }), { kind: 'skip' });
  assert.deepStrictEqual(decideNonTtyStdinContract({ stdinIsTTY: false }), { kind: 'skip' });
});

test('③ 源码：TUI 分支条件未被本契约改动，且接线排在它之后', () => {
  // 刻意**不**硬绑 `tuiSession` 这个标识符：它是另一项独立改动（Q1=(a)）引入的谓词，
  // 本契约只关心「TUI 分支的判据在 TTY 下与原式等价、且接线块排在它之后」。
  // 若绑标识符，另一项改动一回滚，本套件就会以误导性的原因变红。
  // 原式（Q1 之前）是 `tuiRequested && process.stdout.isTTY`；
  // 现行式要么仍是它，要么是它再 && 一个「非 one-shot」的排除——两者在 TTY 非 one-shot 下同真。
  const tuiBranch = REPL_SESSION_SRC.match(/if \((?:tuiSession|tuiRequested && process\.stdout\.isTTY)\) \{/);
  assert.ok(tuiBranch, 'TUI 分支条件既不是原式也不是现行的 tuiSession 式——被第三者改过');
  assert.ok(REPL_SESSION_SRC.includes("require('./tui/app.js')"), 'TUI 入口引用不见了');
  // 接线块必须排在 TUI 分支之后，才可能不影响它
  assert.ok(
    REPL_SESSION_SRC.indexOf('decideNonTtyStdinContract({') > tuiBranch.index,
    '非 TTY 接线排在 TUI 分支之前'
  );
});

// ── ④ -p 路径不受影响 ────────────────────────────────────────────────────────

test('④ 判据：已有 options.prompt → skip（-p / khy ai "问题" 绝不读 stdin）', () => {
  assert.deepStrictEqual(
    decideNonTtyStdinContract({ stdoutIsTTY: false, stdinIsTTY: false, hasPrompt: true }),
    { kind: 'skip' }
  );
});

test('④ 源码：bin/khy.js 的 -p 分支自己退出，根本不进 startRepl', () => {
  const from = "const { parsePrintFlags, render, resolveExitCode } = require('../../../../../terminal/src/cli/printOutputFormat');";
  const a = KHY_BIN_SRC.indexOf(from);
  assert.ok(a !== -1, `bin/khy.js 找不到 -p 分支锚点: ${from}`);
  const b = KHY_BIN_SRC.indexOf("const aiIdx = args.indexOf('--ai');", a);
  assert.ok(b !== -1, 'bin/khy.js 的 -p 分支结束锚点缺失');
  const body = KHY_BIN_SRC.slice(a, b);
  assert.ok(!body.includes('startRepl'), 'bin/khy.js 的 -p 分支里出现了 startRepl —— -p 会撞上非 TTY 契约');
  assert.ok(body.includes('process.exit('), 'bin/khy.js 的 -p 分支不再自行退出');
});

test('④ 源码：接线块读的就是 process.stdin 本体，没有第二处 stdin 消费者', () => {
  const body = wiringBlock();
  assert.ok(body.includes('readStdinFully(process.stdin'), '接线块没有读 process.stdin');
  assert.ok(body.includes('hasPrompt: !!options.prompt'), '接线块没有以 options.prompt 作为豁免条件');
});

// ── 超时旋钮 ─────────────────────────────────────────────────────────────────

test('超时旋钮：默认 30s；合法值透传；0 = 禁用；脏值回退默认', () => {
  assert.equal(NON_TTY_STDIN_TIMEOUT_MS_DEFAULT, 30000);
  assert.equal(resolveNonTtyStdinTimeoutMs(undefined), 30000);
  assert.equal(resolveNonTtyStdinTimeoutMs({}), 30000);
  assert.equal(resolveNonTtyStdinTimeoutMs({ KHY_NON_TTY_STDIN_TIMEOUT_MS: '  5000 ' }), 5000);
  assert.equal(resolveNonTtyStdinTimeoutMs({ KHY_NON_TTY_STDIN_TIMEOUT_MS: '0' }), 0);
  assert.equal(resolveNonTtyStdinTimeoutMs({ KHY_NON_TTY_STDIN_TIMEOUT_MS: 'abc' }), 30000);
  assert.equal(resolveNonTtyStdinTimeoutMs({ KHY_NON_TTY_STDIN_TIMEOUT_MS: '-1' }), 30000);
  assert.equal(resolveNonTtyStdinTimeoutMs({ KHY_NON_TTY_STDIN_TIMEOUT_MS: '' }), 30000);
});

test('超时旋钮：timeoutMs=0 时 reader 不等超时，只等 EOF', async () => {
  const r = await readStdinFully(fakeStdin('x'), { timeoutMs: 0 });
  assert.deepStrictEqual(r, { text: 'x', timedOut: false });
});

// ── 字节上限闸门（防 `yes | khy ai` 无界挂起）────────────────────────────────

test('字节上限：默认 1 MiB；合法值透传；脏值/非正值回退默认', () => {
  assert.equal(NON_TTY_STDIN_MAX_BYTES_DEFAULT, 1024 * 1024);
  assert.equal(resolveNonTtyStdinMaxBytes(undefined), 1024 * 1024);
  assert.equal(resolveNonTtyStdinMaxBytes({}), 1024 * 1024);
  assert.equal(resolveNonTtyStdinMaxBytes({ KHY_NON_TTY_STDIN_MAX_BYTES: ' 2048 ' }), 2048);
  assert.equal(resolveNonTtyStdinMaxBytes({ KHY_NON_TTY_STDIN_MAX_BYTES: '0' }), 1024 * 1024);
  assert.equal(resolveNonTtyStdinMaxBytes({ KHY_NON_TTY_STDIN_MAX_BYTES: '-5' }), 1024 * 1024);
  assert.equal(resolveNonTtyStdinMaxBytes({ KHY_NON_TTY_STDIN_MAX_BYTES: 'abc' }), 1024 * 1024);
});

test('字节上限：超限立即收尾，不等 EOF、不带半截内容、且不再续期', async () => {
  // 关键场景：上游永不结束（`yes | khy ai`）。超时按「有进展就续期」会永远续下去，
  // 只有字节闸门能拦住。这里 maxBytes=8，一次性喂 3 段共 12 字节。
  const s = new PassThrough();
  const p = readStdinFully(s, { timeoutMs: 60000, maxBytes: 8 });
  s.write('abcd');
  s.write('efgh');
  s.write('ijkl');
  const r = await p;
  assert.deepStrictEqual(r, { text: '', timedOut: true, tooLarge: true });
  // 收尾后必须停止消费：再写不该改变结果，也不该让进程吊着
  s.write('mnop');
  await sleep(20);
});

test('字节上限：恰好在上限内不误伤（等于 maxBytes 不算超）', async () => {
  const r = await readStdinFully(fakeStdin('12345678'), { maxBytes: 8 });
  assert.deepStrictEqual(r, { text: '12345678', timedOut: false });
});

test('字节上限：未超限时 tooLarge 不出现（不污染正常返回形状）', async () => {
  const r = await readStdinFully(fakeStdin('short'), { maxBytes: 1024 });
  assert.equal(r.tooLarge, undefined);
  assert.equal(r.timedOut, false);
});

test('文案：超限的报错说明是字节上限 + 给出调大旋钮，而不是泛泛的超时', () => {
  const msg = buildNonTtyStdinErrorMessage({
    tooLarge: true,
    timedOut: true,
    maxBytes: 2048,
    timeoutMs: 30000,
  });
  assert.ok(msg.includes('2048'), '没给出实际上限字节数');
  assert.ok(msg.includes('KHY_NON_TTY_STDIN_MAX_BYTES'), '没给调大旋钮');
  assert.ok(!msg.includes('超时'), '超限被说成了超时，用户会去调错的旋钮');
  assert.ok(msg.includes('khy -p'), '没给出 khy -p 出路');
});

test('文案：超时与超限是两条不同的消息（旋钮不同，不能混）', () => {
  const t = buildNonTtyStdinErrorMessage({ timedOut: true, timeoutMs: 1234 });
  const b = buildNonTtyStdinErrorMessage({ tooLarge: true, maxBytes: 4096 });
  assert.notEqual(t, b);
  assert.ok(t.includes('KHY_NON_TTY_STDIN_TIMEOUT_MS'));
  assert.ok(!t.includes('KHY_NON_TTY_STDIN_MAX_BYTES'));
  assert.ok(b.includes('KHY_NON_TTY_STDIN_MAX_BYTES'));
  assert.ok(!b.includes('KHY_NON_TTY_STDIN_TIMEOUT_MS'));
});

// ── 导出面 ───────────────────────────────────────────────────────────────────

test('导出面：非 TTY 契约的可测面都在，且没动原有导出', () => {
  for (const name of [
    'startRepl',
    'setReplSessionDeps',
    'getReplFsm',
    'NON_TTY_STDIN_TIMEOUT_MS_DEFAULT',
    'resolveNonTtyStdinTimeoutMs',
    'resolveNonTtyStdinMaxBytes',
    'NON_TTY_STDIN_MAX_BYTES_DEFAULT',
    'decideNonTtyStdinContract',
    'readStdinFully',
    'buildNonTtyStdinErrorMessage',
    'exitWithStderrMessage',
  ]) {
    assert.ok(Object.prototype.hasOwnProperty.call(replSession, name), `缺少导出: ${name}`);
  }
  assert.equal(typeof replSession.startRepl, 'function');
});
