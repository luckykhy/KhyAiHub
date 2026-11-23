'use strict';

/**
 * processLedgerLive — 真 App 子进程渲染守卫：过程披露账本的接线。
 *
 * 为什么必须真渲染：本仓 TUI 的既有测试几乎全是「读源码比正则」的形状锁，
 * 它们拦不住渲染期抛错。App.js 已经因此栽过两次同款事故——
 *   · 2026-09-23 `Cannot access '_spin' before initialization`（TDZ）
 *   · 2026-11-23 `_menuHoverOn is not defined`（effect deps 在组件层引用
 *     只存在于 IIFE 块内的 const）
 * 两次都是语法合法、`check:tui-gates` 完全无感、单测全绿，只有真渲染才炸。
 * 本测试抄 `tests/tui/busyRenderSpinTdz.test.js:53-178` 的 spawn 先例。
 *
 * 断言三件事：
 *   1. 仪式链 onStatus 事件（步骤 N/5、任务自检、意图保护…）不再各占一行，
 *      而是折成**一条** `· 本轮过程 N 条 … (+N 行)` notice；
 *   2. Ctrl+O 开会话视图 + Ctrl+E 展开后，能看到每条的真实明细行；
 *   3. 全程无 ReferenceError（接线引入的作用域问题会在这里现形）。
 *
 * `ai().chat` 被换成手动驱动的桩：按序吐 ritual onStatus，再 onChunk + resolve，
 * 零网络、零 token。数据目录钉进一次性临时目录，绝不碰真实用户数据。
 *
 * Run: `npm run --workspace runtime/node/backend test:tui`
 *   （或 `node --test tests/tui/processLedgerLive.test.js`）
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const assert = require('node:assert');
const test = require('node:test');
const path = require('path');

const BACKEND = path.resolve(__dirname, '..', '..');
const APP_PATH = path.join(BACKEND, 'src', 'cli', 'tui', 'ink-components', 'App.js');
const BRIDGE_PATH = path.join(BACKEND, 'src', 'cli', 'tui', 'hooks', 'useQueryBridge.js');
const LEAF_PATH = path.join(BACKEND, 'src', 'cli', 'processDisclosure.js');

// 与 aiChatCore.js 生产点逐一对应的真实仪式链事件（:_makeRitualStatusEmitter 及其直调 twin）。
const RITUAL_SCRIPT = [
  { phase: 'init', message: '步骤 1/5: 初始化 AI 对话管线' },
  { phase: 'init', message: '步骤 2/5: 任务规模识别 — large' },
  { phase: 'init', message: '步骤 3/5: RAG 检索 — 正在召回知识库与历史会话上下文' },
  { phase: 'init', message: '任务自检: 已注入能力边界与执行策略（large，步骤 1/1）' },
  { phase: 'init', message: '意图保护: 已提取主目标、5 条约束、8 个细节锚点（步骤 1/1）' },
];

// ── 第一层：源码序守卫（零 IO，秒级）───────────────────────────────────────
// 与 busyRenderSpinTdz 同族：只比字符偏移，不管作用域。它抓不住 11-23 那类
// 作用域事故，但能抓住「声明被挪到使用点之后」这种最常见的回归。
test('源码序：processLedgerRef 声明必须先于首个使用点', () => {
  const src = fs.readFileSync(BRIDGE_PATH, 'utf8');
  const declIdx = src.indexOf('processLedgerRef = useRef(');
  const useIdx = src.indexOf('noteProcessEvent(processLedgerRef.current');
  if (declIdx < 0 || useIdx < 0) {
    // 接线尚未落地 —— 第一层守卫此时无话可说，交给 live 测试报红。
    return;
  }
  assert.ok(
    declIdx < useIdx,
    `processLedgerRef 声明(偏移 ${declIdx}) 必须先于使用(偏移 ${useIdx})；` +
      '晚于使用即 TDZ，首个渲染崩（同 _spin / _menuHoverOn 事故族）'
  );
});

test('账本叶子在场且导出面完整', () => {
  const src = fs.readFileSync(LEAF_PATH, 'utf8');
  for (const name of [
    'noteProcessEvent',
    'createProcessLedger',
    'buildProcessNotice',
    'foldSummary',
    'foldDetailLines',
    'processEventTier',
  ]) {
    assert.ok(src.includes(`function ${name}(`), `missing export: ${name}`);
  }
});

// ── 第二层：真 App 子进程 live 渲染 ────────────────────────────────────────
const CHILD_SCRIPT = `
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { Writable, Readable } = require('stream');

const BACKEND = ${JSON.stringify(BACKEND)};

// 数据目录隔离必须先于任何 service require（getDataHome 会把 KHY_DATA_HOME 记忆化）。
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'khy-procledger-'));
process.env.KHY_DATA_HOME = home;
process.env.KHY_PROJECT_DATA_HOME = path.join(home, 'project');
process.env.KHY_TUI_PREWARM = '0';

const RITUAL = ${JSON.stringify(RITUAL_SCRIPT)};

const errors = [];
const note = (tag, err) => {
  errors.push('[' + tag + '] ' + (err && err.stack ? err.name + ': ' + err.message : String(err)));
};

function fakeStdout() {
  let buffer = '';
  const stream = new Writable({
    write(chunk, _enc, cb) { buffer += chunk.toString(); cb(); },
  });
  stream.columns = 120;
  stream.rows = 40;
  stream.isTTY = false;
  stream.getBuffer = () => buffer;
  return stream;
}

// ink 6.8 经 'readable' + stdin.read() 拉取键入，故必须是可 push 的 Readable。
function fakeStdin() {
  const stream = new Readable({ read() {} });
  stream.isTTY = true;
  stream.setRawMode = () => stream;
  stream.ref = () => {};
  stream.unref = () => {};
  return stream;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ai 隔离：真模块整体加载，仅 chat 被换成按序吐 ritual onStatus 后 resolve 的桩。
  const requestor = path.join(BACKEND, 'src', 'cli', 'tui', 'hooks', 'useQueryBridge.js');
  const aiFilename = Module._resolveFilename('../../ai', { filename: requestor, id: requestor });
  const realAi = require(aiFilename);
  let chatCalls = 0;
  const aiStub = new Proxy(realAi, {
    get(target, prop, recv) {
      if (prop === 'chat') {
        return function scriptedChat(_text, opts) {
          chatCalls += 1;
          const o = opts || {};
          return (async () => {
            for (const evt of RITUAL) {
              if (typeof o.onStatus === 'function') {
                o.onStatus({ ...evt, elapsed: 1 });
              }
              await sleep(20);
            }
            if (typeof o.onChunk === 'function') o.onChunk('好的');
            return { reply: '好的' };
          })();
        };
      }
      const v = Reflect.get(target, prop, recv);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const origLoad = Module._load;
  Module._load = function patched(request, parent, isMain) {
    let fn = null;
    try { fn = Module._resolveFilename(request, parent); } catch { fn = null; }
    if (fn === aiFilename) return aiStub;
    return origLoad.call(Module, request, parent, isMain);
  };

  process.on('uncaughtException', (e) => note('uncaughtException', e));
  process.on('unhandledRejection', (e) => note('unhandledRejection', e));

  const rt = require(path.join(BACKEND, 'src', 'cli', 'tui', 'inkRuntime'));
  rt.registerJsx();
  await rt.loadInk();
  // 显式按路径解析：本脚本是 \`-e\` 载入的，默认从 cwd 解析，仓库根下没有 react。
  // （ccMessageProjection.oracle.test.js 同款做法。）
  const React = require(require.resolve('react', { paths: [BACKEND] }));
  const App = require(path.join(BACKEND, 'src', 'cli', 'tui', 'ink-components', 'App'));

  const stdout = fakeStdout();
  const stdin = fakeStdin();
  const instance = rt.get().render(React.createElement(App, { options: {} }), {
    stdout,
    stdin,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  instance.waitUntilExit().catch((e) => note('waitUntilExit', e));

  // 就绪轮询而非固定 sleep（busyRenderSpinTdz 同款教训：慢 != 坏）。
  const readyDeadline = Date.now() + 40000;
  while (!stdout.getBuffer().includes('输入消息') && Date.now() < readyDeadline) {
    await sleep(200);
  }
  stdin.push(Buffer.from('hi', 'utf8'));
  await sleep(400);
  stdin.push(Buffer.from('\\r', 'utf8'));

  const chatDeadline = Date.now() + 40000;
  while (chatCalls < 1 && Date.now() < chatDeadline) {
    await sleep(200);
  }
  // 等桩把 5 条 ritual 吐完并 resolve（每条 20ms + 余量）。
  const noticeDeadline = Date.now() + 30000;
  while (!stdout.getBuffer().includes('本轮过程') && Date.now() < noticeDeadline) {
    await sleep(200);
  }

  const collapsed = stdout.getBuffer().includes('本轮过程');
  // 折叠后缀 (+N 行)：**轮询等待**而非一次性采样。一次性采样在并行跑多个重负载
  // 测试文件时实测偶发失配（notice 已推送但那一帧还没重绘完），轮询与
  // collapsed / expanded 同构，消除该偶发。抗折行：去掉所有空白后再匹配，
  // 后缀被 _wrap 断在中间也仍然算命中。
  const plusDeadline = Date.now() + 10000;
  while (
    !/\\(\\+\\d+行\\)/.test(stdout.getBuffer().replace(/\\s+/g, '')) &&
    Date.now() < plusDeadline
  ) {
    await sleep(200);
  }
  const hasPlus = /\\(\\+\\d+行\\)/.test(stdout.getBuffer().replace(/\\s+/g, ''));

  // Ctrl+O 开会话视图，Ctrl+E 展开 —— 两条都是既有肌肉记忆，本测试不新造键。
  // 展开态判据必须特异：步骤 3/5 今天就会作为 spinner detail 闪现在帧里，
  // 拿它当判据会假阳性。账本明细行的 [初始化噪声] 理由标签只有折叠路径才会产。
  stdin.push(Buffer.from('\\x0f', 'utf8'));
  await sleep(600);
  stdin.push(Buffer.from('\\x05', 'utf8'));
  const expandDeadline = Date.now() + 20000;
  while (!stdout.getBuffer().includes('[初始化噪声]') && Date.now() < expandDeadline) {
    await sleep(200);
  }
  // 同样抗折行：明细行超宽时 [初始化噪声] 也可能被断开。
  const expanded = stdout.getBuffer().replace(/\\s+/g, '').includes('[初始化噪声]');

  const frame = stdout.getBuffer();
  try { instance.unmount(); } catch { /* best-effort */ }

  const refError = /ReferenceError/.test(errors.join('\\n'));
  const pass = !refError && collapsed && hasPlus && expanded;
  console.log('VERDICT: ' + (pass ? 'PASS' : 'FAIL') +
    ' refError=' + refError + ' collapsed=' + collapsed +
    ' hasPlusSuffix=' + hasPlus + ' expanded=' + expanded + ' chatCalls=' + chatCalls);
  if (!pass) {
    // 现场取证：把含「本轮过程」的那几行原样打出，便于判断后缀到底在不在、被什么裁掉。
    // ⚠ 本段跑在模板字符串里，任何反斜杠加 n 都会被外层模板求值成真实换行、把子进程
    //   脚本变成语法错误（2026-11-23 实测踩过两次），故此处一律用双反斜杠。
    const around = stdout.getBuffer().split('\\n').filter((l) => l.includes('本轮过程') || l.includes('过程'));
    console.log('FRAME-EXCERPT(' + around.length + ' lines):');
    for (const l of around.slice(0, 12)) console.log('  |' + l + '|');
    const det = stdout.getBuffer().split('\\n').filter((l) => l.includes('初始化噪声'));
    console.log('DETAIL-LINES(' + det.length + '):');
    for (const l of det.slice(0, 4)) console.log('  |' + l + '|');
  }
  if (errors.length) console.log('ERRORS:\\n' + errors.join('\\n---\\n'));
  process.exit(pass ? 0 : 2);
})().catch((e) => {
  console.log('VERDICT: FAIL fatal=' + (e && e.stack ? e.stack : e));
  process.exit(2);
});
`;

test('live：仪式链事件折成一条可展开 notice，且不抛 ReferenceError', () => {
  const r = spawnSync(process.execPath, ['-e', CHILD_SCRIPT], {
    encoding: 'utf8',
    timeout: 120000,
    env: process.env,
  });
  const out = String(r.stdout || '');
  const errTail = String(r.stderr || '').slice(-2500);
  assert.strictEqual(
    r.status,
    0,
    `child exit=${r.status}\n[stdout]\n${out.slice(-2500)}\n[stderr tail]\n${errTail}`
  );
  assert.ok(out.includes('VERDICT: PASS'), `expected PASS verdict, got: ${out.slice(-800)}`);
});
