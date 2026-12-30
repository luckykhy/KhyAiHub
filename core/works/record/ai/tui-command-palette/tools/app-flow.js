'use strict';

/**
 * app-flow.js — 在**真 App** 里跑一遍命令面板的键盘流程（阶段 3 的验收）。
 *
 * 挂载真的 <App>，用假 stdin 敲键，从 ink 的字节流里读回屏上的事实：
 *   ① 敲 `/` → 面板出现（底栏「命令 · N 条」）
 *   ② 继续敲 `mo` → 列表收敛（只剩匹配项）
 *   ③ Enter → **补全**到高亮项（缓冲区变成 `/model `，不执行）
 *   ④ Esc → 过滤词清空（退回 `/`，面板还在）
 *   ⑤ ←/→ → 分组跳转（说明行跟着换成另一组的命令）
 *   ⑥ Tab（参数提示模式）→ 循环枚举值
 *
 * 用法：node app-flow.js
 */

const path = require('path');
const { Writable } = require('stream');
const { EventEmitter } = require('events');

const BACKEND = path.resolve(__dirname, '../../../../../runtime/node/backend');
const rt = require(path.join(BACKEND, 'src/cli/tui/inkRuntime'));

process.env.KHY_TUI_PREWARM = '0';
// chalk 在**模块加载时**求值 FORCE_COLOR ⇒ 必须在 loadInk 之前设。
// 有了颜色才能在帧里认出「选中行」（浅灰底 = \x1b[100m）—— 无颜色时高亮行与
// 普通行在文本上完全一样，Tab 有没有移动高亮就无从断言。
process.env.FORCE_COLOR = '3';
// 这个探针自己知道降级原因（WeakMap miss 是取帧途径的问题），别让提示抢输出。
process.env.KHY_TUI_INSTANCE_WARN = '0';

const React = require(path.join(BACKEND, 'node_modules/react'));

const COLS = 100;
const ROWS = 30;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeStdout() {
  let buffer = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      buffer += chunk.toString();
      cb();
    },
  });
  stream.columns = COLS;
  stream.rows = ROWS;
  stream.isTTY = true;
  stream.getBuffer = () => buffer;
  return stream;
}

function pressableStdin() {
  const stream = new EventEmitter();
  const queue = [];
  stream.isTTY = true;
  stream.setRawMode = () => stream;
  stream.setEncoding = () => stream;
  stream.resume = () => stream;
  stream.pause = () => stream;
  stream.ref = () => {};
  stream.unref = () => {};
  stream.read = () => (queue.length ? queue.shift() : null);
  stream.push = (s) => {
    queue.push(Buffer.from(String(s)));
    stream.emit('readable');
  };
  return stream;
}

const strip = (s) => s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\x1b[()][A-Z0-9]/g, '');

/**
 * 当前帧的纯文本。
 *
 * 不能用「整个 buffer 去 ANSI」：ink 是**增量重画**（擦行 + 重写），整个 buffer
 * 里叠着所有历史帧 —— 取出来的会是「第一帧 + 最后一帧」的拼接。
 * ink 实例的 `lastOutput` 才是当前这一帧（与 liveFrameGeometry.test.js 同款取法）。
 *
 * ⚠ 实例是按 **stdout 对象身份**在 ink 的 WeakMap 里查的（inkRuntime.js:34）。
 * 只把假 stdout 传给 render() 而不 `setRenderStdout()`，WeakMap 就 miss →
 * lastOutput 取到空串 → 断言全假失败。必须登记同一个对象。
 */
function lastFrameRaw() {
  const inst = rt.getInkInstance();
  if (!inst) return '';
  return String(inst.lastOutput || '');
}

function lastFrame() {
  return strip(lastFrameRaw());
}

/**
 * 当前帧里**高亮行**（浅灰底 \x1b[100m）上的取值名。
 * 参数提示模式下高亮行同时含取值名与父命令名，故按取值白名单取。
 */
function highlightedValue(raw, names) {
  const re = new RegExp(`\\b(${names.join('|')})\\b`);
  for (const line of String(raw).split('\n')) {
    if (!line.includes('\x1b[100m')) continue;
    const plain = strip(line).replace(/[\u2502]/g, ' ');
    const m = plain.match(re);
    if (m) return m[1];
  }
  return '';
}

/**
 * 等启动节拍真的跑完。
 *
 * App 在 beats 全部终态之前渲染的是 BootScreen（恒 14 行），用固定 600ms 去撞它
 * = 测到启动屏而不是主 UI（liveFrameGeometry.test.js 同款踩坑）。
 */
async function waitBootReady(timeoutMs = 15000) {
  const { beats } = require(path.join(BACKEND, 'src/cli/startupBeats'));
  const deadline = Date.now() + timeoutMs;
  while (!beats.isReady()) {
    if (Date.now() > deadline) {
      throw new Error('启动节拍未在 ' + timeoutMs + 'ms 内就绪：' + JSON.stringify(beats.progress()));
    }
    await wait(100);
  }
  await wait(300); // 让 App 把主 UI 重画出来
}

/**
 * 等到帧**稳定**为止（连续两帧相同且满足谓词）。
 *
 * 为什么不能用固定 sleep：ink 的 `lastOutput` 是**渲染完成后**才更新的，而
 * App 是个重组件（3000+ 行），一次按键到落屏的延迟可以超过 350ms —— 固定
 * sleep 会抓到**上一帧**（实测：同一个探针，有时拿到过滤态、有时拿到首页态，
 * 断言结果随机翻车）。等稳定帧才是唯一可靠的做法。
 *
 * @param {(frame:string)=>boolean} pred 谓词
 * @param {number} timeoutMs 上限（超时返回最后一帧，交给断言去失败）
 * @returns {Promise<string>}
 */
async function waitFrame(pred, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let stable = 0;
  while (Date.now() < deadline) {
    await wait(50);
    const t = lastFrame();
    if (pred(t)) {
      if (t === last) {
        stable += 1;
        if (stable >= 2) return t;
      } else {
        stable = 0;
      }
    } else {
      stable = 0;
    }
    last = t;
  }
  return lastFrame();
}

/**
 * 面板框里的命令名（按**列位置**取，不靠正则猜）。
 *
 * 面板的内容区结构是固定的：快捷键(4) 间隙(2) 命令名(22) 间隙(2) 参数(12)
 * 间隙(2) 说明 —— 所以命令名从内容区第 6 列开始。逐行取「第 6 列起的第一个
 * 词」，组头/「…更多」/说明行取不到词自然被跳过。
 *
 * 用正则 `/xxx` 抓会误伤说明列里的路径（如 `/memor…`）。
 *
 * @param {string} f 帧
 * @returns {string[]} 命令名（带前导 /）
 */
function panelCommandNames(f) {
  const out = [];
  for (const line of String(f).split('\n')) {
    const bar = line.indexOf('│');
    if (bar < 0) continue;
    const body = line.slice(bar + 2);
    const name = body.slice(6).trim().split(/\s+/)[0] || '';
    if (/^\/[a-z][a-z0-9-]*$/.test(name)) out.push(name);
  }
  return [...new Set(out)];
}

/** 面板框内的文本（去掉边框与框外内容）。 */
function panelBoxText(f) {
  const lines = String(f).split('\n');
  const b = lines.findIndex((l) => l.trimStart().startsWith('╰'));
  return lines.slice(0, b > 0 ? b : lines.length).join('\n');
}

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
}

/** FLOW_DUMP=1 时把每一步的帧原样打出来（诊断用）。 */
const DUMP = process.env.FLOW_DUMP === '1';
function dump(tag) {
  if (!DUMP) return;
  const f = process.env.FLOW_DUMP_RAW === '1' ? lastFrameRaw() : lastFrame();
  process.stderr.write(`\n===== ${tag} =====\n${f}\n`);
}

/**
 * 输入行（提示符 + 正文），去掉右侧的提示条。
 * 提示条是 `[mic off]   [/] 命令  [Tab] 侧栏  [?] 快捷键` —— 它跟正文之间有
 * 两个以上空格，按这个断；正文里的尾随空格（如补全后的 '/model '）保留判断。
 */
function promptLine(f) {
  const line = (f.split('\n').map((l) => l.trim()).find((l) => l.startsWith('›')) || '').trim();
  return line.replace(/\s{2,}\[mic (off|on)\][\s\S]*$/, '').trimEnd();
}

/**
 * 面板底栏的**上一行** = 选中项的完整说明（面板路把完整说明放在底栏上方，
 * 不再截断 —— 规格：说明超宽时选中行在底栏显示完整说明）。
 */
function detailLine(f) {
  const lines = f.split('\n');
  let idx = -1;
  for (let i = lines.length - 1; i >= 0; i -= 1) if (lines[i].includes('命令 ·')) idx = i;
  if (idx < 0) return '';
  return (lines[idx - 1] || '').replace(/[│]/g, '').trim();
}

// 打桩：看 App 到底有没有走到面板决策（不改动产品代码）。
const PANEL_CALLS = [];
function installPanelSpy() {
  const modPath = require.resolve(path.join(BACKEND, 'src/cli/tui/commandPanelKeys'));
  const real = require(modPath);
  require.cache[modPath] = {
    id: modPath,
    filename: modPath,
    loaded: true,
    exports: Object.assign({}, real, {
      panelKeyAction: (o) => {
        const act = real.panelKeyAction(o);
        PANEL_CALLS.push({
          kind: o && o.menu && o.menu.kind,
          active: !!(o && o.menu && o.menu.active),
          hasPanelRows: !!(o && o.menu && Array.isArray(o.menu.panelRows)),
          menuValue: o && o.menuValue,
          tab: !!(o && o.key && o.key.tab),
          act: act && act.type,
        });
        return act;
      },
    }),
  };
}

// 打桩 CompletionMenu：看它每帧收到的 selectedIndex 与菜单形态。
const CM_PROPS = [];
function installMenuSpy() {
  const modPath = require.resolve(path.join(BACKEND, 'src/cli/tui/ink-components/CompletionMenu'));
  const real = require(modPath);
  const Spy = function (props) {
    CM_PROPS.push({
      kind: props && props.completion && props.completion.kind,
      sel: props && props.selectedIndex,
      items: props && props.completion && props.completion.items && props.completion.items.length,
    });
    return real(props);
  };
  Object.assign(Spy, real);
  require.cache[modPath] = { id: modPath, filename: modPath, loaded: true, exports: Spy };
}

async function main() {
  rt.registerJsx();
  installPanelSpy();
  installMenuSpy();
  const ink = await rt.loadInk();
  const App = require(path.join(BACKEND, 'src/cli/tui/ink-components/App'));
  const stdout = fakeStdout();
  const stdin = pressableStdin();
  // ⚠ 必须登记**同一个** stdout 对象：ink 的实例 WeakMap 按对象身份查键
  // （inkRuntime.js:34 / ink/build/render.js instances.set(stdout, …)）。
  rt.setRenderStdout(stdout);
  // App 的行高取自 process.stdout.rows/columns（不是注入的渲染流）——
  // 不覆盖的话 App 会按宿主终端的行高排版，视口高度全错。
  const savedRows = Object.getOwnPropertyDescriptor(process.stdout, 'rows');
  const savedCols = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
  Object.defineProperty(process.stdout, 'rows', { value: ROWS, configurable: true });
  Object.defineProperty(process.stdout, 'columns', { value: COLS, configurable: true });
  const instance = ink.render(React.createElement(App, { options: {} }), {
    stdout,
    stdin,
    exitOnCtrlC: false,
    patchConsole: false,
  });
  const frame = () => lastFrame();

  try {
    await waitBootReady();
    stdin.push('/');
    let f = await waitFrame((t) => /命令 · \d+ 条/.test(t));
    dump('① 敲 /');
    check('① 敲 / → 面板出现', /命令 · \d+ 条/.test(f), (f.match(/命令 · \d+ 条/) || [''])[0]);
    check('①b 面板底栏有 Esc 关闭', f.includes('Esc 关闭'), '');
    check('①c 旧的分页字样消失', !/第\s*\d+\s*\/\s*\d+\s*页/.test(f) && !/匹配\s*\d+\s*条/.test(f), '');

    // ② 继续敲 mo
    stdin.push('m');
    stdin.push('o');
    f = await waitFrame((t) => promptLine(t) === '› /mo');
    dump('② 敲 mo');
    const uniq = panelCommandNames(f);
    // 过滤是「前缀 + 关键字」：命令名命中 mo 的排前面（相关度 3），
    // 只有说明里含 mo 的排后面（相关度 1）—— 这是既有 rankSlashCommands 的语义，
    // 面板继承了它。这里断言的是**次序**：前缀命中项必须全部排在关键字命中项之前。
    const firstOther = uniq.findIndex((c) => !c.startsWith('/mo'));
    check(
      '② 过滤后只剩匹配项（前缀命中在前）',
      uniq.length > 0 &&
        uniq.includes('/model') &&
        (firstOther === -1 || uniq.slice(0, firstOther).every((c) => c.startsWith('/mo'))),
      uniq.join(',')
    );

    // ③ Esc → 过滤词清空，退回首页（面板仍在）
    stdin.push('\x1b');
    f = await waitFrame((t) => promptLine(t) === '› /');
    dump('③ Esc');
    const homeLine = promptLine(f);
    check(
      '③ Esc → 过滤词清空、面板仍在',
      homeLine === '› /' && /命令 · \d+ 条/.test(f),
      `输入行=${JSON.stringify(homeLine)}`
    );

    // ④ → 跳到下一组（选中项的说明行跟着换）
    const detailBefore = detailLine(f);
    stdin.push('\x1b[C'); // →
    f = await waitFrame((t) => detailLine(t) !== detailBefore);
    dump('④ →');
    const detailAfter = detailLine(f);
    check('④ → 跳到下一组（说明行变了）', detailAfter !== detailBefore, `${detailBefore} → ${detailAfter}`);

    // ⑤ Enter → 命令名没写全 ⇒ 补全（不执行）
    stdin.push('\x15'); // Ctrl+U 清空输入
    await wait(150);
    stdin.push('/');
    stdin.push('m');
    stdin.push('o');
    await waitFrame((t) => promptLine(t) === '› /mo');
    stdin.push('\r');
    f = await waitFrame((t) => promptLine(t).startsWith('› /model'));
    dump('⑤ Enter（补全）');
    const bufLine = promptLine(f);
    check(
      '⑤ Enter → 补全而不是执行',
      /^› \/model$/.test(bufLine),
      `输入行=${JSON.stringify(bufLine)}`
    );

    // ⑥ 参数提示模式 + Tab 循环
    stdin.push('\x15'); // Ctrl+U 清空输入
    await wait(150);
    stdin.push('/');
    stdin.push('m');
    stdin.push('o');
    stdin.push('d');
    stdin.push('e');
    stdin.push(' ');
    f = await waitFrame((t) => /取值 · \d+ 个/.test(t));
    f = frame();
    dump('⑥ /mode ');
    check('⑥ 参数提示模式出现', /取值 · \d+ 个/.test(f), (f.match(/取值 · \d+ 个/) || [''])[0]);
    // 高亮行 = 浅灰底那一行（\x1b[100m）。取**高亮行**上的取值名，不是列表第一项。
    const VALS = ['show', 'init', 'paths'];
    const firstVal = highlightedValue(lastFrameRaw(), VALS);
    stdin.push('\t'); // Tab → 循环到下一个取值
    await waitFrame(() => highlightedValue(lastFrameRaw(), VALS) !== firstVal);
    f = frame();
    dump('⑥b Tab');
    const secondVal = highlightedValue(lastFrameRaw(), VALS);
    check('⑥b Tab 循环枚举值', !!secondVal && secondVal !== firstVal, `${firstVal} → ${secondVal}`);
  } finally {
    instance.unmount();
    if (savedRows) Object.defineProperty(process.stdout, 'rows', savedRows);
    else delete process.stdout.rows;
    if (savedCols) Object.defineProperty(process.stdout, 'columns', savedCols);
    else delete process.stdout.columns;
  }

  if (process.env.FLOW_DUMP === '1') {
    process.stderr.write('\n===== panelKeyAction 调用 =====\n');
    for (const c of PANEL_CALLS) process.stderr.write(JSON.stringify(c) + '\n');
    process.stderr.write('\n===== CompletionMenu props（末 12 帧） =====\n');
    for (const c of CM_PROPS.slice(-12)) process.stderr.write(JSON.stringify(c) + '\n');
  }
  let failed = 0;
  for (const r of results) {
    if (!r.ok) failed++;
    process.stdout.write(
      `${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `  → ${r.detail}` : ''}\n`
    );
  }
  process.stdout.write(`\n${results.length - failed}/${results.length} 通过\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => {
  process.stderr.write(`[flow] 失败: ${e && e.stack ? e.stack : e}\n`);
  process.exit(1);
});
